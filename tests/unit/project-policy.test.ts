import assert from "node:assert/strict";
import { test } from "node:test";
import { resolve } from "node:path";
import type { ProjectPolicy } from "../../src/domain/fleet-records.ts";
import { resolveWorktreeRoot, validateProjectPolicy } from "../../src/domain/project-policy.ts";

const base: ProjectPolicy = {
  key: "app", root: "/repo", base: "main", capacity: 1, mode: "local-only", forge: "none", yolo: false,
};
const github: ProjectPolicy = {
  ...base, mode: "direct-PR", forge: "github", origin: "git@github.com:example/app.git",
};

test("local-only policies record GitHub, Bitbucket and fork remotes as non-publishing context", () => {
  assert.doesNotThrow(() => validateProjectPolicy({ ...base, origin: "git@github.com:owner/app.git" }));
  assert.doesNotThrow(() => validateProjectPolicy({ ...base, origin: "git@bitbucket.org:team/app.git" }));
  assert.doesNotThrow(() => validateProjectPolicy({
    ...base,
    origin: "git@github.com:upstream/app.git",
    remotes: [{ name: "fork", url: "git@github.com:owner/app.git" }],
  }));
  assert.doesNotThrow(() => validateProjectPolicy({
    ...base,
    origin: "git@github.com:upstream/app.git",
    remotes: [{ name: "private", url: "/srv/git/app.git" }],
  }));
  assert.doesNotThrow(() => validateProjectPolicy({
    ...base,
    remotes: [{ name: "origin", url: "git@bitbucket.org:team/app.git" }],
  }));
  assert.throws(() => validateProjectPolicy({
    ...base,
    origin: "git@github.com:upstream/app.git",
    remotes: [{ name: "origin", url: "git@bitbucket.org:team/app.git" }],
  }), /recorded twice/);
});

test("fork direct-PR separates the upstream base from the fork push repository", () => {
  assert.doesNotThrow(() => validateProjectPolicy({
    ...github,
    origin: "git@github.com:BlackBeltTechnology/pi-agent-dashboard.git",
    pushRemote: { name: "fork", url: "git@github.com:juicetin/pi-agent-dashboard.git" },
  }));
  assert.doesNotThrow(() => validateProjectPolicy({
    ...github,
    pushRemote: { name: "fork", url: "https://github.com/juicetin/app.git" },
  }));
});

test("malformed publication authority and remote context fail closed", () => {
  assert.throws(() => validateProjectPolicy({ ...base, mode: "direct-PR" }), /Local-only/);
  assert.throws(() => validateProjectPolicy({ ...github, mode: "local-only" }), /Local-only/);
  assert.throws(() => validateProjectPolicy({ ...github, origin: "git@gitlab.com:example/app.git" }), /github\.com/);
  assert.throws(() => validateProjectPolicy({ ...github, origin: "https://user:secret@github.com/example/app.git" }), /github\.com/);
  assert.throws(() => validateProjectPolicy({ ...base, origin: "https://gitlab.com/example/app.git" }), /GitHub or Bitbucket/);
  assert.throws(() => validateProjectPolicy({ ...base, pushRemote: { name: "fork", url: "git@github.com:o/r.git" } }), /no publication/);
  assert.throws(() => validateProjectPolicy({
    ...base,
    origin: "git@github.com:upstream/app.git",
    remotes: [{ name: "origin", url: "/srv/app.git" }],
  }), /recorded twice/);
  assert.throws(() => validateProjectPolicy({
    ...base,
    remotes: [{ name: "fork", url: "/srv/app.git" }, { name: "fork", url: "/srv/app.git" }],
  }), /once/);
  assert.throws(() => validateProjectPolicy({
    ...github,
    pushRemote: { name: "origin", url: "git@github.com:example/app.git" },
  }), /distinct/);
  assert.throws(() => validateProjectPolicy({
    ...github,
    pushRemote: { name: "fork", url: "git@gitlab.com:example/app.git" },
  }), /github\.com/);
  assert.throws(() => validateProjectPolicy({
    ...github,
    mode: "no-mistakes",
    pushRemote: { name: "fork", url: "git@github.com:example/app.git" },
  }), /direct-PR/);
  assert.throws(() => validateProjectPolicy({
    ...github,
    mode: "no-mistakes-prod-only",
    pushRemote: { name: "fork", url: "git@github.com:example/app.git" },
  }), /direct-PR/);
});

test("worktreeRoot resolves only inside the canonical checkout", () => {
  assert.equal(resolveWorktreeRoot("/repo", ".worktrees"), resolve("/repo/.worktrees"));
  assert.equal(resolveWorktreeRoot("/repo", "/repo/.worktrees"), resolve("/repo/.worktrees"));
  for (const root of ["", ".", "..", "../outside", "foo/../bar", ".worktrees/", "/tmp/outside", ".git", ".git/worktrees"]) {
    assert.throws(() => resolveWorktreeRoot("/repo", root), /worktreeRoot|normalized|subdirectory|Git metadata/);
  }
});

test("worktreeRoot policy is explicit and validated at registration", () => {
  assert.doesNotThrow(() => validateProjectPolicy({ ...base, worktreeRoot: ".worktrees" }));
  assert.doesNotThrow(() => validateProjectPolicy({ ...base, worktreeRoot: "/repo/.worktrees" }));
  assert.throws(() => validateProjectPolicy({ ...base, worktreeRoot: "../escape" }), /subdirectory|normalized/);
});
