import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cp, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import type { OpenCodeClient } from "@opencode/client";
import { checkReleaseCompatibility, serializeReleaseManifest } from "../../src/domain/release.ts";
import type { ReleaseManifest } from "../../src/domain/release.ts";
import { writeReleaseArchives } from "../../src/release/artifacts.ts";
import { createReleaseManifest, packageIdentity } from "../../src/release/manifest.ts";
import { verifyRelease } from "../../src/release/verify.ts";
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

async function releasedRevision(root: string, source: string, ref: string, name: string) {
  const directory = join(root, name);
  await mkdir(directory, { recursive: true });
  const archive = execFileSync("git", ["archive", ref], { cwd: source, maxBuffer: 64 * 1024 * 1024 });
  execFileSync("tar", ["-x", "-C", directory], { input: archive });
  await symlink(join(source, "node_modules"), join(directory, "node_modules"), "dir");
  return directory;
}

async function setVersion(repo: string, version: string, marker: string) {
  const pkg = JSON.parse(await readFile(join(repo, "package.json"), "utf8"));
  pkg.version = version;
  await writeFile(join(repo, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`);
  const lock = JSON.parse(await readFile(join(repo, "package-lock.json"), "utf8"));
  lock.version = version;
  lock.packages[""].version = version;
  await writeFile(join(repo, "package-lock.json"), `${JSON.stringify(lock, null, 2)}\n`);
  await writeFile(join(repo, "RELEASE"), marker);
}

async function releaseRepository(root: string, plugin: string, gitAt: (repo: string, ...args: string[]) => string) {
  const repo = join(root, "release-repo");
  await mkdir(join(repo, ".opencode", "plugins"), { recursive: true });
  await Promise.all([
    cp(join(plugin, "src"), join(repo, "src"), { recursive: true }),
    cp(join(plugin, ".opencode", "plugins", "firstmate.ts"), join(repo, ".opencode", "plugins", "firstmate.ts")),
    cp(join(process.cwd(), "docs"), join(repo, "docs"), { recursive: true }),
    cp(join(process.cwd(), "README.md"), join(repo, "README.md")),
    cp(join(process.cwd(), "package.json"), join(repo, "package.json")),
    cp(join(process.cwd(), "package-lock.json"), join(repo, "package-lock.json")),
  ]);
  const git = (...args: string[]) => gitAt(repo, ...args);
  git("init", "-b", "main");
  await setVersion(repo, "0.1.0", "released revision A\n");
  git("add", "-A");
  git("commit", "-m", "release: 0.1.0 fixture");
  git("tag", "v0.1.0");
  await setVersion(repo, "0.2.0", "released revision B\n");
  git("add", "-A");
  git("commit", "-m", "release: 0.2.0 fixture");
  git("tag", "v0.2.0");
  return repo;
}

interface Custody {
  head: string;
  worktree: string;
  status: string;
  branch: string;
  base: string;
  run?: { id: string; head: string; status: string; branch: string; submittedHead?: string; pushedHead?: string };
  gate?: unknown;
}

interface DecisionView {
  id: string;
  state: string;
  authority?: string;
  operation: unknown;
  error?: string;
}

function decisionView(entry: DecisionView) {
  return {
    id: entry.id,
    state: entry.state,
    authority: entry.authority,
    operation: entry.operation,
    error: entry.error,
  };
}

test("release-to-release drain, resume, and rollback preserve complete custody", { timeout: 180_000 }, async (t) => {
  const lab = await fixture();
  const provider = await modelFixture();
  let server: Awaited<ReturnType<typeof lab.start>> | undefined;
  t.after(async () => { await server?.stop(); await provider.stop(); await lab.dispose(); });
  const parentID = `ses_${randomUUID().replaceAll("-", "")}`;
  const neutral = join(lab.root, "neutral");
  const configDir = join(lab.env.XDG_CONFIG_HOME, "opencode");
  const source = await copyPlugin(lab.root);
  const fromRef = process.env.FIRSTMATE_UPGRADE_FROM;
  const toRef = process.env.FIRSTMATE_UPGRADE_TO;
  const releaseRepo = fromRef || toRef ? process.cwd() : await releaseRepository(lab.root, source, lab.gitAt);
  if (!fromRef && !toRef) await symlink(join(source, "node_modules"), join(releaseRepo, "node_modules"), "dir");
  const sourceRef = fromRef ?? "v0.1.0";
  const targetRef = toRef ?? "v0.2.0";
  const releaseA = await releasedRevision(lab.root, releaseRepo, sourceRef, "release-a");
  const releaseB = await releasedRevision(lab.root, releaseRepo, targetRef, "release-b");
  const artifactRoot = join(lab.root, "release-artifacts");
  const sourceIdentity = await packageIdentity(releaseRepo, sourceRef);
  const targetIdentity = await packageIdentity(releaseRepo, targetRef);
  const sourceArtifacts = join(artifactRoot, sourceIdentity.version);
  const targetArtifacts = join(artifactRoot, targetIdentity.version);
  await writeReleaseArchives(releaseRepo, sourceIdentity.name, sourceIdentity.version, sourceRef, sourceArtifacts);
  await writeReleaseArchives(releaseRepo, targetIdentity.name, targetIdentity.version, targetRef, targetArtifacts);
  const sourceManifest: ReleaseManifest = await createReleaseManifest({
    repo: releaseRepo, tag: sourceRef, artifactDirectory: sourceArtifacts,
  });
  const targetManifest: ReleaseManifest = await createReleaseManifest({
    repo: releaseRepo, tag: targetRef, artifactDirectory: targetArtifacts,
  });
  const verifiedSource = await verifyRelease({ repo: releaseRepo, manifest: sourceManifest, artifactDirectory: sourceArtifacts });
  const verifiedTarget = await verifyRelease({ repo: releaseRepo, manifest: targetManifest, artifactDirectory: targetArtifacts });
  const upgradeReceipt = checkReleaseCompatibility({
    source: verifiedSource, target: verifiedTarget, direction: "upgrade", opencode: "2.4.5", node: process.version,
  });
  const rollbackReceipt = checkReleaseCompatibility({
    source: verifiedTarget, target: verifiedSource, direction: "rollback", opencode: "2.4.5", node: process.version,
  });
  const bin = join(lab.root, "bin");
  const pipelineState = join(lab.root, "pipeline.json");
  await mkdir(bin);
  await mkdir(neutral, { recursive: true });
  await mkdir(configDir, { recursive: true });
  await writeFile(join(bin, "no-mistakes"), `#!/usr/bin/env node
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const { encode } = require(${JSON.stringify(fileURLToPath(import.meta.resolve("@toon-format/toon")))});
const args = process.argv.slice(2);
const statePath = ${JSON.stringify(pipelineState)};
const id = "01M99PG0000000000000000000";
const branch = execFileSync("git", ["branch", "--show-current"], {encoding: "utf8"}).trim();
const head = execFileSync("git", ["rev-parse", "HEAD"], {encoding: "utf8"}).trim();
const state = fs.existsSync(statePath) ? fs.readFileSync(statePath, "utf8").trim() : "";
const run = { id, branch, status: state === "failed" ? "failed" : "running", head,
  steps: [{step: "review", status: state === "failed" ? "failed" : "awaiting_approval"}] };
const sync = { local: { branch, head }, pipeline: { run: id, submitted_head: head, current_head: head, pushed_head: "" } };
const print = (value) => console.log(encode(value));
if (args[1] === "status") {
  print(state ? { current_branch: branch, run, branch_sync: sync } : { current_branch: branch, runs_on_current_branch: 0 });
} else if (args[1] === "run") {
  fs.writeFileSync(statePath, "gate");
  print({ run, gate: { step: "review", status: "awaiting_approval", findings: [{ id: "held", severity: "warning", action: "ask-user", description: "Held fixture gate." }] } });
} else if (args[1] === "respond" && state === "gate" && args.includes("review") && args.includes("approve")) {
  fs.writeFileSync(statePath, "failed");
  print({ run: { ...run, status: "failed", steps: [{step: "review", status: "failed"}] }, outcome: "failed" });
} else process.exit(2);
`, { mode: 0o700 });
  const configFile = join(configDir, "opencode.json");
  const configure = (plugin: string) => writeFile(configFile, JSON.stringify({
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
  lab.env.PATH = `${bin}:${lab.env.PATH}`;
  const restart = async (plugin: string) => {
    await server?.stop();
    await configure(plugin);
    server = await lab.start(environment, neutral);
    return server.client;
  };
  const upstream = join(lab.root, "upstream.git");
  lab.gitAt(lab.root, "clone", "--bare", lab.repo, upstream);
  lab.git("remote", "add", "origin", "git@github.com:example/app.git");
  lab.git("config", "core.sshCommand",
    `sh -c 'case "$*" in *receive-pack*) exec git-receive-pack ${upstream};; *) exec git-upload-pack ${upstream};; esac' --`);
  lab.git("config", "ssh.variant", "ssh");
  let client = await restart(releaseA);
  await client.session.create({ id: parentID, location: { directory: neutral }, agent: "liaison", model });
  const call = (name: string, args?: Record<string, unknown>) => action(client, parentID, name, args);
  const approve = async (proposal: Record<string, unknown>, expected = "applied") => {
    assert.equal(proposal.state, "pending", JSON.stringify(proposal));
    await client.session.form.reply({ sessionID: parentID, formID: String(proposal.id), answer: { approve: true } });
    const decision = await call("fleet_decision", { id: proposal.id });
    assert.equal(decision.state, expected, JSON.stringify(decision));
    return decision;
  };
  const schedule = async () => {
    const sessions = await client.session.list({ directory: neutral });
    const supervisor = sessions.data.find(({ title }) => title === "Firstmate supervision");
    if (!supervisor) return { session: false, automations: [] as unknown[] };
    const automations = await client.experimental.automation.list({ sessionID: supervisor.id }) as unknown as {
      name: string; trigger: unknown; action: unknown;
    }[];
    return {
      session: true,
      automations: automations.map(({ name, trigger, action }) => ({ name, trigger, action }))
        .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    };
  };
  const decisions = async () => {
    const ahoy = await call("fleet_ahoy") as { open: DecisionView[]; recent: DecisionView[] };
    return {
      open: ahoy.open.map(decisionView),
      recent: ahoy.recent.map(decisionView),
    };
  };
  const custody = async (): Promise<Custody> => {
    const state = await call("fleet_status", { id: taskID }) as {
      head: string; worktree: string; status: string; branch: string; base: string;
      pipeline?: { id: string; head: string; status: string; branch: string; submittedHead?: string; pushedHead?: string };
      validationDrive?: { update?: { gate?: unknown } };
    };
    return {
      head: state.head,
      worktree: state.worktree,
      status: state.status,
      branch: state.branch,
      base: state.base,
      run: state.pipeline ? {
        id: state.pipeline.id,
        head: state.pipeline.head,
        status: state.pipeline.status,
        branch: state.pipeline.branch,
        submittedHead: state.pipeline.submittedHead,
        pushedHead: state.pipeline.pushedHead,
      } : undefined,
      gate: state.validationDrive?.update?.gate,
    };
  };
  const snapshot = async () => ({ custody: await custody(), decisions: await decisions(), schedule: await schedule() });
  const assertDecisionsPreserved = (after: Awaited<ReturnType<typeof decisions>>, before: Awaited<ReturnType<typeof decisions>>) => {
    assert.deepEqual(after.open, before.open);
    for (const decision of before.recent) {
      assert.deepEqual(after.recent.find(({ id }) => id === decision.id), decision, `decision ${decision.id} changed`);
    }
  };
  await approve(await call("fleet_project", {
    key: "app", root: lab.repo, base: "main", capacity: 1, mode: "no-mistakes", forge: "github",
    origin: "git@github.com:example/app.git", yolo: false, model,
  }));
  const task = await call("fleet_intake", {
    project: "app", slug: "upgrade-held", kind: "ship", intent: "FIRSTMATE_FLEET_SHIP",
    authority: "Operator authorized the held-validation upgrade fixture.",
  });
  const taskID = String(task.id);
  await call("fleet_dispatch", { id: taskID });
  const ready = await eventually(async () => {
    const state = await call("fleet_status", { id: taskID });
    assert.equal(state.status, "complete", JSON.stringify(state));
    return state;
  }, 25_000);
  await approve(await call("fleet_validate", { id: taskID, head: ready.head }));
  const held = await eventually(async () => {
    const state = await call("fleet_status", { id: taskID });
    const drive = state.validationDrive as { update?: { gate?: { step: string; findings: { id: string }[] } } } | undefined;
    assert.equal(drive?.update?.gate?.step, "review", JSON.stringify(state));
    return state;
  });
  const heldRun = (held.pipeline as { id: string }).id;
  const before = await snapshot();
  assert.equal(before.custody.run?.id, heldRun);
  assert.deepEqual((before.custody.gate as { findings: { id: string }[] }).findings.map(({ id }) => id), ["held"]);
  assert.equal(before.schedule.automations.length, 1);

  const steps: { name: string; snapshot: Awaited<ReturnType<typeof snapshot>>; mismatches?: string[] }[] = [];
  const record = async (name: string, mismatches?: string[]) => {
    const current = await snapshot();
    assert.deepEqual(current.custody, before.custody, `${name} changed custody`);
    assertDecisionsPreserved(current.decisions, before.decisions);
    steps.push({ name, snapshot: current, mismatches });
    return current;
  };

  const drainA = await call("fleet_upgrade_drain");
  await approve(drainA);
  const drainedA = await record("release-a-drained");
  assert.equal(drainedA.schedule.automations.length, 0);
  assert.match(String((await call("fleet_dispatch", { id: taskID })).failure), /drained/);
  client = await restart(releaseB);
  const swappedB = await record("release-b-swapped");
  assert.equal(swappedB.schedule.automations.length, 0, "a drained release schedules nothing");
  const upgraded = await call("fleet_upgrade_resume");
  const upgradeMismatches = (upgraded.operation as { mismatches: string[] }).mismatches;
  assert.deepEqual(upgradeMismatches, []);
  await approve(upgraded);
  const resumedB = await record("release-b-resumed", upgradeMismatches);
  assert.deepEqual(resumedB.schedule.automations, before.schedule.automations);

  const drainB = await call("fleet_upgrade_drain");
  await approve(drainB);
  const drainedB = await record("release-b-drained");
  assert.equal(drainedB.schedule.automations.length, 0);
  client = await restart(releaseA);
  const swappedA = await record("release-a-rollback-swapped");
  assert.equal(swappedA.schedule.automations.length, 0);
  const rolledBack = await call("fleet_upgrade_resume");
  const rollbackMismatches = (rolledBack.operation as { mismatches: string[] }).mismatches;
  assert.deepEqual(rollbackMismatches, []);
  await approve(rolledBack);
  const resumedA = await record("release-a-resumed", rollbackMismatches);
  assert.deepEqual(resumedA.schedule.automations, before.schedule.automations);
  const ahoy = await call("fleet_ahoy") as { open: unknown[] };
  assert.deepEqual(ahoy.open, [], "rollback left no unexpected native decision open");

  await approve(await call("fleet_validate_answer", { id: taskID, action: "approve" }));
  await eventually(async () => {
    const state = await call("fleet_status", { id: taskID }) as {
      validationDrive: { update?: { outcome?: string } };
    };
    assert.equal(state.validationDrive.update?.outcome, "failed");
  });
  await approve(await call("fleet_validate_release", { id: taskID }));
  const released = await call("fleet_status", { id: taskID }) as { validationDrive?: unknown };
  assert.equal(released.validationDrive, undefined);
  const evidence = {
    schema: "firstmate-oc2-release-adoption/v1",
    releases: { source: sourceManifest, target: targetManifest },
    compatibility: { upgrade: upgradeReceipt, rollback: rollbackReceipt },
    steps,
    mismatches: { upgrade: upgradeMismatches, rollback: rollbackMismatches },
    custodyPreserved: true,
    decisionsPreserved: true,
    schedulePreserved: true,
    openDecisions: 0,
    releaseAfterTerminalGate: true,
  };
  const evidencePath = process.env.FIRSTMATE_RELEASE_EVIDENCE;
  if (evidencePath) {
    await mkdir(dirname(evidencePath), { recursive: true });
    await writeFile(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`);
    const stem = basename(evidencePath, ".json");
    await writeFile(join(dirname(evidencePath), `${stem}-release-a.manifest.json`), serializeReleaseManifest(sourceManifest));
    await writeFile(join(dirname(evidencePath), `${stem}-release-b.manifest.json`), serializeReleaseManifest(targetManifest));
  }
  t.diagnostic(JSON.stringify({
    releases: [sourceManifest.tag, targetManifest.tag],
    held: before.custody,
    steps: steps.map(({ name, mismatches }) => ({ name, mismatches })),
    upgradeMismatches,
    rollbackMismatches,
    supervisionAfterRollback: resumedA.schedule.automations.length,
    openDecisions: 0,
    releaseAfterTerminalGate: true,
  }));
});