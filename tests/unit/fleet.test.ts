import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { OpenCode2Runtime } from "../../src/adapters/opencode2/runtime.ts";
import { Attention, attentionID } from "../../src/domain/attention.ts";
import type { NativePushNotification } from "../../src/domain/attention.ts";
import { Fleet } from "../../src/domain/fleet.ts";
import type { Platform } from "../../src/domain/fleet.ts";
import { PeerBridge } from "../../src/domain/peer-bridge.ts";
import type { PeerRequest, PeerTransport } from "../../src/domain/peer-bridge-contract.ts";
import type { PipelineRun, Project, Records, Task, TaskInput } from "../../src/domain/fleet-records.ts";
import { noteCost } from "../../src/domain/memory.ts";
import { createMergeHandoffEvidence, MERGE_QUEUE_BLOCKER } from "../../src/domain/merge-handoff.ts";
import type { WorkerRecord } from "../../src/domain/record.ts";
import { Serial } from "../../src/domain/serial.ts";
import { Workers } from "../../src/domain/workers.ts";
import type { AgentRuntime, ModelSelection, SessionState } from "../../src/ports/agent-runtime.ts";
import { assertAdmissionMatchesEvidence } from "../../src/domain/usage.ts";
import type { QuotaSnapshot, UsageAdmission } from "../../src/domain/usage.ts";
import type { StateStore } from "../../src/ports/state-store.ts";
import { ReviewMismatchError } from "../../src/ports/workspace-provider.ts";
import type { ForgeReview, LandingReceipt, WorkspaceProvider, WorkspaceState } from "../../src/ports/workspace-provider.ts";

const parentID = "ses_liaison";

type TaskDetail = {
  status: string;
  landedHead?: string;
  mergeHandoffs: { id: string }[];
  mergeEvidence: { evidence: { handoffHash: string; result: { outcome: string } } }[];
};

async function taskDetail(fleet: Fleet, id: string) {
  return await fleet.status(parentID, id) as unknown as TaskDetail;
}

function healthyQuota(selection: ModelSelection): QuotaSnapshot {
  return {
    source: "fixture",
    observedAt: Date.now(),
    providers: [{
      provider: selection.providerID,
      state: { status: "fresh", stale: false },
      windows: [{ id: "weekly", label: "week", kind: "weekly", percentRemaining: 75 }],
      quotaSemantics: {
        status: "known",
        effectiveAvailability: [{
          scope: "all_models", status: "known", effectivePercentRemaining: 75,
          boundedBy: ["weekly"], limitingWindowIds: ["weekly"],
        }],
      },
    }],
    uncertainty: [],
  };
}

function quotaAt(selection: ModelSelection, percentRemaining: number): QuotaSnapshot {
  const snapshot = healthyQuota(selection);
  const entry = snapshot.providers[0]!;
  entry.windows![0]!.percentRemaining = percentRemaining;
  entry.quotaSemantics!.effectiveAvailability![0]!.effectivePercentRemaining = percentRemaining;
  return snapshot;
}

function unknownQuota(selection: ModelSelection): QuotaSnapshot {
  return {
    source: "fixture",
    observedAt: Date.now(),
    providers: [{
      provider: selection.providerID,
      state: { status: "fresh", stale: false },
      quotaSemantics: {
        status: "known",
        effectiveAvailability: [{
          scope: "all_models", status: "unknown", boundedBy: ["weekly"],
          runway: { status: "unknown", unmeasurableWindowIds: ["weekly"] },
        }],
      },
      windows: [{ id: "weekly", label: "week", kind: "weekly" }],
    }],
    uncertainty: [],
  };
}

function unmeasurableQuota(selection: ModelSelection): QuotaSnapshot {
  return {
    source: "fixture",
    observedAt: Date.now(),
    providers: [{
      provider: selection.providerID,
      state: { status: "fresh", stale: false },
      quotaSemantics: { status: "unknown", effectiveAvailability: [], unresolvedWindowIds: ["weekly"] },
      windows: [{ id: "weekly", label: "week", kind: "weekly", percentRemaining: 50 }],
    }],
    uncertainty: [],
  };
}

function harness(
  policy: Partial<Project> = {},
  memory: { budget?: number; passHorizon?: boolean } = {},
  peers?: PeerBridge,
) {
  const data = new Map<string, unknown>();
  const records: Records = {
    async get<T>(key: string) { return structuredClone(data.get(key)) as T | undefined; },
    async set(key, value) { data.set(key, JSON.parse(JSON.stringify(value))); },
    async remove(key) { data.delete(key); },
    async list<T>(prefix: string, limit = Infinity) {
      return [...data].filter(([key]) => key.startsWith(prefix)).sort().slice(0, limit).map(([, value]) => structuredClone(value) as T);
    },
  };
  const rows = new Map<string, WorkerRecord>();
  const store: StateStore = {
    async get(id) { return structuredClone(rows.get(id)); },
    async list() { return [...rows.values()].map((row) => structuredClone(row)); },
    async compareAndSet(id, expected, row) {
      if (rows.get(id)?.revision !== expected) return false;
      rows.set(id, structuredClone(row));
      return true;
    },
  };
  const project: Project = {
    key: "app", root: "/app", base: "main", capacity: 1, mode: "local-only", forge: "none", yolo: false,
    model: { providerID: "codex", id: "fixture" }, projectID: "app-project", lineage: "lineage", ...policy,
  };
  data.set("projects/app", project);
  const base: SessionState = {
    id: parentID, projectID: "neutral", directory: "/neutral", agent: "liaison", archived: false,
    busy: false, background: [], pending: [], validation: [],
  };
  const sessions = new Map<string, SessionState>([[parentID, base]]);
  const trees = new Map<string, WorkspaceState>();
  const inbox = new Map<string, { id: string; text: string }>();
  const preserved: string[] = [];
  const state = {
    offline: false, run: undefined as PipelineRun | undefined, review: undefined as ForgeReview | undefined,
    published: undefined as LandingReceipt | undefined, passes: false, validated: [] as string[],
    moved: false, scheduled: true, unschedulable: false, rejected: 0, files: new Map<string, string>(),
    artifacts: new Map<string, string>(), quota: undefined as QuotaSnapshot | undefined,
    messages: [] as { id: string; role: "user" | "assistant" | "compaction"; text: string; opaque?: boolean }[],
  };
  const runtime: AgentRuntime = {
    async session(id) { return sessions.get(id); },
    async inspect(id) { return sessions.get(id); },
    async workerFor() { return undefined; },
    async createWorker({ id, directory, scout, projectID }) {
      const child = { ...base, id, parentID, directory, projectID, agent: scout ? "firstmate-scout" : "build" };
      sessions.set(id, child);
      return child;
    },
    async prompt(id, messageID, text) {
      if (id === parentID && state.offline) throw new Error("liaison unavailable");
      if (id !== parentID && state.rejected) {
        state.rejected--;
        throw new Error("admission failed");
      }
      inbox.set(`${id}:${messageID}`, { id, text });
      return Date.now();
    },
    async summarize() { return ""; },
    async archive(id) { sessions.get(id)!.archived = true; },
    async transcript() { return state.messages; },
  };
  const workspaces: WorkspaceProvider = {
    async defaultBranch() { return "main"; },
    async baseHead() { return "a".repeat(40); },
    async create(slug, branch, head) {
      const tree = { directory: `/trees/${slug}`, branch, head, clean: true, changedFiles: [], commitCount: 0, commits: [], descendsFromBase: true };
      trees.set(tree.directory, tree);
      return tree;
    },
    async find() { return undefined; },
    async inspect(directory) { return structuredClone(trees.get(directory)); },
    async plan(input) { return { ...input, resultHead: input.workerHead }; },
    async land(plan) {
      state.published = { head: plan.workerHead, prURL: plan.strategy === "pr" ? "https://github.com/a/b/pull/1" : undefined };
      return state.published;
    },
    async landed() { return state.published; },
    async review() {
      if (state.moved) throw new ReviewMismatchError("moved");
      return state.review!;
    },
    async comments() {
      return [1, 2].map((line) => ({ id: `comment:${line}`, source: `GitHub comment ${line} by a on f:${line}`, text: "Handle the empty case." }));
    },
    async preserve(_, head) { preserved.push(head); },
    async validate(directory, command) {
      state.validated.push(`${command}@${trees.get(directory)!.head}`);
      return state.passes ? "passed" : "failed";
    },
    async remove(directory) { trees.delete(directory); },
  };
  const serial = new Serial();
  const answers = new Map<string, "approve" | "decline" | { feedback: string }>();
  const native = {
    pushes: [] as NativePushNotification[],
    clears: [] as string[][],
    fail: false,
    async push(notification: NativePushNotification) {
      if (native.fail) throw new Error("native push unavailable");
      native.pushes.push(notification);
    },
    async clear(ids: readonly string[]) { native.clears.push([...ids]); },
  };
  const makeAttention = () => new Attention(records, native, {
    serial,
    heartbeat: {
      liaisonID: parentID, sessionID: parentID, directory: "/neutral", version: "test", pid: 1,
      startedAt: 1, staleAfterMs: 60_000,
    },
  });
  let attention = makeAttention();
  let fleet: Fleet;
  const platform: Platform = {
    async lineage() { return project.lineage; },
    async project() { return project; },
    async clone() {},
    async form(decision: { id: string }) { return answers.get(decision.id) ?? "pending"; },
    workers: () => new Workers({ projectID: project.projectID, repoRoot: project.root }, runtime, workspaces, store, serial, fleet, attention),
    async quota(selection: ModelSelection) { return state.quota ?? healthyQuota(selection); },
    async pipeline() { return state.run!; },
    async latestRun() { return state.run; },
    async drivePipeline() { throw new Error("no-mistakes is not initialized"); },
    async readMemory(path: string) { return state.files.get(path)!; },
    async writeArtifact(directory: string, name: string, content: string) {
      const path = `${directory}/${name}`;
      state.artifacts.set(path, content);
      return path;
    },
    async readAnnotations(path: string) { return JSON.parse(state.files.get(path)!); },
    async supervision(active: boolean) {
      if (state.unschedulable) throw new Error("automation unavailable");
      state.scheduled = active;
    },
  };
  fleet = new Fleet(parentID, { directory: "/neutral", projectID: "neutral" }, runtime, store, records, serial, platform, memory, attention, peers);
  const restart = () => {
    attention = makeAttention();
    fleet = new Fleet(parentID, { directory: "/neutral", projectID: "neutral" }, runtime, store, records, serial, platform, memory, attention, peers);
    return fleet;
  };
  const approve = async (proposal: unknown) => {
    const { id } = proposal as { id: string };
    answers.set(id, "approve");
    return (await fleet.decision(parentID, id))!;
  };
  const intake = async (input: Partial<TaskInput> = {}) => await fleet.intake(parentID, {
    slug: "work", project: "app", kind: "ship", intent: "Do the work.", authority: "Operator.", ...input,
  }) as Task;
  const settle = async (id: string, change: Partial<SessionState> = {}, commits = 1) => {
    const child = sessions.get(id)!;
    Object.assign(child, { outcome: "succeeded", turnID: `turn-${id}`, idleAt: Date.now() + 1, ...change });
    Object.assign(trees.get(child.directory)!, commits
      ? { head: createHash("sha1").update(child.turnID ?? "").digest("hex"), commitCount: commits } : {});
    await fleet.event({ sessionID: id, id: "idle" });
    return rows.get(id)!;
  };
  const start = async (input: Partial<TaskInput> = {}) => {
    const task = await intake(input);
    await fleet.dispatch(parentID, task.id);
    return task.id;
  };
  const notices = (marker: string) => [...inbox.values()].filter(({ id, text }) => id === parentID && text.includes(marker));
  const answer = async (proposal: unknown, reply: { feedback: string }) => {
    const { id } = proposal as { id: string };
    answers.set(id, reply);
    return (await fleet.decision(parentID, id))!;
  };
  return {
    get fleet() { return fleet; }, get attention() { return attention; }, native, restart, data, rows, sessions, trees, inbox, preserved, state,
    approve, answer, intake, settle, start, notices,
  };
}

test("standing yolo lands only with a passing declared command at the exact head or a successful check", async () => {
  const history = ["npm test || true: exit 0", "npm test | tail: exit 0", "git diff --check: exit 0", "grep -r test .: exit 0"];
  for (const [validation, passes] of [[undefined, true], ["npm test", false], ["npm test", true]] as const) {
    const lab = harness({ yolo: true, validation });
    lab.state.passes = passes;
    const id = await lab.start();
    await lab.settle(id, { validation: history });
    const head = (await lab.settle(id, { turnID: "after-edit" })).completion!.workspace.head;
    const result = await lab.fleet.land(parentID, id, head);
    assert.equal(result.state, validation && passes ? "applied" : "pending");
    assert.deepEqual(lab.state.validated, validation ? [`npm test@${head}`] : []);
    assert.deepEqual((result.operation as { validation?: unknown }).validation,
      validation ? { command: validation, result: passes ? "passed" : "failed" } : undefined);
    const ahoy = await lab.fleet.history(parentID);
    assert.deepEqual((ahoy.recent[0]!.operation as { validation?: unknown }).validation,
      (result.operation as { validation?: unknown }).validation);
  }
  for (const checks of [[], [{ name: "ci", result: "success" }]]) {
    const lab = harness({ yolo: true, mode: "direct-PR", forge: "github" });
    const id = await lab.start();
    const head = (await lab.settle(id)).completion!.workspace.head;
    await lab.approve(await lab.fleet.publish(parentID, id, head));
    lab.state.review = { url: "https://github.com/a/b/pull/1", head, draft: false, open: true, mergeable: true, state: "clean", checks, blockers: [] };
    assert.equal((await lab.fleet.land(parentID, id, head)).state, checks.length ? "applied" : "pending");
  }
});

test("review feedback returns to the worker, republishes, and a closed pull request is terminal until retired", async () => {
  const lab = harness({ mode: "direct-PR", forge: "github" });
  const id = await lab.start();
  const first = (await lab.settle(id)).completion!.workspace.head;
  await lab.approve(await lab.fleet.publish(parentID, id, first));
  await lab.fleet.steer(parentID, id, "ci-fix", "Fix the failed check.");
  assert.equal(lab.rows.get(id)!.status, "running");
  const second = (await lab.settle(id, { turnID: "fixed" })).completion!.workspace.head;
  assert.equal((await lab.approve(await lab.fleet.publish(parentID, id, second))).state, "applied");
  assert.equal(lab.rows.get(id)!.publication!.receipt!.head, second);
  lab.state.review = { url: "https://github.com/a/b/pull/1", head: second, draft: false, open: false, mergeable: false, state: "unknown", checks: [], blockers: ["closed"] };
  await lab.fleet.forge(parentID, id);
  await lab.fleet.forge(parentID, id);
  assert.equal(lab.rows.get(id)!.status, "closed");
  assert.equal(lab.notices("closed without merging").length, 1);
  await lab.approve(await lab.fleet.retire(parentID, id));
  assert.equal(lab.rows.get(id)!.retired, true);
});

test("retirement needs approval and a clean tree, frees capacity, and never satisfies a dependency", async () => {
  const lab = harness();
  const id = await lab.start();
  await lab.settle(id, { outcome: "failed" });
  const dependent = await lab.intake({ slug: "dependent", dependencies: [id] });
  const other = await lab.intake({ slug: "other" });
  assert.equal((await lab.fleet.dispatch(parentID, other.id) as { reason?: string }).reason, "Project capacity");
  const tree = lab.trees.get(lab.rows.get(id)!.directory!)!;
  tree.clean = false;
  await assert.rejects(lab.fleet.retire(parentID, id), /Nothing was removed/);
  tree.clean = true;
  const request = await lab.fleet.retire(parentID, id);
  assert.equal(lab.trees.size, 1, "a request alone removes nothing");
  assert.equal((await lab.approve(request)).state, "applied");
  assert.equal(lab.trees.size, 0);
  assert.deepEqual(lab.preserved, [tree.head]);
  await assert.rejects(lab.fleet.dispatch(parentID, dependent.id), /dependencies/);
  assert.equal((await lab.fleet.dispatch(parentID, other.id) as { status: string }).status, "running");
});

test("a missing session releases capacity and wakes the liaison once; silent workers are reported", async () => {
  const lab = harness();
  const id = await lab.start();
  lab.sessions.delete(id);
  await lab.fleet.supervise();
  await lab.fleet.supervise();
  assert.equal(lab.rows.get(id)!.status, "stale");
  assert.equal(lab.notices(`Firstmate worker alert: ${id}`).length, 1);
  const busy = await lab.start({ slug: "busy" });
  lab.sessions.get(busy)!.busy = true;
  await lab.fleet.supervise();
  assert.equal(lab.notices(`Firstmate worker alert: ${busy}`).length, 0);
  lab.rows.get(busy)!.admittedAt = Date.now() - 31 * 60_000;
  await lab.fleet.supervise();
  await lab.fleet.supervise();
  assert.equal(lab.notices(`Firstmate worker alert: ${busy}`).length, 1);
});

test("a scout keeps its whole report and is retired only after its wake is delivered", async () => {
  const lab = harness();
  const id = await lab.start({ kind: "scout" });
  const report = `SUMMARY first.\n${"detail ".repeat(2_000)}END`;
  lab.state.offline = true;
  await lab.settle(id, { report }, 0);
  assert.equal((lab.data.get(`tasks/${id}`) as Task).report!.text, report);
  assert.equal(lab.rows.get(id)!.completion!.wake, "pending");
  assert.equal(lab.rows.get(id)!.status, "complete");
  lab.state.offline = false;
  await lab.fleet.captainComplete(parentID, id, { none: true });
  await lab.fleet.supervise();
  assert.equal(lab.rows.get(id)!.completion!.wake, "sent");
  assert.equal(lab.rows.get(id)!.status, "cleaned");
  assert.equal(lab.notices("SUMMARY first.").length, 1);
});

test("validation custody is released only for a terminal or absent run, and replay is idempotent", async () => {
  const lab = harness({ mode: "no-mistakes", forge: "github" });
  const id = await lab.start();
  const head = (await lab.settle(id)).completion!.workspace.head;
  const applied = await lab.approve(await lab.fleet.validate(parentID, id, head));
  lab.data.set(`decisions/${applied.id}`, { ...applied, state: "applying" });
  assert.equal((await lab.fleet.decision(parentID, applied.id))!.state, "applied");
  await new Promise((resolve) => setTimeout(resolve, 20));
  await assert.rejects(lab.fleet.steer(parentID, id, "blocked", "Change it."), /owns this branch/);
  lab.state.run = { id: "run", branch: "b", head, status: "running", steps: [], passed: false };
  await assert.rejects(lab.fleet.releaseValidation(parentID, id), /still active/);
  lab.state.run.status = "failed";
  assert.equal((await lab.approve(await lab.fleet.releaseValidation(parentID, id))).state, "applied");
  assert.ok(lab.data.has(`archive/validation/${id}/${applied.id}`));
  assert.equal((await lab.fleet.steer(parentID, id, "allowed", "Change it.") as { admitted: boolean }).admitted, true);
});

test("project policy, away grants and applied registrations keep their recorded bounds", async () => {
  const lab = harness({ mode: "no-mistakes-prod-only", forge: "github", branchPrefix: "team/", capacity: 3 });
  assert.equal((await lab.intake({ surface: "internal" })).mode, "direct-PR");
  assert.equal((await lab.intake()).mode, "no-mistakes");
  const id = await lab.start({ surface: "internal", model: { providerID: "p", id: "m", variant: "high" } });
  assert.match(lab.rows.get(id)!.branch, /^team\//);
  assert.equal(lab.rows.get(id)!.model!.variant, "high");
  const head = (await lab.settle(id)).completion!.workspace.head;
  await lab.approve(await lab.fleet.publish(parentID, id, head));
  lab.state.review = { url: "https://github.com/a/b/pull/1", head, draft: false, open: true, mergeable: true, state: "clean", checks: [], blockers: [] };
  const until = Date.now() + 60_000;
  await lab.approve(await lab.fleet.changePosture(parentID, "away", until, [{ task: id, head }]));
  (lab.data.get("posture") as { until: number }).until = Date.now() - 1;
  await assert.rejects(lab.fleet.land(parentID, id, head), /away grant/);

  const registry = harness();
  const { projectID: _projectID, lineage: _lineage, ...policy } = registry.data.get("projects/app") as Project;
  registry.data.delete("projects/app");
  const added = await registry.approve(await registry.fleet.register(parentID, { ...policy, origin: "/source" }, "/source"));
  registry.data.set("projects/app", { ...policy, origin: "/source", projectID: "app-project", lineage: "lineage" });
  registry.data.set(`decisions/${added.id}`, { ...added, state: "applying" });
  assert.equal((await registry.fleet.decision(parentID, added.id))!.state, "applied");
});

test("a land form approved after retirement is stale rather than a recorded landing", async () => {
  const lab = harness();
  const id = await lab.start();
  const head = (await lab.settle(id)).completion!.workspace.head;
  const landing = await lab.fleet.land(parentID, id, head);
  await lab.approve(await lab.fleet.retire(parentID, id));
  assert.equal((await lab.approve(landing)).state, "stale");
  assert.equal(lab.state.published, undefined);
});

test("a long ship report keeps its conclusion in the completion notice", async () => {
  const lab = harness();
  const id = await lab.start();
  await lab.settle(id, { report: `${"detail ".repeat(2_000)}CONCLUSION: one blocker remains.` });
  const [notice] = lab.notices(`Firstmate worker completion: ${id}`);
  assert.match(notice!.text, /CONCLUSION: one blocker remains\./);
  assert.doesNotMatch(notice!.text, /retained in task status/);
});

async function publishedShip(lab: ReturnType<typeof harness>) {
  const id = await lab.start();
  const head = (await lab.settle(id)).completion!.workspace.head;
  await lab.approve(await lab.fleet.publish(parentID, id, head));
  lab.state.review = { url: "https://github.com/a/b/pull/1", head, draft: false, open: true, mergeable: true, state: "clean",
    checks: [{ name: "ci", result: "success" }], blockers: [] };
  return { id, head };
}

test("neither standing yolo nor an away grant lands over requested changes", async () => {
  const lab = harness({ yolo: true, mode: "direct-PR", forge: "github" });
  const { id, head } = await publishedShip(lab);
  lab.state.review!.changesRequested = true;
  const attended = await lab.fleet.land(parentID, id, head);
  assert.equal(attended.state, "pending");
  assert.equal((attended.operation as { changesRequested?: boolean }).changesRequested, true);
  await lab.approve(await lab.fleet.changePosture(parentID, "away", Date.now() + 60_000, [{ task: id, head }]));
  await assert.rejects(lab.fleet.land(parentID, id, head), /requested changes/);
  assert.equal(lab.rows.get(id)!.status, "review");
});

test("a pull request that moved off its published head alerts the liaison once", async () => {
  const lab = harness({ mode: "direct-PR", forge: "github" });
  const { id } = await publishedShip(lab);
  lab.state.moved = true;
  await lab.fleet.supervise();
  await lab.fleet.supervise();
  assert.equal(lab.notices(`Firstmate worker alert: ${id}`).length, 1);
  assert.match(lab.rows.get(id)!.error!, /moved/);
});

test("pending decisions use native attention records and clear once", async () => {
  const lab = harness();
  const proposal = await lab.fleet.changePosture(parentID, "quiet");
  assert.equal(proposal.state, "pending");
  let [record] = await lab.attention.list({ kind: "pending-decision", state: "active" });
  assert.ok(record);
  assert.equal(record.subject, proposal.id);
  assert.equal(record.nativeID, proposal.id);
  assert.equal(record.delivery, "plugin");
  assert.equal(lab.native.pushes.length, 1);
  assert.equal(lab.native.pushes[0]?.id, proposal.id, "the plugin push replaces the native form id rather than adding a second id");

  const hookObserved = await lab.attention.observeNative({
    id: proposal.id, type: "form", sessionID: parentID,
    title: "Firstmate: posture", body: "Approve the posture", attention: true,
  });
  assert.equal(hookObserved?.id, record.id);
  assert.equal(hookObserved?.nativeObservedAt !== undefined, true);
  const id = record.id;
  lab.restart();
  await lab.fleet.recover();
  [record] = await lab.attention.list({ kind: "pending-decision", state: "active" });
  assert.equal(record?.id, id);
  assert.equal(lab.native.pushes.length, 1);

  await lab.approve(proposal);
  assert.equal((await lab.attention.list({ kind: "pending-decision", state: "active" })).length, 0);
  const resolved = (await lab.attention.list({ kind: "pending-decision", state: "resolved" }))[0];
  assert.equal(resolved?.id, id);
  assert.ok(resolved?.clearedAt);
  assert.deepEqual(lab.native.clears, [[proposal.id]]);
  lab.restart();
  await lab.fleet.recover();
  assert.deepEqual(lab.native.clears, [[proposal.id]], "restart does not repeat the native clear");
});

test("worker lifecycle conditions produce durable native attention with stable ids", async () => {
  for (const condition of ["worker-stuck", "worker-unsettled", "worker-stale", "worker-failed"] as const) {
    const lab = harness();
    const id = await lab.start();
    const row = lab.rows.get(id)!;
    if (condition === "worker-stuck") {
      const child = lab.sessions.get(id)!;
      Object.assign(child, { busy: true, background: ["shell:child"], outcome: undefined, turnID: undefined, idleAt: undefined });
      row.status = "running";
      row.admittedAt = Date.now() - 31 * 60 * 1_000;
    } else if (condition === "worker-unsettled") {
      const child = lab.sessions.get(id)!;
      Object.assign(child, { outcome: undefined, turnID: undefined, idleAt: undefined });
      row.status = "running";
      row.admittedAt = Date.now() - 3 * 60 * 1_000;
    } else if (condition === "worker-stale") {
      lab.sessions.delete(id);
    } else {
      await lab.settle(id, { outcome: "failed" });
    }
    await lab.fleet.supervise();
    const [record] = await lab.attention.list({ kind: condition });
    assert.ok(record, condition);
    assert.equal(record.subject, id);
    const key = (JSON.parse(record.dedupe) as [string, string, string])[2];
    assert.equal(record.id, attentionID(condition, id, key));
    assert.equal(lab.native.pushes.filter((push) => push.id === record.id).length, 1, condition);
    const idBefore = record.id;
    await lab.fleet.supervise();
    lab.restart();
    await lab.fleet.supervise();
    assert.equal((await lab.attention.list({ kind: condition }))[0]?.id, idBefore, condition);
    assert.equal(lab.native.pushes.filter((push) => push.id === idBefore).length, 1, condition);
  }
});

test("failed checks alert native attention once and clear when checks recover", async () => {
  const lab = harness({ mode: "direct-PR", forge: "github" });
  const { id, head } = await publishedShip(lab);
  lab.state.review!.checks = [{ name: "ci", result: "failure" }];
  await lab.fleet.supervise();
  await lab.fleet.supervise();
  const [record] = await lab.attention.list({ kind: "failed-check" });
  assert.ok(record);
  assert.equal(record.subject, id);
  assert.equal(record.id, attentionID("failed-check", id, `review:${head}:failed-check`));
  assert.equal(lab.native.pushes.filter((push) => push.id === record.id).length, 1);
  lab.restart();
  await lab.fleet.supervise();
  assert.equal((await lab.attention.list({ kind: "failed-check" }))[0]?.id, record.id);
  assert.equal(lab.native.pushes.filter((push) => push.id === record.id).length, 1);

  lab.state.review!.checks = [{ name: "ci", result: "failure" }, { name: "lint", result: "failure" }];
  await lab.fleet.supervise();
  assert.equal((await lab.attention.list({ kind: "failed-check", state: "active" })).length, 1,
    "changing the failing-check set must not create a second active failed-check record");
  assert.equal((await lab.attention.list({ kind: "failed-check" }))[0]?.id, record.id);

  lab.state.review!.checks = [{ name: "ci", result: "success" }];
  await lab.fleet.supervise();
  assert.equal((await lab.attention.list({ kind: "failed-check", state: "active" })).length, 0);
  assert.equal((await lab.attention.list({ kind: "failed-check", state: "resolved" }))[0]?.id, record.id);
  assert.deepEqual(lab.native.clears.at(-1), [record.id]);
});

test("a withdrawn change request clears its pull-request attention once checks are healthy", async () => {
  const lab = harness({ mode: "direct-PR", forge: "github" });
  const { id } = await publishedShip(lab);
  lab.state.review!.changesRequested = true;
  await lab.fleet.supervise();
  await lab.fleet.supervise();
  const [record] = await lab.attention.list({ kind: "pull-request" });
  assert.ok(record);
  assert.equal(record.subject, id);
  assert.equal(lab.native.pushes.filter((push) => push.id === record.id).length, 1);

  lab.state.review!.changesRequested = false;
  await lab.fleet.supervise();
  assert.equal((await lab.attention.list({ kind: "pull-request", state: "active" })).length, 0,
    "withdrawing the change request must resolve the prior pull-request attention");
  assert.equal((await lab.attention.list({ kind: "pull-request", state: "resolved" }))[0]?.id, record.id);
  assert.deepEqual(lab.native.clears.at(-1), [record.id]);
});

test("merging a pull request resolves a dangling changes-requested attention", async () => {
  const lab = harness({ mode: "direct-PR", forge: "github" });
  const { id, head } = await publishedShip(lab);
  lab.state.review!.changesRequested = true;
  await lab.fleet.supervise();
  await lab.fleet.supervise();
  const [record] = await lab.attention.list({ kind: "pull-request" });
  assert.ok(record);
  assert.equal(lab.native.pushes.filter((push) => push.id === record.id).length, 1);

  lab.state.review!.open = false;
  lab.state.review!.mergedHead = head;
  await lab.fleet.supervise();
  assert.equal((await lab.attention.list({ kind: "pull-request", subject: id, state: "active" })).length, 1,
    "only the fresh merged notice should remain active");
  const resolved = await lab.attention.list({ kind: "pull-request", subject: id, state: "resolved" });
  assert.ok(resolved.some((entry) => entry.id === record.id),
    "merging must resolve the superseded changes-requested attention");
  assert.deepEqual(lab.native.clears.at(-1), [record.id]);
});

test("closing a pull request without merging resolves a dangling changes-requested attention", async () => {
  const lab = harness({ mode: "direct-PR", forge: "github" });
  const { id } = await publishedShip(lab);
  lab.state.review!.changesRequested = true;
  await lab.fleet.supervise();
  await lab.fleet.supervise();
  const [record] = await lab.attention.list({ kind: "pull-request" });
  assert.ok(record);
  assert.equal(lab.native.pushes.filter((push) => push.id === record.id).length, 1);

  lab.state.review!.open = false;
  await lab.fleet.supervise();
  assert.equal((await lab.attention.list({ kind: "pull-request", subject: id, state: "active" })).length, 1,
    "only the fresh closed notice should remain active");
  const resolved = await lab.attention.list({ kind: "pull-request", subject: id, state: "resolved" });
  assert.ok(resolved.some((entry) => entry.id === record.id),
    "closing must resolve the superseded changes-requested attention");
  assert.deepEqual(lab.native.clears.at(-1), [record.id]);
});

test("a published pull request stays supervised after a steer that adds no commit", async () => {
  for (const offline of [false, true]) {
    const lab = harness({ mode: "direct-PR", forge: "github" });
    const { id, head } = await publishedShip(lab);
    await lab.fleet.steer(parentID, id, "explain", "Explain the change.");
    lab.state.offline = offline;
    await lab.settle(id, { turnID: "explained" }, 0);
    lab.state.offline = false;
    await lab.fleet.supervise();
    assert.equal(lab.rows.get(id)!.completion!.wake, "sent");
    lab.state.review!.checks = [{ name: "ci", result: "failure" }];
    await lab.fleet.supervise();
    assert.equal(lab.rows.get(id)!.status, "review");
    assert.equal(lab.rows.get(id)!.completion!.workspace.head, head);
    assert.equal(lab.notices("A check failed").length, 1);
  }
});

test("feedback reaches the exact worker only after approval of its exact text, once", async () => {
  const lab = harness({ mode: "direct-PR", forge: "github" });
  const { id } = await publishedShip(lab);
  const turnID = lab.rows.get(id)!.completion!.turnID;
  lab.rows.get(id)!.completion!.report = "Implemented the change.";
  await lab.fleet.captainComplete(parentID, id, { none: true });
  const handoff = await lab.fleet.handoff(parentID, id);
  assert.equal((handoff.operation as { turnID: string }).turnID, turnID);
  assert.equal((await lab.answer(handoff, { feedback: "Rename the flag." })).state, "applied");
  await lab.fleet.ingestFeedback(parentID, id);
  await lab.fleet.ingestFeedback(parentID, id);
  const delivered = () => [...lab.inbox.values()].filter((entry) => entry.id === id && entry.text.includes("Review feedback"));
  const request = await lab.fleet.routeFeedback(parentID, id) as { state: string; operation: { message: string } };
  const duplicate = await lab.fleet.routeFeedback(parentID, id);
  assert.equal(request.state, "pending");
  assert.deepEqual(delivered(), [], "a request delivers nothing");
  assert.match(request.operation.message, /f:1:\n  > Handle the empty case\./);
  assert.match(request.operation.message, /f:2:\n  > Handle the empty case\./);
  assert.match(request.operation.message, /operator review:\n  > Rename the flag\./);
  assert.equal((await lab.approve(request)).state, "applied");
  assert.equal((await lab.approve(duplicate)).state, "stale");
  assert.deepEqual(await lab.fleet.routeFeedback(parentID, id), { task: id, routed: 0 });
  assert.deepEqual(delivered().map(({ text }) => text), [request.operation.message]);
});

test("a sweep pages unswept context, files notes, and an approved import keeps existing memory", async () => {
  const lab = harness();
  const queued = await lab.intake();
  lab.state.messages = Array.from({ length: 101 }, (_, index) => ({ id: `m${index}`, role: "user" as const, text: `note ${index}` }));
  const first = await lab.fleet.sweep(parentID);
  assert.equal(first.through, "m99");
  assert.equal(first.remaining, 1);
  assert.deepEqual(first.openRecords.map(({ id }) => id), [queued.id]);
  const receipt = await lab.fleet.completeSweep(parentID, "m99", [{ key: "style", text: "Prefer short reports." }]);
  assert.equal(receipt.unswept, 1);
  assert.deepEqual((await lab.fleet.sweep(parentID)).messages.map(({ id }) => id), ["m100"]);
  lab.state.files.set("/home/learnings.md", "# Learnings\n\n- Never force push. <!--P-->\n  It loses work.\nLoose prose.\n");
  const request = await lab.fleet.importMemory(parentID, "/home/learnings.md");
  assert.equal((request.operation as { skipped: number }).skipped, 1);
  assert.equal((await lab.fleet.operatorMemory()).length, 1, "a request imports nothing");
  await lab.approve(request);
  await lab.approve(await lab.fleet.importMemory(parentID, "/home/learnings.md"));
  assert.deepEqual((await lab.fleet.operatorMemory()).map(({ text }) => text).sort(),
    ["Never force push. <!--P-->\nIt loses work.", "Prefer short reports."]);
});

test("a maintenance drain needs settled work, blocks mutation, and reports changed custody on resume", async () => {
  const lab = harness({ capacity: 3 });
  const id = await lab.start();
  await assert.rejects(lab.fleet.drain(parentID), /running worker/);
  await lab.settle(id);
  const queued = await lab.intake({ slug: "later" });
  lab.state.unschedulable = true;
  assert.equal((await lab.approve(await lab.fleet.drain(parentID))).state, "stale");
  assert.equal(lab.data.has("maintenance"), false);
  lab.state.unschedulable = false;
  assert.equal((await lab.approve(await lab.fleet.drain(parentID))).state, "applied");
  assert.equal(lab.state.scheduled, false);
  const before = [...lab.data.keys()];
  for (const mutation of [
    () => lab.intake({ slug: "refused" }),
    () => lab.fleet.hold(parentID, queued.id, "wait"),
    () => lab.fleet.memory(parentID, undefined, { key: "note", text: "text" }),
    () => lab.fleet.feedback(parentID, id, { source: "a", text: "b" }),
    () => lab.fleet.ingestFeedback(parentID, id),
    () => lab.fleet.completeSweep(parentID, "m0"),
    () => lab.fleet.pipeline(parentID, id, "run"),
    () => lab.fleet.land(parentID, id, "head"),
    () => lab.fleet.interrupt(parentID, id),
  ]) await assert.rejects(mutation(), /drained/);
  assert.deepEqual([...lab.data.keys()], before);
  await assert.rejects(lab.fleet.dispatch(parentID, queued.id), /drained/);
  await assert.rejects(lab.fleet.steer(parentID, id, "k", "Continue."), /drained/);
  await assert.rejects(lab.fleet.retire(parentID, id), /drained/);
  lab.trees.get(lab.rows.get(id)!.directory!)!.head = "changed-outside";
  const resume = await lab.fleet.resume(parentID);
  assert.match((resume.operation as unknown as { mismatches: string[] }).mismatches.join(), /head changed/);
  assert.equal((await lab.approve(resume)).state, "applied");
  assert.equal(lab.state.scheduled, true);
  assert.equal((await lab.fleet.dispatch(parentID, queued.id) as { status: string }).status, "running");
});

test("approved feedback whose admission failed or was interrupted reaches the worker once", async () => {
  const lab = harness();
  const id = await lab.start();
  await lab.settle(id);
  await lab.fleet.feedback(parentID, id, { source: "operator", text: "Rename the flag." });
  const request = await lab.fleet.routeFeedback(parentID, id) as { id: string };
  const delivered = () => [...lab.inbox.values()].filter((entry) => entry.id === id && entry.text.includes("Rename the flag."));
  lab.state.rejected = 1;
  const applied = await lab.approve(request);
  assert.equal(applied.state, "applied");
  assert.equal(delivered().length, 0);
  assert.deepEqual(await lab.fleet.routeFeedback(parentID, id), { task: id, routed: 0 });
  await lab.fleet.recover();
  assert.equal(delivered().length, 1);

  await lab.settle(id, { turnID: "addressed" });
  const [key, entry] = [...lab.data].find(([key]) => key.startsWith(`feedback/${id}/`))!;
  const { routedAt: _routedAt, routedBy: _routedBy, ...unmarked } = entry as Record<string, unknown>;
  lab.data.set(key, unmarked);
  lab.data.set(`decisions/${applied.id}`, { ...applied, state: "applying" });
  assert.equal((await lab.fleet.decision(parentID, applied.id))!.state, "applied");
  assert.equal(delivered().length, 1);
  assert.deepEqual(await lab.fleet.routeFeedback(parentID, id), { task: id, routed: 0 });
});

test("missing-session recovery delivers approved but undelivered feedback exactly once", async () => {
  const lab = harness();
  const id = await lab.start();
  await lab.settle(id);
  await lab.fleet.feedback(parentID, id, { source: "operator", text: "Rename the flag." });
  const request = await lab.fleet.routeFeedback(parentID, id) as { id: string; operation: { message: string } };
  lab.state.rejected = 1;
  const applied = await lab.approve(request);
  lab.sessions.delete(id);
  await lab.fleet.supervise();
  assert.equal(lab.rows.get(id)!.status, "stale");
  const delivered = () => [...lab.inbox.values()].filter((entry) => entry.id === id && entry.text.includes(request.operation.message));
  assert.equal(delivered().length, 0);
  assert.equal((await lab.approve(await lab.fleet.recoverMissing(parentID, id))).state, "applied");
  assert.equal(delivered().length, 1);
  assert.match(delivered()[0]!.text, /former session is missing/);

  lab.data.set(`decisions/${applied.id}`, { ...applied, state: "applying" });
  assert.equal((await lab.fleet.decision(parentID, applied.id))!.state, "applied");
  await lab.fleet.recover();
  assert.equal(delivered().length, 1);
  assert.deepEqual(await lab.fleet.routeFeedback(parentID, id), { task: id, routed: 0 });
});

test("a sweep reads completed compaction summaries whole", async () => {
  const summary = `The operator prefers short reports. ${"detail ".repeat(500)}END`;
  const runtime = new OpenCode2Runtime({ session: { async context() {
    return [
      { type: "compaction", id: "c0", status: "failed" },
      { type: "compaction", id: "c1", status: "completed", summary },
      { type: "user", id: "u1", text: "Continue." },
    ];
  } } } as never, {} as never);
  const lab = harness();
  lab.state.messages = await runtime.transcript(parentID);
  assert.deepEqual((await lab.fleet.sweep(parentID)).messages, [
    { id: "c1", role: "compaction", text: summary },
    { id: "u1", role: "user", text: "Continue." },
  ]);
});

test("an oversized operator note does not hide the notes after it", async () => {
  const lab = harness();
  await lab.fleet.memory(parentID, undefined, { key: "a-large", text: "x".repeat(20_000) });
  await lab.fleet.memory(parentID, undefined, { key: "b-small", text: "Prefer short reports." });
  const context = (await lab.fleet.memoryContext())!;
  assert.match(context, /b-small: Prefer short reports\./);
  assert.match(context, /\[1 notes omitted/);
});

test("a sweep marks a provider compaction as unreadable rather than swept", async () => {
  const runtime = new OpenCode2Runtime({ session: { async context() {
    return [{ type: "compaction", id: "c1", status: "completed", summary: "", native: { messages: [] } }];
  } } } as never, {} as never);
  const lab = harness();
  lab.state.messages = await runtime.transcript(parentID);
  assert.match((await lab.fleet.sweep(parentID)).messages[0]!.text, /cannot be read/);
  assert.deepEqual((await lab.fleet.completeSweep(parentID, "c1")).unreadable, ["c1"]);
});

const day = (offset: number) => new Date(Date.now() + offset * 24 * 60 * 60 * 1_000).toISOString().slice(0, 10);

function projectNote(key: string, text: string) {
  return { key, text, updatedAt: Date.now() };
}

test("stow applies tier defaults, pass decay, and an evidence-bound cold archive", async () => {
  const lab = harness();
  lab.state.messages = [{ id: "m0", role: "user", text: "Curate memory." }];
  await lab.fleet.memory(parentID, undefined, { key: "style", text: "Prefer short reports." });
  await lab.fleet.memory(parentID, "app", { key: "deploy", text: "Use the release checklist." });
  await lab.fleet.memory(parentID, "app", { key: "temporary", text: "Wait for the fixture fix.", tier: "perishable" });
  const operator = await lab.fleet.memory(parentID, undefined) as { key: string; text: string; tier: string }[];
  assert.equal(operator.find(({ key }) => key === "style")!.tier, "pinned");
  assert.doesNotMatch(operator.find(({ key }) => key === "style")!.text, /<!--/);
  const project = await lab.fleet.memory(parentID, "app") as { key: string; text: string; tier: string }[];
  assert.match(project.find(({ key }) => key === "deploy")!.text, new RegExp(`<!--a:${day(0)}-->`));
  assert.match(project.find(({ key }) => key === "temporary")!.text, new RegExp(`<!--p:${day(0)}-->`));

  lab.data.set("memory/project/app/stale", projectNote("stale", `Old release fact. <!--a:${day(-40)}-->`));
  lab.data.set("memory/project/app/short", projectNote("short", `Temporary fact. <!--p:${day(-8)}-->`));
  lab.data.set("memory/project/app/legacy", projectNote("legacy", "Unmarked project knowledge."));
  lab.data.set("memory/project/app/keep", projectNote("keep", `Durable fact. <!--P-->`));
  const first = await lab.fleet.completeSweep(parentID, "m0");
  assert.deepEqual(first.archived.map(({ key, reason }: { key: string; reason: string }) => [key, reason]).sort(), [
    ["short", "unreinforced 8d"],
    ["stale", "unreinforced 40d"],
  ]);
  assert.ok(!lab.data.has("memory/project/app/stale"));
  assert.ok(!lab.data.has("memory/project/app/short"));
  assert.match((lab.data.get("memory/project/app/legacy") as { text: string }).text, /<!--g-->/);
  const second = await lab.fleet.completeSweep(parentID, "m0");
  assert.deepEqual(second.archived.map(({ key, reason }: { key: string; reason: string }) => [key, reason]),
    [["legacy", "legacy-unvalidated"]]);
  const archive = await lab.fleet.memory(parentID, "app", undefined, true) as unknown as { key: string; reason: string }[];
  assert.deepEqual(new Set(archive.map(({ key }) => key)), new Set(["stale", "short", "legacy"]));
  assert.ok((await lab.fleet.stowBudget(parentID)).estimatedTokens > 0);
});

test("reinforcement requires named evidence and resets the tier clock", async () => {
  const lab = harness();
  lab.state.messages = [{ id: "m0", role: "user", text: "Curate memory." }];
  lab.data.set("memory/project/app/old", projectNote("old", `Still true. <!--a:${day(-45)}-->`));
  await assert.rejects(lab.fleet.completeSweep(parentID, "m0", [], [], [{ project: "app", key: "old", evidence: " " }]));
  const receipt = await lab.fleet.completeSweep(parentID, "m0", [], [], [
    { project: "app", key: "old", evidence: "Exercised in this session's fixture." },
  ]);
  assert.deepEqual(receipt.archived, []);
  assert.match((lab.data.get("memory/project/app/old") as { text: string }).text, new RegExp(`<!--a:${day(0)}-->`));
  assert.equal(receipt.actions.find(({ key }: { key: string }) => key === "old")?.action, "rewritten");
});

test("pass-horizon decay and oldest-first budget archival are deterministic", async () => {
  const lab = harness({}, { passHorizon: true, budget: 1_000 });
  lab.state.messages = [{ id: "m0", role: "user", text: "Curate memory." }];
  lab.data.set("memory/project/app/pass", projectNote("pass", `Repeated fact. <!--a:${day(-1)}/9-->`));
  const receipt = await lab.fleet.completeSweep(parentID, "m0");
  assert.deepEqual(receipt.archived.map(({ key, reason }: { key: string; reason: string }) => [key, reason]),
    [["pass", "unreinforced 10p"]]);

  const old = projectNote("old", `Old current fact. <!--a:${day(-5)}-->`);
  const newer = projectNote("newer", `New current fact. <!--a:${day(0)}-->`);
  const pinned = projectNote("pinned", "Pinned current fact. <!--P-->");
  const budget = noteCost(newer) + noteCost(pinned);
  const small = harness({}, { budget });
  small.state.messages = [{ id: "m0", role: "user", text: "Curate memory." }];
  small.data.set("memory/project/app/old", old);
  small.data.set("memory/project/app/newer", newer);
  small.data.set("memory/project/app/pinned", pinned);
  const trimmed = await small.fleet.completeSweep(parentID, "m0");
  assert.deepEqual(trimmed.archived.map(({ key, reason }: { key: string; reason: string }) => [key, reason]),
    [["old", "budget oldest-first"]]);
  assert.equal(trimmed.budget.overBudget, false);

  const floor = harness({}, { budget: noteCost(pinned) - 1 });
  floor.state.messages = [{ id: "m0", role: "user", text: "Curate memory." }];
  floor.data.set("memory/project/app/pinned", pinned);
  const constrained = await floor.fleet.completeSweep(parentID, "m0");
  assert.equal(constrained.budget.overBudget, true);
  assert.deepEqual(constrained.budget.floor, [{ scope: "app", key: "pinned", tier: "pinned", reason: "pinned" }]);
});

test("project memory cascades into its own worker prompt without another project's notes", async () => {
  const lab = harness();
  lab.data.set("memory/operator/style", { key: "style", text: "Prefer short reports.", updatedAt: Date.now() });
  lab.data.set("memory/project/app/release", projectNote("release", `Use the release checklist. <!--a:${day(0)}-->`));
  lab.data.set("memory/project/other/secret", projectNote("secret", `OTHER_PROJECT_MEMORY <!--a:${day(0)}-->`));
  const id = await lab.start();
  const prompt = [...lab.inbox.values()].find((entry) => entry.id === id)!.text;
  assert.match(prompt, /Firstmate project memory for app/);
  assert.match(prompt, /Use the release checklist/);
  assert.match(prompt, /Prefer short reports/);
  assert.doesNotMatch(prompt, /OTHER_PROJECT_MEMORY/);
});

test("an annotatable review artifact exports feedback that routes to the exact worker", async () => {
  const lab = harness();
  const id = await lab.start();
  await lab.settle(id, { report: "SUMMARY first line.\nSecond line." });
  await lab.fleet.captainComplete(parentID, id, { none: true });
  const request = await lab.fleet.reviewArtifact(parentID, id, "/artifacts");
  const artifact = (request.operation as { artifact: string }).artifact;
  assert.equal((await lab.approve(request)).state, "applied");
  const path = `/artifacts/firstmate-review-${id}-${artifact}.html`;
  const html = lab.state.artifacts.get(path)!;
  assert.match(html, /Firstmate review artifact/);
  assert.match(html, /fleet_feedback_import/);
  assert.match(html, /SUMMARY first line/);
  lab.state.files.set("/annotations.json", JSON.stringify({
    taskID: id, artifact,
    annotations: [{ line: 1, quote: "SUMMARY first line.", comment: "Clarify the release note." }],
  }));
  const imported = await lab.fleet.importAnnotations(parentID, id, "/annotations.json");
  assert.equal(imported.imported, 1);
  const feedback = imported.feedback as { source: string; text: string }[];
  assert.deepEqual(feedback.map(({ source, text }) => [source, text]), [
    [`Review artifact ${artifact} line 1`, "> SUMMARY first line.\nClarify the release note."],
  ]);
  const route = await lab.fleet.routeFeedback(parentID, id);
  await lab.approve(route);
  const delivered = [...lab.inbox.values()].filter((entry) => entry.id === id && entry.text.includes("Clarify the release note."));
  assert.equal(delivered.length, 1);
  lab.state.files.set("/wrong.json", JSON.stringify({ taskID: "ses_other", artifact, annotations: [] }));
  await assert.rejects(lab.fleet.importAnnotations(parentID, id, "/wrong.json"), /does not belong/);
});

test("a merge-queue hand-off binds the exact PR and head, imports evidence, and grants no landing authority", async () => {
  const lab = harness({
    mode: "direct-PR", forge: "github", origin: "https://github.com/a/b.git", mergeMethod: "squash",
  });
  const id = await lab.start();
  const head = (await lab.settle(id)).completion!.workspace.head;
  await lab.approve(await lab.fleet.publish(parentID, id, head));
  const url = "https://github.com/a/b/pull/1";
  lab.state.review = {
    url, head, draft: false, open: true, mergeable: true, state: "clean",
    checks: [{ name: "ci", result: "success", producer: 42 }],
    requiredChecks: [{ name: "ci", producer: 42 }],
    blockers: [MERGE_QUEUE_BLOCKER],
  };
  const decisions = () => [...lab.data.keys()].filter((key) => key.startsWith("decisions/")).length;
  const before = decisions();
  const emitted = await lab.fleet.mergeHandoff(parentID, id, { kind: "merge-queue", head, prURL: url });
  assert.equal(emitted.handoff.taskID, id);
  assert.deepEqual(emitted.handoff.base, { branch: "main", sha: "a".repeat(40) });
  assert.deepEqual(emitted.handoff.head, { repository: "a/b", branch: lab.rows.get(id)!.branch, sha: head });
  assert.equal(emitted.handoff.mergeMethod, "squash");
  assert.equal(emitted.handoff.authority.task, "Operator.");
  assert.equal(emitted.handoff.requiredCheck, undefined);
  assert.equal(decisions(), before, "emitting a hand-off creates no decision or authority");
  assert.deepEqual(await lab.fleet.mergeHandoff(parentID, id, { kind: "merge-queue", head, prURL: url }),
    { ...emitted, replay: true }, "re-emitting the same hand-off is deterministic");

  const evidence = createMergeHandoffEvidence(emitted.handoff, {
    outcome: "queued", at: Date.now(), detail: "Attended fixture queue submission.",
  }, { id: "queue-op-1", queueEntryID: "entry-1" });
  const imported = await lab.fleet.importMergeEvidence(parentID, id, evidence);
  assert.equal(imported.authority, "none");
  assert.equal(imported.evidence.evidence.handoffID, emitted.handoff.id);
  assert.equal(imported.evidence.evidence.operation?.queueEntryID, "entry-1");
  assert.equal(decisions(), before, "imported evidence creates no decision or standing authority");
  assert.equal((await lab.fleet.importMergeEvidence(parentID, id, evidence)).replay, true);
  await assert.rejects(lab.fleet.land(parentID, id, head), /Merge queue/, "imported success does not land the head");

  const status = await taskDetail(lab.fleet, id);
  assert.equal(status.status, "review");
  assert.equal(status.landedHead, undefined);
  assert.equal(status.mergeHandoffs.length, 1);
  assert.equal(status.mergeEvidence.length, 1);

  const restarted = lab.restart();
  const persisted = await restarted.mergeHandoffs(parentID, id);
  assert.equal(persisted.handoffs[0]!.id, emitted.handoff.id);
  assert.equal(persisted.evidence[0]!.evidence.handoffHash, evidence.handoffHash);
  assert.equal((await taskDetail(restarted, id)).mergeEvidence.length, 1);
  const completed = createMergeHandoffEvidence(emitted.handoff, {
    outcome: "merged", at: Date.now() + 1, mergeCommitSha: "c".repeat(40),
    detail: "The queue entry completed after the OC2 operation.",
  }, { id: "queue-op-1", queueEntryID: "entry-1" });
  await restarted.importMergeEvidence(parentID, id, completed);
  const settled = await restarted.mergeHandoffs(parentID, id);
  assert.deepEqual(settled.evidence.map(({ evidence }) => evidence.result.outcome).sort(), ["merged", "queued"]);
  await assert.rejects(restarted.land(parentID, id, head), /Merge queue/, "restart does not turn evidence into authority");
  await assert.rejects(restarted.importMergeEvidence(parentID, id, {
    ...evidence, head: { ...evidence.head, sha: "f".repeat(40) },
  }), /handoff|head/);
});

test("an attended-waiver hand-off refuses to waive a red or missing required check", async () => {
  for (const state of ["red", "missing"] as const) {
    const lab = harness({
      mode: "direct-PR", forge: "github", origin: "https://github.com/a/b.git", mergeMethod: "squash",
    });
    const id = await lab.start();
    const head = (await lab.settle(id)).completion!.workspace.head;
    await lab.approve(await lab.fleet.publish(parentID, id, head));
    const url = "https://github.com/a/b/pull/1";
    lab.state.review = {
      url, head, draft: false, open: true, mergeable: true, state: "blocked",
      checks: state === "red" ? [{ name: "ci", result: "failure", producer: 42 }] : [],
      requiredChecks: [{ name: "ci", producer: 42 }],
      blockers: [
        "GitHub state: open, ready, blocked.",
        state === "red" ? "ci: failure" : "Required check missing at this head: ci",
      ],
    };
    const request = {
      kind: "attended-waiver" as const, head, prURL: url, requiredCheck: "ci",
      captainInstruction: `Waive ci only for ${url} at ${head}.`,
      scope: `one attended waiver of ci on ${url} at ${head}`,
    };
    await assert.rejects(lab.fleet.mergeHandoff(parentID, id, {
      ...request, captainInstruction: undefined,
    }), /captain instruction/);
    await assert.rejects(lab.fleet.mergeHandoff(parentID, id, {
      ...request, requiredCheck: "unrelated",
    }), /required by the base branch|cannot be waived/);
    const decisions = () => [...lab.data.keys()].filter((key) => key.startsWith("decisions/")).length;
    const before = decisions();
    const emitted = await lab.fleet.mergeHandoff(parentID, id, request);
    assert.equal(emitted.handoff.requiredCheck, "ci");
    assert.equal(emitted.handoff.authority.captainInstruction, request.captainInstruction);
    assert.equal(emitted.handoff.authority.scope, request.scope);
    assert.equal(decisions(), before, "the hand-off is not a waiver decision");

    const evidence = createMergeHandoffEvidence(emitted.handoff, {
      outcome: "waived", at: Date.now(), detail: "Attended fixture waiver of the named check.",
    }, { id: `waiver-${state}` });
    await lab.fleet.importMergeEvidence(parentID, id, evidence);
    assert.equal(decisions(), before, "imported waiver evidence creates no standing authority");
    await assert.rejects(lab.fleet.land(parentID, id, head),
      state === "red" ? /ci: failure/ : /Required check missing at this head: ci/,
      "OC2 still refuses the red or missing required check after importing T09 evidence");
    const status = await taskDetail(lab.fleet, id);
    assert.equal(status.status, "review");
    assert.equal(status.landedHead, undefined);
    assert.equal(status.mergeEvidence[0]?.evidence.result.outcome, "waived");
    lab.state.review = {
      url, head, draft: false, open: true, mergeable: true, state: "clean",
      checks: [{ name: "ci", result: "success", producer: 42 }],
      requiredChecks: [{ name: "ci", producer: 42 }], blockers: [],
    };
    await assert.rejects(lab.fleet.mergeHandoff(parentID, id, request), /green/);
  }
});

test("a merge-queue hand-off refuses a queue-rule read with other blockers or a mismatched head", async () => {
  const lab = harness({
    mode: "direct-PR", forge: "github", origin: "https://github.com/a/b.git", mergeMethod: "squash",
  });
  const id = await lab.start();
  const head = (await lab.settle(id)).completion!.workspace.head;
  await lab.approve(await lab.fleet.publish(parentID, id, head));
  const url = "https://github.com/a/b/pull/1";
  lab.state.review = {
    url, head, draft: false, open: true, mergeable: true, state: "clean",
    checks: [{ name: "ci", result: "failure" }],
    requiredChecks: [{ name: "ci" }],
    blockers: [MERGE_QUEUE_BLOCKER, "ci: failure"],
  };
  await assert.rejects(lab.fleet.mergeHandoff(parentID, id, { kind: "merge-queue", head, prURL: url }),
    /non-queue review blockers/);
  await assert.rejects(lab.fleet.mergeHandoff(parentID, id, {
    kind: "merge-queue", head: "f".repeat(40), prURL: url,
  }), /exact published pull request and reviewed head/);
  await assert.rejects(lab.fleet.mergeHandoff(parentID, id, {
    kind: "merge-queue", head, prURL: "https://github.com/a/b/pull/999",
  }), /exact published pull request and reviewed head/);
  lab.state.review = {
    url, head, draft: false, open: true, mergeable: true, state: "clean",
    checks: [{ name: "ci", result: "success" }], requiredChecks: [{ name: "ci" }], blockers: [MERGE_QUEUE_BLOCKER],
  };
  await assert.rejects(lab.fleet.mergeHandoff(parentID, id, {
    kind: "merge-queue", head, prURL: url, captainInstruction: "words", scope: "scope",
  }), /task authority only/);
  lab.state.review = { ...lab.state.review, blockers: [] };
  await assert.rejects(lab.fleet.mergeHandoff(parentID, id, { kind: "merge-queue", head, prURL: url }),
    /does not report a merge_queue rule/);
});

test("a captain hold is durable, blocks dispatch, and appears in status and Bearings", async () => {
  const lab = harness();
  const origin = await lab.intake({ slug: "origin" });
  const task = await lab.intake({ slug: "captain-gate" });
  const held = await lab.fleet.captainHold(parentID, task.id, {
    reason: "Should the gate start open? A: closed. B: open.", origin: origin.id,
  }) as { active: boolean; heldAt: number; lifecycle: number; reason: string };
  assert.equal(held.active, true);
  assert.ok(held.heldAt > 0);
  assert.equal(held.lifecycle, 1);
  const reheld = await lab.fleet.captainHold(parentID, task.id, {
    reason: "Should the gate start open? A: closed. B: open. C: deferred.", origin: origin.id,
  }) as { heldAt: number; lifecycle: number; reason: string };
  assert.equal(reheld.heldAt, held.heldAt, "an idempotent active hold preserves its timestamp");
  assert.equal(reheld.lifecycle, 1);
  assert.match(reheld.reason, /C: deferred/);
  await assert.rejects(lab.fleet.dispatch(parentID, task.id), /captain-held/);
  const status = await lab.fleet.status(parentID) as any;
  const call = status.captain.calls.find(({ id }: { id: string }) => id === task.id);
  assert.ok(call, "the held task appears in the captain-call inventory");
  assert.equal(call.actionable, true);
  assert.equal(call.bucket, "live");
  assert.equal(call.origin, origin.id);
  assert.equal(status.tasks.find(({ id }: { id: string }) => id === task.id).status, "captain-held");
  const detail = await lab.fleet.status(parentID, task.id) as any;
  assert.equal(detail.captain.reason, reheld.reason);
  assert.equal(detail.captain.resolutions.length, 0);
  const ahoy = await lab.fleet.history(parentID) as any;
  assert.ok(ahoy.captain.calls.some(({ id }: { id: string }) => id === task.id), "Ahoy carries the Bearings captain surface");
});

test("an exact captain answer closes the call, replays idempotently, and release resumes the work", async () => {
  const lab = harness();
  const origin = await lab.intake({ slug: "origin" });
  const question = await lab.intake({ slug: "question" });
  await lab.fleet.captainHold(parentID, question.id, { reason: "Pick one.", origin: origin.id });
  const words = "A: Off until checks pass.";
  const answered = await lab.fleet.captainAnswer(parentID, question.id, words, { source: "captain chat" }) as any;
  assert.equal(answered.active, false);
  assert.equal(answered.resolutions.length, 1);
  assert.equal(answered.resolutions[0].mode, "answered");
  assert.equal(answered.resolutions[0].text, words);
  assert.equal(answered.resolutions[0].source, "captain chat");
  const replay = await lab.fleet.captainAnswer(parentID, question.id, words, { source: "captain chat" }) as any;
  assert.equal(replay.resolutions.length, 1, "an exact replay is idempotent");
  await assert.rejects(lab.fleet.captainAnswer(parentID, question.id, "B: on now."), /already resolved/);
  await assert.rejects(lab.fleet.captainAnswer(parentID, question.id, "reconcile"), /reserved/);
  await assert.rejects(lab.fleet.captainAnswer(parentID, question.id, "   "), /cannot be empty/);
  const status = await lab.fleet.status(parentID) as any;
  assert.equal(status.captain.calls.length, 0);
  assert.equal(status.captain.outcomes[0].mode, "answered");
  assert.equal(status.captain.outcomes[0].answer, words);
  assert.equal((await lab.fleet.status(parentID, question.id) as any).status, "done");
  await assert.rejects(lab.fleet.dispatch(parentID, question.id), /closed by its captain-call/);

  const work = await lab.intake({ slug: "work" });
  await lab.fleet.captainHold(parentID, work.id, { reason: "Approve the merge?", origin: origin.id });
  const released = await lab.fleet.captainRelease(parentID, work.id, "Yes, merge after review.", "captain chat") as any;
  assert.equal(released.active, false);
  assert.equal(released.resolutions[0].mode, "released");
  assert.equal(released.resolutions[0].text, "Yes, merge after review.");
  assert.notEqual((await lab.fleet.status(parentID, work.id) as any).status, "done", "release is not completion");
  const dispatched = await lab.fleet.dispatch(parentID, work.id) as { status: string };
  assert.equal(dispatched.status, "running", "release frees the work item to proceed");

  const gated = await lab.intake({ slug: "gated" });
  await lab.fleet.captainHold(parentID, gated.id, { reason: "Release while away?", origin: origin.id });
  await lab.approve(await lab.fleet.changePosture(parentID, "away"));
  await assert.rejects(lab.fleet.captainRelease(parentID, gated.id, "Go ahead."), /Away posture/);
  const stillHeld = await lab.fleet.status(parentID, gated.id) as any;
  assert.equal(stillHeld.captain.active, true, "away cannot free a captain-held work item");
});

test("reconcile requires a captain request and keeps evidence distinct from captain words", async () => {
  const lab = harness();
  const origin = await lab.intake({ slug: "origin" });
  const task = await lab.intake({ slug: "moot" });
  await lab.fleet.captainHold(parentID, task.id, { reason: "Should we ship the old flow?", origin: origin.id });
  await assert.rejects(lab.fleet.captainReconcile(parentID, task.id, "close", "The flow was removed."), /pending request/);
  const first = await lab.fleet.captainReconcileRequest(parentID, task.id, { source: "board", note: "Reconcile" });
  const replay = await lab.fleet.captainReconcileRequest(parentID, task.id, { source: "board" });
  assert.equal(replay.at, first.at, "a repeated request keeps one original timestamp");
  assert.equal((await lab.fleet.captainReconcileList(parentID)).length, 1);
  const noted = await lab.fleet.captainReconcile(parentID, task.id, "note", "The premise still needs review.", "board") as any;
  assert.equal(noted.held, true);
  assert.equal(noted.captain.active, true);
  assert.equal(noted.captain.notes.length, 1);
  assert.equal(noted.captain.resolutions.length, 0, "a note is not a resolution");
  assert.equal(noted.captain.reconcile, undefined, "the note retires the request");
  await lab.fleet.captainReconcileRequest(parentID, task.id, { source: "board" });
  const closed = await lab.fleet.captainReconcile(parentID, task.id, "close", "The old flow was deleted in commit abc.", "board") as any;
  assert.equal(closed.held, false);
  assert.equal(closed.resolution.mode, "reconciled");
  assert.equal(closed.resolution.evidence, "The old flow was deleted in commit abc.");
  assert.equal(closed.resolution.text, undefined, "evidence is never stored as the captain's words");
  const status = await lab.fleet.status(parentID) as any;
  assert.equal(status.captain.calls.length, 0);
  assert.equal(status.captain.outcomes[0].mode, "reconciled");
  assert.equal(status.captain.outcomes[0].answer, undefined);
  assert.equal(status.captain.outcomes[0].evidence, "The old flow was deleted in commit abc.");

  const answered = await lab.intake({ slug: "answered" });
  await lab.fleet.captainHold(parentID, answered.id, { reason: "Still a question?", origin: origin.id });
  await lab.fleet.captainReconcileRequest(parentID, answered.id, { source: "board" });
  await lab.fleet.captainAnswer(parentID, answered.id, "No, keep the current flow.");
  assert.equal((await lab.fleet.status(parentID, answered.id) as any).captain.reconcile, undefined,
    "a normal answer retires the pending request");
});

test("completion attestation requires a complete inventory and rejects an unattested report", async () => {
  const lab = harness();
  const origin = await lab.intake({ slug: "origin" });
  const first = await lab.intake({ slug: "first" });
  const second = await lab.intake({ slug: "second" });
  await lab.fleet.captainHold(parentID, first.id, { reason: "First call?", origin: origin.id });
  await assert.rejects(lab.fleet.captainComplete(parentID, origin.id, { none: true }), /held task\(s\) remain/);
  await assert.rejects(lab.fleet.captainComplete(parentID, origin.id, {}), /explicit empty inventory/);
  await assert.rejects(
    lab.fleet.captainComplete(parentID, origin.id, { none: true, taskIDs: [first.id] }), /not both/);
  await assert.rejects(
    lab.fleet.captainComplete(parentID, origin.id, { taskIDs: [origin.id] }), /cannot be its own/);
  const unheld = await lab.intake({ slug: "unheld" });
  await assert.rejects(
    lab.fleet.captainComplete(parentID, origin.id, { taskIDs: [unheld.id] }), /no captain-call record/);
  await lab.fleet.captainHold(parentID, second.id, { reason: "Second call?", origin: origin.id });
  await assert.rejects(
    lab.fleet.captainComplete(parentID, origin.id, { taskIDs: [first.id] }), /inventory is incomplete/);
  const attested = await lab.fleet.captainComplete(parentID, origin.id, { taskIDs: [first.id, second.id] });
  assert.equal(attested.empty, false);
  assert.deepEqual(attested.entries.map(({ id }) => id).sort(), [first.id, second.id].sort());
  assert.equal((await lab.fleet.captainVerify(parentID, origin.id)).ok, true);
  const status = await lab.fleet.status(parentID) as any;
  const transferred = status.captain.calls.find(({ id }: { id: string }) => id === first.id);
  assert.equal(transferred.closedBy, "captain-held", "a non-empty attestation transfers the keyed status decision");
  const detail = await lab.fleet.status(parentID, origin.id) as any;
  assert.deepEqual(detail.captainAttestation.entries.sort(), [first.id, second.id].sort());

  await lab.fleet.captainHold(parentID, first.id, { reason: "First call, revised?", origin: origin.id });
  const stale = await lab.fleet.captainVerify(parentID, origin.id);
  assert.equal(stale.ok, false);
  assert.deepEqual(stale.stale, [first.id], "a changed question invalidates the earlier attestation");
  await lab.fleet.captainComplete(parentID, origin.id, { taskIDs: [first.id] });
  assert.equal((await lab.fleet.captainVerify(parentID, origin.id)).ok, true);

  const third = await lab.intake({ slug: "third" });
  await lab.fleet.captainHold(parentID, third.id, { reason: "Third call?", origin: origin.id });
  const missing = await lab.fleet.captainVerify(parentID, origin.id);
  assert.equal(missing.ok, false);
  assert.deepEqual(missing.missing, [third.id]);
  await assert.rejects(lab.fleet.captainComplete(parentID, origin.id, { none: true }), /held task\(s\) remain/);
  await lab.fleet.captainComplete(parentID, origin.id, { taskIDs: [third.id] });
  assert.equal((await lab.fleet.captainVerify(parentID, origin.id)).ok, true);

  await lab.fleet.captainAnswer(parentID, first.id, "Yes.");
  await lab.fleet.captainAnswer(parentID, second.id, "No.");
  await lab.fleet.captainAnswer(parentID, third.id, "Later, but not now.");
  assert.equal((await lab.fleet.captainVerify(parentID, origin.id)).ok, true, "answered calls remain durable");
  await lab.fleet.captainComplete(parentID, origin.id, { none: true });
  const verifiedEmpty = await lab.fleet.captainVerify(parentID, origin.id);
  assert.equal(verifiedEmpty.ok, true);
  assert.equal(verifiedEmpty.empty, true);
});

test("divergence reports a status-side close without resolving the held task", async () => {
  const lab = harness();
  const origin = await lab.intake({ slug: "origin" });
  const task = await lab.intake({ slug: "diverged" });
  await lab.fleet.captainHold(parentID, task.id, { reason: "Is the premise true?", origin: origin.id });
  assert.deepEqual(await lab.fleet.captainDiverged(parentID), []);
  await lab.fleet.captainStatusResolve(parentID, task.id);
  const diverged = await lab.fleet.captainDiverged(parentID);
  assert.deepEqual(diverged, [task.id]);
  const status = await lab.fleet.status(parentID) as any;
  const call = status.captain.calls.find(({ id }: { id: string }) => id === task.id);
  assert.equal(call.diverged, true);
  assert.equal(call.active, true, "divergence never closes the captain call");
  assert.equal(call.closedBy, "resolved");
  await lab.fleet.captainStatusReopen(parentID, task.id);
  assert.deepEqual(await lab.fleet.captainDiverged(parentID), []);
  await lab.fleet.captainStatusResolve(parentID, task.id);
  await lab.fleet.captainAnswer(parentID, task.id, "The premise is false.");
  assert.deepEqual(await lab.fleet.captainDiverged(parentID), [], "the captain's answer resolves the call");
});

test("PR settlement requires a declared event and records forge evidence, never captain words", async () => {
  const lab = harness({ mode: "direct-PR", forge: "github" });
  const { id, head } = await publishedShip(lab);
  const origin = await lab.intake({ slug: "origin" });
  await lab.fleet.captainHold(parentID, id, { reason: "Merge the reviewed PR?", origin: origin.id });
  const url = "https://github.com/a/b/pull/1";
  const policy = await lab.fleet.captainPrPolicy(parentID, id, { url, on: "merged", action: "close" });
  assert.equal(policy.url, url);
  assert.equal(policy.on, "merged");
  assert.equal(policy.action, "close");
  assert.ok(policy.fingerprint);
  lab.state.review = { url, head, mergedHead: "merged-head", draft: false, open: false, mergeable: true,
    state: "clean", checks: [], blockers: [] };
  const settled = await lab.fleet.captainSettlePr(parentID, id, url) as any;
  assert.equal(settled.settled, true);
  assert.equal(settled.event, "merged");
  assert.equal(settled.mode, "forge-closed");
  const status = await lab.fleet.status(parentID, id) as any;
  assert.equal(status.captain.active, false);
  assert.equal(status.captain.resolutions[0].mode, "forge-closed");
  assert.equal(status.captain.resolutions[0].text, undefined, "forge evidence is not the captain's words");
  assert.match(status.captain.resolutions[0].evidence, /Forge PR merged/);
  assert.equal(status.captain.resolutions[0].pr.event, "merged");
  assert.equal((await lab.fleet.captainSettlePr(parentID, id, url) as any).replay, undefined,
    "a settled policy is gone; a second poll is a no-op");
});

test("PR settlement refuses a mismatched terminal event, a changed question, and an unrelated PR", async () => {
  const lab = harness({ mode: "direct-PR", forge: "github" });
  const { id, head } = await publishedShip(lab);
  const origin = await lab.intake({ slug: "origin" });
  const url = "https://github.com/a/b/pull/1";
  await lab.fleet.captainHold(parentID, id, { reason: "Merge the reviewed PR?", origin: origin.id });
  await lab.fleet.captainPrPolicy(parentID, id, { url, on: "merged", action: "close" });
  lab.state.review = { url, head, draft: false, open: false, mergeable: false, state: "closed", checks: [], blockers: [] };
  await assert.rejects(lab.fleet.captainSettlePr(parentID, id, url), /can no longer reach the declared merged/);
  let status = await lab.fleet.status(parentID, id) as any;
  assert.equal(status.captain.active, true, "a mismatched terminal event leaves the hold open");
  assert.equal(status.captain.prPolicy, undefined, "the impossible policy is dropped");

  await lab.fleet.captainPrPolicy(parentID, id, { url, on: "merged", action: "close" });
  await lab.fleet.captainHold(parentID, id, { reason: "A different question?", origin: origin.id });
  status = await lab.fleet.status(parentID, id) as any;
  assert.equal(status.captain.prPolicy, undefined, "re-holding invalidates the declared policy");
  assert.equal((await lab.fleet.captainSettlePr(parentID, id, url) as any).settled, false);

  const other = "https://github.com/a/b/pull/2";
  await lab.fleet.captainPrPolicy(parentID, id, { url: other, on: "merged", action: "close" });
  const refused = await lab.fleet.captainSettlePr(parentID, id, other) as any;
  assert.equal(refused.settled, false);
  assert.match(refused.reason, /not the task's recorded publication/);
  assert.equal((await lab.fleet.status(parentID, id) as any).captain.active, true);
});

test("release PR settlement also waits for the declared event and leaves the work open", async () => {
  const lab = harness({ mode: "direct-PR", forge: "github" });
  const { id, head } = await publishedShip(lab);
  const origin = await lab.intake({ slug: "origin" });
  const url = "https://github.com/a/b/pull/1";
  await lab.fleet.captainHold(parentID, id, { reason: "Close the release PR when it closes?", origin: origin.id });
  await lab.fleet.captainPrPolicy(parentID, id, { url, on: "terminal", action: "release" });
  lab.state.review = { url, head, draft: false, open: false, mergeable: false, state: "closed", checks: [], blockers: [] };
  const settled = await lab.fleet.captainSettlePr(parentID, id, url) as any;
  assert.equal(settled.settled, true);
  assert.equal(settled.event, "closed");
  assert.equal(settled.mode, "forge-released");
  const status = await lab.fleet.status(parentID, id) as any;
  assert.equal(status.captain.active, false);
  assert.equal(status.captain.resolutions[0].mode, "forge-released");
  assert.notEqual(status.status, "done", "forge release is not a completion");
});

test("legacy intake holds are not imported as captain calls", async () => {
  const lab = harness();
  const task = await lab.intake({ slug: "legacy" });
  await lab.fleet.hold(parentID, task.id, "Legacy backlog hold, not a captain call.");
  const detail = await lab.fleet.status(parentID, task.id) as any;
  assert.equal(detail.hold, "Legacy backlog hold, not a captain call.");
  assert.equal(detail.captain, undefined, "an intake hold is not a captain hold");
  const status = await lab.fleet.status(parentID) as any;
  assert.equal(status.captain.calls.length, 0, "no captain call is inferred from legacy hold state");
  assert.equal((await lab.fleet.captainStatus(parentID)).calls.length, 0);
});

test("a retained scout report cannot be promoted or torn down before completion attestation", async () => {
  const lab = harness();
  const id = await lab.start({ kind: "scout" });
  await lab.settle(id, { report: "Report with an unresolved captain question." }, 0);
  assert.equal(lab.rows.get(id)!.status, "complete", "the report is retained, not torn down");
  const verification = await lab.fleet.captainVerify(parentID, id);
  assert.equal(verification.ok, false);
  await assert.rejects(
    lab.fleet.promote(parentID, id, { slug: "promoted", intent: "Implement the report.", authority: "Operator." }),
    /Captain-call completion is not attested/);
  lab.state.files.set("/annotations.json", JSON.stringify({ taskID: id, artifact: "artifact", annotations: [] }));
  await assert.rejects(lab.fleet.importAnnotations(parentID, id, "/annotations.json"),
    /Captain-call completion is not attested/);
  await lab.fleet.captainComplete(parentID, id, { none: true });
  assert.equal(lab.rows.get(id)!.status, "cleaned", "attestation unblocks the verified scout teardown");
  const promoted = await lab.fleet.promote(parentID, id, {
    slug: "promoted", intent: "Implement the report.", authority: "Operator.",
  });
  assert.equal(promoted.state, "pending");
});

test("retiring a captain-held work item does not resolve the call or release dependents", async () => {
  const lab = harness();
  const origin = await lab.intake({ slug: "origin" });
  const id = await lab.start();
  await lab.settle(id);
  await lab.fleet.captainHold(parentID, id, { reason: "Keep this question open?", origin: origin.id });
  const decision = await lab.approve(await lab.fleet.retire(parentID, id));
  assert.equal(decision.state, "applied");
  const status = await lab.fleet.status(parentID) as any;
  const call = status.captain.calls.find(({ id: callID }: { id: string }) => callID === id);
  assert.ok(call, "teardown leaves the captain call in Bearings");
  assert.equal(call.active, true);
  assert.equal((await lab.fleet.status(parentID, id) as any).status, "captain-held");
  const dependent = await lab.intake({ slug: "dependent", dependencies: [id] });
  await assert.rejects(lab.fleet.dispatch(parentID, dependent.id), /dependencies/,
    "a held task does not satisfy a dependency even after its worker is retired");
});

test("forge refresh and restart reconciliation apply a declared PR settlement", async () => {
  const lab = harness({ mode: "direct-PR", forge: "github" });
  const { id, head } = await publishedShip(lab);
  const origin = await lab.intake({ slug: "origin" });
  const url = "https://github.com/a/b/pull/1";
  await lab.fleet.captainHold(parentID, id, { reason: "Merge the reviewed PR?", origin: origin.id });
  await lab.fleet.captainPrPolicy(parentID, id, { url, on: "merged", action: "close" });
  lab.state.review = { url, head, mergedHead: "merged-head", draft: false, open: false, mergeable: true,
    state: "clean", checks: [], blockers: [] };
  const review = await lab.fleet.forge(parentID, id) as any;
  assert.equal(review.settlement.settled, true);
  assert.equal(review.settlement.mode, "forge-closed");
  assert.equal((await lab.fleet.status(parentID, id) as any).captain.active, false);

  const restarted = harness({ mode: "direct-PR", forge: "github" });
  const second = await publishedShip(restarted);
  const secondOrigin = await restarted.intake({ slug: "origin" });
  await restarted.fleet.captainHold(parentID, second.id, { reason: "Merge the second PR?", origin: secondOrigin.id });
  await restarted.fleet.captainPrPolicy(parentID, second.id, { url, on: "merged", action: "close" });
  restarted.state.review = { url, head: second.head, mergedHead: "second-merged", draft: false, open: false,
    mergeable: true, state: "clean", checks: [], blockers: [] };
  await restarted.fleet.recover();
  const recovered = await restarted.fleet.status(parentID, second.id) as any;
  assert.equal(recovered.captain.active, false, "restart reconciliation settles the declared forge event");
  assert.equal(recovered.captain.resolutions[0].mode, "forge-closed");
});

test("an unattested scout report does not satisfy a dependent task", async () => {
  const lab = harness();
  const scout = await lab.start({ kind: "scout" });
  await lab.settle(scout, { report: "A report awaiting its captain-call inventory." }, 0);
  const dependent = await lab.intake({ slug: "dependent", dependencies: [scout] });
  await assert.rejects(lab.fleet.dispatch(parentID, dependent.id), /dependencies/,
    "the report is not done while its captain-call inventory is unattested");
  await lab.fleet.captainComplete(parentID, scout, { none: true });
  const dispatched = await lab.fleet.dispatch(parentID, dependent.id) as { status: string };
  assert.equal(dispatched.status, "running", "explicit empty attestation completes the report");
});

test("usage admission dispatches low quota with the exact selection and keeps its rationale after restart", async () => {
  const lab = harness();
  const selection = { providerID: "codex", id: "fixture", variant: "high" };
  lab.state.quota = quotaAt(selection, 10);
  const task = await lab.intake({ model: selection });
  const result = await lab.fleet.dispatch(parentID, task.id) as { status: string; admission: UsageAdmission };
  assert.equal(result.status, "running");
  assert.equal(result.admission.outcome, "low");
  assert.equal(result.admission.decision, "dispatch");
  assert.deepEqual(
    { provider: result.admission.provider, model: result.admission.model, variant: result.admission.variant },
    { provider: selection.providerID, model: selection.id, variant: selection.variant },
  );
  assert.deepEqual(lab.rows.get(task.id)!.model, selection);
  assert.match(result.admission.rationale, /low-quota warning/);

  const after = await lab.restart().status(parentID, task.id) as { admission?: UsageAdmission };
  assert.equal(after.admission!.outcome, "low");
  assert.equal(after.admission!.rationale, result.admission.rationale);
  assert.deepEqual(after.admission!.quota, result.admission.quota);
});

test("usage admission holds exhausted, unknown, and unmeasurable quota without a worker or healthy claim", async () => {
  const selection = { providerID: "codex", id: "fixture", variant: "high" };
  for (const [name, quota, outcome] of [
    ["exhausted", quotaAt(selection, 0), "exhausted"],
    ["unknown", unknownQuota(selection), "unknown"],
    ["unmeasurable", unmeasurableQuota(selection), "unmeasurable"],
  ] as const) {
    const lab = harness();
    lab.state.quota = quota;
    const task = await lab.intake({ model: selection });
    const result = await lab.fleet.dispatch(parentID, task.id) as { id: string; status: string; reason: string; admission: UsageAdmission };
    assert.equal(result.status, "held", name);
    assert.equal(result.admission.outcome, outcome, name);
    assert.equal(result.admission.decision, "hold", name);
    assert.notEqual(result.admission.outcome, "healthy", name);
    if (outcome !== "exhausted") assert.ok(result.admission.uncertainty.length > 0, `${name} retains its uncertainty`);
    assert.match(result.reason, new RegExp(outcome === "exhausted" ? "Hold" : outcome, "i"), name);
    assert.equal(lab.rows.has(task.id), false, `${name} creates no worker`);
    assert.equal((lab.data.get(`tasks/${task.id}`) as Task).dispatchRequested, undefined, `${name} does not mark dispatch requested`);
    const status = await lab.fleet.status(parentID, task.id) as { status: string; admission?: UsageAdmission };
    assert.equal(status.status, "held", name);
    assert.equal(status.admission!.outcome, outcome, name);
    assert.equal(status.admission!.rationale, result.admission.rationale, name);
    const after = await lab.restart().status(parentID, task.id) as { admission?: UsageAdmission };
    assert.equal(after.admission!.rationale, result.admission.rationale, `${name} survives restart`);
  }
});

test("an unknown quota cannot be recorded as healthy", async () => {
  const selection = { providerID: "codex", id: "fixture" };
  const lab = harness();
  lab.state.quota = unknownQuota(selection);
  const task = await lab.intake({ model: selection });
  const result = await lab.fleet.dispatch(parentID, task.id) as { admission: UsageAdmission };
  assert.equal(result.admission.outcome, "unknown");
  assert.throws(
    () => assertAdmissionMatchesEvidence({ ...result.admission, outcome: "healthy", decision: "dispatch" }),
    /does not match its quota evidence/,
  );
  assert.equal((await lab.fleet.status(parentID, task.id) as { status: string }).status, "held");
});

test("completeSweep sends only eligible project memory to peer cascades", async () => {
  const requests: PeerRequest[] = [];
  const identity = {
    home: "/tmp/peer-a",
    home_key: "local:/tmp/peer-a",
    parent: "local:/tmp/main",
    server: { profile: "desktop", url: "http://127.0.0.1:4096", session: "ses_peer" },
  };
  const descriptor = {
    peer: "peer-a",
    projects: ["app"],
    owner: "oc2",
    enabled: true,
    allow_projectless: false,
    allowed_ops: ["peer.describe", "peer.admit", "peer.status", "peer.reconcile", "peer.memory.cascade", "peer.doc.get"],
    identity,
  };
  const transport: PeerTransport = {
    async call(request) {
      requests.push(request);
      const base = {
        schema: "fm.peer-home.v1",
        request_id: request.request_id,
        op: request.op,
        status: "ok",
        observed_at: Math.floor(Date.now() / 1000),
      };
      const response = request.op === "peer.describe"
        ? { ...base, peers: [descriptor] }
        : request.op === "peer.memory.cascade"
          ? {
            ...base,
            peer: request.peer,
            identity,
            peers: [{ peer: request.peer, transport: "agent", result: "queued", corr: "0123456789abcdef",
              budget_before: 1, budget_after: null }],
          }
          : { ...base, status: "error", error: { code: "unsupported_contract" } };
      return { ok: true, response, raw: JSON.stringify(response), durationMs: 1 };
    },
  };
  const peerData = new Map<string, unknown>();
  const peerRecords: Records = {
    async get<T>(key: string) { return structuredClone(peerData.get(key)) as T | undefined; },
    async set<T>(key: string, value: T) { peerData.set(key, structuredClone(value)); },
    async remove(key: string) { peerData.delete(key); },
    async list<T>(prefix: string) {
      return [...peerData].filter(([key]) => key.startsWith(prefix)).map(([, value]) => structuredClone(value) as T);
    },
  };
  const peers = new PeerBridge({
    liaisonID: parentID,
    transport,
    records: peerRecords,
    serial: new Serial(),
    key: Buffer.alloc(32, 7),
    keyID: "k_test",
  });
  const h = harness({}, {}, peers);
  await h.fleet.memory(parentID, undefined, { key: "operator-secret", text: "Never leave this home." });
  await h.fleet.memory(parentID, "app", { key: "project-note", text: "Project-only fact." });
  h.state.messages = [{ id: "m1", role: "user", text: "sweep" }];
  const receipt = await h.fleet.completeSweep(parentID, "m1") as unknown as {
    peers: { project: string; peer: string; result: string }[];
  };
  const cascades = requests.filter((request) => request.op === "peer.memory.cascade");
  assert.equal(cascades.length, 1);
  const payload = cascades[0]!.payload as { project: string; entries: { key: string; text: string }[] };
  assert.equal(payload.project, "app");
  assert.deepEqual(payload.entries.map(({ key }) => key), ["project-note"]);
  assert.doesNotMatch(JSON.stringify(payload), /operator-secret|Never leave this home/);
  assert.deepEqual(receipt.peers.map(({ project, peer, result }) => ({ project, peer, result })),
    [{ project: "app", peer: "peer-a", result: "queued" }]);
});
