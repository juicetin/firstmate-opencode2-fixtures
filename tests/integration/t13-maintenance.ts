import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { action, makeRepo, model } from "./fleet-harness.ts";
import { modelFixture } from "./model.ts";
import { copyPlugin, eventually, fixture } from "./server.ts";

test("T13 P17/P19: scoped memory, review feedback and single-writer configuration restore", { timeout: 150_000 }, async (t) => {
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
    model: "codex/fixture", automations,
    providers: {
      codex: {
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
  // The legacy boundary is a fixture writer; the OC2 boundary is the actual
  // service, native drain/resume forms and retained configuration bytes.
  const legacyLedger = join(lab.root, "legacy-queue.txt");
  const legacyFreeze = join(lab.root, "legacy-frozen");
  const legacyIntake = async (id: string) => {
    const frozen = await readFile(legacyFreeze, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return "";
      throw error;
    });
    if (frozen) throw new Error("legacy intake frozen");
    await appendFile(legacyLedger, `${id}\n`);
  };
  await configure(false);
  const previousConfig = await readFile(configFile);
  await legacyIntake("legacy-before");
  await writeFile(legacyFreeze, "frozen\n");
  await assert.rejects(legacyIntake("legacy-during"), /legacy intake frozen/);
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
  const importedNotes = (await call("fleet_stow")).entries as { text: string; source?: string }[];
  assert.ok(importedNotes.some(({ text, source }) => text.includes("IMPORTED_MEMORY_MARKER") && source === memory));
  const swept = await call("fleet_stow_sweep");
  assert.ok((swept.messages as unknown[]).length);
  const receipt = await call("fleet_stow_sweep", { complete: { through: swept.through, notes: [{ key: "swept", text: "SWEPT_NOTE" }] } });
  assert.equal((receipt.saved as unknown[]).length, 1);
  assert.ok(provider.observations.some(({ text }) => text.includes("Firstmate operator memory") &&
    text.includes("IMPORTED_MEMORY_MARKER")));

  await approve(await call("fleet_project", {
    key: "app", root: lab.repo, base: "main", capacity: 1, mode: "local-only", forge: "none", yolo: false, model,
  }));
  const otherRepo = await makeRepo(lab, join(lab.root, "other"));
  await approve(await call("fleet_project", {
    key: "other", root: otherRepo, base: "main", capacity: 1, mode: "local-only", forge: "none", yolo: false, model,
  }));
  const aging = join(lab.root, "aging.md");
  await writeFile(aging, "# Project facts\n\n- EXPIRED_PROJECT_FACT <!--p:2000-01-01-->\n");
  await approve(await call("fleet_memory_import", { path: aging, project: "app" }));
  const memorySweep = await call("fleet_stow_sweep");
  await call("fleet_stow_sweep", { complete: { through: memorySweep.through } });
  const archived = (await call("fleet_stow", { project: "app", archive: true })).entries as { text: string; source?: string }[];
  assert.ok(archived.some(({ text, source }) => text.includes("EXPIRED_PROJECT_FACT") && source === aging));
  await call("fleet_stow", { project: "app", note: { key: "scoped", text: "APP_ONLY_MEMORY" } });
  await call("fleet_stow", { project: "other", note: { key: "scoped", text: "OTHER_ONLY_MEMORY" } });
  const task = await call("fleet_intake", {
    project: "app", slug: "work", kind: "ship", intent: "FIRSTMATE_FLEET_SHIP", authority: "Operator authorized the fixture.",
  });
  const other = await call("fleet_intake", {
    project: "other", slug: "comparison", kind: "scout", intent: "FIRSTMATE_FLEET_SCOUT", authority: "Isolated comparison scout.",
  });
  assert.notEqual(task.id, other.id);
  await call("fleet_dispatch", { id: task.id });
  await call("fleet_dispatch", { id: other.id });
  await assert.rejects(legacyIntake("legacy-during-canary"), /legacy intake frozen/);
  const settled = await eventually(async () => {
    const state = await call("fleet_status", { id: task.id });
    assert.equal(state.status, "complete", JSON.stringify(state));
    return state;
  }, 20_000);
  await eventually(async () => {
    const own = JSON.stringify(await client.session.context({ sessionID: String(task.id) }));
    const foreign = JSON.stringify(await client.session.context({ sessionID: String(other.id) }));
    assert.match(own, /APP_ONLY_MEMORY/);
    assert.doesNotMatch(own, /OTHER_ONLY_MEMORY|EXPIRED_PROJECT_FACT/);
    assert.match(foreign, /OTHER_ONLY_MEMORY/);
    assert.doesNotMatch(foreign, /APP_ONLY_MEMORY/);
  });
  await call("fleet_captain_complete", { origin: task.id, none: true });
  await reply(await call("fleet_handoff", { id: task.id }), { feedback: "REVIEW_MARKER add a heading." });
  await approve(await call("fleet_feedback_route", { id: task.id }));
  await eventually(async () => {
    assert.ok(JSON.stringify(await client.session.context({ sessionID: String(task.id) })).includes("REVIEW_MARKER"));
    assert.doesNotMatch(JSON.stringify(await client.session.context({ sessionID: String(other.id) })), /REVIEW_MARKER/);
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

  const inventory = async () => {
    const tasks = (await call("fleet_status")).tasks as { id: string; prURL?: string; worktree?: string }[];
    return tasks.map(({ id, prURL, worktree }) => ({ id, prURL, worktree })).sort((a, b) => a.id.localeCompare(b.id));
  };
  const before = await inventory();
  assert.equal(before.length, 2, "legacy tasks must not be imported");
  assert.ok(before.every(({ id, prURL }) => id !== "legacy-before" && !prURL));
  const attentionIDs = async () => ((await call("fleet_attention", { state: "all" })).entries as { id: string }[])
    .map(({ id }) => id);
  const originalAttention = await attentionIDs();
  await approve(await call("fleet_upgrade_drain"));
  assert.equal(await supervised(), 0);
  await appendFile(join(plugin, "src", "adapters", "opencode2", "plugin.ts"), "\nexport const upgradedRevision = true;\n");
  client = await restart();
  assert.match(String((await call("fleet_intake", {
    project: "app", slug: "blocked", kind: "ship", intent: "Refused while drained.", authority: "Fixture.",
  })).failure), /drained/);
  assert.equal(await supervised(), 0, "a drained restart schedules nothing");

  await server?.stop();
  await writeFile(configFile, previousConfig);
  assert.deepEqual(await readFile(configFile), previousConfig);
  server = await lab.start(environment, neutral);
  client = server.client;
  assert.equal(await supervised(), 0, "nothing keeps firing after the plugin is removed");
  assert.ok(!(await client.plugin.list({ location: { directory: neutral } })).data.some(({ id }) => id === "firstmate"));
  await rm(legacyFreeze);
  await legacyIntake("legacy-after");
  assert.equal(await readFile(legacyLedger, "utf8"), "legacy-before\nlegacy-after\n");
  assert.equal(lab.gitAt(String(settled.worktree), "rev-parse", "HEAD"), settled.head);

  await rm(plugin, { recursive: true });
  await copyPlugin(lab.root);
  await writeFile(legacyFreeze, "frozen\n");
  client = await restart();
  const resume = await call("fleet_upgrade_resume");
  const { mismatches } = resume.operation as { mismatches: string[] };
  assert.deepEqual(mismatches, []);
  await approve(resume);
  assert.equal(await supervised(), 1);
  assert.deepEqual(await inventory(), before);
  const resumedAttention = await attentionIDs();
  assert.ok(originalAttention.every((id) => resumedAttention.filter((current) => current === id).length === 1));
  t.diagnostic(JSON.stringify({
    legacy: await readFile(legacyLedger, "utf8"),
    restoredConfigSha256: createHash("sha256").update(previousConfig).digest("hex"),
    oc2: before, mismatches, activeSupervisors: await supervised(),
  }));
  const restored = await call("fleet_status", { id: task.id });
  assert.equal(restored.head, settled.head);
  await approve(await call("fleet_land", { id: task.id, head: restored.head }));
  assert.equal(lab.git("rev-parse", "main"), settled.head);
});
