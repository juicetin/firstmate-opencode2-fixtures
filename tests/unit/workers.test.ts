import assert from "node:assert/strict";
import { test } from "node:test";
import type { WorkerRecord } from "../../src/domain/record.ts";
import { Serial } from "../../src/domain/serial.ts";
import { Workers } from "../../src/domain/workers.ts";
import type { AgentRuntime, SessionState } from "../../src/ports/agent-runtime.ts";
import type { StateStore } from "../../src/ports/state-store.ts";
import type { LandingPlan, LandingReceipt, WorkspaceProvider, WorkspaceState } from "../../src/ports/workspace-provider.ts";

function harness() {
  const scope = { projectID: "test-project", repoRoot: "/test/repo" };
  const records = new Map<string, WorkerRecord>();
  const store: StateStore = {
    async get(id) { return structuredClone(records.get(id)); },
    async list() { return [...records.values()].map((record) => structuredClone(record)); },
    async compareAndSet(id, expected, record) {
      if (records.get(id)?.revision !== expected) return false;
      records.set(id, structuredClone(record));
      return true;
    },
  };
  const session = (id: string, agent: string, directory: string): SessionState => ({
    id, projectID: scope.projectID, directory, agent, archived: false, busy: false, background: [], pending: [], validation: [],
  });
  const sessions = new Map([
    ["parent", session("parent", "liaison", scope.repoRoot)],
    ["other", session("other", "liaison", scope.repoRoot)],
  ]);
  const inbox = new Map<string, { id: string; text: string; at: number }>();
  const worktrees = new Map<string, WorkspaceState>();
  const order: string[] = [];
  let base = "base";
  let loseAdmissionReceipt = false;
  let landing: LandingReceipt | undefined;
  let landFailure: (() => void) | undefined;
  let loseMoveWait = false;
  let summarize = async (): Promise<string> => { throw new Error("no model"); };
  const attempts: { id: string; text: string }[] = [];
  const runtime: AgentRuntime = {
    async session(id) { return sessions.get(id); },
    async inspect(id) { return sessions.get(id); },
    async workerFor(id) { return sessions.get(id)?.parentID; },
    async createWorker({ id, parentID, directory }) {
      const current = sessions.get(id);
      if (current) return current;
      const child = { ...session(id, "build", directory), parentID };
      sessions.set(id, child);
      if (loseMoveWait) {
        loseMoveWait = false;
        throw new Error("session.wait timed out");
      }
      return child;
    },
    async prompt(id, messageID, text) {
      const key = `${id}:${messageID}`;
      attempts.push({ id, text });
      const existing = inbox.get(key);
      if (existing) {
        assert.equal(text, existing.text, "a reused message ID must carry identical text");
        return existing.at;
      }
      inbox.set(key, { id, text, at: Date.now() });
      if (loseAdmissionReceipt) {
        loseAdmissionReceipt = false;
        throw new Error("admitted before adapter disconnected");
      }
      return inbox.get(key)!.at;
    },
    async summarize() { return summarize(); },
    async archive(id) { sessions.get(id)!.archived = true; order.push("archive"); },
  };
  const workspaces: WorkspaceProvider = {
    async defaultBranch() { return "main"; },
    async baseHead() { return base; },
    async create(slug, branch, head) {
      const directory = `/test/worktrees/${slug}`;
      const state = { directory, branch, head, clean: true, changedFiles: [], commitCount: 0, commits: [], descendsFromBase: true };
      worktrees.set(directory, state);
      return state;
    },
    async find(_, branch) { return [...worktrees.values()].find((workspace) => workspace.branch === branch); },
    async inspect(directory) { return worktrees.get(directory); },
    async plan(input) { return { ...input, resultHead: input.strategy === "squash" ? "squash" : input.workerHead }; },
    async land(plan: LandingPlan) {
      if (landFailure) {
        const fail = landFailure;
        landFailure = undefined;
        fail();
        throw new Error("landing refused");
      }
      order.push(plan.strategy);
      landing = { head: plan.resultHead };
      return landing;
    },
    async landed() { return landing; },
    async remove(directory) { order.push("remove"); worktrees.delete(directory); },
  };
  const instance = (serial = new Serial()) => new Workers(scope, runtime, workspaces, store, serial);
  const workers = instance();
  const spawn = () => workers.spawn("parent", { task: "Implement fixture", branchSlug: "fixture" });
  const settle = (id: string, turnID = "turn") => {
    const child = sessions.get(id)!;
    child.outcome = "succeeded";
    child.turnID = turnID;
    child.idleAt = Date.now() + 1;
    const workspace = worktrees.get(child.directory)!;
    workspace.head = "verified";
    workspace.changedFiles = ["tracked.ts"];
    workspace.commitCount = 1;
    workspace.commits = ["verified Fixture commit"];
    return child;
  };
  const wakes = () => [...inbox.values()].filter(({ id }) => id === "parent");
  return {
    workers, spawn, settle, store, instance, wakes, sessions, worktrees, order, inbox,
    moveBase: () => { base = "unreviewed"; },
    loseReceipt: () => { loseAdmissionReceipt = true; },
    timeoutMoveWait: () => { loseMoveWait = true; },
    attempts,
    failLanding: (effect = () => {}) => { landFailure = effect; },
    summarizeWith: (next: () => Promise<string>) => { summarize = next; },
  };
}

test("idle with descendant work stays running, stale events do not wake, and replay wakes once", async () => {
  const lab = harness();
  const worker = await lab.spawn();
  const id = worker.sessionID;
  const child = lab.settle(id);
  child.background = ["shell:descendant", "subagent:descendant", "codemode:descendant"];
  await lab.workers.event({ sessionID: id, id: "latest", sequence: 10 });
  assert.equal((await lab.store.get(id))?.status, "running");
  assert.equal(lab.wakes().length, 0);
  child.background = [];
  await lab.workers.event({ sessionID: id, id: "stale", sequence: 9 });
  assert.equal(lab.wakes().length, 0);
  await Promise.all(["idle", "duplicate", "job-ended"].map((event) => lab.workers.event({ sessionID: id, id: event })));
  assert.equal((await lab.store.get(id))?.status, "complete");
  assert.equal(lab.wakes().length, 1);
  assert.match(lab.wakes()[0]!.text, /No validation tool outcomes were recorded/);
  assert.match(lab.wakes()[0]!.text, /tracked\.ts/);
});

test("restart replays durable admission, reconciles settlement, and scopes compaction", async () => {
  const lab = harness();
  lab.loseReceipt();
  const worker = await lab.spawn();
  assert.match(worker.error ?? "", /disconnected/);
  const id = worker.sessionID;
  assert.equal(lab.inbox.size, 1);
  lab.settle(id);
  const reload = lab.instance();
  await reload.recover();
  await lab.instance().recover();
  assert.equal(lab.inbox.size, 2, "one work prompt and one liaison wake");
  assert.equal((await lab.store.get(id))?.completion?.wake, "sent");
  assert.match(await reload.compaction("parent", "liaison") ?? "", new RegExp(id));
  assert.equal(await reload.compaction("other", "liaison"), undefined);
  assert.equal(await reload.compaction(id, "liaison"), undefined);
  await assert.rejects(reload.steer("other", id, "Wrong parent"), /not found/);
  await assert.rejects(reload.status(id), /liaison/);
});

test("landing requires confirmation and refuses dirty, changed-head, and moved-base requests", async () => {
  for (const defect of ["unconfirmed", "dirty", "wrong-head", "wrong-base"]) {
    const lab = harness();
    const worker = await lab.spawn();
    lab.settle(worker.sessionID);
    await lab.workers.event({ sessionID: worker.sessionID, id: "idle" });
    const workspace = lab.worktrees.get(worker.worktree!)!;
    if (defect === "dirty") workspace.clean = false;
    if (defect === "wrong-head") workspace.head = "wrong";
    if (defect === "wrong-base") lab.moveBase();
    await assert.rejects(lab.workers.land("parent", worker.sessionID, "ff", defect !== "unconfirmed"),
      /confirmation|verified worker|Base branch moved/);
    assert.deepEqual(lab.order, []);
  }
});

test("a failed worker turn wakes its parent once, stays paused and cannot land", async () => {
  const lab = harness();
  const worker = await lab.spawn();
  const child = lab.settle(worker.sessionID, "failed-turn");
  child.outcome = "failed";
  await lab.workers.event({ sessionID: worker.sessionID, id: "failed", sequence: 10 });
  await lab.instance().recover();
  assert.equal((await lab.store.get(worker.sessionID))?.status, "paused");
  assert.equal(lab.wakes().length, 1);
  assert.match(lab.wakes()[0]!.text, /"outcome": "failed"/);
  await assert.rejects(lab.workers.land("parent", worker.sessionID, "ff", true), /idle verified worker/);
});

test("landing receipt precedes archive and removal, and repeating confirmation is safe", async () => {
  const lab = harness();
  const worker = await lab.spawn();
  lab.settle(worker.sessionID);
  await lab.workers.event({ sessionID: worker.sessionID, id: "idle" });
  const result = await lab.workers.land("parent", worker.sessionID, "squash", true);
  assert.equal(result.status, "cleaned");
  assert.equal(result.landedHead, "squash");
  assert.deepEqual(lab.order, ["squash", "archive", "remove"]);
  const replay = await lab.workers.land("parent", worker.sessionID, "squash", true);
  assert.equal(replay.status, "cleaned");
  assert.deepEqual(lab.order, ["squash", "archive", "remove"]);
});

test("an unapplied landing releases the worker for another strategy or steering", async () => {
  for (const next of ["retry", "base-moved"]) {
    const lab = harness();
    const worker = await lab.spawn();
    const id = worker.sessionID;
    lab.settle(id);
    await lab.workers.event({ sessionID: id, id: "idle" });
    lab.failLanding(next === "base-moved" ? lab.moveBase : undefined);
    const failed = await lab.workers.land("parent", id, "ff", true);
    assert.equal(failed.status, "complete");
    assert.match(failed.error ?? "", /landing refused/);
    assert.equal((await lab.store.get(id))?.landing, undefined);
    if (next === "retry") {
      assert.equal((await lab.workers.land("parent", id, "squash", true)).status, "cleaned");
    } else {
      await assert.rejects(lab.workers.land("parent", id, "squash", true), /Base branch moved/);
      assert.equal((await lab.workers.steer("parent", id, "Rebase")).status, "running");
    }
  }
});

test("the wake carries model prose and a retry resends identical bytes", async () => {
  const lab = harness();
  const worker = await lab.spawn();
  const child = lab.settle(worker.sessionID);
  child.report = "Added the fixture.";
  let generated = 0;
  lab.summarizeWith(async () => `The worker added the fixture (draft ${++generated}).`);
  lab.loseReceipt();
  await lab.workers.event({ sessionID: worker.sessionID, id: "idle" });
  assert.equal((await lab.store.get(worker.sessionID))?.completion?.wake, "pending");
  await lab.instance().recover();
  assert.equal((await lab.store.get(worker.sessionID))?.completion?.wake, "sent");
  const sent = lab.attempts.filter(({ id }) => id === "parent");
  assert.equal(sent.length, 2);
  assert.equal(sent[1]!.text, sent[0]!.text);
  assert.match(sent[0]!.text, /Summary: The worker added the fixture \(draft 1\)\.\n\nRecorded evidence:/);
});

test("status resumes a creating worker once after a session.wait timeout", async () => {
  const lab = harness();
  lab.timeoutMoveWait();
  const worker = await lab.spawn();
  assert.equal(worker.status, "creating");
  assert.match(worker.error ?? "", /session\.wait timed out/);
  assert.equal(lab.inbox.size, 0);
  const [first, second] = await Promise.all([1, 2].map(() => lab.workers.status("parent", worker.sessionID)));
  assert.ok(first && second && !Array.isArray(first) && !Array.isArray(second));
  assert.equal(first.status, "running");
  assert.equal(first.error, undefined);
  assert.equal(first.worktree, worker.worktree);
  assert.equal(lab.sessions.size, 3, "two liaisons and one child");
  assert.equal(lab.worktrees.size, 1);
  assert.equal(lab.attempts.filter(({ id }) => id === worker.sessionID).length, 1);
});
