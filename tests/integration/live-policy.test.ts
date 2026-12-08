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
const origin = process.env.FIRSTMATE_LIVE_GITHUB_ORIGIN ?? `git@github.com:${slug}.git`;
const live = process.env.FIRSTMATE_LIVE_POLICY === "1";
const sshKey = process.env.FIRSTMATE_LIVE_SSH_KEY ?? join(homedir(), ".ssh", "id_rsa");
const sshKnownHosts = process.env.FIRSTMATE_LIVE_SSH_KNOWN_HOSTS ?? join(homedir(), ".ssh", "known_hosts");
const ssh = `ssh -i ${sshKey} -o IdentitiesOnly=yes -o UserKnownHostsFile=${sshKnownHosts}`;

function realGit(directory: string, ...args: string[]) {
  return execFileSync("git", args, {
    cwd: directory, encoding: "utf8",
    env: { ...process.env, GIT_SSH_COMMAND: ssh },
  }).trim();
}

function api(method: string, path: string, body?: unknown) {
  const args = ["api", method, path, "--hostname", "github.com", "--full"];
  if (body !== undefined) {
    const file = join("/tmp/opencode", `ruleset-${randomUUID()}.json`);
    execFileSync("bash", ["-c", `cat > ${file}`], { input: JSON.stringify(body) });
    args.push("--input", file);
  }
  return execFileSync("gh-axi", args, { encoding: "utf8" });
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

test("live GitHub required-check and merge-queue boundaries stay explicit", {
  skip: !live, timeout: 900_000,
}, async (t) => {
  const lab = await fixture();
  const provider = await modelFixture();
  let server: Awaited<ReturnType<typeof lab.start>> | undefined;
  const suffix = randomUUID().replaceAll("-", "").slice(0, 10);
  const baseBranch = `fixture/policy-base-${suffix}`;
  const workRoot = join(lab.root, "policy-project");
  let workerBranch = "";
  let ruleset = 0;
  let pull = 0;
  t.after(async () => {
    await server?.stop();
    await provider.stop();
    try { if (ruleset) api("DELETE", `/repos/${slug}/rulesets/${ruleset}`); } catch {}
    try {
      if (pull) {
        const state = JSON.parse(execFileSync("gh", ["api", `/repos/${slug}/pulls/${pull}`, "--jq", "{state}"], { encoding: "utf8" }));
        if (state.state === "open") execFileSync("gh", ["api", "-X", "PATCH", `/repos/${slug}/pulls/${pull}`, "-f", "state=closed"]);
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
  Object.assign(lab.env, {
    HOME: process.env.HOME!,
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
  server = await lab.start({ FIRSTMATE_TEST_MODEL_KEY: "fixture-only", OPENCODE_CONFIG: configFile }, neutral);
  const client = server.client;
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
    key: "policy", root: workRoot, base: baseBranch, capacity: 1, mode: "direct-PR", forge: "github",
    origin, yolo: false, mergeMethod: "squash", model,
  }));
  const task = await call("fleet_intake", {
    project: "policy", slug: `policy-${suffix}`, kind: "ship", intent: "FIRSTMATE_FLEET_SHIP",
    authority: "Operator authorized the live policy fixture.",
  });
  await call("fleet_dispatch", { id: task.id });
  const ready = await eventually(async () => {
    const state = await call("fleet_status", { id: task.id });
    assert.equal(state.status, "complete", JSON.stringify(state));
    return state;
  }, 90_000);
  workerBranch = String(ready.branch);
  await approve(await call("fleet_publish", { id: task.id, head: ready.head }));
  const reviewed = await eventually(async () => {
    const state = await call("fleet_status", { id: task.id });
    assert.equal(state.status, "review", JSON.stringify(state));
    return state;
  }, 60_000);
  pull = Number(String(reviewed.prURL).split("/").pop());
  const created = decode(api("POST", `/repos/${slug}/rulesets`, {
    name: `fixture-policy-${suffix}`, target: "branch", enforcement: "active",
    conditions: { ref_name: { include: [`refs/heads/${baseBranch}`], exclude: [] } },
    rules: [{ type: "required_status_checks", parameters: {
      required_status_checks: [{ context: "never-report" }], strict_required_status_checks_policy: false,
    } }],
  })) as { id: number };
  ruleset = Number(created.id);
  assert.ok(ruleset > 0, JSON.stringify(created));
  const blocked = await (async () => {
    const deadline = Date.now() + 120_000;
    for (;;) {
      const review = await call("fleet_forge", { id: task.id }) as { blockers?: string[]; failure?: string };
      if (review.blockers?.some((entry) => entry.includes("Required check missing at this head: never-report"))) return review;
      if (Date.now() >= deadline) assert.fail(JSON.stringify(review));
      await wait(5_000);
    }
  })();
  const refused = await (async () => {
    const deadline = Date.now() + 120_000;
    for (;;) {
      const result = await call("fleet_land", { id: task.id, head: reviewed.head });
      if (/Required check missing at this head: never-report/.test(String(result.failure))) return result;
      if (Date.now() >= deadline) assert.fail(JSON.stringify(result));
      await wait(5_000);
    }
  })();
  let mergeQueueRule = "unavailable";
  const queueFile = join("/tmp/opencode", `merge-queue-${suffix}.json`);
  await writeFile(queueFile, JSON.stringify({
    name: `fixture-queue-${suffix}`, target: "branch", enforcement: "active",
    conditions: { ref_name: { include: [`refs/heads/${baseBranch}`], exclude: [] } },
    rules: [{ type: "merge_queue", parameters: {
      check_response_timeout_minutes: 60, grouping_strategy: "ALLGREEN", max_entries_to_build: 5,
      max_entries_to_merge: 5, merge_method: "SQUASH", min_entries_to_merge: 1, min_entries_to_merge_wait_minutes: 5,
    } }],
  }));
  try {
    execFileSync("gh", ["api", "-X", "POST", `/repos/${slug}/rulesets`, "--input", queueFile], { encoding: "utf8" });
    mergeQueueRule = "unexpectedly accepted";
  } catch (error) {
    const record = error as { message?: string; stdout?: string; stderr?: string };
    const text = [record.stdout, record.stderr, record.message].filter(Boolean).join("\n");
    mergeQueueRule = text.match(/Invalid rule 'merge_queue'[^\n]*/)?.[0] ?? text.split("\n")[0]!;
  }
  api("DELETE", `/repos/${slug}/rulesets/${ruleset}`);
  ruleset = 0;
  const unblocked = await (async () => {
    const deadline = Date.now() + 60_000;
    for (;;) {
      const review = await call("fleet_forge", { id: task.id }) as { blockers: string[] };
      if (!review.blockers.some((entry) => entry.includes("never-report"))) return review;
      if (Date.now() >= deadline) assert.fail(JSON.stringify(review));
      await wait(5_000);
    }
  })();
  await approve(await call("fleet_retire", { id: task.id }));
  t.diagnostic(JSON.stringify({
    baseBranch, pull: `https://github.com/${slug}/pull/${pull}`, requiredCheckBlock: blocked.blockers,
    landingRefusal: refused.failure, mergeQueueRule, webhook: "no OpenCode GitHub webhook registration surface; five-minute poll only",
  }));
});
