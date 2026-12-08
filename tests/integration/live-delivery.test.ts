import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { decode } from "@toon-format/toon";
import type { OpenCodeClient } from "@opencode/client";
import { modelFixture } from "./model.ts";
import { copyPlugin, eventually, fixture } from "./server.ts";

const model = { providerID: "fixture", id: "fixture" };
const slug = process.env.FIRSTMATE_LIVE_GITHUB_REPO ?? "juicetin/firstmate-opencode2-fixtures";
const owner = slug.split("/")[0]!;
const origin = process.env.FIRSTMATE_LIVE_GITHUB_ORIGIN ?? `git@github.com:${slug}.git`;
const live = process.env.FIRSTMATE_LIVE_GITHUB === "1";
const sshKey = process.env.FIRSTMATE_LIVE_SSH_KEY ?? join(homedir(), ".ssh", "id_rsa");
const sshKnownHosts = process.env.FIRSTMATE_LIVE_SSH_KNOWN_HOSTS ?? join(homedir(), ".ssh", "known_hosts");
const ssh = `ssh -i ${sshKey} -o IdentitiesOnly=yes -o UserKnownHostsFile=${sshKnownHosts}`;

function realGit(directory: string, ...args: string[]) {
  return execFileSync("git", args, {
    cwd: directory, encoding: "utf8",
    env: { ...process.env, GIT_SSH_COMMAND: ssh },
  }).trim();
}

function gh(path: string, jq: string) {
  return decode(execFileSync("gh-axi", ["api", path, "--hostname", "github.com", "--full", "--jq", jq], {
    encoding: "utf8",
  })) as any;
}

async function action(client: OpenCodeClient, sessionID: string, name: string, args: Record<string, unknown> = {}) {
  const prompt = await client.session.prompt({
    sessionID, text: `FIRSTMATE_FIXTURE_ACTION ${JSON.stringify([{ name, args }])}`, delivery: "queue",
  });
  return eventually(async () => {
    const messages = await client.session.context({ sessionID });
    const start = messages.findIndex(({ id }) => id === prompt.id);
    assert.ok(start >= 0);
    for (const message of messages.slice(start + 1)) {
      if (message.type === "user") break;
      if (message.type !== "assistant") continue;
      for (const part of message.content) {
        if (part.type !== "tool" || part.name !== name) continue;
        if (part.state.status === "error") return { failure: JSON.stringify(part.state.error) };
        if (part.state.status === "completed" && part.state.content[0]?.type === "text") {
          return JSON.parse(part.state.content[0].text) as Record<string, unknown>;
        }
      }
    }
    assert.fail(`${name} not completed`);
  }, 20_000);
}

test("live direct-PR publication resumes an interrupted delivery, merges, and cleans remote refs", {
  skip: !live, timeout: 900_000,
}, async (t) => {
  const lab = await fixture();
  const provider = await modelFixture();
  let server: Awaited<ReturnType<typeof lab.start>> | undefined;
  const suffix = randomUUID().replaceAll("-", "").slice(0, 10);
  const baseBranch = `fixture/direct-base-${suffix}`;
  const workRoot = join(lab.root, "live-project");
  let workerBranch = "";
  let pull = 0;
  t.after(async () => {
    await server?.stop();
    await provider.stop();
    try {
      if (pull) {
        const state = gh(`/repos/${slug}/pulls/${pull}`, "{state}") as { state: string };
        if (state.state === "open") {
          execFileSync("gh-axi", ["api", "PATCH", `/repos/${slug}/pulls/${pull}`, "--hostname", "github.com",
            "--field", "state=closed"], { encoding: "utf8" });
        }
      }
    } catch {}
    for (const branch of [workerBranch, baseBranch].filter(Boolean)) {
      try { realGit(workRoot, "push", origin, "--delete", branch); } catch {}
    }
    await lab.dispose();
  });
  realGit(lab.root, "clone", process.cwd(), workRoot);
  realGit(workRoot, "remote", "set-url", "origin", origin);
  realGit(workRoot, "switch", "-c", baseBranch);
  realGit(workRoot, "push", origin, `${baseBranch}:${baseBranch}`);

  const parentID = `ses_${randomUUID().replaceAll("-", "")}`;
  const neutral = join(lab.root, "neutral");
  const configDir = join(lab.env.XDG_CONFIG_HOME, "opencode");
  const plugin = await copyPlugin(lab.root);
  await Promise.all([mkdir(neutral), mkdir(configDir, { recursive: true })]);
  const bin = join(lab.root, "bin");
  await mkdir(bin);
  const delayFile = join(lab.root, "delay-post");
  const marker = join(lab.root, "post-waiting");
  const abort = join(lab.root, "post-abort");
  const realGhAxi = execFileSync("which", ["gh-axi"], { encoding: "utf8" }).trim();
  await writeFile(delayFile, "delay");
  await writeFile(join(bin, "gh-axi"), `#!/usr/bin/env node
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const args = process.argv.slice(2);
const run = () => {
  const child = spawn(${JSON.stringify(realGhAxi)}, args, { stdio: "inherit", env: process.env });
  child.on("exit", (code) => process.exit(code ?? 1));
};
if (fs.existsSync(${JSON.stringify(delayFile)}) && args[0] === "api" && args[1] === "POST" && /\\/pulls$/.test(args[2] || "")) {
  fs.writeFileSync(${JSON.stringify(marker)}, "waiting");
  const timer = setInterval(() => {
    if (fs.existsSync(${JSON.stringify(abort)})) { clearInterval(timer); process.exit(1); }
  }, 100);
} else run();
`, { mode: 0o700 });
  lab.env.PATH = `${bin}:${lab.env.PATH}`;
  lab.env.HOME = process.env.HOME!;
  Object.assign(lab.env, {
    GH_TOKEN: execFileSync("gh", ["auth", "token"], { encoding: "utf8" }).trim(),
    GIT_SSH_COMMAND: ssh,
    GIT_CONFIG_GLOBAL: "/dev/null",
  });
  const configFile = join(configDir, "opencode.json");
  const configure = () => writeFile(configFile, JSON.stringify({
    plugins: [{ package: plugin, options: { fleet_directory: neutral, fleet_liaison_id: parentID } }],
    model: "fixture/fixture",
    providers: {
      fixture: {
        name: "Local scripted fixture", env: ["FIRSTMATE_TEST_MODEL_KEY"],
        package: "@opencode/ai/providers/openai-compatible", settings: { baseURL: provider.baseURL },
        models: { fixture: { name: "Scripted fixture", capabilities: { tools: true }, limit: { context: 32768, output: 4096 } } },
      },
    },
  }));
  await configure();
  const environment = () => ({ FIRSTMATE_TEST_MODEL_KEY: "fixture-only", OPENCODE_CONFIG: configFile });
  server = await lab.start(environment(), neutral);
  let client = server.client;
  await client.session.create({ id: parentID, location: { directory: neutral }, agent: "liaison", model });
  const call = (name: string, args?: Record<string, unknown>) => action(client, parentID, name, args);
  const approve = async (proposal: Record<string, unknown>, expected = "applied") => {
    assert.equal(proposal.state, "pending", JSON.stringify(proposal));
    await client.session.form.reply({ sessionID: parentID, formID: String(proposal.id), answer: { approve: true } });
    const decision = await call("fleet_decision", { id: proposal.id });
    assert.equal(decision.state, expected, JSON.stringify(decision));
    return decision;
  };
  await approve(await call("fleet_project", {
    key: "live", root: workRoot, base: baseBranch, capacity: 1, mode: "direct-PR", forge: "github",
    origin, yolo: false, mergeMethod: "squash", model,
  }));
  const task = await call("fleet_intake", {
    project: "live", slug: `direct-${suffix}`, kind: "ship", intent: "FIRSTMATE_FLEET_SHIP",
    authority: "Operator authorized the live direct-PR fixture.",
  });
  const dispatched = await call("fleet_dispatch", { id: task.id });
  assert.equal(dispatched.status, "running", JSON.stringify(dispatched));
  const ready = await eventually(async () => {
    const state = await call("fleet_status", { id: task.id });
    assert.equal(state.status, "complete", JSON.stringify(state));
    return state;
  }, 60_000);
  workerBranch = String(ready.branch);

  const proposal = await call("fleet_publish", { id: task.id, head: ready.head });
  assert.equal(proposal.state, "pending", JSON.stringify(proposal));
  await client.session.form.reply({ sessionID: parentID, formID: String(proposal.id), answer: { approve: true } });
  const interrupted = action(client, parentID, "fleet_decision", { id: proposal.id }).catch(() => undefined);
  await eventually(async () => assert.ok(existsSync(marker)), 60_000);
  await server.stop();
  await writeFile(abort, "abort");
  await interrupted;
  assert.equal(realGit(workRoot, "ls-remote", "--refs", "origin", `refs/heads/${workerBranch}`),
    `${ready.head}\trefs/heads/${workerBranch}`, "the interrupted publication left its pushed head");

  await rm(delayFile, { force: true });
  await rm(abort, { force: true });
  server = await lab.start(environment(), neutral);
  client = server.client;
  const published = async () => {
    const state = await call("fleet_status", { id: task.id });
    assert.equal(state.status, "review", JSON.stringify(state));
    return state;
  };
  let resumed: Record<string, unknown>;
  try {
    resumed = await eventually(published, 20_000);
  } catch {
    const prior = await call("fleet_decision", { id: proposal.id });
    if (prior.state !== "applied") await approve(await call("fleet_publish", { id: task.id, head: ready.head }));
    resumed = await eventually(published, 90_000);
  }
  pull = Number(String(resumed.prURL).split("/").pop());
  assert.ok(pull > 0, String(resumed.prURL));
  const pulls = gh(`/repos/${slug}/pulls?state=all&head=${owner}:${workerBranch}`, "map({number, state})") as { number: number }[];
  assert.deepEqual(pulls, [{ number: pull, state: "open" }], "recovery created exactly one pull request");

  const green = await (async () => {
    const deadline = Date.now() + 600_000;
    for (;;) {
      const review = await call("fleet_forge", { id: task.id }) as {
        blockers?: string[]; checks?: { name: string; result: string }[]; failure?: string;
      };
      if (review.blockers && review.checks?.some(({ result }) => result === "success") && !review.blockers.length) {
        return review as { blockers: string[]; checks: { name: string; result: string }[] };
      }
      if (Date.now() >= deadline) assert.fail(JSON.stringify(review));
      await wait(20_000);
    }
  })();
  const landed = await approve(await call("fleet_land", { id: task.id, head: resumed.head }));
  assert.equal(landed.state, "applied", JSON.stringify(landed));
  const cleaned = await call("fleet_status", { id: task.id });
  assert.equal(cleaned.status, "cleaned", JSON.stringify(cleaned));
  assert.ok((await client.session.get({ sessionID: String(task.id) })).time.archived);
  const merged = gh(`/repos/${slug}/pulls/${pull}`, "{state, merged, merge_commit_sha}") as {
    state: string; merged: boolean; merge_commit_sha: string;
  };
  assert.equal(merged.state, "closed");
  assert.equal(merged.merged, true);
  realGit(workRoot, "push", origin, "--delete", workerBranch);
  assert.equal(realGit(workRoot, "ls-remote", "--refs", "origin", `refs/heads/${workerBranch}`), "",
    "the remote worker branch is gone");
  workerBranch = "";
  t.diagnostic(JSON.stringify({
    baseBranch, pull: `https://github.com/${slug}/pull/${pull}`, mergeCommit: merged.merge_commit_sha,
    interruptedHead: ready.head, resumedHead: resumed.head, greenChecks: green.checks,
    remoteBranchDeleted: true, sessionArchived: true,
  }));
});
