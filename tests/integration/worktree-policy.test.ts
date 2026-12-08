import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { eventually } from "./server.ts";
import { fleetHarness, makeRepo, model } from "./fleet-harness.ts";

const taskPath = (repo: string, id: unknown) => join(repo, ".worktrees", String(id));

test("P05 LawY repo-managed worktrees are exact <root>/<task-id> across dispatch, restart, recovery, promotion and cleanup", { timeout: 180_000 }, async (t) => {
  const harness = await fleetHarness(t);
  const { lab, call, approve, client } = harness;
  const repo = join(lab.root, "lawy-agent-tool-gateway");
  await makeRepo(lab, repo);
  const hookLog = join(lab.root, "lawy-pre-commit.log");
  await mkdir(join(repo, ".githooks"));
  await writeFile(join(repo, ".githooks", "pre-commit"), `#!/bin/sh
top=$(git rev-parse --show-toplevel) || exit 1
case "$top" in
  "${repo}/.worktrees"/ses_*) echo "$top" >> "${hookLog}"; exit 0 ;;
  *) echo "refusing non-repo-managed worktree: $top" >&2; exit 1 ;;
esac
`, { mode: 0o700 });
  await writeFile(join(repo, ".gitignore"), ".worktrees/\n");
  lab.gitAt(repo, "add", ".");
  lab.gitAt(repo, "commit", "-m", "Add LawY guard hook and worktree ignore");
  lab.gitAt(repo, "config", "core.hooksPath", join(repo, ".githooks"));

  await approve(await call("fleet_project", {
    key: "lawy-agent-tool-gateway", root: repo, base: "main", capacity: 4, mode: "local-only", forge: "none",
    worktreeRoot: ".worktrees", yolo: false, model,
  }));
  const project = ((await call("fleet_status")).projects as { key: string; projectID: string }[])
    .find(({ key }) => key === "lawy-agent-tool-gateway")!;
  const ship = await call("fleet_intake", {
    project: "lawy-agent-tool-gateway", slug: "lawy-ship", kind: "ship",
    intent: "FIRSTMATE_FLEET_SHIP", authority: "Operator authorized the LawY fixture.",
  });
  const dispatched = await call("fleet_dispatch", { id: ship.id });
  assert.equal(dispatched.status, "running", JSON.stringify(dispatched));
  assert.equal(dispatched.worktree, taskPath(repo, ship.id));
  assert.equal(dirname(String(dispatched.worktree)), join(repo, ".worktrees"));
  assert.ok(!String(dispatched.worktree).includes("/opencode/worktree/"), "native pool was not used");
  const settled = await eventually(async () => {
    const state = await call("fleet_status", { id: ship.id });
    assert.equal(state.status, "complete", JSON.stringify(state));
    return state;
  }, 30_000);
  assert.ok(Number((settled.evidence as { commitCount?: number } | undefined)?.commitCount) > 0,
    "the guard hook accepted the repo-managed worktree");
  assert.equal((await readFile(hookLog, "utf8")).trim(), taskPath(repo, ship.id));

  // Service restart keeps the same task ID and exact repo-managed path.
  await harness.restart();
  const afterRestart = await eventually(async () => {
    const state = await call("fleet_status", { id: ship.id });
    assert.equal(state.status, "complete", JSON.stringify(state));
    return state;
  }, 20_000);
  assert.equal(afterRestart.worktree, taskPath(repo, ship.id));
  assert.equal((await client().session.get({ sessionID: String(ship.id) })).location.directory, taskPath(repo, ship.id));

  // Resume a missing session in the same repo-managed checkout.
  const original = await client().session.get({ sessionID: String(ship.id) });
  await client().session.remove({ sessionID: String(ship.id) });
  await eventually(async () => {
    const state = await call("fleet_status", { id: ship.id });
    assert.equal(state.status, "stale", JSON.stringify(state));
  }, 20_000);
  await approve(await call("fleet_recover_worker", { id: ship.id }));
  const recovered = await client().session.get({ sessionID: String(ship.id) });
  assert.equal(recovered.location.directory, original.location.directory);
  assert.equal(recovered.location.directory, taskPath(repo, ship.id));
  await eventually(async () => {
    const state = await call("fleet_status", { id: ship.id });
    assert.equal(state.status, "complete", JSON.stringify(state));
  }, 30_000);

  // Promotion creates a separate ship with its own exact path.
  const scout = await call("fleet_intake", {
    project: "lawy-agent-tool-gateway", slug: "lawy-scout", kind: "scout",
    intent: "FIRSTMATE_FLEET_SCOUT", authority: "Operator authorized the LawY scout.",
  });
  const scoutDispatch = await call("fleet_dispatch", { id: scout.id });
  assert.equal(scoutDispatch.worktree, taskPath(repo, scout.id));
  const reported = await eventually(async () => {
    const state = await call("fleet_status", { id: scout.id });
    assert.equal(state.status, "reported", JSON.stringify(state));
    return state;
  }, 30_000);
  assert.ok(reported.report);
  await call("fleet_captain_complete", { origin: scout.id, none: true });
  const promotion = await approve(await call("fleet_promote", {
    scout: scout.id, slug: "lawy-promoted", intent: "FIRSTMATE_FLEET_SHIP", authority: "Operator authorized promotion.",
  }));
  const promotedID = String((promotion.operation as { task: { id: string } }).task.id);
  const promoted = await call("fleet_dispatch", { id: promotedID });
  assert.equal(promoted.status, "running", JSON.stringify(promoted));
  assert.equal(promoted.worktree, taskPath(repo, promotedID));
  assert.notEqual(promoted.worktree, scoutDispatch.worktree);
  await eventually(async () => {
    const state = await call("fleet_status", { id: promotedID });
    assert.equal(state.status, "complete", JSON.stringify(state));
  }, 30_000);

  // Cleanup removes the exact repo-managed path, not a native-pool directory.
  await approve(await call("fleet_land", { id: ship.id, head: settled.head }));
  assert.equal((await call("fleet_status", { id: ship.id })).status, "cleaned");
  assert.equal(existsSync(taskPath(repo, ship.id)), false);
  await approve(await call("fleet_retire", { id: promotedID }));
  assert.equal((await call("fleet_status", { id: promotedID })).status, "retired");
  assert.equal(existsSync(taskPath(repo, promotedID)), false);
  const worktrees = lab.gitAt(repo, "worktree", "list", "--porcelain");
  assert.ok(!worktrees.includes(String(ship.id)));
  assert.ok(!worktrees.includes(promotedID));

  // An unsafe existing path is refused, with no native-pool fallback.
  const blocked = await call("fleet_intake", {
    project: "lawy-agent-tool-gateway", slug: "unsafe-existing", kind: "ship",
    intent: "FIRSTMATE_FLEET_SHIP", authority: "Operator authorized the unsafe-path fixture.",
  });
  const occupied = taskPath(repo, blocked.id);
  await mkdir(occupied, { recursive: true });
  await writeFile(join(occupied, "keep.txt"), "do not replace\n");
  const refused = await call("fleet_dispatch", { id: blocked.id });
  assert.match(String(refused.error), /Refusing to create over an existing repo-managed worktree path/);
  assert.equal(refused.worktree, undefined);
  assert.equal(await readFile(join(occupied, "keep.txt"), "utf8"), "do not replace\n");
  const native = await client().worktree.list({ projectID: project.projectID });
  assert.ok(!native.some(({ directory }) => String(blocked.id) && directory.endsWith(String(blocked.id)) && !directory.startsWith(join(repo, ".worktrees"))));
  await rm(occupied, { recursive: true, force: true });
});
