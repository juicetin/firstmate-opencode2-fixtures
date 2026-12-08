import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { Attention, attentionID, heartbeatID } from "../../src/domain/attention.ts";
import type {
  AttentionKind, HeartbeatOptions, NativeAttention, NativePushNotification,
} from "../../src/domain/attention.ts";
import type { Records } from "../../src/domain/fleet-records.ts";

function records(): Records & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>();
  return {
    data,
    async get<T>(key: string) { return structuredClone(data.get(key)) as T | undefined; },
    async set(key, value) { data.set(key, JSON.parse(JSON.stringify(value))); },
    async remove(key) { data.delete(key); },
    async list<T>(prefix: string, limit = Infinity) {
      return [...data].filter(([key]) => key.startsWith(prefix)).sort().slice(0, limit)
        .map(([, value]) => structuredClone(value) as T);
    },
  };
}

function native() {
  const state = {
    pushes: [] as NativePushNotification[],
    clears: [] as string[][],
    failPush: false,
    failClear: false,
  };
  const transport: NativeAttention = {
    async push(notification) {
      if (state.failPush) throw new Error("native push unavailable");
      state.pushes.push(notification);
    },
    async clear(ids) {
      if (state.failClear) throw new Error("native clear unavailable");
      state.clears.push([...ids]);
    },
  };
  return { state, transport };
}

const heartbeat: HeartbeatOptions = {
  liaisonID: "ses_liaison", sessionID: "ses_liaison", directory: "/neutral",
  version: "2.4.5", pid: 42, startedAt: 0, staleAfterMs: 1_000,
};

const kinds: AttentionKind[] = [
  "pending-decision", "worker-stuck", "worker-unsettled", "worker-stale",
  "worker-failed", "failed-check", "pull-request", "service-gap",
];

test("every attention kind has a stable id, durable fields, and one native delivery", async () => {
  const store = records();
  const { state, transport } = native();
  const attention = new Attention(store, transport, { now: () => 1_000 });
  for (const kind of kinds) {
    const input = {
      kind, subject: `subject:${kind}`, key: "condition-1", sessionID: "ses_liaison",
      title: `Firstmate ${kind}`, body: `Body for ${kind}`, attention: true,
    };
    const first = await attention.raise(input);
    const again = await attention.raise(input);
    assert.equal(first.id, attentionID(kind, input.subject, input.key));
    assert.match(first.id, /^attn_[a-f0-9]{32}$/);
    assert.equal(first.kind, kind);
    assert.equal(first.subject, input.subject);
    assert.equal(first.state, "active");
    assert.equal(first.dedupe, JSON.stringify([kind, input.subject, input.key]));
    assert.equal(first.createdAt, 1_000);
    assert.equal(first.updatedAt, 1_000);
    assert.equal(again.id, first.id);
    assert.equal(again.createdAt, first.createdAt);
  }
  assert.equal(state.pushes.length, kinds.length);
  assert.deepEqual(new Set(state.pushes.map(({ id }) => id)), new Set(kinds.map((kind) =>
    attentionID(kind, `subject:${kind}`, "condition-1"))));
  assert.equal((await attention.list({ state: "active", limit: 100 })).length, kinds.length);
});

test("restart replay reuses delivered records and only retries an unfinished native side effect", async () => {
  const store = records();
  const { state, transport } = native();
  const first = new Attention(store, transport, { now: () => 10 });
  const record = await first.raise({
    kind: "worker-stuck", subject: "ses_worker", key: "stuck:1", sessionID: "ses_liaison",
    title: "Stuck", body: "Worker stuck",
  });
  assert.equal(state.pushes.length, 1);
  const restarted = new Attention(store, transport, { now: () => 20 });
  assert.deepEqual(await restarted.replay(), { pushed: 0, cleared: 0 });
  assert.equal(state.pushes.length, 1);
  assert.equal((await restarted.list({ state: "active" }))[0]?.id, record.id);

  await restarted.resolve(record.id);
  assert.deepEqual(state.clears, [[record.id]]);
  const resolved = new Attention(store, transport, { now: () => 30 });
  assert.deepEqual(await resolved.replay(), { pushed: 0, cleared: 0 });
  assert.deepEqual(state.clears, [[record.id]]);

  const failedStore = records();
  const failedNative = native();
  failedNative.state.failPush = true;
  const failed = new Attention(failedStore, failedNative.transport, { now: () => 40 });
  const pending = await failed.raise({
    kind: "failed-check", subject: "ses_worker", key: "review:head", sessionID: "ses_liaison",
    title: "Failed check", body: "CI failed",
  });
  assert.match(pending.deliveryError ?? "", /native push unavailable/);
  failedNative.state.failPush = false;
  const recovered = new Attention(failedStore, failedNative.transport, { now: () => 50 });
  assert.deepEqual(await recovered.replay(), { pushed: 1, cleared: 0 });
  assert.deepEqual(await recovered.replay(), { pushed: 0, cleared: 0 });
  assert.equal(failedNative.state.pushes.length, 1);
  assert.equal(failedNative.state.pushes[0]?.id, pending.id);
  assert.equal((await recovered.list({ state: "active" }))[0]?.deliveryError, undefined);
});

test("native decisions are observed without a duplicate plugin push and clear by native id", async () => {
  const store = records();
  const { state, transport } = native();
  const attention = new Attention(store, transport, { now: () => 100 });
  const observed = await attention.observeDecision({
    id: "frm_decision", sessionID: "ses_liaison", title: "Decision", body: "Answer the form",
  });
  assert.ok(observed);
  assert.equal(observed.kind, "pending-decision");
  assert.equal(observed.nativeID, "frm_decision");
  assert.equal(observed.nativeType, "form");
  assert.equal(state.pushes.length, 0, "the native form already owns this notification");

  const hookObserved = await attention.observeNative({
    id: "frm_decision", type: "form", sessionID: "ses_liaison",
    title: "Native form", body: "Answer the form", attention: true,
  });
  assert.equal(hookObserved?.id, observed.id);
  assert.equal((await attention.list({ state: "all" })).length, 1);

  const permission = await attention.observeNative({
    id: "per_request", type: "permission", sessionID: "ses_liaison",
    title: "Permission", body: "Allow the tool", attention: true,
  });
  assert.equal(permission?.kind, "pending-decision");
  assert.equal(await attention.observeNative({
    id: "other-plugin", type: "plugin", sessionID: "ses_liaison",
    title: "Other", body: "Not ours", attention: false,
  }), undefined);
  assert.equal(await attention.observeNative({
    id: "turn", type: "turn", sessionID: "ses_worker",
    title: "Turn", body: "Native turn", attention: false,
  }), undefined);

  await attention.resolve(observed.id);
  assert.deepEqual(state.clears, [["frm_decision"]]);
  await attention.resolveNative("per_request");
  assert.deepEqual(state.clears.at(-1), ["per_request"]);
  assert.equal((await attention.list({ state: "resolved", limit: 10 })).length, 2);
});

test("heartbeats expose freshness and record, but cannot cover, a service outage", async () => {
  const store = records();
  const { state, transport } = native();
  let now = 0;
  const options = { now: () => now, heartbeat };
  const first = new Attention(store, transport, options);
  const initial = await first.beat();
  assert.ok(initial);
  assert.equal(initial.record.id, heartbeatID(heartbeat.liaisonID));
  assert.equal(initial.gap, undefined);
  assert.equal((await first.heartbeatStatus())?.freshness, "fresh");

  now = 1_500;
  assert.equal((await first.heartbeatStatus())?.freshness, "stale");
  const afterRestart = new Attention(store, transport, options);
  const recovered = await afterRestart.beat();
  assert.ok(recovered?.gap);
  assert.equal(recovered.record.lastGap?.id, recovered.gap.id);
  assert.equal(state.pushes.length, 1);
  assert.equal(state.pushes[0]?.attention, true);
  assert.match(state.pushes[0]?.body ?? "", /could not be delivered while the service was down/);
  const gapRecord = (await first.list({ kind: "service-gap" }))[0];
  assert.equal(gapRecord?.subject, heartbeat.liaisonID);
  assert.equal(gapRecord?.id, state.pushes[0]?.id);

  now = 1_600;
  await afterRestart.beat();
  assert.equal(state.pushes.length, 1, "the same outage is not reported again");
  const restarted = new Attention(store, transport, { now: () => now, heartbeat });
  assert.deepEqual(await restarted.replay(), { pushed: 0, cleared: 0 });
  assert.equal((await restarted.heartbeatStatus())?.lastGap?.id, recovered.gap.id);
  assert.equal((await restarted.heartbeatStatus())?.freshness, "fresh");

  await restarted.stop();
  assert.equal((await restarted.heartbeatStatus())?.freshness, "stopped");
});

test("attention delivery calls only the injected native transport", async () => {
  const store = records();
  const { state, transport } = native();
  const attention = new Attention(store, transport, { now: () => 1, heartbeat });
  await attention.raise({
    kind: "worker-unsettled", subject: "ses_worker", key: "unsettled", sessionID: "ses_liaison",
    title: "Unsettled", body: "No settled turn",
  });
  await attention.resolve((await attention.list({ state: "active" }))[0]!.id);
  assert.equal(state.pushes.length, 1);
  assert.deepEqual(state.clears, [[state.pushes[0]!.id]]);
});

test("the attention module cannot import or invoke an external delivery transport", async (t) => {
  const blocked = new Set([
    "node:http", "node:https", "node:http2", "node:net", "node:dgram", "node:tls",
    "node:child_process", "node:worker_threads", "node:module", "node:os",
  ]);
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (blocked.has(specifier) || /ntfy|herdr|webhook|node-notifier/i.test(specifier)) {
        throw new Error(`external transport import refused: ${specifier}`);
      }
      return nextResolve(specifier, context);
    },
  });
  const originalFetch = globalThis.fetch;
  const originalGetBuiltinModule = process.getBuiltinModule;
  globalThis.fetch = (() => { throw new Error("external fetch refused"); }) as typeof fetch;
  process.getBuiltinModule = ((id: string) => {
    if (blocked.has(id)) throw new Error(`external builtin refused: ${id}`);
    return originalGetBuiltinModule(id);
  }) as typeof process.getBuiltinModule;
  t.after(() => {
    hooks.deregister();
    globalThis.fetch = originalFetch;
    process.getBuiltinModule = originalGetBuiltinModule;
  });

  const modulePath = "../../src/domain/attention.ts?transport-guard";
  const { Attention: GuardedAttention } = await import(modulePath) as typeof import("../../src/domain/attention.ts");
  const store = records();
  const { transport } = native();
  const attention = new GuardedAttention(store, transport, { now: () => 1, heartbeat });
  await attention.raise({
    kind: "failed-check", subject: "ses_worker", key: "head", sessionID: "ses_liaison",
    title: "Failed check", body: "CI failed",
  });
  await attention.resolve((await attention.list({ state: "active" }))[0]!.id);
  await attention.beat();
  await attention.stop();
  assert.equal((await attention.list({ state: "resolved" }))[0]?.delivery, "plugin");
});
