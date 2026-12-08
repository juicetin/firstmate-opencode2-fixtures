import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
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
const live = process.env.FIRSTMATE_LIVE_PIPELINE === "1";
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
  }, 30_000);
}

test("live no-mistakes start, gate, restart resume, publication and merge use the native pipeline", {
  skip: !live, timeout: 2_400_000,
}, async (t) => {
  const lab = await fixture();
  const provider = await modelFixture();
  let server: Awaited<ReturnType<typeof lab.start>> | undefined;
  const suffix = randomUUID().replaceAll("-", "").slice(0, 10);
  const workRoot = join(lab.root, "pipeline-project");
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
    if (workerBranch) {
      try { realGit(workRoot, "push", origin, "--delete", workerBranch); } catch {}
    }
    await lab.dispose();
  });
  realGit(lab.root, "clone", `git@github.com:${slug}.git`, workRoot);
  realGit(workRoot, "config", "user.name", "Firstmate Live Fixture");
  realGit(workRoot, "config", "user.email", "firstmate@example.invalid");
  execFileSync("no-mistakes", ["init"], {
    cwd: workRoot, encoding: "utf8",
    env: { ...process.env, GIT_SSH_COMMAND: ssh },
  });
  const parentID = `ses_${randomUUID().replaceAll("-", "")}`;
  const neutral = join(lab.root, "neutral");
  const configDir = join(lab.env.XDG_CONFIG_HOME, "opencode");
  const plugin = await copyPlugin(lab.root);
  await Promise.all([mkdir(neutral), mkdir(configDir, { recursive: true })]);
  Object.assign(lab.env, {
    HOME: process.env.HOME!,
    NM_HOME: process.env.NM_HOME ?? join(homedir(), ".no-mistakes"),
    GH_TOKEN: execFileSync("gh", ["auth", "token"], { encoding: "utf8" }).trim(),
    GIT_SSH_COMMAND: ssh,
    GIT_CONFIG_GLOBAL: "/dev/null",
  });
  const configFile = join(configDir, "opencode.json");
  await writeFile(configFile, JSON.stringify({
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
  const environment = { FIRSTMATE_TEST_MODEL_KEY: "fixture-only", OPENCODE_CONFIG: configFile };
  server = await lab.start(environment, neutral);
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
    key: "pipeline", root: workRoot, base: "main", capacity: 1, mode: "no-mistakes", forge: "github",
    origin, yolo: false, mergeMethod: "squash", model,
  }));
  const task = await call("fleet_intake", {
    project: "pipeline", slug: `pipeline-${suffix}`, kind: "ship",
    intent: `FIRSTMATE_FLEET_SHIP LIVE_FILE=live-${suffix}.js LIVE_UNSAFE=1`,
    authority: "Operator authorized the live no-mistakes fixture.",
  });
  await call("fleet_dispatch", { id: task.id });
  const ready = await eventually(async () => {
    const state = await call("fleet_status", { id: task.id });
    assert.equal(state.status, "complete", JSON.stringify(state));
    return state;
  }, 90_000);
  workerBranch = String(ready.branch);
  await approve(await call("fleet_validate", { id: task.id, head: ready.head }));
  const gateState = async () => {
    const state = await call("fleet_status", { id: task.id }) as {
      validationDrive?: { drive?: unknown; update?: { run?: { id: string }; gate?: { step: string; findings: { id: string }[] }; outcome?: string; error?: string } };
    };
    const drive = state.validationDrive;
    if (drive?.update?.error) assert.fail(JSON.stringify(drive.update));
    return drive;
  };
  const firstGate = await eventually(async () => {
    const drive = await gateState();
    assert.ok(drive?.update?.gate, JSON.stringify(drive));
    return drive;
  }, 900_000);
  const runID = firstGate.update!.run!.id;

  await server.stop();
  server = await lab.start(environment, neutral);
  client = server.client;
  const reattached = await call("fleet_validate_resume", { id: task.id, run: runID });
  assert.ok(reattached.id, JSON.stringify(reattached));
  const resumedGate = await eventually(async () => {
    const drive = await gateState();
    assert.equal(drive?.drive, undefined, JSON.stringify(drive));
    assert.equal(drive?.update?.gate?.step, firstGate.update!.gate!.step);
    return drive;
  }, 300_000);
  assert.deepEqual(resumedGate.update!.gate, firstGate.update!.gate, "reattach did not answer or replace the gate");

  const answered = new Set<string>();
  const outcome = await (async () => {
    const deadline = Date.now() + 1_800_000;
    for (;;) {
      const drive = await gateState();
      const gate = drive?.update?.gate;
      if (gate) {
        const key = `${drive!.update!.run!.id}:${gate.step}:${gate.findings.map(({ id }) => id).join(",")}`;
        if (!answered.has(key)) {
          answered.add(key);
          await approve(await call("fleet_validate_answer", { id: task.id, action: "approve" }));
        }
      } else if (drive?.update?.outcome) {
        return drive.update.outcome;
      }
      if (Date.now() >= deadline) assert.fail(JSON.stringify(drive));
      await wait(3_000);
    }
  })();
  assert.equal(outcome, "checks-passed");
  const reviewed = await eventually(async () => {
    const state = await call("fleet_status", { id: task.id });
    assert.equal(state.status, "review", JSON.stringify(state));
    assert.ok(state.prURL, JSON.stringify(state));
    return state;
  }, 120_000);
  pull = Number(String(reviewed.prURL).split("/").pop());
  assert.ok(pull > 0, String(reviewed.prURL));
  const pipeline = await call("fleet_pipeline", { id: task.id, run: runID }) as { run: { id: string; head: string } };
  assert.equal(pipeline.run.id, runID);
  const green = await (async () => {
    const deadline = Date.now() + 300_000;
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
  await approve(await call("fleet_land", { id: task.id, head: reviewed.head }));
  const cleaned = await call("fleet_status", { id: task.id });
  assert.equal(cleaned.status, "cleaned", JSON.stringify(cleaned));
  assert.ok((await client.session.get({ sessionID: String(task.id) })).time.archived);
  const merged = gh(`/repos/${slug}/pulls/${pull}`, "{state, merged, merge_commit_sha}") as {
    state: string; merged: boolean; merge_commit_sha: string;
  };
  assert.equal(merged.merged, true);
  const remaining = realGit(workRoot, "ls-remote", "--refs", "origin", `refs/heads/${workerBranch}`);
  if (remaining) realGit(workRoot, "push", origin, "--delete", workerBranch);
  assert.equal(realGit(workRoot, "ls-remote", "--refs", "origin", `refs/heads/${workerBranch}`), "");
  workerBranch = "";
  t.diagnostic(JSON.stringify({
    run: runID, firstGate: firstGate.update!.gate, resumedGate: resumedGate.update!.gate,
    answeredGates: [...answered], outcome, pull: `https://github.com/${slug}/pull/${pull}`,
    mergeCommit: merged.merge_commit_sha, checks: green.checks, remoteBranchDeleted: true,
  }));
});
