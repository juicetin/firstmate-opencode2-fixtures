import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PeerBridge } from "../../src/domain/peer-bridge.ts";
import {
  canonicalJSON,
  PEER_SCHEMA,
  peerKeyID,
  peerSignatureMaterial,
  payloadHash,
  sha256,
  signPeerRequest,
  verifyPeerSignature,
} from "../../src/domain/peer-bridge-contract.ts";
import { PEER_OPERATION_TIMEOUTS, PeerBridgeTransport, peerEnvironment, validatePeerBridgeConfig } from "../../src/adapters/opencode2/peer-transport.ts";
import { jsonCommand } from "../../src/adapters/opencode2/json-command.ts";
import type { Records } from "../../src/domain/fleet-records.ts";
import { Serial } from "../../src/domain/serial.ts";

test("canonical payload hashing and HMAC cover the exact request fields", () => {
  const key = Buffer.from("0123456789abcdef0123456789abcdef");
  const payload = { text: "hello", nested: { z: 1, a: [true, null] } };
  const reordered = { nested: { a: [true, null], z: 1 }, text: "hello" };
  assert.equal(canonicalJSON(payload), canonicalJSON(reordered));
  assert.equal(payloadHash(payload), payloadHash(reordered));
  const unsigned = {
    schema: PEER_SCHEMA,
    request_id: "req_test",
    idempotency_key: "0123456789abcdef0123456789abcdef",
    op: "peer.admit" as const,
    peer: "oc2-native",
    project: "firstmate-opencode2",
    client: { kind: "oc2-liaison" as const, liaison_id: "ses_liaison" },
    payload,
  };
  const auth = signPeerRequest(unsigned, key);
  const request = { ...unsigned, auth };
  assert.equal(verifyPeerSignature(request, key), true);
  assert.equal(verifyPeerSignature({ ...request, payload: { text: "changed" } }, key), false);
  assert.equal(verifyPeerSignature({ ...request, peer: "other" }, key), false);
  assert.equal(verifyPeerSignature({ ...request, request_id: "req_other" }, key), false);
  assert.equal(peerKeyID(key), `k_${createHash("sha256").update(key).digest("hex").slice(0, 16)}`);
});

test("signature material signs an absent project as an empty string and preserves scoped projects", () => {
  const key = Buffer.from("0123456789abcdef0123456789abcdef");
  const base = {
    schema: PEER_SCHEMA,
    request_id: "req_project_representation",
    idempotency_key: "0123456789abcdef0123456789abcdef",
    op: "peer.describe" as const,
    peer: "oc2-native",
    client: { kind: "oc2-liaison" as const, liaison_id: "ses_liaison" },
    payload: {},
  };
  const omitted = base;
  const explicitEmpty = { ...base, project: "" };
  const scoped = { ...base, project: "firstmate-opencode2" };

  const omittedMaterial = peerSignatureMaterial(omitted);
  assert.ok(omittedMaterial.includes('"project":""'));
  assert.ok(!omittedMaterial.includes('"project":null'));
  assert.equal(peerSignatureMaterial(explicitEmpty), omittedMaterial);
  assert.ok(peerSignatureMaterial(scoped).includes('"project":"firstmate-opencode2"'));

  const projectlessAuth = signPeerRequest(omitted, key);
  assert.equal(verifyPeerSignature({ ...omitted, auth: projectlessAuth }, key), true);
  const explicitEmptyAuth = signPeerRequest(explicitEmpty, key);
  assert.equal(explicitEmptyAuth.signature, projectlessAuth.signature);
  assert.equal(verifyPeerSignature({ ...explicitEmpty, auth: explicitEmptyAuth }, key), true);
  const scopedAuth = signPeerRequest(scoped, key);
  assert.equal(verifyPeerSignature({ ...scoped, auth: scopedAuth }, key), true);
  assert.equal(verifyPeerSignature({ ...scoped, project: "other", auth: scopedAuth }, key), false);

  // B02 is independent: payload hashing stays canonical JSON without a newline.
  assert.equal(payloadHash({}), "44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a");
  assert.notEqual(payloadHash({}),
    createHash("sha256").update(`${canonicalJSON({})}\n`, "utf8").digest("hex"));
});

test("peer environment allowlist and per-operation deadlines are bounded", () => {
  const env = peerEnvironment({ PATH: "/bin", HOME: "/home/test", TMPDIR: "/tmp", FM_HOME: "/fm", FM_ROOT_OVERRIDE: "/root",
    SECRET: "do-not-pass", AWS_SECRET_ACCESS_KEY: "do-not-pass" });
  assert.deepEqual(env, { PATH: "/bin", HOME: "/home/test", TMPDIR: "/tmp", FM_HOME: "/fm", FM_ROOT_OVERRIDE: "/root" });
  assert.equal(PEER_OPERATION_TIMEOUTS["peer.describe"], 20_000);
  assert.equal(PEER_OPERATION_TIMEOUTS["peer.admit"], 20_000);
  assert.equal(PEER_OPERATION_TIMEOUTS["peer.status"], 20_000);
  assert.equal(PEER_OPERATION_TIMEOUTS["peer.reconcile"], 60_000);
  assert.equal(PEER_OPERATION_TIMEOUTS["peer.memory.cascade"], 90_000);
  assert.equal(PEER_OPERATION_TIMEOUTS["peer.doc.get"], 20_000);
});

test("json command enforces request/response caps, timeout and non-zero exits", async () => {
  const root = await mkdtemp(join(tmpdir(), "peer-json-"));
  try {
    const script = join(root, "fixture.mjs");
    await writeFile(script, `#!/usr/bin/env node
let raw = "";
for await (const chunk of process.stdin) raw += chunk;
const request = JSON.parse(raw);
if (request.mode === "exit") process.exit(7);
if (request.mode === "slow") { await new Promise((resolve) => setTimeout(resolve, 500)); }
if (request.mode === "large") process.stdout.write(JSON.stringify({ value: "x".repeat(2048) }));
else process.stdout.write(JSON.stringify({ ok: true }));
`);
    await chmod(script, 0o700);
    const env = { PATH: process.env.PATH };
    const ok = await jsonCommand(script, [], { mode: "ok" }, { env, timeoutMs: 1_000, responseLimit: 1024 });
    assert.equal(ok.ok, true);
    const exit = await jsonCommand(script, [], { mode: "exit" }, { env, timeoutMs: 1_000 });
    assert.deepEqual({ ok: exit.ok, kind: exit.ok ? undefined : exit.kind }, { ok: false, kind: "exit" });
    const slow = await jsonCommand(script, [], { mode: "slow" }, { env, timeoutMs: 50 });
    assert.deepEqual({ ok: slow.ok, kind: slow.ok ? undefined : slow.kind }, { ok: false, kind: "timeout" });
    const large = await jsonCommand(script, [], { mode: "large" }, { env, timeoutMs: 1_000, responseLimit: 1024 });
    assert.deepEqual({ ok: large.ok, kind: large.ok ? undefined : large.kind }, { ok: false, kind: "oversize" });
    const oversizedRequest = await jsonCommand(script, [], { value: "x".repeat(2048) },
      { env, timeoutMs: 1_000, requestLimit: 1024 });
    assert.deepEqual({ ok: oversizedRequest.ok, kind: oversizedRequest.ok ? undefined : oversizedRequest.kind },
      { ok: false, kind: "oversize" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("adapter and key validation fail closed before use", async () => {
  const root = await mkdtemp(join(tmpdir(), "peer-config-"));
  try {
    const adapter = join(root, "adapter.mjs");
    const key = join(root, "peer-key");
    await writeFile(adapter, "#!/usr/bin/env node\n", { mode: 0o700 });
    await writeFile(key, Buffer.alloc(32, 3), { mode: 0o600 });
    const digest = createHash("sha256").update(await readFile(adapter)).digest("hex");
    const valid = await validatePeerBridgeConfig({
      fleet_peer_bridge: adapter,
      fleet_peer_bridge_sha256: digest,
      fleet_peer_key_file: key,
      fleet_peer_timeout_ms: 100,
    });
    assert.ok(valid);
    assert.equal(valid.keyID, peerKeyID(Buffer.alloc(32, 3)));
    assert.equal(valid.timeoutMs, 100);
    const labelled = await validatePeerBridgeConfig({
      fleet_peer_bridge: adapter,
      fleet_peer_bridge_sha256: digest,
      fleet_peer_key_file: key,
      fleet_peer_key_id: "k1",
    });
    assert.equal(labelled?.keyID, "k1");
    await assert.rejects(validatePeerBridgeConfig({
      fleet_peer_bridge: adapter,
      fleet_peer_bridge_sha256: digest,
      fleet_peer_key_file: key,
      fleet_peer_key_id: "bad key!",
    }), /key identifier/);
    await assert.rejects(validatePeerBridgeConfig({
      fleet_peer_bridge: adapter, fleet_peer_bridge_sha256: "0".repeat(64), fleet_peer_key_file: key,
    }), /does not match/);
    await chmod(key, 0o644);
    await assert.rejects(validatePeerBridgeConfig({
      fleet_peer_bridge: adapter, fleet_peer_bridge_sha256: digest, fleet_peer_key_file: key,
    }), /0400 or 0600/);
    await chmod(key, 0o600);
    const linked = join(root, "linked-key");
    await symlink(key, linked);
    await assert.rejects(validatePeerBridgeConfig({
      fleet_peer_bridge: adapter, fleet_peer_bridge_sha256: digest, fleet_peer_key_file: linked,
    }), /non-symlinked/);
    await assert.rejects(validatePeerBridgeConfig({ fleet_peer_bridge: adapter }), /together/);
    await assert.rejects(validatePeerBridgeConfig({
      fleet_peer_bridge: adapter, fleet_peer_bridge_sha256: digest, fleet_peer_key_file: key,
      fleet_peer_timeout_ms: 0,
    }), /integer/);
    const transport = new PeerBridgeTransport({ ...valid, adapterSha256: "0".repeat(64) });
    const result = await transport.call({
      schema: PEER_SCHEMA, request_id: "req_digest", idempotency_key: "0".repeat(32), op: "peer.describe", peer: "",
      client: { kind: "oc2-liaison", liaison_id: "ses_liaison" }, payload: {},
      auth: { key_id: valid.keyID, signature: "AA==" },
    });
    assert.equal(result.ok, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("revision-checked peer records reject stale writers and preserve revisions", async () => {
  const data = new Map<string, unknown>();
  const records: Records = {
    async get<T>(key: string) { return structuredClone(data.get(key)) as T | undefined; },
    async set<T>(key: string, value: T) { data.set(key, structuredClone(value)); },
    async remove(key: string) { data.delete(key); },
    async list<T>(prefix: string) {
      return [...data].filter(([key]) => key.startsWith(prefix)).map(([, value]) => structuredClone(value) as T);
    },
    async compareAndSet<T extends { revision: number }>(key: string, expected: number | undefined, value: T) {
      const current = data.get(key) as { revision?: number } | undefined;
      if (expected === undefined ? current !== undefined : current?.revision !== expected) return false;
      data.set(key, structuredClone(value));
      return true;
    },
  };
  const key = Buffer.alloc(32, 1);
  const bridge = new PeerBridge({
    liaisonID: "ses_liaison",
    transport: { async call() { throw new Error("unused"); } },
    records,
    serial: new Serial(),
    key,
    keyID: peerKeyID(key),
  });
  const identity = {
    home: "/tmp/peer", home_key: "local:/tmp/peer", parent: "local:/tmp/main",
    server: { profile: "desktop", url: "http://127.0.0.1:4096", session: "ses_peer" },
  };
  const descriptor = {
    peer: "peer-a", projects: ["app"], owner: "legacy", enabled: true, allow_projectless: false,
    allowed_ops: ["peer.describe"], identity,
  };
  const first = { schema: PEER_SCHEMA, request_id: "req_revision", op: "peer.describe", status: "ok", peers: [descriptor] };
  const transport = {
    async call(request: { request_id: string }) {
      return { ok: true as const, response: { ...first, request_id: request.request_id }, raw: "", durationMs: 0 };
    },
  };
  const revisioned = new PeerBridge({
    liaisonID: "ses_liaison", transport: transport as never, records, serial: new Serial(), key, keyID: peerKeyID(key),
  });
  await revisioned.describe();
  const stored = data.get("peer/identities/peer-a") as { revision: number };
  assert.equal(stored.revision, 0);
  await revisioned.describe();
  const updated = data.get("peer/identities/peer-a") as { revision: number };
  assert.equal(updated.revision, 1);
  assert.equal(await records.compareAndSet!("peer/identities/peer-a", 0, { revision: 2 }), false);
  assert.equal(bridge !== undefined, true);
});

test("unknown response contracts fail closed without inferred success", async () => {
  const records: Records = {
    async get<T>() { return undefined as T | undefined; },
    async set() {},
    async remove() {},
    async list<T>() { return [] as T[]; },
  };
  const key = Buffer.alloc(32, 2);
  const bridge = new PeerBridge({
    liaisonID: "ses_liaison",
    transport: {
      async call(request) {
        return { ok: true as const, response: {
          schema: "fm.peer-home.v2", request_id: request.request_id, op: request.op, status: "ok",
        }, raw: "", durationMs: 0 };
      },
    },
    records,
    serial: new Serial(),
    key,
    keyID: peerKeyID(key),
  });
  const result = await bridge.describe();
  assert.equal(result.status, "unknown");
  assert.equal(result.peers.length, 0);
  assert.equal(result.error?.code, "unsupported_contract");
});
test("fleet supervision and startup recovery invoke the peer reconcile path", async () => {
  const calls: { method: string; input?: unknown }[] = [];
  const peers = {
    async reconcile(input?: unknown) {
      calls.push({ method: "reconcile", input });
      return { status: "ok", replay: false, peers: [], events: [], replies: [], escalations: [], errors: [] };
    },
    async recover() {
      calls.push({ method: "recover" });
      return { status: "ok", replay: true, peers: [], events: [], replies: [], escalations: [], errors: [] };
    },
  } as unknown as PeerBridge;
  const parent = {
    id: "ses_liaison", parentID: undefined, archived: false, agent: "liaison",
    directory: "/neutral", projectID: "neutral", busy: false, background: [], pending: [], validation: [],
  };
  const records: Records = {
    async get<T>() { return undefined as T | undefined; },
    async set() {},
    async remove() {},
    async list<T>() { return [] as T[]; },
  };
  const { Fleet } = await import("../../src/domain/fleet.ts");
  const fleet = new Fleet(
    "ses_liaison",
    { directory: "/neutral", projectID: "neutral" },
    { async session() { return parent; } } as never,
    { async get() { return undefined; }, async list() { return []; }, async compareAndSet() { return true; } },
    records,
    new Serial(),
    {} as never,
    {},
    undefined,
    peers,
  );
  await fleet.supervise();
  await fleet.recover();
  assert.deepEqual(calls, [
    { method: "reconcile", input: undefined },
    { method: "recover" },
  ]);
});

test("transport never exposes key material in argv or accepted responses", async () => {
  const root = await mkdtemp(join(tmpdir(), "peer-key-leak-"));
  try {
    const key = Buffer.from("0123456789abcdef0123456789abcdef", "utf8");
    const keyPath = join(root, "peer-key");
    const argvPath = join(root, "argv.json");
    const adapter = join(root, "adapter.mjs");
    await writeFile(keyPath, key, { mode: 0o600 });
    await writeFile(adapter, `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(argvPath)}, JSON.stringify(process.argv));
let raw = "";
for await (const chunk of process.stdin) raw += chunk;
process.stdout.write(JSON.stringify({ schema: "fm.peer-home.v1", request_id: "req_leak", op: "peer.describe",
  status: "ok", peers: [], echo: ${JSON.stringify(key.toString("base64"))} }));
`, { mode: 0o700 });
    const adapterSha256 = createHash("sha256").update(await readFile(adapter)).digest("hex");
    const transport = new PeerBridgeTransport({
      adapterPath: adapter,
      adapterSha256,
      keyPath,
      keyID: "k1",
      key,
      timeoutMs: 1_000,
    });
    const result = await transport.call({
      schema: PEER_SCHEMA,
      request_id: "req_leak",
      idempotency_key: "0".repeat(32),
      op: "peer.describe",
      peer: "",
      client: { kind: "oc2-liaison", liaison_id: "ses_liaison" },
      payload: {},
      auth: { key_id: "k1", signature: "AA==" },
    });
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.code, "internal");
    const argv = JSON.parse(await readFile(argvPath, "utf8")) as string[];
    assert.deepEqual(argv.slice(2), []);
    assert.ok(!argv.some((arg) => arg.includes(key.toString("base64")) || arg.includes(key.toString())));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function raceSafeRecords() {
  const data = new Map<string, unknown>();
  const records: Records = {
    async get<T>(key: string) { return structuredClone(data.get(key)) as T | undefined; },
    async set<T>(key: string, value: T) { data.set(key, structuredClone(value)); },
    async remove(key: string) { data.delete(key); },
    async list<T>(prefix: string) {
      return [...data].filter(([key]) => key.startsWith(prefix)).map(([, value]) => structuredClone(value) as T);
    },
    async compareAndSet<T extends { revision: number }>(key: string, expected: number | undefined, value: T) {
      const current = data.get(key) as { revision?: number } | undefined;
      if (expected === undefined ? current !== undefined : current?.revision !== expected) return false;
      data.set(key, structuredClone(value));
      return true;
    },
  };
  return { records, data };
}

test("production reconcile records verified replies and inbox alerts before acknowledging either batch", async () => {
  const { records, data } = raceSafeRecords();
  const peer = "peer-a";
  const identity = {
    home: "/tmp/peer-a", home_key: "local:/tmp/peer-a", parent: "local:/tmp/main",
    server: { profile: "desktop", url: "http://127.0.0.1:4096", session: "ses_peera" },
  };
  const corr = "1".repeat(16);
  const cursorAck = "2".repeat(16);
  const inboxAck = "3".repeat(16);
  const line = `done [corr=${corr}]: verified (via-helper)`;
  const cursor = { schema: "fm.peer-cursor.v1", peer };
  let rounds = 0;
  const bridge = new PeerBridge({
    liaisonID: "ses_liaison", key: Buffer.alloc(32, 4), keyID: "fixture", records, serial: new Serial(),
    transport: {
      async call(request) {
        const envelope = { schema: PEER_SCHEMA, request_id: request.request_id, op: request.op, status: "ok", peer };
        let response: unknown;
        if (request.op === "peer.describe") {
          response = { ...envelope, identity, owner: "oc2", projects: ["app"],
            allowed_ops: ["peer.describe", "peer.status", "peer.reconcile"] };
        } else if (request.op === "peer.status") {
          assert.equal(request.payload.corr, corr);
          response = { ...envelope, identity, delivery: { state: "admitted", worker_ack: "acknowledged", corr },
            reply: { state: "resolved", line, resolved_via: "helper" } };
        } else {
          assert.equal(request.op, "peer.reconcile");
          rounds++;
          const first = rounds === 1;
          assert.deepEqual(request.payload.ack, first ? [] : rounds === 2 ? [inboxAck, cursorAck] : []);
          if (!first) {
            assert.ok(data.has(`peer/replies/${corr}`));
            assert.equal((await records.list("peer/events/peer-a/")).length, 2);
          }
          response = { ...envelope, peers: [{
            peer, status: "ok", identity, cursor, cursor_ack: first ? cursorAck : null,
            events: first ? [{ line, corr, line_sha256: sha256(line), occurrence: 1, event_id: sha256(`${peer}\n${line}\n1`) }] : [],
            replies: first ? [{ corr, line, pointer: "" }] : [], escalations: [],
            inbox: first ? { state: "escalated", record: "/tmp/main/state/peer-a.inbox/001.msg", count: "3", ack: inboxAck } : {},
          }] };
        }
        return { ok: true, response, raw: "", durationMs: 1 };
      },
    },
  });
  const first = await bridge.reconcile({ peer });
  assert.equal(first.status, "ok", JSON.stringify(first.errors));
  assert.equal(first.replies[0]?.corr, corr);
  assert.equal(first.replies[0]?.resolvedVia, "status");
  assert.equal(first.escalations[0]?.escalation?.source, "inbox");
  assert.equal(first.peers[0]?.inbox?.count, 3);
  for (let run = 0; run < 2; run++) {
    const replay = await bridge.reconcile({ peer, replay: true });
    assert.equal(replay.status, "ok", JSON.stringify(replay.errors));
    assert.deepEqual([replay.events, replay.replies, replay.escalations], [[], [], []]);
  }
  assert.equal(rounds, 3);
});

test("production reconcile refuses malformed, foreign, or failed rows before writing or acknowledging their events", async () => {
  const peer = "peer-a";
  const identity = {
    home: "/tmp/peer-a", home_key: "local:/tmp/peer-a", parent: "local:/tmp/main",
    server: { profile: "desktop", url: "http://127.0.0.1:4096", session: "ses_peera" },
  };
  const cases = [
    { row: { peer: "peer-b" }, code: "identity_mismatch" },
    { row: { identity: { ...identity, server: { ...identity.server, session: "ses_peerb" } } }, code: "identity_mismatch" },
    { row: { status: "unknown", error: "home_unavailable", identity: undefined }, code: "home_unavailable" },
    { row: { cursor: { schema: "fm.peer-cursor.v1", peer: "peer-b" } }, code: "unsupported_contract" },
    { row: { cursor_ack: "malformed" }, code: "unsupported_contract" },
    { row: { events: [{ line: "fixture", occurrence: 1, event_id: "bad", line_sha256: sha256("fixture") }] },
      code: "unsupported_contract" },
  ];
  for (const { row, code } of cases) {
    const { records, data } = raceSafeRecords();
    const bridge = new PeerBridge({
      liaisonID: "ses_liaison", key: Buffer.alloc(32, 4), keyID: "fixture", records, serial: new Serial(),
      transport: {
        async call(request) {
          const envelope = { schema: PEER_SCHEMA, request_id: request.request_id, op: request.op, status: "ok", peer };
          if (request.op === "peer.describe") {
            return { ok: true, response: { ...envelope, identity, owner: "oc2", allowed_ops: ["peer.reconcile"] },
              raw: "", durationMs: 1 };
          }
          assert.equal(request.op, "peer.reconcile");
          assert.deepEqual(request.payload.ack, []);
          return { ok: true, response: { ...envelope, peers: [{
            peer, identity, status: "ok", cursor: { schema: "fm.peer-cursor.v1", peer }, cursor_ack: "1".repeat(16),
            events: [], replies: [], escalations: [], inbox: {}, ...row,
          }] }, raw: "", durationMs: 1 };
        },
      },
    });
    const result = await bridge.reconcile({ peer });
    assert.equal(result.status, "unknown");
    assert.equal(result.peers[0]?.error?.code, code, JSON.stringify(result));
    assert.ok(![...data.keys()].some((key) => /peer\/(?:cursors|events|replies)\//.test(key)));
  }
});

test("concurrent memory cascades for the same cascade ID do not duplicate peer work", async () => {
  const { records, data } = raceSafeRecords();
  const identity = {
    home: "/tmp/peer-a", home_key: "local:/tmp/peer-a", parent: "local:/tmp/main",
    server: { profile: "desktop", url: "http://127.0.0.1:4096", session: "ses_peera" },
  };
  data.set("peer/identities/peer-a", {
    schemaVersion: 1, revision: 0, peer: "peer-a", createdAt: 0, updatedAt: 0,
    descriptor: {
      peer: "peer-a", projects: ["app"], owner: "oc2", enabled: true, allow_projectless: false,
      allowed_ops: ["peer.memory.cascade"],
    },
    identity,
  });
  let calls = 0;
  const key = Buffer.alloc(32, 4);
  const bridge = new PeerBridge({
    liaisonID: "ses_liaison",
    transport: {
      async call(request: { request_id: string }) {
        calls += 1;
        const mine = calls;
        await Promise.resolve();
        return {
          ok: true as const,
          response: {
            schema: PEER_SCHEMA, request_id: request.request_id, op: "peer.memory.cascade", status: "ok",
            peer: "peer-a", identity,
            peers: [{ peer: "peer-a", transport: "direct", result: mine === 1 ? "written" : "queued" }],
          },
          raw: "", durationMs: 0,
        };
      },
    },
    records,
    serial: new Serial(),
    key,
    keyID: peerKeyID(key),
  });
  const input = { cascadeID: "csc_race_01", project: "app", entries: [{ key: "note", text: "Race safe fact." }], peers: ["peer-a"] };
  const [first, second] = await Promise.all([bridge.cascade(input), bridge.cascade(input)]);
  const replays = [first.replay, second.replay];
  assert.deepEqual(replays.sort(), [false, true], "one call creates the record, the other replays it");
  const [fresh, replayed] = first.replay ? [second, first] : [first, second];
  assert.equal(replayed.cascade_id, fresh.cascade_id);
  assert.deepEqual(replayed.peers, fresh.peers, "the replayed result must reflect the single saved record, not its own discarded work");
  const stored = data.get("peer/cascades/csc_race_01") as { peers: unknown[] };
  assert.equal(stored.peers.length, 1);
});

test("a newer reply that omits resolved_via does not erase a previously recorded resolution path", async () => {
  const { records, data } = raceSafeRecords();
  const identity = {
    home: "/tmp/peer-a", home_key: "local:/tmp/peer-a", parent: "local:/tmp/main",
    server: { profile: "desktop", url: "http://127.0.0.1:4096", session: "ses_peera" },
  };
  data.set("peer/identities/peer-a", {
    schemaVersion: 1, revision: 0, peer: "peer-a", createdAt: 0, updatedAt: 0,
    descriptor: {
      peer: "peer-a", projects: ["app"], owner: "oc2", enabled: true, allow_projectless: false,
      allowed_ops: ["peer.status"],
    },
    identity,
  });
  const requestID = "req_reply_merge_test";
  data.set(`peer/requests/${requestID}`, {
    schemaVersion: 1, revision: 0, id: requestID, op: "peer.status", peer: "peer-a", project: "app",
    idempotencyKey: "0".repeat(32), payloadHash: "0".repeat(64), payload: {}, state: "acknowledged",
    corr: "1111111111111111",
    delivery: { state: "admitted", corr: "1111111111111111", worker_ack: "acknowledged" },
    createdAt: 0, updatedAt: 0, admittedAt: 0, acknowledgedAt: 0,
  });
  let calls = 0;
  const key = Buffer.alloc(32, 5);
  const bridge = new PeerBridge({
    liaisonID: "ses_liaison",
    transport: {
      async call(request: { request_id: string }) {
        calls += 1;
        const reply = calls === 1
          ? { state: "resolved", corr: "1111111111111111", line: "first line", resolved_via: "status", observed_at: 1_111 }
          : { state: "resolved", corr: "2222222222222222", line: "second line" };
        return {
          ok: true as const,
          response: {
            schema: PEER_SCHEMA, request_id: request.request_id, op: "peer.status", status: "ok",
            peer: "peer-a", identity,
            delivery: { state: "admitted", worker_ack: "acknowledged" },
            reply,
          },
          raw: "", durationMs: 0,
        };
      },
    },
    records,
    serial: new Serial(),
    key,
    keyID: peerKeyID(key),
  });
  const first = await bridge.status({ requestID });
  assert.equal(first.reply?.resolved_via, "status");
  assert.equal(first.reply?.observed_at, 1_111);
  await bridge.status({ requestID });
  const persisted = data.get(`peer/requests/${requestID}`) as { reply?: { corr?: string; resolved_via?: string; observed_at?: number } };
  assert.equal(persisted.reply?.corr, "2222222222222222", "the newer correlation token should still take effect");
  assert.equal(persisted.reply?.resolved_via, "status", "a reply that omits resolved_via must not erase the previously recorded value");
});

const b08Identity = {
  home: "/tmp/peer-a", home_key: "local:/tmp/peer-a", parent: "local:/tmp/main",
  server: { profile: "desktop", url: "http://127.0.0.1:4096", session: "ses_peera" },
};

function descriptorTransport(
  descriptor: () => Record<string, unknown>,
  onRequest?: (request: { op: string }) => void,
) {
  return {
    async call(request: { op: string; request_id: string }) {
      onRequest?.(request);
      if (request.op === "peer.describe") {
        return {
          ok: true as const,
          response: {
            schema: PEER_SCHEMA, request_id: request.request_id, op: request.op, status: "ok",
            peers: [descriptor()],
          },
          raw: "", durationMs: 0,
        };
      }
      return {
        ok: true as const,
        response: {
          schema: PEER_SCHEMA, request_id: request.request_id, op: request.op, status: "ok",
          peer: "peer-a", identity: b08Identity,
          delivery: { state: "admitted", corr: "0123456789abcdef", worker_ack: "pending" },
          reply: { state: "pending", corr: "0123456789abcdef" },
        },
        raw: "", durationMs: 0,
      };
    },
  };
}

test("B08 an identity-less local descriptor is rejected and cannot be persisted or authorized", async () => {
  const { records, data } = raceSafeRecords();
  let calls = 0;
  const bridge = new PeerBridge({
    liaisonID: "ses_liaison",
    transport: descriptorTransport(() => ({
      peer: "peer-a", projects: ["app"], owner: "oc2", enabled: true,
      allow_projectless: false, allowed_ops: ["peer.describe", "peer.admit"],
    }), () => { calls += 1; }),
    records, serial: new Serial(), key: Buffer.alloc(32, 8), keyID: "k1",
  });

  const described = await bridge.describe();
  assert.equal(described.status, "unknown");
  assert.equal(described.error?.code, "identity_mismatch");
  assert.deepEqual(described.peers, [], "the strict parser returns no usable descriptor");
  assert.equal(data.has("peer/identities/peer-a"), false, "an identity-less local descriptor is not persisted");

  const describeCalls = calls;
  await assert.rejects(
    bridge.route({ peer: "peer-a", project: "app", text: "must not route", key: "b08-missing" }),
    (error: unknown) => (error as { code?: string }).code === "identity_mismatch",
  );
  assert.equal(calls, describeCalls + 1, "the route performs only the failing describe, never peer.admit");
  assert.equal((await records.list("peer/requests/")).length, 0, "no admission record is created");
});

test("B08 identity_error is surfaced explicitly and never becomes a usable peer", async () => {
  const { records, data } = raceSafeRecords();
  const bridge = new PeerBridge({
    liaisonID: "ses_liaison",
    transport: descriptorTransport(() => ({
      peer: "peer-a", projects: ["app"], owner: "oc2", enabled: true,
      allow_projectless: false, allowed_ops: ["peer.describe", "peer.admit"],
      identity_error: "home_unavailable",
    })),
    records, serial: new Serial(), key: Buffer.alloc(32, 9), keyID: "k1",
  });

  const described = await bridge.describe();
  assert.equal(described.status, "unknown");
  assert.equal(described.error?.code, "home_unavailable");
  assert.equal(described.peers.length, 1, "the unavailable peer remains visible as an error entry");
  assert.equal(described.peers[0]?.identity, undefined);
  assert.equal(described.peers[0]?.identityError, "home_unavailable");

  const stored = data.get("peer/identities/peer-a") as {
    identity?: unknown; identityError?: { code: string; retryable?: boolean };
  };
  assert.equal(stored.identity, undefined);
  assert.deepEqual(stored.identityError, {
    code: "home_unavailable", message: "Peer peer-a identity is unavailable.", retryable: true,
  });
  await assert.rejects(
    bridge.route({ peer: "peer-a", project: "app", text: "must not route", key: "b08-error" }),
    (error: unknown) => (error as { code?: string }).code === "home_unavailable",
  );
  assert.equal((await records.list("peer/requests/")).length, 0, "the unavailable descriptor cannot authorize admission");
});

test("B09 missing or empty allowed_ops refuses peer.admit before any request record", async () => {
  for (const [label, grant] of [["missing", undefined], ["empty", []]] as const) {
    const { records } = raceSafeRecords();
    let calls = 0;
    const bridge = new PeerBridge({
      liaisonID: "ses_liaison",
      transport: descriptorTransport(() => ({
        peer: "peer-a", projects: ["app"], owner: "oc2", enabled: true,
        allow_projectless: false, identity: b08Identity,
        ...(grant === undefined ? {} : { allowed_ops: grant }),
      }), () => { calls += 1; }),
      records, serial: new Serial(), key: Buffer.alloc(32, 10), keyID: "k1",
    });

    const described = await bridge.describe();
    assert.equal(described.status, "ok", label);
    assert.deepEqual(described.peers[0]?.allowed_ops, [], label);
    const afterDescribe = calls;
    await assert.rejects(
      bridge.route({ peer: "peer-a", project: "app", text: "must not route", key: `b09-${label}` }),
      (error: unknown) => (error as { code?: string }).code === "op_forbidden",
      label,
    );
    assert.equal(calls, afterDescribe, `${label}: no transport call may carry peer.admit`);
    assert.equal((await records.list("peer/requests/")).length, 0, `${label}: no admission record may exist`);
  }
});

test("B09 the policy-derived allowed_ops grant is what enables peer.admit", async () => {
  const { records, data } = raceSafeRecords();
  let allowed = ["peer.describe"];
  let admissionCalls = 0;
  const bridge = new PeerBridge({
    liaisonID: "ses_liaison",
    transport: descriptorTransport(() => ({
      peer: "peer-a", projects: ["app"], owner: "oc2", enabled: true,
      allow_projectless: false, identity: b08Identity, allowed_ops: [...allowed],
    }), (request) => { if (request.op === "peer.admit") admissionCalls += 1; }),
    records, serial: new Serial(), key: Buffer.alloc(32, 11), keyID: "k1",
  });

  const before = await bridge.describe({ peer: "peer-a" });
  assert.deepEqual(before.peers[0]?.allowed_ops, ["peer.describe"]);
  await assert.rejects(
    bridge.route({ peer: "peer-a", project: "app", text: "first attempt", key: "b09-policy" }),
    (error: unknown) => (error as { code?: string }).code === "op_forbidden",
  );
  assert.equal(admissionCalls, 0);
  assert.equal((await records.list("peer/requests/")).length, 0);

  // This is the adapter's policy-derived grant, not a client-side assumption.
  allowed = ["peer.describe", "peer.admit"];
  const refreshed = await bridge.describe({ peer: "peer-a" });
  assert.deepEqual(refreshed.peers[0]?.allowed_ops, ["peer.describe", "peer.admit"]);
  const routed = await bridge.route({ peer: "peer-a", project: "app", text: "first attempt", key: "b09-policy" });
  assert.equal(routed.status, "ok", JSON.stringify(routed));
  assert.equal(routed.delivery?.state, "admitted");
  assert.equal(admissionCalls, 1);
  assert.equal((await records.list("peer/requests/")).length, 1);
  assert.ok(data.has("peer/identities/peer-a"));
});

test("B10 cascade identity errors survive aggregate ok and replay, exact identity succeeds", async () => {
  const identity = b08Identity;
  const wrongIdentity = {
    ...identity,
    home: "/tmp/peer-b",
    home_key: "local:/tmp/peer-b",
  };
  const scenarios = [
    { name: "missing", responseIdentity: undefined, peerError: undefined },
    { name: "wrong", responseIdentity: wrongIdentity, peerError: undefined },
    {
      name: "peer-level error",
      responseIdentity: identity,
      peerError: { code: "identity_mismatch", message: "Peer peer-a returned an invalid identity." },
    },
  ] as const;

  for (const scenario of scenarios) {
    const { records } = raceSafeRecords();
    const key = Buffer.alloc(32, 12);
    const bridge = new PeerBridge({
      liaisonID: "ses_liaison",
      transport: {
        async call(request: { request_id: string }) {
          return {
            ok: true as const,
            response: {
              schema: PEER_SCHEMA, request_id: request.request_id, op: "peer.memory.cascade", status: "ok",
              peer: "peer-a",
              ...(scenario.responseIdentity ? { identity: scenario.responseIdentity } : {}),
              peers: [{
                peer: "peer-a", transport: "agent", result: "queued", corr: "0123456789abcdef",
                budget_before: 7, budget_after: null,
                ...(scenario.peerError ? { error: scenario.peerError } : {}),
              }],
            },
            raw: "", durationMs: 0,
          };
        },
      },
      records, serial: new Serial(), key, keyID: peerKeyID(key),
    });
    // Seed the same record shape the real describe path writes.
    await records.set("peer/identities/peer-a", {
      schemaVersion: 1, revision: 0, peer: "peer-a", identity,
      descriptor: {
        peer: "peer-a", projects: ["app"], owner: "oc2", enabled: true,
        allow_projectless: false, allowed_ops: ["peer.memory.cascade"],
      },
      updatedAt: 0,
    });
    const input = {
      cascadeID: `csc_b10_${scenario.name.replaceAll(" ", "_")}`, project: "app",
      entries: [{ key: "note", text: "B10 identity regression." }], peers: ["peer-a"],
    };
    const cascade = await bridge.cascade(input);
    assert.notEqual(cascade.status, "ok", `${scenario.name}: aggregate ok must not hide the peer identity error`);
    assert.equal(cascade.peers[0]?.result, "queued", `${scenario.name}: transport progress remains visible`);
    assert.equal(cascade.peers[0]?.error?.code, "identity_mismatch", scenario.name);

    const replay = await bridge.cascade(input);
    assert.equal(replay.replay, true);
    assert.notEqual(replay.status, "ok", `${scenario.name}: replay must retain the failure`);
    assert.equal(replay.peers[0]?.error?.code, "identity_mismatch", scenario.name);
  }

  const key = Buffer.alloc(32, 13);
  const { records } = raceSafeRecords();
  await records.set("peer/identities/peer-a", {
    schemaVersion: 1, revision: 0, peer: "peer-a", identity,
    descriptor: {
      peer: "peer-a", projects: ["app"], owner: "oc2", enabled: true,
      allow_projectless: false, allowed_ops: ["peer.memory.cascade"],
    },
    updatedAt: 0,
  });
  const bridge = new PeerBridge({
    liaisonID: "ses_liaison",
    transport: {
      async call(request: { request_id: string }) {
        return {
          ok: true as const,
          response: {
            schema: PEER_SCHEMA, request_id: request.request_id, op: "peer.memory.cascade", status: "ok",
            peer: "peer-a", identity,
            peers: [{ peer: "peer-a", transport: "agent", result: "queued", corr: "0123456789abcdef" }],
          },
          raw: "", durationMs: 0,
        };
      },
    },
    records, serial: new Serial(), key, keyID: peerKeyID(key),
  });
  const exact = await bridge.cascade({
    cascadeID: "csc_b10_exact", project: "app", entries: [{ key: "note", text: "Exact identity." }], peers: ["peer-a"],
  });
  assert.equal(exact.status, "ok", JSON.stringify(exact));
  assert.equal(exact.peers[0]?.error, undefined);
  assert.equal(exact.peers[0]?.result, "queued");
});
