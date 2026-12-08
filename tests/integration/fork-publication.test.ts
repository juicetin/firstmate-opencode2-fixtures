import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { OpenCode2Worktrees } from "../../src/adapters/opencode2/worktrees.ts";
import { gitHubTarget, mergePull } from "../../src/adapters/opencode2/github.ts";
import { fixture } from "./server.ts";
import { makeRepo } from "./fleet-harness.ts";

const upstreamURL = "git@github.com:BlackBeltTechnology/pi-agent-dashboard.git";
const forkURL = "git@github.com:juicetin/pi-agent-dashboard.git";

function git(directory: string, env: NodeJS.ProcessEnv, ...args: string[]) {
  return execFileSync("git", args, { cwd: directory, env: { ...env, PWD: directory }, encoding: "utf8" }).trim();
}

test("fork direct-PR pushes only the fork, opens upstream, and records the exact head repository", { timeout: 60_000 }, async (t) => {
  const lab = await fixture();
  t.after(() => lab.dispose());
  const upstreamBare = join(lab.root, "upstream.git");
  const forkBare = join(lab.root, "fork.git");
  const seed = join(lab.root, "seed");
  await makeRepo(lab, seed, { branches: ["develop"] });
  lab.gitAt(lab.root, "clone", "--bare", seed, upstreamBare);
  lab.gitAt(lab.root, "clone", "--bare", seed, forkBare);
  const repo = join(lab.root, "pi-agent-dashboard");
  lab.gitAt(lab.root, "clone", seed, repo);
  lab.gitAt(repo, "checkout", "develop");
  lab.gitAt(repo, "remote", "set-url", "origin", upstreamURL);
  lab.gitAt(repo, "remote", "add", "fork", forkURL);
  const ssh = join(lab.root, "ssh-shim.sh");
  await writeFile(ssh, `#!/bin/sh
case "$*" in
  *git-upload-pack*BlackBeltTechnology/pi-agent-dashboard.git*) exec git-upload-pack ${upstreamBare} ;;
  *git-receive-pack*BlackBeltTechnology/pi-agent-dashboard.git*) exec git-receive-pack ${upstreamBare} ;;
  *git-upload-pack*juicetin/pi-agent-dashboard.git*) exec git-upload-pack ${forkBare} ;;
  *git-receive-pack*juicetin/pi-agent-dashboard.git*) exec git-receive-pack ${forkBare} ;;
  *) echo "unexpected ssh: $*" >&2; exit 2 ;;
esac
`, { mode: 0o700 });
  lab.gitAt(repo, "config", "core.sshCommand", ssh);
  lab.gitAt(repo, "config", "ssh.variant", "ssh");
  lab.gitAt(repo, "push", upstreamBare, "develop");
  lab.gitAt(repo, "push", forkBare, "develop");
  await mkdir(join(repo, ".githooks"));
  const hookLog = join(lab.root, "pre-push.log");
  await writeFile(join(repo, ".githooks", "pre-push"), `#!/bin/sh
echo "$1 $2" >> "$HOOK_LOG"
if [ "$1" != "fork" ]; then
  echo "refusing push to $1" >&2
  exit 1
fi
`, { mode: 0o700 });
  lab.gitAt(repo, "config", "core.hooksPath", join(repo, ".githooks"));
  await writeFile(join(repo, ".git", "info", "exclude"), ".worktrees/\n");

  const bin = join(lab.root, "bin");
  await mkdir(bin);
  const forge = join(lab.root, "forge.json");
  const ghLog = join(lab.root, "gh-log.jsonl");
  await writeFile(join(bin, "gh-axi"), `#!/usr/bin/env node
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const { encode } = require(${JSON.stringify(fileURLToPath(import.meta.resolve("@toon-format/toon")))});
const args = process.argv.slice(2);
const file = process.env.FIXTURE_FORGE;
const log = process.env.FIXTURE_GH_LOG;
const upstream = process.env.FIXTURE_UPSTREAM;
const fork = process.env.FIXTURE_FORK;
const record = (entry) => fs.appendFileSync(log, JSON.stringify(entry) + "\\n");
const stored = () => JSON.parse(fs.readFileSync(file, "utf8"));
const save = (pull) => { fs.writeFileSync(file, JSON.stringify(pull)); return pull; };
const print = (value) => console.log(encode(value));
const sha = (repo, branch) => execFileSync("git", ["--git-dir", repo, "rev-parse", "refs/heads/" + branch], {encoding: "utf8"}).trim();
const refresh = () => {
  if (!fs.existsSync(file)) return undefined;
  const pull = stored();
  pull.head.sha = sha(fork, pull.head.ref);
  return save(pull);
};
const baseRepo = "BlackBeltTechnology/pi-agent-dashboard";
const headRepo = "juicetin/pi-agent-dashboard";
const base = "/repos/" + baseRepo;
if (args[0] !== "api") process.exit(2);
if (args[1].startsWith(base + "/pulls?")) {
  const pull = refresh();
  record({method: "GET", path: args[1]});
  console.log(pull ? "[1]:\\n  - " + encode(pull).split("\\n").join("\\n    ") : "[]");
} else if (args[1] === "POST" && args[2] === base + "/pulls") {
  const val = (key) => args.find((arg) => arg.startsWith(key + "=")).slice(key.length + 1);
  const head = val("head");
  const branch = head.includes(":") ? head.split(":")[1] : head;
  const pull = {
    html_url: "https://github.com/" + baseRepo + "/pull/1", state: "open", draft: false, merged: false,
    merge_commit_sha: null, mergeable: true, mergeable_state: "clean",
    base: {ref: val("base"), sha: sha(upstream, val("base")), repo: {full_name: baseRepo}},
    head: {ref: branch, sha: sha(fork, branch), repo: {full_name: headRepo}},
  };
  record({method: "POST", path: args[2], base: val("base"), head, title: val("title")});
  save(pull);
  print(pull);
} else if (args[1] === base + "/pulls/1") {
  record({method: "GET", path: args[1]});
  print(refresh());
} else if (args[1].startsWith(base + "/pulls/1/reviews?")) {
  record({method: "GET", path: args[1]});
  print([]);
} else if (args[1].startsWith(base + "/pulls/1/comments?")) {
  record({method: "GET", path: args[1]});
  print([]);
} else if (args[1].startsWith("/repos/" + headRepo + "/commits/") && args[1].includes("/check-runs?")) {
  const shaValue = args[1].split("/commits/")[1].split("/check-runs")[0];
  record({method: "CHECK_RUNS", path: args[1]});
  print({total_count: 1, check_runs: [{name: "ci", head_sha: shaValue, status: "completed", conclusion: "success", app: 1}]});
} else if (args[1].startsWith("/repos/" + headRepo + "/commits/") && args[1].includes("/status?")) {
  const shaValue = args[1].split("/commits/")[1].split("/status")[0];
  record({method: "STATUS", path: args[1]});
  print({sha: shaValue, total_count: 0, statuses: []});
} else if (args[1].startsWith(base + "/branches/")) {
  record({method: "BRANCH", path: args[1]});
  print({protected: false, protection: {required_status_checks: {contexts: [], checks: []}}});
} else if (args[1].startsWith(base + "/rules/branches/")) {
  record({method: "RULES", path: args[1]});
  print([]);
} else {
  record({method: "UNKNOWN", path: args[1]});
  process.exit(3);
}
`, { mode: 0o700 });
  const env = {
    ...lab.env,
    PATH: `${bin}:${lab.env.PATH}`,
    FIXTURE_FORGE: forge,
    FIXTURE_GH_LOG: ghLog,
    FIXTURE_UPSTREAM: upstreamBare,
    FIXTURE_FORK: forkBare,
    HOOK_LOG: hookLog,
  };
  const restore = new Map(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of restore) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const worktrees = {
    async create() { throw new Error("NATIVE_POOL_CALLED"); },
    async list() {
      const out = git(repo, lab.env, "worktree", "list", "--porcelain");
      return out.split("\n\n").filter(Boolean).flatMap((block) => {
        const directory = /^worktree (.+)$/m.exec(block)?.[1];
        return directory ? [{ directory, strategy: "git" }] : [];
      });
    },
    async refresh() {},
    async remove({ directory }: { directory: string }) {
      git(repo, lab.env, "worktree", "remove", directory);
    },
  };
  const ctx = {
    worktree: worktrees,
    vcs: {
      async get() { throw new Error("not used"); },
      async status() { throw new Error("not used"); },
    },
  };
  const workspaces = new OpenCode2Worktrees(ctx as never, {
    repoRoot: repo, projectID: "fork-fixture", origin: upstreamURL, upstream: upstreamURL,
    pushRemote: { name: "fork", url: forkURL }, worktreeRoot: ".worktrees", github: true,
  });
  const taskID = "ses_forkprobe";
  const branch = "fm/fork-probe";
  const baseHead = await workspaces.baseHead("develop");
  const tree = await workspaces.create("fork-probe", branch, baseHead, taskID);
  assert.equal(tree.directory, join(repo, ".worktrees", taskID));
  await writeFile(join(tree.directory, "feature.txt"), "fork direct-PR\n");
  git(tree.directory, lab.env, "add", ".");
  git(tree.directory, lab.env, "commit", "-m", "Fork fixture change");
  const workerHead = git(tree.directory, lab.env, "rev-parse", "HEAD");
  const plan = await workspaces.plan({ strategy: "pr", branch, baseBranch: "develop", baseHead, workerHead });
  assert.equal(plan.baseRepository, "BlackBeltTechnology/pi-agent-dashboard");
  assert.equal(plan.headRepository, "juicetin/pi-agent-dashboard");
  const result = await workspaces.land(plan);
  assert.deepEqual(result, {
    head: workerHead, prURL: "https://github.com/BlackBeltTechnology/pi-agent-dashboard/pull/1",
    headRepository: "juicetin/pi-agent-dashboard", baseRepository: "BlackBeltTechnology/pi-agent-dashboard",
  });
  assert.equal(git(forkBare, lab.env, "rev-parse", `refs/heads/${branch}`), workerHead, "fork received the branch");
  assert.equal(git(upstreamBare, lab.env, "for-each-ref", "--format=%(refname)", "refs/heads/fm/"), "", "upstream has no worker branch");
  const pushes = await readFile(hookLog, "utf8");
  assert.ok(pushes.split("\n").filter(Boolean).every((line) => line.startsWith("fork ")), pushes);
  assert.ok(!pushes.includes("BlackBeltTechnology"), "pre-push never saw upstream");

  git(tree.directory, lab.env, "commit", "--allow-empty", "-m", "Follow-up");
  const followUp = git(tree.directory, lab.env, "rev-parse", "HEAD");
  const update = await workspaces.plan({ strategy: "pr", branch, baseBranch: "develop", baseHead, workerHead: followUp, previous: result });
  const updated = await workspaces.land(update);
  assert.equal(updated.head, followUp);
  assert.equal(updated.headRepository, "juicetin/pi-agent-dashboard");
  assert.equal(git(forkBare, lab.env, "rev-parse", `refs/heads/${branch}`), followUp);
  assert.equal(git(upstreamBare, lab.env, "for-each-ref", "--format=%(refname)", "refs/heads/fm/"), "");

  const reviewPlan = { ...update, workerHead: followUp, review: { url: result.prURL!, method: "squash" as const } };
  const review = await workspaces.review(reviewPlan);
  assert.deepEqual(review.blockers, []);
  const ghCalls = (await readFile(ghLog, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  const post = ghCalls.find((call) => call.method === "POST");
  assert.equal(post.path, "/repos/BlackBeltTechnology/pi-agent-dashboard/pulls", "PR is opened against upstream");
  assert.equal(post.head, `juicetin:${branch}`, "PR head names the fork owner");
  assert.ok(ghCalls.some((call) => call.method === "GET" && call.path.includes("head=juicetin%3Afm%2Ffork-probe")),
    "PR lookup is scoped to the fork owner's head");
  assert.ok(ghCalls.some((call) => call.method === "CHECK_RUNS" && call.path.startsWith(`/repos/juicetin/pi-agent-dashboard/commits/${followUp}/`)));
  assert.ok(!ghCalls.some((call) => String(call.path).includes(`/repos/BlackBeltTechnology/pi-agent-dashboard/commits/`)));
  const merged = { ...JSON.parse(await readFile(forge, "utf8")), merged: true, state: "closed", merge_commit_sha: followUp };
  await writeFile(forge, JSON.stringify(merged));
  const target = gitHubTarget(upstreamURL, { name: "fork", url: forkURL });
  const headOnly = { ...reviewPlan, baseRepository: undefined };
  assert.deepEqual(await mergePull(repo, headOnly, target), {
    head: followUp, prURL: result.prURL,
    headRepository: "juicetin/pi-agent-dashboard", baseRepository: "BlackBeltTechnology/pi-agent-dashboard",
  }, "an independently-set headRepository must not drop the base repository derived from the target");
  const baseOnly = { ...reviewPlan, headRepository: undefined };
  assert.deepEqual(await mergePull(repo, baseOnly, target), {
    head: followUp, prURL: result.prURL,
    headRepository: "juicetin/pi-agent-dashboard", baseRepository: "BlackBeltTechnology/pi-agent-dashboard",
  }, "an independently-set baseRepository must not drop the head repository derived from the target");

  await workspaces.remove(tree.directory);
  assert.equal(git(repo, lab.env, "worktree", "list", "--porcelain").includes(taskID), false);
});
