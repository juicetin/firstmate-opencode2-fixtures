import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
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

test("memory, report review, plugin upgrade and rollback keep custody on a real service", { timeout: 120_000 }, async (t) => {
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
  const configure = (enabled: boolean, automations = true) => writeFile(configFile, JSON.stringify({
    plugins: enabled ? [{ package: plugin, options: { fleet_directory: neutral, fleet_liaison_id: parentID } }] : [],
    model: "fixture/fixture", automations,
    providers: {
      fixture: {
        name: "Local scripted fixture", env: ["FIRSTMATE_TEST_MODEL_KEY"],
        package: "@opencode/ai/providers/openai-compatible", settings: { baseURL: provider.baseURL },
        models: { fixture: { name: "Scripted fixture", capabilities: { tools: true }, limit: { context: 32768, output: 4096 } } },
      },
    },
  }));
  const environment = { FIRSTMATE_TEST_MODEL_KEY: "fixture-only", OPENCODE_CONFIG: configFile };
  const restart = async (enabled = true, automations = true) => {
    await server?.stop();
    await configure(enabled, automations);
    server = await lab.start(environment, neutral);
    return server.client;
  };
  let client = await restart(true, false);
  const call = (name: string, args?: Record<string, unknown>) => action(client, parentID, name, args);
  const reply = async (proposal: Record<string, unknown>, answer: Record<string, boolean | string>) => {
    assert.equal(proposal.state, "pending", JSON.stringify(proposal));
    await client.session.form.reply({ sessionID: parentID, formID: String(proposal.id), answer });
    const decision = await call("fleet_decision", { id: proposal.id });
    assert.equal(decision.state, "applied", JSON.stringify(decision));
  };
  const approve = (proposal: Record<string, unknown>) => reply(proposal, { approve: true });
  await client.session.create({ id: parentID, location: { directory: neutral }, agent: "liaison", model });

  const unscheduled = await eventually(async () => {
    const result = await call("fleet_reconcile");
    assert.ok(result.fleet, JSON.stringify(result));
    return result;
  });
  assert.match(String(unscheduled.supervisionError), /automation/i);
  client = await restart();
  assert.equal((await call("fleet_reconcile")).supervisionError, undefined);
  const supervised = async () => {
    const sessions = await client.session.list({ directory: neutral });
    const supervisor = sessions.data.find(({ title }) => title === "Firstmate supervision");
    return supervisor ? (await client.experimental.automation.list({ sessionID: supervisor.id })).length : 0;
  };
  assert.equal(await supervised(), 1);

  const memory = join(lab.root, "learnings.md");
  await writeFile(memory, "# Learnings\n\n- IMPORTED_MEMORY_MARKER keep release notes short.\n");
  await approve(await call("fleet_memory_import", { path: memory }));
  const swept = await call("fleet_stow_sweep");
  assert.ok((swept.messages as unknown[]).length);
  const receipt = await call("fleet_stow_sweep", { complete: { through: swept.through, notes: [{ key: "swept", text: "SWEPT_NOTE" }] } });
  assert.equal((receipt.saved as unknown[]).length, 1);
  assert.ok(provider.observations.some(({ text }) => text.includes("Firstmate operator memory") &&
    text.includes("IMPORTED_MEMORY_MARKER")));

  await approve(await call("fleet_project", {
    key: "app", root: lab.repo, base: "main", capacity: 1, mode: "local-only", forge: "none", yolo: false, model,
  }));
  const task = await call("fleet_intake", {
    project: "app", slug: "work", kind: "ship", intent: "FIRSTMATE_FLEET_SHIP", authority: "Operator authorized the fixture.",
  });
  await call("fleet_dispatch", { id: task.id });
  const settled = await eventually(async () => {
    const state = await call("fleet_status", { id: task.id });
    assert.equal(state.status, "complete", JSON.stringify(state));
    return state;
  }, 20_000);
  await call("fleet_captain_complete", { origin: task.id, none: true });
  await reply(await call("fleet_handoff", { id: task.id }), { feedback: "REVIEW_MARKER add a heading." });
  await approve(await call("fleet_feedback_route", { id: task.id }));
  await eventually(async () => {
    assert.ok(JSON.stringify(await client.session.context({ sessionID: String(task.id) })).includes("REVIEW_MARKER"));
    assert.equal((await call("fleet_status", { id: task.id })).status, "complete");
  }, 20_000);

  const artifactDirectory = process.env.FIRSTMATE_REVIEW_ARTIFACT_DIR ?? lab.root;
  const artifactRequest = await call("fleet_review_artifact", { id: task.id, directory: artifactDirectory });
  const artifact = (artifactRequest.operation as { artifact: string }).artifact;
  await approve(artifactRequest);
  const artifactPath = join(artifactDirectory, `firstmate-review-${task.id}-${artifact}.html`);
  const html = await readFile(artifactPath, "utf8");
  assert.match(html, /Firstmate review artifact/);
  assert.match(html, /fleet_feedback_import/);
  assert.match(html, /Export annotations JSON/);
  const annotationPath = join(lab.root, "annotations.json");
  await writeFile(annotationPath, JSON.stringify({
    taskID: task.id, artifact,
    annotations: [{ line: 1, quote: "Fixture turn settled.", comment: "ARTIFACT_MARKER clarify the outcome." }],
  }));
  const imported = await call("fleet_feedback_import", { id: task.id, path: annotationPath });
  assert.equal(imported.imported, 1);
  await approve(await call("fleet_feedback_route", { id: task.id }));
  await eventually(async () => {
    assert.ok(JSON.stringify(await client.session.context({ sessionID: String(task.id) })).includes("ARTIFACT_MARKER"));
    assert.equal((await call("fleet_status", { id: task.id })).status, "complete");
  }, 20_000);
  const budget = await call("fleet_stow_budget");
  assert.ok(Number(budget.budget) > 0);
  assert.equal(typeof budget.overBudget, "boolean");

  await approve(await call("fleet_upgrade_drain"));
  assert.equal(await supervised(), 0);
  await appendFile(join(plugin, "src", "adapters", "opencode2", "plugin.ts"), "\nexport const upgradedRevision = true;\n");
  client = await restart();
  assert.match(String((await call("fleet_dispatch", { id: task.id })).failure), /drained/);
  assert.equal(await supervised(), 0, "a drained restart schedules nothing");

  client = await restart(false);
  assert.equal(await supervised(), 0, "nothing keeps firing after the plugin is removed");
  assert.equal(lab.gitAt(String(settled.worktree), "rev-parse", "HEAD"), settled.head);

  await rm(plugin, { recursive: true });
  await copyPlugin(lab.root);
  client = await restart();
  const resume = await call("fleet_upgrade_resume");
  assert.deepEqual((resume.operation as { mismatches: string[] }).mismatches, []);
  await approve(resume);
  assert.equal(await supervised(), 1);
  const restored = await call("fleet_status", { id: task.id });
  assert.equal(restored.head, settled.head);
  await approve(await call("fleet_land", { id: task.id, head: restored.head }));
  assert.equal(lab.git("rev-parse", "main"), settled.head);
});
