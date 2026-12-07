import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { eventually, fixture } from "./server.ts";

test("native parent, worktree location, branch and archive contracts", { timeout: 45_000 }, async (t) => {
  const lab = await fixture();
  t.after(() => lab.dispose());
  const server = await lab.start();
  t.after(() => server.stop());
  const { client } = server;
  const parent = await client.session.create({ location: { directory: lab.repo }, title: "Liaison" });
  const worktree = await client.worktree.create({
    projectID: parent.projectID, from: lab.repo, branch: "main", name: "fixture-worker",
  });
  const branch = execFileSync("git", ["branch", "--show-current"], {
    cwd: worktree.directory, env: lab.env, encoding: "utf8",
  }).trim();
  assert.equal(branch, "", "branch input is a starting ref; worktree is detached");
  const child = await client.session.create({
    parentID: parent.id, location: { directory: worktree.directory }, agent: "build", title: "Worker",
  });
  assert.equal(child.parentID, parent.id);
  assert.equal(child.location.directory, lab.repo, "2.4.5 inherits the parent location");
  await client.session.move({ sessionID: child.id, directory: worktree.directory });
  await eventually(async () => {
    assert.equal((await client.session.get({ sessionID: child.id })).location.directory, worktree.directory);
  });
  t.diagnostic("native create-then-move preserves parent linkage at the distinct worktree");
  assert.equal((await client.session.list({ parentID: parent.id })).data[0]?.id, child.id);
  assert.ok((await client.worktree.list({ projectID: parent.projectID })).some((entry) => entry.directory === worktree.directory));
  await client.session.update({ sessionID: child.id, archived: true });
  assert.ok((await client.session.get({ sessionID: child.id })).time.archived);
  await client.worktree.remove({ projectID: parent.projectID, directory: worktree.directory, force: false });
  assert.ok(!(await client.worktree.list({ projectID: parent.projectID })).some((entry) => entry.directory === worktree.directory));
});
