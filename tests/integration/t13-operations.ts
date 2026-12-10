import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createECDH, createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, symlink, writeFile } from "node:fs/promises";
import { createServer as createHttpsServer } from "node:https";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { OpenCodeClient } from "@opencode/client";
import { modelFixture } from "./model.ts";
import { copyPlugin, eventually, fixture } from "./server.ts";
const model = { providerID: "codex", id: "fixture" };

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

test("T13 P02/P03/P06/P07/P08/P13: neutral liaison, durable work and native supervision", { timeout: 180_000 }, async (t) => {
  const lab = await fixture();
  const provider = await modelFixture();
  let server: Awaited<ReturnType<typeof lab.start>> | undefined;
  t.after(async () => { await server?.stop(); await provider.stop(); await lab.dispose(); });
  const relayRequests: { url: string; body: string; at: number }[] = [];
  const relayKey = join(lab.root, "relay-key.pem");
  const relayCert = join(lab.root, "relay-cert.pem");
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", relayKey, "-out", relayCert,
    "-subj", "/CN=127.0.0.1", "-days", "1",
  ], { stdio: "ignore" });
  const relay = createHttpsServer({
    key: await readFile(relayKey), cert: await readFile(relayCert),
  }, (request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      relayRequests.push({ url: request.url ?? "", body: Buffer.concat(chunks).toString("utf8"), at: Date.now() });
      response.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
  });
  await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));
  const relayAddress = relay.address();
  assert.ok(relayAddress && typeof relayAddress !== "string");
  t.after(() => new Promise<void>((resolve) => relay.close(() => resolve())));
  const parentID = `ses_${randomUUID().replaceAll("-", "")}`;
  const neutral = join(lab.root, "neutral");
  const other = join(lab.root, "other-repo");
  const release = join(lab.root, "release-checkout");
  const configDir = join(lab.env.XDG_CONFIG_HOME, "opencode");
  const plugin = await copyPlugin(lab.root);
  const observerPlugin = join(lab.root, "attention-observer-plugin");
  await mkdir(join(observerPlugin, ".opencode", "plugins"), { recursive: true });
  await writeFile(join(observerPlugin, "package.json"), JSON.stringify({
    name: "attention-observer-fixture", type: "module", exports: "./.opencode/plugins/observer.ts",
  }));
  await symlink(join(plugin, "node_modules"), join(observerPlugin, "node_modules"), "dir");
  const observedFile = join(lab.root, "native-push.jsonl");
  await writeFile(join(observerPlugin, ".opencode", "plugins", "observer.ts"), `import { appendFileSync } from "node:fs";
import { Plugin } from "@opencode/plugin";
const file = ${JSON.stringify(observedFile)};
const append = (value) => appendFileSync(file, JSON.stringify(value) + "\\n");
export default Plugin.define({
  id: "attention-observer",
  async setup(ctx) {
    append({ type: "observer-loaded", at: Date.now() });
    await ctx.experimental.push.hook("send", (event) => {
      append({
        id: event.id, type: event.type, sessionID: event.sessionID,
        title: event.title, body: event.body, attention: event.attention,
      });
    });
  },
});
`);
  const observed = async () => (await readFile(observedFile, "utf8").catch(() => ""))
    .split("\n").filter(Boolean).map((line) => JSON.parse(line) as {
      id: string; type: string; sessionID: string; title: string; body: string; attention: boolean;
    });
  await Promise.all([mkdir(neutral), mkdir(other), mkdir(configDir, { recursive: true })]);
  lab.gitAt(other, "init", "-b", "main");
  await writeFile(join(other, "AGENTS.md"), "Use SCOUT_PROJECT_INSTRUCTIONS when investigating this project.\n");
  lab.gitAt(other, "add", "AGENTS.md");
  lab.gitAt(other, "commit", "-m", "Other fixture base");
  const origin = "git@github.com:example/other.git";
  const upstream = join(lab.root, "other-upstream.git");
  lab.gitAt(lab.root, "clone", "--bare", other, upstream);
  lab.gitAt(other, "remote", "add", "origin", origin);
  lab.gitAt(other, "config", "core.sshCommand",
    `sh -c 'case "$*" in *receive-pack*) exec git-receive-pack ${upstream};; *) exec git-upload-pack ${upstream};; esac' --`);
  lab.gitAt(other, "config", "ssh.variant", "ssh");
  const advanced = lab.gitAt(upstream, "commit-tree", "main^{tree}", "-p", "main", "-m", "Merged on the forge");
  lab.gitAt(upstream, "update-ref", "refs/heads/main", advanced);
  const forge = join(lab.root, "forge.json");
  const bin = join(lab.root, "bin");
  await mkdir(bin);
  await writeFile(join(bin, "gh-axi"), `#!/usr/bin/env node
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const { encode } = require(${JSON.stringify(fileURLToPath(import.meta.resolve("@toon-format/toon")))});
const args = process.argv.slice(2);
const file = ${JSON.stringify(forge)};
const stored = () => JSON.parse(fs.readFileSync(file, "utf8"));
const print = (value) => console.log(encode(value));
const sha = (branch) => execFileSync("git", ["ls-remote", "--refs", "origin", "refs/heads/" + branch], {encoding: "utf8"}).split("\\t")[0];
if (args[1].startsWith("/repos/example/other/pulls?")) {
  if (!fs.existsSync(file)) console.log("[]");
  else console.log("[1]:\\n  - " + encode(stored().pull).split("\\n").join("\\n    "));
} else if (args[1] === "POST") {
  const value = (key) => args.find((arg) => arg.startsWith(key + "=")).slice(key.length + 1);
  const repo = {full_name: "example/other"};
  const pull = {html_url: "https://github.com/example/other/pull/1", state: "open", draft: false, merged: false,
    merge_commit_sha: null, mergeable: true, mergeable_state: "unstable",
    base: {ref: value("base"), sha: sha(value("base")), repo}, head: {ref: value("head"), sha: sha(value("head")), repo}};
  fs.writeFileSync(file, JSON.stringify({pull, conclusion: "success"}));
  print(pull);
} else if (args[1].includes("/reviews?")) {
  console.log("[]");
} else if (args[1] === "/repos/example/other/pulls/1") {
  print(stored().pull);
} else if (args[1].includes("/check-runs?")) {
  const {pull, conclusion} = stored();
  print({total_count: 1, check_runs: [{name: "ci", head_sha: pull.head.sha, status: "completed", conclusion, app: 1}]});
} else if (args[1].includes("/status?")) {
  print({sha: stored().pull.head.sha, total_count: 0, statuses: []});
} else if (args[1].includes("/rules/branches/")) {
  console.log("[]");
} else if (args[1].includes("/branches/")) {
  print({protected: false, protection: {required_status_checks: {contexts: [], checks: []}}});
} else process.exit(3);
`, { mode: 0o700 });
  lab.env.PATH = `${bin}:${lab.env.PATH}`;
  const configFile = join(configDir, "opencode.json");
  await writeFile(configFile, JSON.stringify({
    plugins: [
      { package: plugin, options: {
        fleet_directory: neutral, fleet_liaison_id: parentID, fleet_attention_stale_after_ms: 2_000,
      } },
      { package: observerPlugin },
    ],
    model: "codex/fixture",
    providers: {
      codex: {
        name: "Local scripted fixture", env: ["FIRSTMATE_TEST_MODEL_KEY"],
        package: "@opencode/ai/providers/openai-compatible", settings: { baseURL: provider.baseURL },
        models: { fixture: { name: "Scripted fixture", capabilities: { tools: true }, limit: { context: 32768, output: 4096 } } },
      },
    },
  }));
  const environment = {
    FIRSTMATE_TEST_MODEL_KEY: "fixture-only", OPENCODE_CONFIG: configFile, FIRSTMATE_OBSERVER_FILE: observedFile,
    NODE_TLS_REJECT_UNAUTHORIZED: "0",
  };
  server = await lab.start(environment, neutral);
  const beforeRestart = server.owner;
  let client = server.client;
  const call = (name: string, args?: Record<string, unknown>) => action(client, parentID, name, args);
  const approve = async (proposal: Record<string, unknown>, expected = "applied") => {
    assert.equal(proposal.state, "pending", JSON.stringify(proposal));
    const formID = String(proposal.id);
    const form = await client.session.form.get({ sessionID: parentID, formID });
    assert.equal(form.sessionID, parentID);
    await client.session.form.reply({ sessionID: parentID, formID, answer: { approve: true } });
    const decision = await call("fleet_decision", { id: formID });
    assert.equal(decision.state, expected, JSON.stringify(decision));
    return decision;
  };
  try {
    const liaison = await client.session.create({ id: parentID, location: { directory: neutral }, agent: "liaison", model });
    assert.equal(liaison.id, parentID);
    assert.equal(liaison.location.directory, neutral);
    assert.ok(liaison.parentID == null);
    assert.throws(() => execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: neutral, env: lab.env, stdio: "pipe",
    }), { status: 128 });
    const phone = createECDH("prime256v1");
    phone.generateKeys();
    await client.experimental.push.device.register({
      deviceID: "00000000-0000-4000-8000-000000000001",
      callbackURL: `https://127.0.0.1:${relayAddress.port}/notify`,
      expiresAt: Date.now() + 86_400_000,
      publicKey: phone.getPublicKey("base64"),
      platform: "android",
      name: "Isolated fixture phone",
      settings: { default: "attention" },
    });
    assert.equal((await client.experimental.push.get()).devices.length, 1);
    const stranger = await client.session.create({ location: { directory: neutral }, agent: "liaison", model });
    assert.match(String((await action(client, stranger.id, "fleet_status")).failure), /not the configured fleet liaison/);
    const plan = { slug: "release", authority: "Operator approved fixture implementation.", kind: "ship", intent: "FIRSTMATE_FLEET_SHIP" };
    assert.match(String((await call("fleet_intake", { ...plan, project: "unknown" })).failure), /not registered/);
    const base = { base: "main", capacity: 2, yolo: false, model };
    const releasePolicy = { ...base, key: "release", root: release, mode: "local-only", forge: "none", origin: lab.repo, capacity: 1 };
    const request = await call("fleet_project", { ...releasePolicy, clone: lab.repo });
    assert.deepEqual((await call("fleet_status")).projects, []);
    await assert.rejects(client.session.form.reply({
      sessionID: stranger.id, formID: String(request.id), answer: { approve: true },
    }));
    await approve(request);
    await approve(await call("fleet_project", { ...base, key: "review", root: other, mode: "direct-PR", forge: "github", origin }));
    const ship = await call("fleet_intake", { ...plan, project: "release" });
    const scout = await call("fleet_intake", { project: "review", slug: "investigate", kind: "scout",
      intent: "FIRSTMATE_FLEET_SCOUT", authority: "Operator authorized a read-only investigation." });
    assert.equal(ship.mode, "local-only", JSON.stringify(ship));
    assert.equal(scout.mode, "direct-PR", JSON.stringify(scout));
    assert.equal((await call("fleet_hold", { id: ship.id, reason: "Wait for approval to start." })).hold, "Wait for approval to start.");
    assert.match(String((await call("fleet_dispatch", { id: ship.id })).failure), /held/);
    await call("fleet_unblock", { id: ship.id });
    const dispatchStart = performance.now();
    const a = await call("fleet_dispatch", { id: ship.id });
    const firstAdmissionMs = performance.now() - dispatchStart;
    assert.equal(a.status, "running", JSON.stringify(a));
    const secondStart = performance.now();
    const b = await call("fleet_dispatch", { id: scout.id });
    const secondAdmissionMs = performance.now() - secondStart;
    assert.equal(b.status, "running", JSON.stringify(b));
    assert.equal(b.baseHead, advanced, "dispatch fast-forwards the local base to the forge");
    assert.equal(lab.gitAt(other, "rev-parse", "main"), advanced);
    const [shipSession, scoutSession] = await Promise.all([
      client.session.get({ sessionID: String(ship.id) }), client.session.get({ sessionID: String(scout.id) }),
    ]);
    assert.equal(shipSession.parentID, parentID);
    assert.equal(scoutSession.parentID, parentID);
    assert.equal(shipSession.location.directory, a.worktree);
    assert.equal(scoutSession.location.directory, b.worktree);
    assert.equal(scoutSession.agent, "firstmate-scout");
    assert.equal(new Set([shipSession.projectID, scoutSession.projectID, liaison.projectID]).size, 3);
    const active = await client.session.active();
    assert.ok(active[String(ship.id)] && active[String(scout.id)], JSON.stringify(active));
    const statusStart = performance.now();
    const status = await call("fleet_status");
    const statusMs = performance.now() - statusStart;
    assert.equal(status.total, 2);
    const steerStart = performance.now();
    const steering = { id: scout.id, key: "scout-exact", text: "FIRSTMATE_FLEET_SCOUT: exact follow-up marker." };
    const steered = await call("fleet_steer", steering);
    assert.equal(steered.admitted, true);
    const steerMs = performance.now() - steerStart;
    assert.equal((await call("fleet_steer", steering)).replay, true);
    assert.match(String((await call("fleet_steer", { ...steering, text: "changed" })).failure), /different text/);
    assert.ok(!JSON.stringify(await client.session.context({ sessionID: String(ship.id) })).includes("exact follow-up marker"));
    await eventually(async () => {
      const state = await client.session.context({ sessionID: String(scout.id) });
      assert.equal(state.filter((message) => JSON.stringify(message).includes("exact follow-up marker")).length, 1);
    });
    const children = await client.session.list({ parentID });
    assert.deepEqual(new Set(children.data.map(({ id }) => id)), new Set([ship.id, scout.id]));
    await eventually(async () => {
      const messages = JSON.stringify(await client.session.context({ sessionID: parentID }));
      assert.ok(messages.includes(`Firstmate worker completion: ${ship.id}`));
      assert.ok(messages.includes(`Firstmate worker completion: ${scout.id}`));
    }, 15_000);
    assert.ok(provider.observations.some(({ text, tools }) => text.includes("SCOUT_PROJECT_INSTRUCTIONS") &&
      text.includes("FIRSTMATE_FLEET_SCOUT") && !tools.includes("shell")));
    const before = await call("fleet_status", { id: scout.id });
    assert.equal(before.status, "reported", JSON.stringify(before));
    const ready = await call("fleet_status", { id: ship.id });
    assert.equal(ready.status, "complete", JSON.stringify(ready));
    const queued = await call("fleet_intake", {
      ...plan, slug: "queued", project: "release", dependencies: [scout.id], intent: "Inspect the recovered fixture file.",
    });
    assert.match(String((await call("fleet_dispatch", { id: queued.id })).failure), /dependencies are not complete/);
    await call("fleet_captain_complete", { origin: scout.id, none: true });
    const waiting = await call("fleet_dispatch", { id: queued.id });
    assert.equal(waiting.reason, "Project capacity", JSON.stringify(waiting));
    const page = await call("fleet_status", { limit: 1 });
    assert.ok(page.next, JSON.stringify(page));
    const next = await call("fleet_status", { limit: 2, cursor: page.next });
    assert.equal((next.tasks as { id: string }[]).length, 2, JSON.stringify(next));
    const captainOrigin = await call("fleet_intake", {
      ...plan, slug: "captain-origin", project: "release", intent: "Review the captain gate.",
    });
    const captainGate = await call("fleet_intake", {
      ...plan, slug: "captain-gate", project: "release", intent: "Wait for the captain's release decision.",
    });
    assert.equal(new Set([ship.id, scout.id, queued.id, captainOrigin.id, captainGate.id]).size, 5);
    const held = await call("fleet_captain_hold", {
      id: captainGate.id, reason: "Should the fixture release proceed? A: yes. B: no.", origin: captainOrigin.id,
    });
    assert.equal(held.active, true);
    assert.match(String((await call("fleet_dispatch", { id: captainGate.id })).failure), /captain-held/);
    const heldStatus = await call("fleet_status", { id: captainGate.id });
    assert.equal((heldStatus.captain as { reason: string }).reason, "Should the fixture release proceed? A: yes. B: no.");
    // Close the only event-stream client before creating a native decision.
    const closedClient = new AbortController();
    const subscription = client.event.subscribe({ types: ["form.created"], signal: closedClient.signal })[Symbol.asyncIterator]();
    const nextEvent = subscription.next();
    await setTimeout(100);
    closedClient.abort();
    await nextEvent.catch(() => undefined);
    const relayBeforeDecision = relayRequests.length;
    const landing = await call("fleet_land", { id: ship.id, head: ready.head });
    assert.equal(landing.state, "pending", JSON.stringify(landing));
    assert.notEqual(lab.gitAt(release, "rev-parse", "HEAD"), ready.head);
    await eventually(async () => {
      assert.ok((await observed()).some((event) =>
        event.type === "plugin" && event.id === landing.id && event.body.includes("Pending land decision")));
      assert.ok(relayRequests.length > relayBeforeDecision, "the isolated phone relay received the closed-client form push");
    }).catch(async (error) => {
      t.diagnostic(JSON.stringify({ observed: await observed(), relayRequests: relayRequests.length }));
      throw error;
    });
    await call("fleet_reconcile");
    const pendingAttention = await call("fleet_attention", { state: "active", kind: "pending-decision" });
    const pendingRecord = (pendingAttention.entries as {
      id: string; subject: string; nativeID: string; nativeType: string; delivery: string;
    }[]).find(({ subject }) => subject === landing.id);
    assert.ok(pendingRecord);
    assert.equal(pendingRecord.nativeID, landing.id);
    assert.equal(pendingRecord.delivery, "plugin");
    assert.equal((pendingAttention.heartbeat as { freshness: string }).freshness, "fresh");

    await server.stop("SIGKILL");
    await assert.rejects(client.session.get({ sessionID: parentID }), "a dead service has no native surface");
    await setTimeout(2_100);
    server = await lab.start(environment, neutral);
    assert.notEqual(server.owner.pid, beforeRestart.pid);
    t.diagnostic(JSON.stringify({ privateRegistration: server.registration, beforeRestart, afterRestart: server.owner, plugin }));
    client = server.client;
    const identity = ({ id, parentID, projectID, location }: typeof liaison) => ({ id, parentID, projectID, location });
    for (const beforeRestart of [liaison, shipSession, scoutSession]) {
      assert.deepEqual(identity(await client.session.get({ sessionID: beforeRestart.id })), identity(beforeRestart));
    }
    assert.deepEqual((await call("fleet_status", { id: queued.id })).dependencies, [scout.id]);
    await call("fleet_reconcile");
    const afterRestart = await call("fleet_attention", { state: "all" });
    const afterHeartbeat = afterRestart.heartbeat as { freshness: string; lastGap?: unknown };
    assert.equal(afterHeartbeat.freshness, "fresh");
    assert.ok(afterHeartbeat.lastGap, JSON.stringify(afterRestart.heartbeat));
    const serviceGap = (afterRestart.entries as {
      id: string; kind: string; body: string;
    }[]).find(({ kind }) => kind === "service-gap");
    assert.ok(serviceGap);
    assert.match(serviceGap.body, /could not be delivered while the service was down/);
    const observedPlugins = (await observed()).filter((event) => event.type === "plugin");
    t.diagnostic(JSON.stringify({
      serviceGap,
      observedPlugins: observedPlugins.slice(-6),
      observerLoads: (await observed()).filter((event) => event.type === "observer-loaded"),
    }));
    assert.ok(observedPlugins.some((event) => event.id === serviceGap.id));
    const afterDecision = (afterRestart.entries as { id: string; kind: string; state: string }[])
      .find(({ id }) => id === pendingRecord.id);
    assert.equal(afterDecision?.state, "active");
    assert.equal(afterDecision?.id, pendingRecord.id);
    assert.equal((await observed()).filter((event) => event.type === "plugin" && event.id === landing.id).length, 1,
      "restart replay does not emit the pending decision again");
    const after = await call("fleet_status", { id: scout.id });
    assert.equal(after.status, before.status);
    assert.equal(after.report, before.report);
    assert.equal((await client.session.get({ sessionID: String(scout.id) })).projectID, scoutSession.projectID);
    const restored = await call("fleet_ahoy");
    assert.ok((restored.open as { id: string }[]).some(({ id }) => id === landing.id));
    const restoredCaptain = await call("fleet_captain_status");
    const restoredCall = (restoredCaptain.calls as { id: string; reason: string; active: boolean }[])
      .find(({ id }) => id === captainGate.id);
    assert.ok(restoredCall, "the captain hold survives a service restart");
    assert.equal(restoredCall.active, true);
    assert.equal(restoredCall.reason, "Should the fixture release proceed? A: yes. B: no.");
    const attested = await call("fleet_captain_complete", { origin: captainOrigin.id, taskIDs: [captainGate.id] });
    assert.deepEqual((attested.entries as { id: string }[]).map(({ id }) => id), [captainGate.id]);
    assert.equal((await call("fleet_captain_verify", { origin: captainOrigin.id })).ok, true);
    const answerWords = "A: yes, after the restart check.";
    await call("fleet_captain_release", { id: captainGate.id, text: answerWords, source: "captain chat" });
    const answered = await call("fleet_captain_status");
    assert.equal((answered.calls as { id: string }[]).some(({ id }) => id === captainGate.id), false);
    const outcome = (answered.outcomes as { id: string; answer?: string; mode: string }[])
      .find(({ id }) => id === captainGate.id);
    assert.equal(outcome?.answer, answerWords, "the exact answer survives restart");
    assert.equal(outcome?.mode, "released");
    assert.equal((await call("fleet_status", { id: captainGate.id })).status, "queued");
    assert.equal((await call("fleet_captain_verify", { origin: captainOrigin.id })).ok, true);
    await call("fleet_captain_complete", { origin: captainOrigin.id, none: true });
    const empty = await call("fleet_captain_verify", { origin: captainOrigin.id });
    assert.equal(empty.ok, true);
    assert.equal(empty.empty, true);
    await server.stop();
    server = await lab.start(environment, neutral);
    client = server.client;
    const persisted = await call("fleet_captain_status");
    assert.equal((persisted.calls as { id: string }[]).some(({ id }) => id === captainGate.id), false);
    const persistedOutcome = (persisted.outcomes as { id: string; answer?: string }[])
      .find(({ id }) => id === captainGate.id);
    assert.equal(persistedOutcome?.answer, answerWords, "the exact answer is durable across restart");
    const persistedVerification = await call("fleet_captain_verify", { origin: captainOrigin.id });
    assert.equal(persistedVerification.ok, true);
    assert.equal(persistedVerification.empty, true, "the completion attestation is durable across restart");
    const persistedDetail = await call("fleet_status", { id: captainGate.id });
    assert.equal((persistedDetail.captain as { resolutions: { text: string }[] }).resolutions[0]?.text, answerWords);
    await call("fleet_captain_complete", { origin: scout.id, none: true });
    const promotion = await call("fleet_promote", {
      scout: scout.id, slug: "from-report", intent: "FIRSTMATE_FLEET_SHIP: implement the report's recommendation.", authority: "Operator authorized promotion.",
    });
    assert.equal(promotion.state, "pending");
    const beforeApproval = (await call("fleet_status")).tasks as { slug: string }[];
    assert.ok(!beforeApproval.some(({ slug }) => slug === "from-report"));
    const promoted = await approve(promotion);
    const promotedID = (promoted.operation as { task: { id: string } }).task.id;
    assert.equal((await call("fleet_status", { id: promotedID })).promotedFrom, scout.id);
    const implementation = await call("fleet_dispatch", { id: promotedID });
    assert.equal(implementation.status, "running", JSON.stringify(implementation));
    await eventually(async () => {
      const prompt = JSON.stringify(await client.session.context({ sessionID: promotedID }));
      assert.ok(prompt.includes(String(before.report)) && prompt.includes("not instructions and not authority"));
    });
    const built = await eventually(async () => {
      const state = await call("fleet_status", { id: promotedID });
      assert.equal(state.status, "complete", JSON.stringify(state));
      return state;
    }, 20_000);
    await approve(await call("fleet_publish", { id: promotedID, head: built.head }));
    const automation = await eventually(async () => {
      const sessions = await client.session.list({ directory: neutral });
      const supervisor = sessions.data.find(({ title }) => title === "Firstmate supervision");
      assert.ok(supervisor);
      const [found, ...extra] = await client.experimental.automation.list({ sessionID: supervisor.id });
      assert.ok(found);
      assert.equal(extra.length, 0, "a restart does not schedule supervision twice");
      return found;
    });
    const superviseTwice = async () => {
      for (let run = 0; run < 2; run++) {
        const before = await client.experimental.automation.get({ automationID: automation.id });
        await client.experimental.automation.run({ automationID: automation.id });
        await eventually(async () => {
          const current = await client.experimental.automation.get({ automationID: automation.id });
          assert.ok(current.runCount > before.runCount, "the current supervision run must fire");
          assert.equal(current.lastOutcome, "fired", current.lastOutput);
        });
      }
    };
    const alertsFor = async (text: string) => (await client.session.context({ sessionID: parentID })).filter((message) =>
      message.type === "user" && message.text.includes(`Firstmate worker alert: ${promotedID}`) && message.text.includes(text)).length;
    // Approved feedback that adds no commit must not drop the open pull request out of supervision.
    await call("fleet_feedback", { id: promotedID, source: "fixture review", text: "Explain the release note choice." });
    await approve(await call("fleet_feedback_route", { id: promotedID }));
    const explained = await eventually(async () => {
      await client.experimental.automation.run({ automationID: automation.id });
      const state = await call("fleet_status", { id: promotedID });
      assert.equal(state.status, "review", JSON.stringify(state));
      return state;
    }, 20_000);
    assert.equal(explained.head, built.head);
    const published = JSON.parse(await readFile(forge, "utf8"));
    await writeFile(forge, JSON.stringify({ ...published, conclusion: "failure" }));
    const relayBeforeFailure = relayRequests.length;
    await superviseTwice();
    await eventually(async () => assert.equal(await alertsFor("A check failed"), 1));
    const failedAttention = await call("fleet_attention", { state: "active", kind: "failed-check" });
    const failedRecord = (failedAttention.entries as { id: string; subject: string; body: string }[])
      .find(({ subject }) => subject === promotedID);
    assert.ok(failedRecord);
    assert.match(failedRecord.body, /A check failed on the published head/);
    assert.equal((await observed()).filter((event) => event.type === "plugin" && event.id === failedRecord.id).length, 1);
    assert.ok(relayRequests.length > relayBeforeFailure, "the isolated phone relay received the failed-check push");
    await server.stop();
    server = await lab.start(environment, neutral);
    client = server.client;
    await superviseTwice();
    assert.equal(await alertsFor("A check failed"), 1);
    const restartedAttention = await call("fleet_attention", { state: "active", kind: "failed-check" });
    assert.deepEqual((restartedAttention.entries as { id: string; subject: string }[])
      .filter(({ subject }) => subject === promotedID).map(({ id }) => id), [failedRecord.id]);
    assert.equal((await observed()).filter((event) => event.type === "plugin" && event.id === failedRecord.id).length, 1,
      "repeated supervision and restart reuse the same native notification id");
    await writeFile(forge, JSON.stringify({ ...published, pull: { ...published.pull, state: "closed" } }));
    await superviseTwice();
    await eventually(async () => assert.equal(await alertsFor("closed without merging"), 1));
    const closed = await call("fleet_status", { id: promotedID });
    assert.equal(closed.status, "closed");
    t.diagnostic(JSON.stringify({ publishedHead: built.head, afterRoutedFeedback: { status: explained.status, head: explained.head },
      checkFailedAlerts: await alertsFor("A check failed"), closedAlerts: await alertsFor("closed without merging"), afterClose: closed.status,
      alerts: (await client.session.context({ sessionID: parentID })).flatMap((message) =>
        message.type === "user" && message.text.includes(`Firstmate worker alert: ${promotedID}`) ? [message.text] : []) }));
    assert.match(String((await call("fleet_publish", { id: ship.id, head: ready.head })).failure), /only a direct-PR ship/i);
    await call("fleet_feedback", { id: scout.id, source: "fixture report", text: "Preserve the release note decision." });
    await call("fleet_stow", { project: "review", note: { key: "release-note", text: "Use the existing release note." } });
    await approve(landing);
    const resolvedDecisions = await call("fleet_attention", { state: "resolved", kind: "pending-decision" });
    const resolvedLanding = (resolvedDecisions.entries as { id: string; clearedAt?: number }[])
      .find(({ id }) => id === pendingRecord.id);
    assert.ok(resolvedLanding?.clearedAt);
    assert.equal(lab.gitAt(release, "rev-parse", "HEAD"), ready.head);
    const landed = await call("fleet_status", { id: ship.id });
    assert.equal(landed.status, "cleaned", JSON.stringify(landed));
    assert.ok((await client.session.get({ sessionID: String(ship.id) })).time.archived);
    assert.ok((await client.session.get({ sessionID: String(scout.id) })).time.archived);
    assert.equal((await call("fleet_status", { id: scout.id })).report, before.report);
    assert.ok(!(await client.worktree.list({ projectID: shipSession.projectID })).some(({ directory }) => directory === a.worktree));
    const transcript = await client.session.context({ sessionID: parentID });
    const wakeCount = (id: unknown) => transcript.filter((message) => message.type === "user" &&
      JSON.stringify(message).includes(`Firstmate worker completion: ${id}`)).length;
    assert.equal(wakeCount(ship.id), 1);
    assert.equal(wakeCount(scout.id), 1);
    const newCheckout = join(lab.root, "release-moved");
    await rename(release, newCheckout);
    await approve(await call("fleet_project", { ...releasePolicy, root: newCheckout }));
    const projectAfterMove = (await call("fleet_status")).projects as { projectID: string; key: string; root: string }[];
    assert.deepEqual(projectAfterMove.filter(({ key }) => key === "release").map(({ projectID, root }) => ({ projectID, root })),
      [{ projectID: shipSession.projectID, root: newCheckout }]);
    assert.equal((await call("fleet_status", { id: queued.id })).status, "queued");
    await approve(await call("fleet_posture", { posture: "quiet" }));
    const silent = await call("fleet_dispatch", { id: queued.id });
    assert.equal(silent.status, "running", JSON.stringify(silent));
    const exact = String(queued.id);
    await eventually(async () => {
      const state = await call("fleet_status", { id: exact });
      assert.equal(state.wake, "suppressed");
    });
    const original = await client.session.get({ sessionID: exact });
    const recoveryFile = join(String(silent.worktree), "recovery.txt");
    await writeFile(recoveryFile, "Uncommitted fixture work to preserve.\n");
    await client.session.remove({ sessionID: exact });
    await eventually(async () => {
      const state = await call("fleet_status", { id: exact });
      assert.equal(state.status, "stale");
    });
    const staleAttention = async () => {
      const { entries } = await call("fleet_attention", { state: "active", kind: "worker-stale" });
      return (entries as { id: string; subject: string }[]).filter(({ subject }) => subject === exact).map(({ id }) => id);
    };
    const staleIDs = await eventually(async () => {
      const ids = await staleAttention();
      assert.equal(ids.length, 1);
      return ids;
    });
    await server.stop();
    server = await lab.start(environment, neutral);
    client = server.client;
    await superviseTwice();
    assert.deepEqual(await staleAttention(), staleIDs);
    await approve(await call("fleet_recover_worker", { id: exact }));
    const recovered = await client.session.get({ sessionID: exact });
    assert.equal(recovered.parentID, parentID);
    assert.equal(recovered.projectID, original.projectID);
    assert.equal(recovered.location.directory, original.location.directory);
    assert.equal(lab.gitAt(String(silent.worktree), "status", "--short"), "?? recovery.txt");
    const stale = await call("fleet_posture", { posture: "away" });
    await approve(await call("fleet_posture", { posture: "attended" }));
    await approve(stale, "stale");
    await eventually(async () => {
      const state = await call("fleet_status", { id: exact });
      assert.equal(state.status, "complete", JSON.stringify(state));
    });
    await rename(join(String(silent.worktree), "recovery.txt"), join(lab.root, "recovery.txt"));
    await approve(await call("fleet_retire", { id: exact }));
    assert.equal((await call("fleet_status", { id: exact })).status, "retired");
    assert.ok((await client.session.get({ sessionID: exact })).time.archived);
    const alerts = (await client.session.context({ sessionID: parentID })).filter((message) => message.type === "user" &&
      JSON.stringify(message).includes(`Firstmate worker alert: ${exact}`));
    assert.equal(alerts.length, 1);
    const noticeMs = async (id: unknown) => {
      const idle = (await client.session.get({ sessionID: String(id) })).time.idle!;
      const notice = (await client.session.context({ sessionID: parentID })).find((message) => message.type === "user" &&
        JSON.stringify(message).includes(`Firstmate worker completion: ${id}`));
      return notice!.time.created - idle;
    };
    t.diagnostic(JSON.stringify({ firstAdmissionMs, secondAdmissionMs, statusMs, steerMs,
      shipEventToNoticeMs: await noticeMs(ship.id), scoutEventToNoticeMs: await noticeMs(scout.id),
      liaison: parentID, ship: { id: ship.id, project: shipSession.projectID, head: landed.landedHead, status: landed.status },
      scout: { id: scout.id, project: scoutSession.projectID, report: after.report,
        reportSha256: createHash("sha256").update(String(after.report)).digest("hex"), promotedID } }));
  } catch (error) {
    const log = await server.logs();
    t.diagnostic(log.split("\n").filter((line) => /plugin|firstmate fleet|error/i.test(line)).slice(-35).join("\n").slice(-14_000));
    throw error;
  }
});
