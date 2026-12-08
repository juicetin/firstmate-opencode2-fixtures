import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { OpenCode2Runtime } from "../../src/adapters/opencode2/runtime.ts";
import { Fleet } from "../../src/domain/fleet.ts";
import type { PipelineRun, Project, Records, Task, TaskInput } from "../../src/domain/fleet-records.ts";
import { noteCost } from "../../src/domain/memory.ts";
import { createMergeHandoffEvidence, MERGE_QUEUE_BLOCKER } from "../../src/domain/merge-handoff.ts";
import type { WorkerRecord } from "../../src/domain/record.ts";
import { Serial } from "../../src/domain/serial.ts";
import { Workers } from "../../src/domain/workers.ts";
import type { AgentRuntime, SessionState } from "../../src/ports/agent-runtime.ts";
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

function harness(policy: Partial<Project> = {}, memory: { budget?: number; passHorizon?: boolean } = {}) {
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
    projectID: "app-project", lineage: "lineage", ...policy,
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
    artifacts: new Map<string, string>(),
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
  let fleet: Fleet;
  const platform = {
    async lineage() { return project.lineage; },
    async project() { return project; },
    async clone() {},
    async form(decision: { id: string }) { return answers.get(decision.id) ?? "pending"; },
    workers: () => new Workers({ projectID: project.projectID, repoRoot: project.root }, runtime, workspaces, store, serial, fleet),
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
  fleet = new Fleet(parentID, { directory: "/neutral", projectID: "neutral" }, runtime, store, records, serial, platform, memory);
  const restart = () => {
    fleet = new Fleet(parentID, { directory: "/neutral", projectID: "neutral" }, runtime, store, records, serial, platform, memory);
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
    get fleet() { return fleet; }, restart, data, rows, sessions, trees, inbox, preserved, state,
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
