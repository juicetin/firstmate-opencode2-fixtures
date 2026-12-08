import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { eventually } from "./server.ts";
import { fleetHarness, makeRepo, model } from "./fleet-harness.ts";

test("local-only remotes are context only: no fetch, no publish, and guarded local landing", { timeout: 120_000 }, async (t) => {
  const harness = await fleetHarness(t);
  const { lab, call, approve } = harness;
  const repo = join(lab.root, "corto-design-tokens");
  const origin = join(lab.root, "corto-origin.git");
  const fork = join(lab.root, "corto-fork.git");
  await makeRepo(lab, repo, { remotes: {} });
  lab.gitAt(lab.root, "clone", "--bare", repo, origin);
  lab.gitAt(lab.root, "clone", "--bare", repo, fork);
  const localBase = lab.gitAt(repo, "rev-parse", "main");
  const originBase = lab.gitAt(origin, "commit-tree", "main^{tree}", "-p", "main", "-m", "Origin-only work");
  lab.gitAt(origin, "update-ref", "refs/heads/main", originBase);
  const forkBase = lab.gitAt(fork, "commit-tree", "main^{tree}", "-p", "main", "-m", "Fork-only work");
  lab.gitAt(fork, "update-ref", "refs/heads/main", forkBase);
  const remoteBase = originBase;
  lab.gitAt(repo, "remote", "add", "origin", origin);
  lab.gitAt(repo, "remote", "add", "fork", fork);
  const beforeOrigin = lab.gitAt(origin, "for-each-ref", "--format=%(refname) %(objectname)");
  const beforeFork = lab.gitAt(fork, "for-each-ref", "--format=%(refname) %(objectname)");

  const request = await call("fleet_project", {
    key: "corto-design-tokens", root: repo, base: "main", capacity: 1, mode: "local-only", forge: "none",
    origin, remotes: [{ name: "fork", url: fork }], yolo: false, model,
  });
  await approve(request);
  const task = await call("fleet_intake", {
    project: "corto-design-tokens", slug: "local", kind: "ship",
    intent: "FIRSTMATE_FLEET_SHIP", authority: "Operator authorized the local-only fixture.",
  });
  const dispatched = await call("fleet_dispatch", { id: task.id });
  assert.equal(dispatched.status, "running", JSON.stringify(dispatched));
  assert.equal(dispatched.baseHead, localBase, "local-only dispatch must not fetch remote authority");
  assert.notEqual(dispatched.baseHead, remoteBase);
  const settled = await eventually(async () => {
    const state = await call("fleet_status", { id: task.id });
    assert.equal(state.status, "complete", JSON.stringify(state));
    return state;
  }, 30_000);
  assert.match(String((await call("fleet_publish", { id: task.id, head: settled.head })).failure), /only a direct-PR ship/i);
  const landing = await call("fleet_land", { id: task.id, head: settled.head });
  assert.equal(landing.state, "pending", JSON.stringify(landing));
  await approve(landing);
  const landed = await call("fleet_status", { id: task.id });
  assert.equal(landed.status, "cleaned", JSON.stringify(landed));
  assert.equal(lab.gitAt(repo, "rev-parse", "main"), settled.head);
  assert.equal(lab.gitAt(origin, "for-each-ref", "--format=%(refname) %(objectname)"), beforeOrigin, "origin was not pushed");
  assert.equal(lab.gitAt(fork, "for-each-ref", "--format=%(refname) %(objectname)"), beforeFork, "fork was not pushed");
  assert.equal(lab.gitAt(repo, "worktree", "list", "--porcelain").includes(".worktrees"), false);
});
