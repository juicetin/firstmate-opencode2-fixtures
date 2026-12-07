import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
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
if (args[1].startsWith("/repos/fixture/landing/pulls?")) {
  const query = new URLSearchParams(args[1].split("?")[1]);
  const pulls = fs.existsSync(file) ? [JSON.parse(fs.readFileSync(file, "utf8"))] : [];
  const matches = pulls.filter((pull) => ["all", pull.state].includes(query.get("state") || "open") &&
    (!query.has("base") || query.get("base") === pull.base.ref));
  const rows = matches.map((pull) => "  - " + encode(pull).split("\\n").join("\\n    "));
  console.log(rows.length ? "[" + rows.length + "]:\\n" + rows.join("\\n") : "[]");
} else if (args[1] === "POST" && args[2] === "/repos/fixture/landing/pulls") {
  const val = (key) => args.find((arg) => arg.startsWith(key + "=")).slice(key.length + 1);
  const sha = (branch) => execFileSync("git", ["ls-remote", "--refs", "origin", "refs/heads/" + branch], {encoding: "utf8"}).split("\\t")[0];
  const base = val("base"), head = val("head");
  const pull = {html_url: "https://github.com/fixture/landing/pull/1", state: "open",
    base: {ref: base, sha: sha(base)}, head: {ref: head, sha: sha(head), repo: {full_name: "fixture/landing"}}};
  fs.writeFileSync(file, JSON.stringify(pull));
  console.log(encode(pull));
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
      const merged = { ...JSON.parse(await readFile(env.FIXTURE_FORGE, "utf8")), state: "closed" };
      await writeFile(env.FIXTURE_FORGE, JSON.stringify(merged));
      assert.deepEqual(await workspaces.landed(plan), result, "a merged PR still proves the landing");
    } else {
      assert.equal(await workspaces.baseHead("main"), plan.resultHead);
      assert.equal(lab.git("rev-list", "--count", `${baseHead}..HEAD`), "1");
      lab.git("commit", "--allow-empty", "-m", "Later base work");
      assert.deepEqual(await workspaces.landed(plan), result, "an advanced base still contains the landing");
    }
    await workspaces.remove(tree.directory);
    assert.equal(await workspaces.inspect(tree.directory, baseHead), undefined);
  }
  const baseHead = await workspaces.baseHead("main");
  const unapplied = lab.git("commit-tree", `${baseHead}^{tree}`, "-p", baseHead, "-m", "Never landed");
  lab.git("commit", "--allow-empty", "-m", "Unrelated base work");
  assert.equal(await workspaces.landed({
    strategy: "ff", branch: "fm/unapplied", baseBranch: "main", baseHead, workerHead: unapplied, resultHead: unapplied,
  }), undefined);
});
