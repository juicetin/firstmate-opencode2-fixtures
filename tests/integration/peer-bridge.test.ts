import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  FIXTURE_PEERS,
  fixtureRequest,
  peerBridgeLab,
  rawFixtureCall,
  recordTransport,
  requestWithBadSignature,
  requestWithLiaison,
  writeEvidence,
} from "../fixtures/peer-bridge-lab.ts";

const timeout = { timeout: 30_000 };

function responseValue(result: Awaited<ReturnType<typeof rawFixtureCall>>) {
  assert.equal(result.ok, true, JSON.stringify(result));
  return (result as { ok: true; value: Record<string, any> }).value;
}

function identitySnapshot(snapshot: Record<string, string>) {
  return Object.fromEntries(Object.entries(snapshot).filter(([key]) =>
    key.startsWith("peers/") || key.startsWith("main/config/") || key.startsWith("main/data/") ||
    /^main\/state\/[^/]+\.meta$/.test(key)));
}

function relevantSnapshot(snapshot: Record<string, string>) {
  return Object.fromEntries(Object.entries(snapshot).filter(([key]) =>
    key.startsWith("peers/") || key.startsWith("main/config/") || key.startsWith("main/data/") ||
    /^main\/state\/[^/]+\.meta$/.test(key) || /^main\/state\/[^/]+\.status$/.test(key) ||
    /^main\/state\/[^/]+\.inbox\//.test(key)));
}

async function inbox(lab: Awaited<ReturnType<typeof peerBridgeLab>>, peer: string) {
  const directory = join(lab.mainHome, "state", `${peer}.inbox`);
  const files = await readdir(directory).catch(() => []);
  const handled = await readdir(join(directory, "handled")).catch(() => []);
  return {
    pending: files.filter((name) => name.endsWith(".msg")).sort(),
    handled: handled.filter((name) => name.endsWith(".msg")).sort(),
  };
}

async function readJSONDirectory(directory: string) {
  const names = await readdir(directory).catch(() => []);
  const entries: Record<string, unknown> = {};
  for (const name of names.sort()) {
    const path = join(directory, name);
    try {
      entries[name] = JSON.parse(await readFile(path, "utf8"));
    } catch {
      entries[name] = await readFile(path, "utf8").catch(() => "<unreadable>");
    }
  }
  return entries;
}

async function fixtureState(lab: Awaited<ReturnType<typeof peerBridgeLab>>) {
  const state = join(lab.mainHome, "state");
  const peers = Object.keys(FIXTURE_PEERS);
  const inboxes: Record<string, unknown> = {};
  for (const peer of peers) {
    const directory = join(state, `${peer}.inbox`);
    const pendingNames = (await readdir(directory).catch(() => [])).filter((name) => name.endsWith(".msg")).sort();
    const handledNames = (await readdir(join(directory, "handled")).catch(() => [])).filter((name) => name.endsWith(".msg")).sort();
    const pending: Record<string, string> = {};
    const handled: Record<string, string> = {};
    for (const name of pendingNames) pending[name] = await readFile(join(directory, name), "utf8");
    for (const name of handledNames) handled[name] = await readFile(join(directory, "handled", name), "utf8");
    if (pendingNames.length || handledNames.length) inboxes[peer] = { pending, handled };
  }
  const status: Record<string, string> = {};
  for (const peer of peers) {
    const content = await readFile(join(state, `${peer}.status`), "utf8").catch(() => "");
    if (content) status[peer] = content;
  }
  return {
    adapterAudit: await readJSONDirectory(join(state, "peer-bridge", "audit")),
    pendingReplies: await readJSONDirectory(join(state, "pending-replies")),
    adapterRequests: await readJSONDirectory(join(state, "peer-bridge", "requests")),
    adapterLedger: await readJSONDirectory(join(state, "peer-bridge", "ledger")),
    inboxes,
    status,
  };
}

async function moveToHandled(lab: Awaited<ReturnType<typeof peerBridgeLab>>, peer: string, name: string) {
  const directory = join(lab.mainHome, "state", `${peer}.inbox`);
  await mkdir(join(directory, "handled"), { recursive: true });
  await rename(join(directory, name), join(directory, "handled", name));
}

test("P15.01 describes the nine fixture peers without changing identity files", timeout, async () => {
  const lab = await peerBridgeLab();
  try {
    const before = relevantSnapshot(await lab.snapshot());
    const exchanges: { request: unknown; result: unknown }[] = [];
    const bridge = lab.bridge(undefined, undefined, (inner) => recordTransport(inner, exchanges));
    const described = await bridge.describe({ probe: true });
    assert.equal(described.status, "ok", JSON.stringify(described.error));
    assert.equal(described.peers.length, 9);
    const byPeer = new Map(described.peers.map((peer) => [peer.peer, peer]));
    assert.deepEqual([...byPeer.keys()].sort(), Object.keys(FIXTURE_PEERS).sort());
    for (const [peer, spec] of Object.entries(FIXTURE_PEERS)) {
      const found = byPeer.get(peer)!;
      assert.deepEqual(found.projects, [...spec.projects].sort());
      assert.equal(found.identity?.server.profile, spec.profile);
      assert.equal(found.identity?.server.session, spec.session);
      assert.equal(found.identity?.server.url, lab.servers[spec.profile as keyof typeof lab.servers].url);
    }
    assert.equal(byPeer.get("security")!.identity?.server.profile, "security-isolated");
    assert.equal(byPeer.get("lawy-uiux")!.identity?.server.profile, "lawy-uiux-isolated");
    assert.equal(byPeer.get("security")!.identity?.server.url, lab.security.url);
    assert.equal(byPeer.get("lawy-uiux")!.identity?.server.url, lab.lawy.url);
    assert.ok(lab.security.requests.some(({ session }) => session === FIXTURE_PEERS.security.session));
    assert.ok(lab.lawy.requests.some(({ session }) => session === FIXTURE_PEERS["lawy-uiux"].session));
    assert.ok(!lab.desktop.requests.some(({ session }) => session === FIXTURE_PEERS.security.session ||
      session === FIXTURE_PEERS["lawy-uiux"].session));
    const after = relevantSnapshot(await lab.snapshot());
    assert.deepEqual(after, before, "describe must not change registry, config, homes, inbox or status");
    await writeEvidence("P15.01/describe.json", described);
    await writeEvidence("P15.01/exchanges.json", exchanges);
    await writeEvidence("P15.01/identity-before.json", before);
    await writeEvidence("P15.01/identity-after.json", after);
    await writeEvidence("P15.01/fake-server-logs.json", {
      desktop: lab.desktop.requests, security: lab.security.requests, lawy: lab.lawy.requests,
    });
  } finally {
    await lab.dispose();
  }
});

test("P15.02 refuses bad auth, wrong liaison, unknown scope/op/paths and remote routes without writes", timeout, async () => {
  const lab = await peerBridgeLab();
  const oldPath = process.env.PATH;
  try {
    const tripwireDir = join(lab.root, "tripwire");
    await mkdir(tripwireDir);
    const tripwire = join(lab.root, "ssh-invoked");
    await writeFile(join(tripwireDir, "ssh"), `#!/bin/sh\necho called > ${JSON.stringify(tripwire)}\n`, { mode: 0o700 });
    process.env.PATH = `${tripwireDir}:${oldPath}`;
    await lab.writeConfig((config) => {
      config.peers["remote-fixture"] = {
        home: join(lab.root, "remote-home"), projects: ["firstmate-opencode2"], owner: "legacy", enabled: true,
        allow_projectless: false, allowed_ops: ["peer.describe", "peer.admit", "peer.status", "peer.reconcile",
          "peer.memory.cascade", "peer.doc.get"], profile: "desktop", session: FIXTURE_PEERS["oc2-native"].session,
        route: "host", transport: "agent", budget: 100, used: 0,
      };
    });
    const before = relevantSnapshot(await lab.snapshot());
    const valid = fixtureRequest(lab, "peer.admit", "oc2-native", { kind: "work", text: "negative" },
      { project: "firstmate-opencode2" });
    const badSignature = responseValue(await rawFixtureCall(lab, requestWithBadSignature(lab, valid)));
    assert.equal(badSignature.status, "rejected");
    assert.equal(badSignature.error.code, "auth_failed");
    const wrongLiaison = responseValue(await rawFixtureCall(lab, requestWithLiaison(lab, valid, "ses_intruder")));
    assert.equal(wrongLiaison.error.code, "auth_failed");
    const unknownPeer = responseValue(await rawFixtureCall(lab, fixtureRequest(lab, "peer.admit", "unknown-peer",
      { kind: "work", text: "negative" }, { project: "firstmate-opencode2" })));
    assert.equal(unknownPeer.error.code, "unknown_peer");
    const unknownOp = responseValue(await rawFixtureCall(lab, fixtureRequest(lab, "peer.unknown", "oc2-native", {})));
    assert.equal(unknownOp.error.code, "unsupported_contract");
    const wrongProject = responseValue(await rawFixtureCall(lab, fixtureRequest(lab, "peer.admit", "oc2-native",
      { kind: "work", text: "negative" }, { project: "system-config" })));
    assert.equal(wrongProject.error.code, "project_forbidden");
    const remote = responseValue(await rawFixtureCall(lab, fixtureRequest(lab, "peer.admit", "remote-fixture",
      { kind: "work", text: "negative" }, { project: "firstmate-opencode2" })));
    assert.equal(remote.status, "deferred");
    assert.equal(remote.error.code, "remote_deferred");

    const bridge = lab.bridge();
    await assert.rejects(bridge.route({ peer: "remote-fixture", project: "firstmate-opencode2", text: "no ssh", key: "remote" }),
      (error: unknown) => (error as { code?: string }).code === "remote_deferred");
    assert.equal(await readFile(tripwire, "utf8").catch(() => ""), "", "ssh must never be invoked");
    assert.deepEqual(relevantSnapshot(await lab.snapshot()), before, "negative calls must not write inbox/status/home files");

    // Document confinement uses a valid corr but rejects traversal and a
    // symlinked final component, while preserving the original pointer.
    const docLab = await peerBridgeLab();
    try {
      const docBridge = docLab.bridge();
      const route = await docBridge.route({ peer: "oc2-native", project: "firstmate-opencode2", text: "doc", key: "doc" });
      const corr = route.delivery!.corr!;
      const config = await docLab.readConfig();
      const home = config.peers["oc2-native"].home as string;
      await mkdir(join(home, "data", "oc2-native"), { recursive: true });
      await writeFile(join(home, "data", "oc2-native", "report.md"), "safe\n");
      await writeFile(join(docLab.mainHome, "state", "oc2-native.status"),
        `done corr=${corr} report=data/oc2-native/report.md\n`);
      await docBridge.status({ requestID: route.request_id, includeDocument: true });
      const traversal = responseValue(await rawFixtureCall(docLab, fixtureRequest(docLab, "peer.doc.get", "oc2-native",
        { corr, pointer: "data/../secret.md" })));
      assert.equal(traversal.error.code, "doc_refused");
      await rm(join(home, "data", "oc2-native", "report.md"));
      await symlink(join(home, "data", "captain.md"), join(home, "data", "oc2-native", "report.md"));
      const linked = responseValue(await rawFixtureCall(docLab, fixtureRequest(docLab, "peer.doc.get", "oc2-native",
        { corr, pointer: "data/oc2-native/report.md" })));
      assert.equal(linked.error.code, "doc_refused");
      await writeEvidence("P15.02/negative-responses.json", { badSignature, wrongLiaison, unknownPeer, unknownOp, wrongProject, remote, traversal, linked });
      await writeEvidence("P15.02/ssh-tripwire.json", { invoked: false });
    } finally {
      await docLab.dispose();
    }
    await writeEvidence("P15.02/identity-diff.json", { before, after: relevantSnapshot(await lab.snapshot()) });
  } finally {
    process.env.PATH = oldPath;
    await lab.dispose();
  }
});

test("P15.03 admits once across retries and adapter restart and rejects a changed payload", timeout, async () => {
  const lab = await peerBridgeLab();
  try {
    const store = lab.memoryRecords();
    const exchanges: { request: unknown; result: unknown }[] = [];
    const bridge = lab.bridge(store, undefined, (inner) => recordTransport(inner, exchanges));
    const input = { peer: "oc2-native", project: "firstmate-opencode2", text: "one durable instruction", key: "stable-admit" };
    const first = await bridge.route(input);
    assert.equal(first.status, "ok");
    assert.equal(first.delivery?.state, "admitted");
    const second = await bridge.route(input);
    const third = await bridge.route(input);
    assert.equal(second.status, "duplicate");
    assert.equal(third.status, "duplicate");
    assert.equal(second.delivery?.corr, first.delivery?.corr);
    assert.equal(third.delivery?.corr, first.delivery?.corr);
    assert.deepEqual(await inbox(lab, "oc2-native"), { pending: ["0001.msg"], handled: [] });

    const restartAt = Date.now();
    const admission = exchanges.find(({ request }) => (request as { op?: string }).op === "peer.admit");
    assert.ok(admission, "raw admission exchange must be retained");
    const adapterRetry = responseValue(await rawFixtureCall(lab, admission.request));
    assert.equal(adapterRetry.status, "duplicate");
    assert.equal(adapterRetry.delivery.corr, first.delivery?.corr);
    const restarted = lab.bridge(store);
    const conflict = await restarted.route({ ...input, text: "changed payload" });
    assert.equal(conflict.status, "rejected");
    assert.equal(conflict.error?.code, "idempotency_conflict");
    assert.deepEqual(await inbox(lab, "oc2-native"), { pending: ["0001.msg"], handled: [] });
    const pending = await readdir(join(lab.mainHome, "state", "pending-replies"));
    assert.equal(pending.length, 1);
    await writeEvidence("P15.03/exchanges.json", exchanges);
    await writeEvidence("P15.03/adapter-restart-retry.json", adapterRetry);
    await writeEvidence("P15.03/restart.json", { restartAt, retryAt: Date.now() });
    await writeEvidence("P15.03/inbox.json", await inbox(lab, "oc2-native"));
    await writeEvidence("P15.03/conflict.json", conflict);
    await writeEvidence("P15.03/records.json", store.export("peer/"));
    await writeEvidence("P15.03/adapter-state.json", await fixtureState(lab));
  } finally {
    await lab.dispose();
  }
});

test("P15.04 keeps admitted, worker acknowledged and correlated reply as separate facts", timeout, async () => {
  const lab = await peerBridgeLab();
  try {
    const store = lab.memoryRecords();
    const bridge = lab.bridge(store);
    const route = await bridge.route({ peer: "oc2-native", project: "firstmate-opencode2", text: "ack/reply", key: "ack-reply" });
    const corr = route.delivery!.corr!;
    const before = await bridge.status({ requestID: route.request_id });
    assert.equal(before.delivery?.worker_ack, "pending");
    assert.equal(before.reply?.state, "pending");
    await moveToHandled(lab, "oc2-native", "0001.msg");
    const acknowledged = await bridge.status({ requestID: route.request_id });
    assert.equal(acknowledged.delivery?.worker_ack, "acknowledged");
    assert.equal(acknowledged.reply?.state, "pending");
    await writeFile(join(lab.mainHome, "state", "oc2-native.status"), `completed corr=${corr}\n`);
    const resolved = await bridge.status({ requestID: route.request_id });
    assert.equal(resolved.delivery?.worker_ack, "acknowledged");
    assert.equal(resolved.reply?.state, "resolved");
    assert.equal(resolved.reply?.resolved_via, "status");
    const again = await bridge.status({ requestID: route.request_id });
    assert.equal(again.reply?.state, "resolved");
    assert.equal(Object.keys(store.export("peer/replies/")).length, 1, "repeated polls must not duplicate replies");
    await writeEvidence("P15.04/admission.json", route);
    await writeEvidence("P15.04/acknowledged.json", acknowledged);
    await writeEvidence("P15.04/resolved.json", resolved);
    await writeEvidence("P15.04/repeat.json", again);
    await writeEvidence("P15.04/reply-records.json", store.export("peer/replies/"));
  } finally {
    await lab.dispose();
  }
});

test("P15.05 fetches only the offered confined document and never a transcript endpoint", timeout, async () => {
  const lab = await peerBridgeLab();
  try {
    const store = lab.memoryRecords();
    const bridge = lab.bridge(store);
    const route = await bridge.route({ peer: "oc2-native", project: "firstmate-opencode2", text: "doc", key: "doc" });
    const corr = route.delivery!.corr!;
    const config = await lab.readConfig();
    const home = config.peers["oc2-native"].home as string;
    await mkdir(join(home, "data", "oc2-native"), { recursive: true });
    const content = "# Peer report\n\nEvidence body.\n";
    await writeFile(join(home, "data", "oc2-native", "report.md"), content);
    await writeFile(join(lab.mainHome, "state", "oc2-native.status"),
      `done corr=${corr} report=data/oc2-native/report.md\n`);
    const first = await bridge.status({ requestID: route.request_id, includeDocument: true });
    assert.equal(first.reply?.state, "resolved");
    assert.equal(first.document_result?.status, "ok");
    assert.equal(first.document_result?.content, content);
    assert.equal(first.document_result?.sha256, createHash("sha256").update(content).digest("hex"));
    const second = await bridge.status({ requestID: route.request_id, includeDocument: true });
    assert.equal(second.document_result?.status, "duplicate");
    assert.equal(second.document_result?.replay, true);
    assert.equal(second.document_result?.sha256, first.document_result?.sha256);
    const violations = [...lab.desktop.violations, ...lab.security.violations, ...lab.lawy.violations];
    assert.deepEqual(violations, [], "no context/message/transcript endpoint may be called");
    assert.equal(Object.keys(store.export("peer/replies/")).length, 1);

    const prose = await bridge.route({ peer: "oc2-native", project: "firstmate-opencode2", text: "prose", key: "prose" });
    await writeFile(join(lab.mainHome, "state", "oc2-native.status"),
      `done corr=${prose.delivery!.corr} see data/oc2-native/report.md for prose\n`);
    const refused = await bridge.status({ requestID: prose.request_id, includeDocument: true });
    assert.equal(refused.document_result?.error?.code, "doc_refused");
    await writeEvidence("P15.05/status.json", first);
    await writeEvidence("P15.05/document.json", first.document_result);
    await writeEvidence("P15.05/repeat.json", second.document_result);
    await writeEvidence("P15.05/prose-refusal.json", refused.document_result);
    await writeEvidence("P15.05/fake-server-logs.json", {
      desktop: lab.desktop.requests, security: lab.security.requests, lawy: lab.lawy.requests, violations,
    });
  } finally {
    await lab.dispose();
  }
});

test("P15.06 cascades only project entries with per-peer transport and budgets", timeout, async () => {
  const lab = await peerBridgeLab();
  try {
    await lab.writeConfig((config) => {
      config.peers["lawy-oauth"].transport = "agent";
      config.peers["lawy-oauth"].projects = ["lawy-agent-tool-gateway", "system-config"];
      config.peers["lawy-privacy"].transport = "direct";
      config.peers["lawy-privacy"].budget = 1_000;
      config.peers["lawy-privacy"].used = 100;
      config.peers["lawy-statecharts"].transport = "direct";
      config.peers["lawy-statecharts"].over_budget = true;
      config.peers["lawy-statecharts"].used = 950;
      config.peers["lawy-statecharts"].budget = 1_000;
      config.peers["lawy-uiux"].transport = "deferred";
      config.peers.security.transport = "unavailable";
    });
    const store = lab.memoryRecords();
    const exchanges: { request: unknown; result: unknown }[] = [];
    const bridge = lab.bridge(store, undefined, (inner) => recordTransport(inner, exchanges));
    const config = await lab.readConfig();
    const captainBefore = await Promise.all(["lawy-oauth", "lawy-privacy", "lawy-statecharts", "security", "lawy-uiux"]
      .map(async (peer) => [peer, await readFile(join(config.peers[peer].home, "data", "captain.md"), "utf8")]));
    const entries = [{ key: "project-note", text: "Project scoped fact." }];
    const first = await bridge.cascade({ cascadeID: "csc_p15_06", project: "lawy-agent-tool-gateway", entries });
    const byPeer = new Map(first.peers.map((peer) => [peer.peer, peer]));
    assert.equal(byPeer.get("lawy-oauth")?.transport, "agent");
    assert.equal(byPeer.get("lawy-oauth")?.result, "queued");
    assert.equal(byPeer.get("lawy-privacy")?.transport, "direct");
    assert.equal(byPeer.get("lawy-privacy")?.result, "written");
    assert.equal(byPeer.get("lawy-statecharts")?.result, "rejected");
    assert.equal(byPeer.get("lawy-statecharts")?.reason, "budget_exceeded");
    assert.equal(byPeer.get("lawy-uiux")?.transport, "deferred");
    assert.equal(byPeer.get("lawy-uiux")?.result, "unknown");
    assert.equal(byPeer.get("security")?.result, "unknown");
    for (const peer of ["lawy-oauth", "lawy-privacy", "lawy-statecharts", "security", "lawy-uiux"]) {
      assert.equal(await readFile(join(config.peers[peer].home, "data", "captain.md"), "utf8"),
        captainBefore.find(([id]) => id === peer)![1]);
    }
    const privacy = await readFile(join(config.peers["lawy-privacy"].home, "data", "learnings.md"), "utf8");
    assert.match(privacy, /\[oc2:lawy-agent-tool-gateway\] project-note: Project scoped fact\./);
    assert.doesNotMatch(privacy, /firstmate-opencode2|system-config|operator/);
    const statecharts = await readFile(join(config.peers["lawy-statecharts"].home, "data", "learnings.md"), "utf8");
    assert.equal(statecharts, "", "over-budget home must not be written");
    const oauthInbox = await readdir(join(lab.mainHome, "state", "lawy-oauth.inbox"));
    assert.equal(oauthInbox.filter((name) => name.endsWith(".msg")).length, 1);
    const oauthBody = await readFile(join(lab.mainHome, "state", "lawy-oauth.inbox", oauthInbox[0]!), "utf8");
    assert.match(oauthBody, /project-note/);
    assert.doesNotMatch(oauthBody, /operator|firstmate-opencode2|system-config/);
    const retry = await bridge.cascade({ cascadeID: "csc_p15_06", project: "lawy-agent-tool-gateway", entries });
    assert.equal(retry.replay, true);
    assert.equal(await readFile(join(config.peers["lawy-privacy"].home, "data", "learnings.md"), "utf8"), privacy);
    assert.equal((await readdir(join(lab.mainHome, "state", "lawy-oauth.inbox"))).filter((name) => name.endsWith(".msg")).length, 1);
    await writeEvidence("P15.06/cascade.json", first);
    await writeEvidence("P15.06/exchanges.json", exchanges);
    await writeEvidence("P15.06/retry.json", retry);
    await writeEvidence("P15.06/direct-learnings.txt", privacy);
    await writeEvidence("P15.06/captain-files.json", captainBefore);
    await writeEvidence("P15.06/cascade-record.json", store.export("peer/cascades/"));
  } finally {
    await lab.dispose();
  }
});

test("P15.07 restart/replay preserves prepared, delivered, acknowledged and replied work without duplicates", timeout, async () => {
  const lab = await peerBridgeLab();
  try {
    const store = lab.memoryRecords();
    const restarts: number[] = [];
    await lab.writeConfig((config) => { config.peers["oc2-native"].fault = "exit_after_inbox"; });
    const first = await lab.bridge(store).route({ peer: "oc2-native", project: "firstmate-opencode2", text: "crash", key: "crash" });
    assert.equal(first.status, "unknown");
    assert.deepEqual(await inbox(lab, "oc2-native"), { pending: ["0001.msg"], handled: [] });
    restarts.push(Date.now());
    await lab.writeConfig((config) => { delete config.peers["oc2-native"].fault; });
    const admitted = await lab.bridge(store).route({ peer: "oc2-native", project: "firstmate-opencode2", text: "crash", key: "crash" });
    assert.equal(admitted.status, "ok");
    assert.deepEqual(await inbox(lab, "oc2-native"), { pending: ["0001.msg"], handled: [] });

    await lab.writeConfig((config) => { config.peers["oc2-native"].fault = "exit_after_pending"; });
    const pendingCrash = await lab.bridge(store).route({ peer: "oc2-native", project: "firstmate-opencode2", text: "pending", key: "pending" });
    assert.equal(pendingCrash.status, "unknown");
    await lab.writeConfig((config) => { delete config.peers["oc2-native"].fault; });
    const adopted = await lab.bridge(store).route({ peer: "oc2-native", project: "firstmate-opencode2", text: "pending", key: "pending" });
    assert.equal(adopted.status, "ok");
    assert.deepEqual(await inbox(lab, "oc2-native"), { pending: ["0001.msg", "0002.msg"], handled: [] });

    await moveToHandled(lab, "oc2-native", "0001.msg");
    const corr = admitted.delivery!.corr!;
    await writeFile(join(lab.mainHome, "state", "oc2-native.status"),
      `done corr=${corr}\nuncorrelated blocker line\n`);
    restarts.push(Date.now());
    const replay = await lab.bridge(store).recover();
    assert.equal(replay.status, "ok", JSON.stringify(replay.errors));
    assert.equal(replay.events.length, 2);
    assert.equal(replay.replies.length, 1);
    const eventCount = Object.keys(store.export("peer/events/")).length;
    const replyCount = Object.keys(store.export("peer/replies/")).length;
    assert.equal(eventCount, 2);
    assert.equal(replyCount, 1);
    const acknowledged = await lab.bridge(store).recover();
    assert.equal(acknowledged.events.length, 0);
    assert.equal(acknowledged.replies.length, 0);
    assert.equal(Object.keys(store.export("peer/events/")).length, eventCount);
    assert.equal(Object.keys(store.export("peer/replies/")).length, replyCount);

    // Replacing/truncating the status fixture replays the same identities;
    // a genuinely new line at a later position is still a new event.
    await writeFile(join(lab.mainHome, "state", "oc2-native.status"),
      `done corr=${corr}\nuncorrelated blocker line\nnew line after replacement\n`);
    restarts.push(Date.now());
    const replaced = await lab.bridge(store).recover();
    assert.equal(replaced.events.length, 1);
    assert.equal(replaced.events[0]!.line, "new line after replacement");
    assert.equal(Object.keys(store.export("peer/events/")).length, eventCount + 1);
    assert.equal(Object.keys(store.export("peer/replies/")).length, replyCount);
    await writeEvidence("P15.07/restart-timestamps.json", restarts);
    await writeEvidence("P15.07/restart-replay.json", replay);
    await writeEvidence("P15.07/ack-replay.json", acknowledged);
    await writeEvidence("P15.07/replaced-replay.json", replaced);
    await writeEvidence("P15.07/records.json", store.export("peer/"));
    await writeEvidence("P15.07/adapter-state.json", await fixtureState(lab));
  } finally {
    await lab.dispose();
  }
});

test("P15.08 slow, unavailable and remote peers stay unknown/deferred while others complete", timeout, async () => {
  const lab = await peerBridgeLab();
  try {
    const config = await lab.readConfig();
    await rm(config.peers["lawy-privacy"].home, { recursive: true, force: true });
    await lab.writeConfig((current) => {
      current.peers["lawy-oauth"].delay_ms = 15_000;
      current.peers["lawy-oauth"].transport = "agent";
      current.peers["lawy-statecharts"].transport = "agent";
      current.peers["remote-cascade"] = {
        home: join(lab.root, "remote"), projects: ["lawy-agent-tool-gateway"], owner: "legacy", enabled: true,
        allow_projectless: false, allowed_ops: ["peer.describe", "peer.admit", "peer.status", "peer.reconcile",
          "peer.memory.cascade", "peer.doc.get"], profile: "desktop",
        session: FIXTURE_PEERS["oc2-native"].session, route: "host", transport: "deferred", budget: 10, used: 0,
      };
    });
    const before = identitySnapshot(await lab.snapshot());
    const store = lab.memoryRecords();
    const discovery = await lab.bridge(store).describe({ probe: false });
    assert.equal(discovery.error?.code, "home_unavailable", JSON.stringify(discovery));
    assert.ok(discovery.peers.some(({ peer, identity }) => peer === "lawy-oauth" && identity));
    const timeoutMs = 2_500;
    const bridge = lab.bridge(store, timeoutMs);
    const started = Date.now();
    const result = await bridge.cascade({
      cascadeID: "csc_p15_08", project: "lawy-agent-tool-gateway", entries: [{ key: "slow", text: "bounded" }],
      peers: ["lawy-oauth", "lawy-privacy", "remote-cascade", "lawy-statecharts"],
    });
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 8_000, `cascade took ${elapsed}ms`);
    const byPeer = new Map(result.peers.map((peer) => [peer.peer, peer]));
    assert.equal(byPeer.get("lawy-oauth")?.result, "unknown");
    assert.equal(byPeer.get("lawy-oauth")?.transport, "unavailable");
    assert.equal(byPeer.get("lawy-privacy")?.result, "unknown");
    assert.equal(byPeer.get("remote-cascade")?.transport, "deferred");
    assert.equal(byPeer.get("lawy-statecharts")?.result, "queued");
    assert.equal(result.status, "unknown");
    assert.deepEqual(identitySnapshot(await lab.snapshot()), before, "unavailable peers must not be replaced or written");
    await writeEvidence("P15.08/cascade.json", result);
    await writeEvidence("P15.08/timing.json", { elapsedMs: elapsed, timeoutMs });
  } finally {
    await lab.dispose();
  }
});

test("P15.09 keeps security on its isolated profile when it is unavailable", timeout, async () => {
  const lab = await peerBridgeLab();
  try {
    await lab.writeConfig((config) => { config.peers.security.owner = "oc2"; });
    const store = lab.memoryRecords();
    const bridge = lab.bridge(store);
    const config = await lab.readConfig();
    const metaPath = join(lab.mainHome, "state", "security.meta");
    const metaBefore = createHash("sha256").update(await readFile(metaPath)).digest("hex");
    lab.security.setAvailable(false);
    const routed = await bridge.route({ peer: "security", project: "lawy-agent-tool-gateway", text: "isolated", key: "security" });
    assert.equal(routed.status, "unknown");
    assert.equal(routed.error?.code, "server_unreachable");
    assert.equal(routed.delivery?.state, "admitted");
    assert.equal(routed.identity?.server.profile, "security-isolated");
    assert.equal(routed.identity?.server.session, FIXTURE_PEERS.security.session);
    assert.ok(!lab.desktop.requests.some(({ session }) => session === FIXTURE_PEERS.security.session));
    assert.equal(createHash("sha256").update(await readFile(metaPath)).digest("hex"), metaBefore);
    lab.security.setAvailable(true);
    const reconciled = await bridge.reconcile({ peer: "security", replay: true });
    assert.equal(reconciled.status, "ok", JSON.stringify(reconciled.errors));
    const status = await bridge.status({ requestID: routed.request_id });
    assert.equal(status.delivery?.endpoint?.server, "reachable");
    assert.equal(status.identity?.server.session, FIXTURE_PEERS.security.session);
    assert.equal(createHash("sha256").update(await readFile(metaPath)).digest("hex"), metaBefore);
    await writeEvidence("P15.09/unreachable.json", routed);
    await writeEvidence("P15.09/restored-reconcile.json", reconciled);
    await writeEvidence("P15.09/status.json", status);
    await writeEvidence("P15.09/meta-sha256.json", { before: metaBefore,
      after: createHash("sha256").update(await readFile(metaPath)).digest("hex") });
    await writeEvidence("P15.09/fake-server-logs.json", {
      desktop: lab.desktop.requests, security: lab.security.requests,
    });
    assert.ok(config.peers.security.profile === "security-isolated");
  } finally {
    await lab.dispose();
  }
});

test("P15.10 performs one recovery repost and one escalation before a late reply", timeout, async () => {
  const lab = await peerBridgeLab();
  try {
    await lab.writeConfig((config) => { config.peers["oc2-native"].grace_ms = 50; });
    const store = lab.memoryRecords();
    const bridge = lab.bridge(store);
    const route = await bridge.route({ peer: "oc2-native", project: "firstmate-opencode2", text: "miss reply", key: "miss" });
    await moveToHandled(lab, "oc2-native", "0001.msg");
    await delay(80);
    const first = await bridge.reconcile({ peer: "oc2-native" });
    await bridge.reconcile({ peer: "oc2-native" });
    await bridge.reconcile({ peer: "oc2-native" });
    const inboxState = await inbox(lab, "oc2-native");
    assert.equal(inboxState.pending.length, 1, "one recovery repost");
    assert.equal(inboxState.handled.length, 1);
    const escalations = await bridge.escalations();
    assert.equal(escalations.length, 1, "at most one keyed escalation");
    assert.equal(first.escalations.length, 1);
    await writeFile(join(lab.mainHome, "state", "oc2-native.status"),
      `late answer corr=${route.delivery!.corr}\n`);
    const resolved = await bridge.reconcile({ peer: "oc2-native", replay: true });
    assert.equal(resolved.replies.length, 1);
    assert.equal(resolved.replies[0]!.state, "resolved");
    assert.deepEqual(await bridge.escalations(), [], "late reply resolves the escalation");
    assert.equal((await inbox(lab, "oc2-native")).pending.length, 1, "no repeated injection");
    const violations = [...lab.desktop.violations, ...lab.security.violations, ...lab.lawy.violations];
    assert.deepEqual(violations, []);
    await writeEvidence("P15.10/first-reconcile.json", first);
    await writeEvidence("P15.10/escalation.json", escalations);
    await writeEvidence("P15.10/late-reply.json", resolved);
    await writeEvidence("P15.10/inbox.json", await inbox(lab, "oc2-native"));
  } finally {
    await lab.dispose();
  }
});

test("P15.11 transfers attention ownership without historical duplicate alerts", timeout, async () => {
  const lab = await peerBridgeLab({ owners: { "oc2-native": "legacy" } });
  const ownerHistory: unknown[] = [];
  try {
    const store = lab.memoryRecords();
    let bridge = lab.bridge(store);
    const route = await bridge.route({ peer: "oc2-native", project: "firstmate-opencode2", text: "owner", key: "owner" });
    await writeFile(join(lab.mainHome, "state", "oc2-native.status"),
      `first corr=${route.delivery!.corr}\nuncorrelated pr-ready\n`);
    const legacy = await bridge.reconcile({ peer: "oc2-native" });
    assert.equal(legacy.status, "rejected");
    assert.equal(Object.keys(store.export("peer/events/")).length, 0);
    ownerHistory.push({ owner: "legacy", events: 0 });

    await lab.writeConfig((config) => { config.peers["oc2-native"].owner = "oc2"; });
    ownerHistory.push({ owner: "oc2", changedAt: Date.now() });
    bridge = lab.bridge(store);
    const transferred = await bridge.recover();
    assert.equal(transferred.status, "ok", JSON.stringify(transferred.errors));
    assert.equal(transferred.events.length, 2);
    assert.equal(transferred.replies.length, 1);
    await bridge.reconcile();
    assert.equal(Object.keys(store.export("peer/events/")).length, 2);
    assert.equal(Object.keys(store.export("peer/replies/")).length, 1);

    await lab.writeConfig((config) => { config.peers["oc2-native"].owner = "legacy"; });
    ownerHistory.push({ owner: "legacy", changedAt: Date.now() });
    await writeFile(join(lab.mainHome, "state", "oc2-native.status"),
      `first corr=${route.delivery!.corr}\nuncorrelated pr-ready\nnew legacy-owned line\n`);
    const back = await lab.bridge(store).recover();
    assert.equal(back.events.length, 0);
    assert.equal(Object.keys(store.export("peer/events/")).length, 2);

    await lab.writeConfig((config) => { config.peers["oc2-native"].owner = "oc2"; });
    const again = await lab.bridge(store).recover();
    assert.equal(again.events.length, 1, "only the line not already consumed in oc2 mode");
    assert.equal(again.events[0]!.line, "new legacy-owned line");
    assert.equal(Object.keys(store.export("peer/events/")).length, 3);
    await writeEvidence("P15.11/owner-history.json", ownerHistory);
    await writeEvidence("P15.11/legacy-reconcile.json", legacy);
    await writeEvidence("P15.11/transferred.json", transferred);
    await writeEvidence("P15.11/transfer-back.json", back);
    await writeEvidence("P15.11/retransfer.json", again);
    await writeEvidence("P15.11/records.json", store.export("peer/"));
  } finally {
    await lab.dispose();
  }
});

test("P15.12 measures local reconcile/replay latency and cadence bounds", timeout, async () => {
  const lab = await peerBridgeLab();
  try {
    const store = lab.memoryRecords();
    const bridge = lab.bridge(store);
    const route = await bridge.route({ peer: "oc2-native", project: "firstmate-opencode2", text: "cadence", key: "cadence" });
    await moveToHandled(lab, "oc2-native", "0001.msg");
    const writtenAt = Date.now();
    await writeFile(join(lab.mainHome, "state", "oc2-native.status"), `done corr=${route.delivery!.corr}\n`);
    const started = Date.now();
    const reconciled = await bridge.reconcile({ peer: "oc2-native" });
    const observedAt = Date.now();
    assert.equal(reconciled.replies.length, 1);
    const latency = observedAt - started;
    assert.ok(latency < 5_000);
    const restartedAt = Date.now();
    const replayed = await lab.bridge(store).recover();
    assert.equal(replayed.replies.length, 0, "acked reply is not emitted again after restart");
    const restartLatency = Date.now() - restartedAt;
    assert.ok(restartLatency < 5_000);
    const cadence = {
      scheduledInterval: "5 minutes",
      scheduledIntervalMs: 300_000,
      measuredLocalReconcileMs: latency,
      measuredRestartReplayMs: restartLatency,
      statusWrittenAt: writtenAt,
      replyObservedAt: observedAt,
      restartBound: "acked cursor replay is idempotent; a down OC2 service loses no line",
      liveJointRehearsal: "deferred: real 5-minute wall-clock and grace latency require the main adapter",
    };
    await writeEvidence("P15.12/cadence.json", cadence);
    await writeEvidence("P15.12/reconcile.json", reconciled);
    await writeEvidence("P15.12/replay.json", replayed);
  } finally {
    await lab.dispose();
  }
});

test("P15.13 descriptor allowed_ops drives peer.admit before any admission record", timeout, async () => {
  const lab = await peerBridgeLab();
  try {
    const store = lab.memoryRecords();
    const bridge = lab.bridge(store);
    const config = await lab.readConfig();
    const policyOps = [...config.peers["oc2-native"].allowed_ops as string[]];
    assert.ok(policyOps.includes("peer.admit"), "the fixture policy starts with peer.admit");
    const withoutAdmit = policyOps.filter((op) => op !== "peer.admit");

    await lab.writeConfig((current) => { current.peers["oc2-native"].allowed_ops = withoutAdmit; });
    const refusedDescriptor = await bridge.describe({ peer: "oc2-native" });
    assert.equal(refusedDescriptor.status, "ok", JSON.stringify(refusedDescriptor));
    assert.deepEqual(refusedDescriptor.peers[0]?.allowed_ops, withoutAdmit,
      "the descriptor carries the policy-derived grant rather than a hard-coded client default");
    assert.ok(refusedDescriptor.peers[0]?.identity);

    const adapterBefore = await fixtureState(lab);
    const clientBefore = store.export("peer/");
    await assert.rejects(
      bridge.route({ peer: "oc2-native", project: "firstmate-opencode2", text: "denied by policy", key: "policy-gate" }),
      (error: unknown) => (error as { code?: string }).code === "op_forbidden",
    );
    assert.deepEqual(store.export("peer/"), clientBefore, "no client request/admission record is created");
    assert.deepEqual(await fixtureState(lab), adapterBefore, "no adapter request, ledger entry or inbox delivery is created");

    await lab.writeConfig((current) => { current.peers["oc2-native"].allowed_ops = policyOps; });
    const allowedDescriptor = await bridge.describe({ peer: "oc2-native" });
    assert.deepEqual(allowedDescriptor.peers[0]?.allowed_ops, policyOps);
    const routed = await bridge.route({
      peer: "oc2-native", project: "firstmate-opencode2", text: "allowed by policy", key: "policy-gate",
    });
    assert.equal(routed.status, "ok", JSON.stringify(routed));
    assert.equal(routed.delivery?.state, "admitted");
    assert.equal(Object.keys(store.export("peer/requests/")).length, 1);

    await writeEvidence("P15.13/descriptor-without-admit.json", refusedDescriptor);
    await writeEvidence("P15.13/adapter-state-after-refusal.json", adapterBefore);
    await writeEvidence("P15.13/descriptor-with-admit.json", allowedDescriptor);
    await writeEvidence("P15.13/admission.json", routed);
  } finally {
    await lab.dispose();
  }
});
