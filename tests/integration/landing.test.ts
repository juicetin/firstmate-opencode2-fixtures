import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { mergePull, mergedPull, readComments, readReview } from "../../src/adapters/opencode2/github.ts";
import { MERGE_QUEUE_BLOCKER } from "../../src/domain/merge-handoff.ts";
import { ReviewMismatchError } from "../../src/ports/workspace-provider.ts";
import { OpenCode2Worktrees } from "../../src/adapters/opencode2/worktrees.ts";
import { fixture } from "./server.ts";

test("native fixture worktrees land ff, squash and PR without touching a real forge", { timeout: 45_000 }, async (t) => {
  const lab = await fixture();
  const server = await lab.start();
  t.after(async () => { await server.stop(); await lab.dispose(); });
  const { client } = server;
  const root = await client.location.get({ location: { directory: lab.repo } });
  const workspaces = new OpenCode2Worktrees(client, { repoRoot: lab.repo, projectID: root.project.id });
  const env = {
    ...lab.env, GIT_CONFIG_COUNT: "0", GIT_CONFIG_GLOBAL: join(lab.root, ".gitconfig"),
    PATH: `${join(lab.root, "bin")}:${lab.env.PATH}`, FIXTURE_FORGE: join(lab.root, "pull.json"),
    FIXTURE_RULES: join(lab.root, "merge-queue-rule"),
  };
  const restore = new Map(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of restore) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const gitAt = (directory: string, ...args: string[]) =>
    execFileSync("git", args, { cwd: directory, env, encoding: "utf8" }).trim();
  const remote = join(lab.root, "origin.git");
  gitAt(lab.root, "init", "--bare", "-b", "main", remote);
  lab.git("remote", "add", "origin", "https://github.com/fixture/landing.git");
  lab.git("config", `url.file://${remote}.insteadOf`, "https://github.com/fixture/landing.git");
  await mkdir(join(lab.root, "bin"));
  await writeFile(join(lab.root, "bin", "gh-axi"), `#!/usr/bin/env node
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const { encode } = require(${JSON.stringify(fileURLToPath(import.meta.resolve("@toon-format/toon")))});
const args = process.argv.slice(2);
const file = process.env.FIXTURE_FORGE;
if (args[0] !== "api") process.exit(2);
const stored = () => JSON.parse(fs.readFileSync(file, "utf8"));
const print = (value) => console.log(encode(value));
if (args[1].startsWith("/repos/fixture/landing/pulls?")) {
  const query = new URLSearchParams(args[1].split("?")[1]);
  const pulls = fs.existsSync(file) ? [JSON.parse(fs.readFileSync(file, "utf8"))] : [];
  for (const pull of pulls) if (pull.state === "open") {
    pull.head.sha = execFileSync("git", ["ls-remote", "--refs", "origin", "refs/heads/" + pull.head.ref], {encoding: "utf8"}).split("\\t")[0];
    fs.writeFileSync(file, JSON.stringify(pull));
  }
  const matches = pulls.filter((pull) => ["all", pull.state].includes(query.get("state") || "open") &&
    (!query.has("base") || query.get("base") === pull.base.ref));
  const rows = matches.map((pull) => "  - " + encode(pull).split("\\n").join("\\n    "));
  console.log(rows.length ? "[" + rows.length + "]:\\n" + rows.join("\\n") : "[]");
} else if (args[1] === "POST" && args[2] === "/repos/fixture/landing/pulls") {
  const val = (key) => args.find((arg) => arg.startsWith(key + "=")).slice(key.length + 1);
  const sha = (branch) => execFileSync("git", ["ls-remote", "--refs", "origin", "refs/heads/" + branch], {encoding: "utf8"}).split("\\t")[0];
  const base = val("base"), head = val("head");
  const pull = {html_url: "https://github.com/fixture/landing/pull/1", state: "open",
    draft: false, merged: false, mergeable: true, mergeable_state: "clean", merge_commit_sha: null,
    base: {ref: base, sha: sha(base), repo: {full_name: "fixture/landing"}},
    head: {ref: head, sha: sha(head), repo: {full_name: "fixture/landing"}}};
  fs.writeFileSync(file, JSON.stringify(pull));
  print(pull);
} else if (args[1] === "/repos/fixture/landing/pulls/1") {
  print(stored());
} else if (args[1].startsWith("/repos/fixture/landing/pulls/1/reviews?")) {
  const page = Number(new URLSearchParams(args[1].split("?")[1]).get("page"));
  const verdicts = stored().requested ? page === 1
    ? Array.from({length: 100}, (_, id) => ({id, state: "APPROVED", user: "a", body: ""}))
    : [{id: 100, state: "CHANGES_REQUESTED", user: "a", body: "Not yet."}] : [];
  print(verdicts);
} else if (args[1].startsWith("/repos/fixture/landing/pulls/1/comments?")) {
  print([{id: 7, user: "b", path: "pr.txt", line: 3, original_line: 3, body: "Name this better."},
    {id: 8, user: "b", path: "pr.txt", line: null, original_line: 9, body: "Name this better."}]);
} else if (args[1].includes("/check-runs?")) {
  const pull = stored();
  const checks = pull.reported ? [{name: "validate", head_sha: pull.head.sha,
    status: "completed", conclusion: pull.reported, app: 42}] : [];
  print({total_count: checks.length, check_runs: checks});
} else if (args[1].includes("/status?")) {
  print({sha: stored().head.sha, total_count: 0, statuses: []});
} else if (args[1].startsWith("/repos/fixture/landing/rules/branches/")) {
  const rules = [{type: "required_status_checks", parameters: {required_status_checks: [{context: "validate", integration_id: 42}]}}];
  if (fs.existsSync(process.env.FIXTURE_RULES)) rules.push({type: "merge_queue"});
  print(rules);
} else if (args[1].startsWith("/repos/fixture/landing/branches/")) {
  print({protected: true, protection: {required_status_checks: {contexts: [], checks: []}}});
} else if (args[1] === "PUT" && args[2] === "/repos/fixture/landing/pulls/1/merge") {
  const pull = stored();
  if (!args.includes("sha=" + pull.head.sha) || pull.reported !== "success") process.exit(5);
  const merged = {...pull, merged: true, state: "closed", merge_commit_sha: pull.head.sha};
  fs.writeFileSync(file, JSON.stringify(merged));
  print({merged: true, sha: merged.merge_commit_sha});
} else {
  process.exit(3);
}
`, { mode: 0o700 });
  for (const strategy of ["ff", "squash", "pr"] as const) {
    const baseHead = await workspaces.baseHead("main");
    const branch = `fm/${strategy}`;
    const tree = await workspaces.create(strategy, branch, baseHead);
    await writeFile(join(tree.directory, `${strategy}.txt`), "fixture\n");
    assert.equal((await workspaces.inspect(tree.directory, baseHead))?.clean, false);
    await assert.rejects(workspaces.remove(tree.directory));
    gitAt(tree.directory, "add", ".");
    gitAt(tree.directory, "commit", "-m", "Fixture change");
    if (strategy === "squash") gitAt(tree.directory, "commit", "--allow-empty", "-m", "Another commit");
    const snapshot = await workspaces.inspect(tree.directory, baseHead);
    assert.ok(snapshot?.clean);
    assert.deepEqual(snapshot.changedFiles, [`${strategy}.txt`]);
    assert.equal(snapshot.commitCount, strategy === "squash" ? 2 : 1);
    if (strategy === "pr") gitAt(lab.repo, "push", "origin", "main");
    const plan = await workspaces.plan({ strategy, branch, baseBranch: "main", baseHead, workerHead: snapshot.head });
    assert.equal(await workspaces.landed(plan), undefined);
    const result = await workspaces.land(plan);
    assert.equal(result.head, plan.resultHead);
    assert.deepEqual(await workspaces.landed(plan), result);
    if (strategy === "pr") {
      assert.equal(result.prURL, "https://github.com/fixture/landing/pull/1");
      assert.equal(await workspaces.baseHead("main"), baseHead);
      const origin = "https://github.com/fixture/landing.git";
      gitAt(tree.directory, "commit", "--allow-empty", "-m", "Review follow-up");
      const followUp = gitAt(tree.directory, "rev-parse", "HEAD");
      const update = await workspaces.plan({
        strategy, branch, baseBranch: "main", baseHead, workerHead: followUp, previous: result,
      });
      assert.equal(await workspaces.landed(update), undefined, "the forge still shows the previous head");
      assert.deepEqual(await workspaces.land(update), { head: followUp, prURL: result.prURL });
      assert.equal(gitAt(remote, "rev-parse", `refs/heads/${branch}`), followUp);
      plan.workerHead = plan.resultHead = result.head = followUp;
      const review = { ...plan, review: { url: result.prURL, method: "squash" as const } };
      await assert.rejects(readReview(lab.repo, review, origin), /effective GitHub origin/i);
      lab.git("config", "--unset", `url.file://${remote}.insteadOf`);
      assert.deepEqual((await readReview(lab.repo, review, origin)).blockers, ["Required check missing at this head: validate"]);
      assert.equal(await mergedPull(lab.repo, review, origin), undefined, "publication alone does not prove a merge");
      const published = JSON.parse(await readFile(env.FIXTURE_FORGE, "utf8"));
      await writeFile(env.FIXTURE_FORGE, JSON.stringify({ ...published, reported: "failure" }));
      await assert.rejects(mergePull(lab.repo, review, origin), /validate: failure/);
      await writeFile(env.FIXTURE_FORGE, JSON.stringify({ ...published, reported: "success", draft: true }));
      await assert.rejects(mergePull(lab.repo, review, origin), /draft/);
      await writeFile(env.FIXTURE_FORGE, JSON.stringify({ ...published, reported: "success" }));
      await writeFile(env.FIXTURE_FORGE, JSON.stringify({ ...published, reported: "success", requested: true }));
      const requested = await readReview(lab.repo, review, origin);
      assert.deepEqual([requested.blockers, requested.changesRequested], [[], true], "no required-review rule blocks this");
      await assert.rejects(mergePull(lab.repo, review, origin), /requested changes/);
      assert.deepEqual((await readComments(lab.repo, review, origin)).map(({ id, source, text }) => [id, source, text]), [
        ["review:100", "GitHub review 100 (CHANGES_REQUESTED) by a", "Not yet."],
        ["comment:7", "GitHub comment 7 by b on pr.txt:3", "Name this better."],
        ["comment:8", "GitHub comment 8 by b on pr.txt:9 (outdated)", "Name this better."],
      ]);
      await assert.rejects(readReview(lab.repo, { ...review, workerHead: baseHead }, origin), ReviewMismatchError);
      await writeFile(env.FIXTURE_FORGE, JSON.stringify({ ...published, reported: "success" }));
      await writeFile(env.FIXTURE_RULES, "");
      const queued = await readReview(lab.repo, review, origin);
      assert.deepEqual(queued.requiredChecks, [{ name: "validate", producer: 42 }]);
      assert.deepEqual(queued.blockers, [MERGE_QUEUE_BLOCKER]);
      await assert.rejects(mergePull(lab.repo, review, origin), /Merge queue/);
      await rm(env.FIXTURE_RULES);
      assert.deepEqual(await mergePull(lab.repo, review, origin), result);
      assert.deepEqual(await mergedPull(lab.repo, review, origin), result);
    } else {
      assert.equal(await workspaces.baseHead("main"), plan.resultHead);
      assert.equal(lab.git("rev-list", "--count", `${baseHead}..HEAD`), "1");
      lab.git("commit", "--allow-empty", "-m", "Later base work");
      assert.deepEqual(await workspaces.landed(plan), result, "an advanced base still contains the landing");
    }
    await workspaces.remove(tree.directory);
    assert.equal(await workspaces.inspect(tree.directory, baseHead), undefined);
  }
  const checked = await workspaces.create("checked", "fm/checked", await workspaces.baseHead("main"));
  for (const [script, outcome] of [["true", "passed"], ["false", "failed"], ["false | cat", "failed"], ["false\ntrue", "failed"],
    ["head -c 9000000 /dev/zero", "exceeded the output limit"]] as const) {
    assert.equal(await workspaces.validate(checked.directory, script), outcome, script);
  }
  await workspaces.remove(checked.directory);
  const upstream = "git@github.com:fixture/landing.git";
  const mirror = join(lab.root, "mirror.git");
  gitAt(lab.root, "clone", "--bare", lab.repo, mirror);
  lab.git("remote", "set-url", "origin", upstream);
  lab.git("config", "core.sshCommand", `sh -c 'exec git-upload-pack ${mirror}' --`);
  lab.git("config", "ssh.variant", "ssh");
  const following = new OpenCode2Worktrees(client, { repoRoot: lab.repo, projectID: root.project.id, upstream });
  const merged = gitAt(mirror, "commit-tree", "main^{tree}", "-p", "main", "-m", "Merged on the forge");
  gitAt(mirror, "update-ref", "refs/heads/main", merged);
  await following.sync("main");
  assert.equal(await following.baseHead("main"), merged);
  lab.git("commit", "--allow-empty", "-m", "Local-only divergence");
  const diverged = gitAt(mirror, "commit-tree", "main^{tree}", "-p", "main", "-m", "Another forge merge");
  gitAt(mirror, "update-ref", "refs/heads/main", diverged);
  await assert.rejects(following.sync("main"), /diverged/);
  const baseHead = await workspaces.baseHead("main");
  const unapplied = lab.git("commit-tree", `${baseHead}^{tree}`, "-p", baseHead, "-m", "Never landed");
  lab.git("commit", "--allow-empty", "-m", "Unrelated base work");
  assert.equal(await workspaces.landed({
    strategy: "ff", branch: "fm/unapplied", baseBranch: "main", baseHead, workerHead: unapplied, resultHead: unapplied,
  }), undefined);
});
