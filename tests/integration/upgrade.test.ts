import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cp, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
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

async function release(root: string, source: string, name: string, version: string, marker?: string) {
  const directory = join(root, name);
  await cp(source, directory, { recursive: true });
  const manifest = JSON.parse(await readFile(join(directory, "package.json"), "utf8"));
  manifest.version = version;
  await writeFile(join(directory, "package.json"), JSON.stringify(manifest, null, 2));
  if (marker) await writeFile(join(directory, "RELEASE"), marker);
  return directory;
}

async function releasedRevision(root: string, source: string, ref: string, name: string) {
  const directory = join(root, name);
  await mkdir(directory, { recursive: true });
  const archive = execFileSync("git", ["archive", ref], { cwd: source, maxBuffer: 64 * 1024 * 1024 });
  execFileSync("tar", ["-x", "-C", directory], { input: archive });
  await symlink(join(source, "node_modules"), join(directory, "node_modules"), "dir");
  return directory;
}

test("guarded upgrade and rollback preserve a held validation run between released revisions", { timeout: 150_000 }, async (t) => {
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
  const releaseA = fromRef
    ? await releasedRevision(lab.root, process.cwd(), fromRef, "release-a")
    : await release(lab.root, source, "release-a", "0.1.0", "released revision A\n");
  const releaseB = toRef
    ? await releasedRevision(lab.root, process.cwd(), toRef, "release-b")
    : await release(lab.root, source, "release-b", "0.2.0", "released revision B\n");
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
  const supervised = async () => {
    const sessions = await client.session.list({ directory: neutral });
    const supervisor = sessions.data.find(({ title }) => title === "Firstmate supervision");
    return supervisor ? (await client.experimental.automation.list({ sessionID: supervisor.id })).length : 0;
  };
  await approve(await call("fleet_project", {
    key: "app", root: lab.repo, base: "main", capacity: 1, mode: "no-mistakes", forge: "github",
    origin: "git@github.com:example/app.git", yolo: false, model,
  }));
  const task = await call("fleet_intake", {
    project: "app", slug: "upgrade-held", kind: "ship", intent: "FIRSTMATE_FLEET_SHIP",
    authority: "Operator authorized the held-validation upgrade fixture.",
  });
  await call("fleet_dispatch", { id: task.id });
  const ready = await eventually(async () => {
    const state = await call("fleet_status", { id: task.id });
    assert.equal(state.status, "complete", JSON.stringify(state));
    return state;
  }, 25_000);
  await approve(await call("fleet_validate", { id: task.id, head: ready.head }));
  const held = await eventually(async () => {
    const state = await call("fleet_status", { id: task.id });
    const drive = state.validationDrive as { update?: { gate?: { step: string; findings: { id: string }[] } } } | undefined;
    assert.equal(drive?.update?.gate?.step, "review", JSON.stringify(state));
    return state;
  });
  const heldRun = (held.pipeline as { id: string }).id;
  const custody = async () => {
    const state = await call("fleet_status", { id: task.id }) as {
      head: string; worktree: string; status: string;
      pipeline: { id: string; head: string };
      validationDrive: { update?: { gate?: { step: string; findings: { id: string }[] } } };
    };
    return { head: state.head, worktree: state.worktree, status: state.status,
      run: state.pipeline.id, gate: state.validationDrive.update?.gate };
  };
  const before = await custody();
  assert.equal(before.run, heldRun);
  assert.equal(before.gate?.findings[0]?.id, "held");
  assert.equal(await supervised(), 1);

  await approve(await call("fleet_upgrade_drain"));
  assert.equal(await supervised(), 0);
  assert.match(String((await call("fleet_dispatch", { id: task.id })).failure), /drained/);
  client = await restart(releaseB);
  assert.equal(await supervised(), 0, "a drained release schedules nothing");
  const upgraded = await call("fleet_upgrade_resume");
  assert.deepEqual((upgraded.operation as { mismatches: string[] }).mismatches, []);
  await approve(upgraded);
  assert.equal(await supervised(), 1);
  assert.deepEqual(await custody(), before, "the upgrade kept the exact held gate, head and worktree");

  await approve(await call("fleet_upgrade_drain"));
  client = await restart(releaseA);
  const rolledBack = await call("fleet_upgrade_resume");
  assert.deepEqual((rolledBack.operation as { mismatches: string[] }).mismatches, []);
  await approve(rolledBack);
  assert.equal(await supervised(), 1);
  assert.deepEqual(await custody(), before, "rollback restored the same validation custody");
  const ahoy = await call("fleet_ahoy") as { open: unknown[] };
  assert.deepEqual(ahoy.open, [], "rollback left no unexpected native decision open");

  await approve(await call("fleet_validate_answer", { id: task.id, action: "approve" }));
  await eventually(async () => {
    const state = await call("fleet_status", { id: task.id }) as {
      validationDrive: { update?: { outcome?: string } };
    };
    assert.equal(state.validationDrive.update?.outcome, "failed");
  });
  await approve(await call("fleet_validate_release", { id: task.id }));
  const released = await call("fleet_status", { id: task.id }) as { validationDrive?: unknown };
  assert.equal(released.validationDrive, undefined);
  t.diagnostic(JSON.stringify({ releases: [fromRef ?? "0.1.0 fixture", toRef ?? "0.2.0 fixture"], held: before, upgradeMismatches: [], rollbackMismatches: [],
    supervisionAfterRollback: 1, openDecisions: 0, releaseAfterTerminalGate: true }));
});
