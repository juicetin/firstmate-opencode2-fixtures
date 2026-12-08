import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import type { OpenCodeClient } from "@opencode/client";
import { modelFixture } from "./model.ts";
import { copyPlugin, eventually, fixture } from "./server.ts";

const model = { providerID: "fixture", id: "fixture" };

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
  }, 15_000);
}

test("an away grant survives restart but expires before a later scheduled check", { timeout: 120_000 }, async (t) => {
  const lab = await fixture();
  const provider = await modelFixture();
  let server: Awaited<ReturnType<typeof lab.start>> | undefined;
  t.after(async () => { await server?.stop(); await provider.stop(); await lab.dispose(); });
  const parentID = `ses_${randomUUID().replaceAll("-", "")}`;
  const neutral = join(lab.root, "neutral");
  const configDir = join(lab.env.XDG_CONFIG_HOME, "opencode");
  const plugin = await copyPlugin(lab.root);
  await Promise.all([mkdir(neutral), mkdir(configDir, { recursive: true })]);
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
    key: "app", root: lab.repo, base: "main", capacity: 1, mode: "local-only", forge: "none", yolo: false, model,
  }));
  const task = await call("fleet_intake", {
    project: "app", slug: "away-expiry", kind: "ship", intent: "FIRSTMATE_FLEET_SHIP",
    authority: "Operator authorized the away-expiry fixture.",
  });
  await call("fleet_dispatch", { id: task.id });
  const ready = await eventually(async () => {
    const state = await call("fleet_status", { id: task.id });
    assert.equal(state.status, "complete", JSON.stringify(state));
    return state;
  }, 25_000);
  const until = Date.now() + 25_000;
  await approve(await call("fleet_posture", { posture: "away", until, land: [{ task: task.id, head: ready.head }] }));
  const before = await call("fleet_status") as { posture: { mode: string; until: number } };
  assert.equal(before.posture.mode, "away");
  assert.equal(before.posture.until, until);

  await server.stop();
  server = await lab.start(environment, neutral);
  client = server.client;
  const after = await call("fleet_status") as { posture: { mode: string; until: number } };
  assert.deepEqual(after.posture, before.posture, "the durable grant is unchanged by restart");
  const automation = await eventually(async () => {
    const sessions = await client.session.list({ directory: neutral });
    const supervisor = sessions.data.find(({ title }) => title === "Firstmate supervision");
    assert.ok(supervisor);
    const [found] = await client.experimental.automation.list({ sessionID: supervisor.id });
    assert.ok(found);
    return found;
  });
  const runScheduledCheck = async () => {
    await client.experimental.automation.run({ automationID: automation.id });
    await eventually(async () => {
      const current = await client.experimental.automation.get({ automationID: automation.id });
      assert.equal(current.lastOutcome, "fired", current.lastOutput);
    });
  };
  const decisionsBefore = (await call("fleet_ahoy") as { recent: { operation: { kind: string } }[] }).recent
    .filter(({ operation }) => operation.kind === "land").length;
  await runScheduledCheck();
  assert.equal((await call("fleet_ahoy") as { recent: { operation: { kind: string } }[] }).recent
    .filter(({ operation }) => operation.kind === "land").length, decisionsBefore,
  "a scheduled check never creates landing authority");

  await wait(Math.max(0, until - Date.now() + 1_000));
  await runScheduledCheck();
  const expired = await call("fleet_status") as { posture: { mode: string; until: number } };
  assert.equal(expired.posture.mode, "away", "expiry does not rewrite the saved posture");
  assert.equal(expired.posture.until, until);
  const refused = await call("fleet_land", { id: task.id, head: ready.head });
  assert.match(String(refused.failure), /away grant/);
  const decisionsAfter = (await call("fleet_ahoy") as { recent: { operation: { kind: string } }[] }).recent
    .filter(({ operation }) => operation.kind === "land").length;
  assert.equal(decisionsAfter, decisionsBefore);
  const attended = await call("fleet_posture", { posture: "attended" });
  await approve(attended);
  assert.equal(((await call("fleet_status")) as { posture: { mode: string } }).posture.mode, "attended");
  t.diagnostic(JSON.stringify({ restart: { before: before.posture, after: after.posture }, until, expiredAt: Date.now(),
    scheduledChecks: 2, landingAfterExpiry: refused.failure, decisionsBefore, decisionsAfter }));
});
