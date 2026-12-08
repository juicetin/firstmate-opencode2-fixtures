import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { OpenCodeClient } from "@opencode/client";
import { modelFixture } from "./model.ts";
import { copyPlugin, eventually, fixture } from "./server.ts";

const model = { providerID: "codex", id: "fixture" };
const fixtureDirectory = fileURLToPath(new URL("../fixtures/quota/", import.meta.url));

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
    assert.fail(`${name} not completed: ${JSON.stringify(messages.slice(-5)).slice(-3600)}`);
  }, 12_000);
}

test("fleet dispatch records quota admission and holds unsafe quota without changing the selection", { timeout: 150_000 }, async (t) => {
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
    model: "codex/fixture",
    providers: {
      codex: {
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
  const approve = async (proposal: Record<string, unknown>) => {
    assert.equal(proposal.state, "pending", JSON.stringify(proposal));
    const formID = String(proposal.id);
    await client.session.form.reply({ sessionID: parentID, formID, answer: { approve: true } });
    const decision = await call("fleet_decision", { id: formID });
    assert.equal(decision.state, "applied", JSON.stringify(decision));
  };
  await approve(await call("fleet_project", {
    key: "app", root: lab.repo, base: "main", capacity: 10, mode: "local-only", forge: "none", yolo: false, model,
  }));
  const snapshot = join(lab.root, "quota-snapshot.json");
  const useSnapshot = async (name: "healthy" | "low" | "exhausted" | "unknown" | "unmeasurable") => {
    await writeFile(snapshot, await readFile(join(fixtureDirectory, `${name}.json`)));
  };
  const intake = async (slug: string, selected: Record<string, unknown> = model) => await call("fleet_intake", {
    slug, project: "app", kind: "ship", intent: `Admission fixture ${slug}.`, authority: "Operator authorized the fixture.", model: selected,
  });
  const dispatch = async (slug: string, selected: Record<string, unknown> = model) => {
    const task = await intake(slug, selected);
    const result = await call("fleet_dispatch", { id: task.id });
    const detail = await call("fleet_status", { id: task.id });
    return { task, result, detail };
  };

  await useSnapshot("healthy");
  const healthy = await dispatch("healthy");
  assert.equal(healthy.result.status, "running", JSON.stringify(healthy.result));
  assert.equal((healthy.result.admission as { outcome: string }).outcome, "healthy");
  assert.deepEqual((healthy.detail.admission as { provider: string; model: string }).provider, "codex");
  assert.equal((healthy.detail.admission as { model: string }).model, "fixture");

  await useSnapshot("low");
  const low = await dispatch("low", { ...model, variant: "high" });
  assert.equal(low.result.status, "running", JSON.stringify(low.result));
  const lowAdmission = low.result.admission as {
    outcome: string; decision: string; provider: string; model: string; variant: string; rationale: string;
  };
  assert.equal(lowAdmission.outcome, "low");
  assert.equal(lowAdmission.decision, "dispatch");
  assert.deepEqual(
    { provider: lowAdmission.provider, model: lowAdmission.model, variant: lowAdmission.variant },
    { provider: "codex", model: "fixture", variant: "high" },
  );
  assert.match(lowAdmission.rationale, /low-quota warning/);

  await useSnapshot("exhausted");
  const exhausted = await dispatch("exhausted");
  assert.equal(exhausted.result.status, "held", JSON.stringify(exhausted.result));
  assert.equal((exhausted.result.admission as { outcome: string }).outcome, "exhausted");
  assert.equal((exhausted.result.admission as { decision: string }).decision, "hold");
  assert.equal(exhausted.detail.status, "held");

  await useSnapshot("unknown");
  const unknown = await dispatch("unknown");
  assert.equal(unknown.result.status, "held", JSON.stringify(unknown.result));
  const unknownAdmission = unknown.result.admission as { outcome: string; decision: string; uncertainty: string[] };
  assert.equal(unknownAdmission.outcome, "unknown");
  assert.equal(unknownAdmission.decision, "hold");
  assert.notEqual(unknownAdmission.outcome, "healthy");
  assert.ok(unknownAdmission.uncertainty.length > 0);

  await useSnapshot("unmeasurable");
  const unmeasurable = await dispatch("unmeasurable", { providerID: "openrouter", id: "fixture-model", variant: "preview" });
  assert.equal(unmeasurable.result.status, "held", JSON.stringify(unmeasurable.result));
  const unmeasurableAdmission = unmeasurable.result.admission as {
    outcome: string; decision: string; provider: string; model: string; variant: string;
  };
  assert.equal(unmeasurableAdmission.outcome, "unmeasurable");
  assert.equal(unmeasurableAdmission.decision, "hold");
  assert.deepEqual(
    { provider: unmeasurableAdmission.provider, model: unmeasurableAdmission.model, variant: unmeasurableAdmission.variant },
    { provider: "openrouter", model: "fixture-model", variant: "preview" },
  );

  await server.stop();
  server = await lab.start(environment, neutral);
  client = server.client;
  const lowAfter = await action(client, parentID, "fleet_status", { id: low.task.id });
  const unknownAfter = await action(client, parentID, "fleet_status", { id: unknown.task.id });
  assert.equal((lowAfter.admission as { rationale: string }).rationale, lowAdmission.rationale);
  assert.equal((unknownAfter.admission as { outcome: string }).outcome, "unknown");
  assert.equal(unknownAfter.status, "held");
});