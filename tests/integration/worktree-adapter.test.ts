import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { OpenCode2Worktrees } from "../../src/adapters/opencode2/worktrees.ts";
import { fixture } from "./server.ts";

function git(directory: string, env: NodeJS.ProcessEnv, ...args: string[]) {
  return execFileSync("git", args, { cwd: directory, env: { ...env, PWD: directory }, encoding: "utf8" }).trim();
}

function context(repo: string, env: NodeJS.ProcessEnv) {
  return {
    worktree: {
      async create() { throw new Error("NATIVE_POOL_CALLED"); },
      async list() {
        const out = git(repo, env, "worktree", "list", "--porcelain");
        return out.split("\n\n").filter(Boolean).flatMap((block) => {
          const directory = /^worktree (.+)$/m.exec(block)?.[1];
          return directory ? [{ directory, strategy: "git" }] : [];
        });
      },
      async refresh() {},
      async remove({ directory }: { directory: string }) {
        git(repo, env, "worktree", "remove", directory);
      },
    },
    vcs: {
      async get() { throw new Error("not used"); },
      async status() { throw new Error("not used"); },
    },
  };
}

test("repo-managed worktree resolution is exact, reusable, and never falls back to the native pool", { timeout: 30_000 }, async (t) => {
  const lab = await fixture();
  t.after(() => lab.dispose());
  const repo = lab.repo;
  await writeFile(join(repo, ".git", "info", "exclude"), ".worktrees/\n");
  const workspaces = new OpenCode2Worktrees(context(repo, lab.env) as never, {
    repoRoot: repo, projectID: "fixture", worktreeRoot: ".worktrees",
  });
  const baseHead = await workspaces.baseHead("main");
  const branch = "fm/exact-path";
  const first = await workspaces.create("native-slug", branch, baseHead, "ses_taska");
  assert.equal(first.directory, join(repo, ".worktrees", "ses_taska"));
  assert.deepEqual(await workspaces.find("different-slug", branch, baseHead, "ses_taska"), first);
  assert.equal(await workspaces.find("native-slug", branch, baseHead, "ses_taskb"), undefined);
  await assert.rejects(workspaces.find("native-slug", branch, baseHead), /exact safe task ID/);
  await assert.rejects(workspaces.create("native-slug", branch, baseHead, "ses_taska"), /existing repo-managed worktree path/);

  const nativePool = join(lab.root, "native-pool");
  await mkdir(nativePool, { recursive: true });
  const decoy = join(nativePool, "ses_taskb");
  git(repo, lab.env, "worktree", "add", "--detach", decoy, baseHead);
  assert.equal(await workspaces.find("native-slug", branch, baseHead, "ses_taskb"), undefined,
    "an existing native-pool directory is not an authorized fallback");
  await assert.rejects(workspaces.remove(decoy), /outside the repo-managed worktreeRoot/);
  git(repo, lab.env, "worktree", "remove", "--force", decoy);

  const symlinkPath = join(repo, ".worktrees", "ses_symlink");
  await symlink(lab.root, symlinkPath, "dir");
  await assert.rejects(workspaces.create("native-slug", branch, baseHead, "ses_symlink"),
    /existing repo-managed worktree path/);
  assert.equal(await readlink(symlinkPath), lab.root, "refusal does not replace the symlink");
  await rm(symlinkPath);

  const linkedRoot = join(repo, "linked-root");
  await symlink(lab.root, linkedRoot, "dir");
  const linked = new OpenCode2Worktrees(context(repo, lab.env) as never, {
    repoRoot: repo, projectID: "fixture", worktreeRoot: "linked-root",
  });
  await assert.rejects(linked.create("native-slug", branch, baseHead, "ses_linkroot"), /not a physical directory|symlink/);
  await rm(linkedRoot);

  await workspaces.remove(first.directory);
  assert.equal(git(repo, lab.env, "worktree", "list", "--porcelain").includes("ses_taska"), false);
});
