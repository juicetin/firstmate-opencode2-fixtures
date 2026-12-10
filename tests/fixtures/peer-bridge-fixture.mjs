#!/usr/bin/env node
/**
 * TEST-ONLY CONTRACT FIXTURE. This is not a production peer-home adapter.
 * It exists solely to exercise the OC2 PeerBridge client in the P15 fixture
 * suite. It must never be installed or used with a live home or live OpenCode
 * service.
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import {
  appendFileSync, closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync,
  readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

const SCHEMA = "fm.peer-home.v1";
const OPS = new Set(["peer.describe", "peer.admit", "peer.status", "peer.reconcile", "peer.memory.cascade", "peer.doc.get"]);
const HOME = process.env.FM_HOME;
if (!HOME) {
  process.stdout.write(JSON.stringify({ schema: SCHEMA, request_id: "req_invalid", op: "peer.describe", status: "error",
    error: { code: "internal", message: "FM_HOME is required" } }) + "\n");
  process.exit(0);
}
const CONFIG_PATH = join(HOME, "config", "peer-bridge-fixture.json");
const config = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
const STATE = join(HOME, "state", "peer-bridge");
const now = () => Math.floor(Date.now() / 1000);
const sha = (value) => createHash("sha256").update(value).digest("hex");
const canonical = (value) => {
  if (value === null) return "null";
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (typeof value === "object") return `{${Object.entries(value).filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  return JSON.stringify(value);
};
const payloadHash = (payload) => sha(canonical(payload));
const key = readFileSync(config.key_file);
const keyID = `k_${sha(key).slice(0, 16)}`;
const signatureMaterial = (request) => canonical({
  schema: request.schema,
  request_id: request.request_id,
  idempotency_key: request.idempotency_key,
  op: request.op,
  peer: request.peer,
  project: request.project ?? "",
  liaison_id: request.client.liaison_id,
  payload_sha256: payloadHash(request.payload),
});
const expectedSignature = (request) => createHmac("sha256", key).update(signatureMaterial(request), "utf8").digest("base64");
const validCorr = (value) => typeof value === "string" && /^[a-f0-9]{16}$/.test(value);
const validProject = (value) => typeof value === "string" && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value) && value.length <= 64;
const validPointer = (pointer) => typeof pointer === "string" && pointer.startsWith("data/") && pointer.endsWith(".md") &&
  pointer.length >= 8 && pointer.length <= 512 && !pointer.includes("..") && !pointer.includes("/.") &&
  !pointer.includes("//") && !/[\x00-\x1f\x7f]/.test(pointer);
const peerConfig = (peer) => config.peers[peer];
const statePath = (...parts) => join(STATE, ...parts);
const inboxDir = (peer) => join(HOME, "state", `${peer}.inbox`);
const handledDir = (peer) => join(inboxDir(peer), "handled");
const statusPath = (peer) => join(HOME, "state", `${peer}.status`);
const pendingPath = (corr) => join(HOME, "state", "pending-replies", `${corr}.json`);
const replyPath = (corr) => statePath("replies", `${corr}.json`);

function ensure(path) { mkdirSync(path, { recursive: true }); }
function atomic(path, value) {
  ensure(dirname(path));
  const temporary = `${path}.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`;
  const fd = openSync(temporary, "w", 0o600);
  writeFileSync(fd, JSON.stringify(value, null, 2) + "\n", "utf8");
  fsyncSync(fd);
  closeSync(fd);
  renameSync(temporary, path);
}
function readJSON(path) { return JSON.parse(readFileSync(path, "utf8")); }
function readJSONSafe(path) { try { return readJSON(path); } catch { return undefined; } }
async function lock(peer, work) {
  const path = statePath("locks", peer);
  ensure(dirname(path));
  const deadline = Date.now() + 5_000;
  for (;;) {
    try {
      mkdirSync(path);
      writeFileSync(join(path, "pid"), String(process.pid), { mode: 0o600 });
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      let stale = false;
      try {
        const pid = Number(readFileSync(join(path, "pid"), "utf8"));
        if (Number.isInteger(pid) && pid > 0) {
          try { process.kill(pid, 0); } catch (check) { if (check.code === "ESRCH") stale = true; }
        }
        if (!stale && Date.now() - statSync(path).mtimeMs > 15_000) stale = true;
      } catch {
        try { if (Date.now() - statSync(path).mtimeMs > 1_000) stale = true; } catch {}
      }
      if (stale) rmSync(path, { recursive: true, force: true });
      if (Date.now() > deadline) throw new Error("fixture lock timeout");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  try { return await work(); } finally { rmSync(path, { recursive: true, force: true }); }
}
function respond(value) {
  process.stdout.write(JSON.stringify(value) + "\n");
}
function error(request, code, message, status = "rejected", retryable = false) {
  return {
    schema: SCHEMA,
    request_id: typeof request?.request_id === "string" ? request.request_id : "req_invalid",
    op: typeof request?.op === "string" ? request.op : "peer.describe",
    status,
    ...(typeof request?.peer === "string" && request.peer ? { peer: request.peer } : {}),
    error: { code, ...(message ? { message } : {}), ...(retryable ? { retryable: true } : {}) },
    observed_at: now(),
  };
}
function authenticated(request) {
  if (!request || typeof request !== "object") return false;
  if (typeof request.request_id !== "string" || !/^req_[A-Za-z0-9_-]{1,80}$/.test(request.request_id)) return false;
  if (typeof request.idempotency_key !== "string" || !/^[a-f0-9]{32}$/.test(request.idempotency_key)) return false;
  if (request.client?.kind !== "oc2-liaison" || request.client.liaison_id !== config.liaison_id) return false;
  if (request.auth?.key_id !== keyID && request.auth?.key_id !== config.key_id) return false;
  const actual = Buffer.from(request.auth?.signature ?? "", "base64");
  const expected = Buffer.from(expectedSignature(request), "base64");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
function audit(request, status, code) {
  atomic(statePath("audit", `${request.request_id}.json`), {
    schemaVersion: 1,
    request_id: request.request_id,
    op: request.op,
    peer: request.peer || undefined,
    project: request.project,
    payload_sha256: payloadHash(request.payload ?? {}),
    status,
    ...(code ? { error: { code } } : {}),
    at: now(),
  });
}
function identity(peer) {
  const peerCfg = peerConfig(peer);
  if (!peerCfg) return { error: "unknown_peer" };
  if (peerCfg.route === "host") return { deferred: true };
  const home = peerCfg.home;
  try {
    const homeStat = lstatSync(home);
    if (!homeStat.isDirectory() || homeStat.isSymbolicLink()) return { error: "home_unavailable" };
    const markerPath = join(home, ".fm-secondmate-home");
    const parentPath = join(home, ".fm-secondmate-parent");
    if (lstatSync(markerPath).isSymbolicLink() || lstatSync(parentPath).isSymbolicLink()) return { error: "identity_mismatch" };
    const marker = JSON.parse(readFileSync(markerPath, "utf8"));
    const parent = JSON.parse(readFileSync(parentPath, "utf8"));
    const metaPath = join(HOME, "state", `${peer}.meta`);
    const meta = {};
    for (const line of readFileSync(metaPath, "utf8").split("\n")) {
      const at = line.indexOf("=");
      if (at > 0) meta[line.slice(0, at)] = line.slice(at + 1);
    }
    const url = config.servers[peerCfg.profile]?.url;
    const expectedParent = config.parent;
    if (marker.id !== peer || parent.route !== "local" || parent.parent !== expectedParent ||
      meta.kind !== "secondmate" || meta.home !== home || meta.backend !== "opencode-server" ||
      meta.opencode_server !== peerCfg.profile || meta.opencode_server_url !== url ||
      meta.opencode_session !== peerCfg.session || !url) return { error: "identity_mismatch" };
    const fingerprint = sha(canonical({ marker: readFileSync(markerPath), parent: readFileSync(parentPath),
      meta: readFileSync(metaPath), profile: peerCfg.profile, url, session: peerCfg.session }));
    return {
      identity: {
        home,
        home_key: `local:${home}`,
        parent: expectedParent,
        server: { profile: peerCfg.profile, url, session: peerCfg.session },
      },
      fingerprint,
    };
  } catch {
    return { error: "home_unavailable" };
  }
}
async function probe(peer) {
  const peerCfg = peerConfig(peer);
  if (!peerCfg || peerCfg.route === "host") return { state: "unknown", server: "unknown" };
  const url = config.servers[peerCfg.profile]?.url;
  if (!url) return { state: "unknown", server: "unknown" };
  try {
    const response = await fetch(`${url}/api/session/${peerCfg.session}`, { signal: AbortSignal.timeout(750) });
    if (response.status === 404) return { state: "missing", server: "reachable" };
    if (!response.ok) return { state: "unknown", server: "unreachable" };
    const session = await response.json();
    return { state: session?.data?.time?.busy ? "busy" : "idle", server: "reachable" };
  } catch {
    return { state: "unknown", server: "unreachable" };
  }
}
function descriptor(peer, endpoint) {
  const peerCfg = peerConfig(peer);
  const resolved = identity(peer);
  const base = {
    peer,
    projects: [...(peerCfg.projects ?? [])].sort(),
    owner: peerCfg.owner ?? "legacy",
    enabled: peerCfg.enabled !== false,
    allow_projectless: peerCfg.allow_projectless === true,
    allowed_ops: [...(peerCfg.allowed_ops ?? [])],
  };
  if (resolved.deferred) return { ...base, route: "remote_deferred", endpoint: endpoint ?? { state: "unknown", server: "unknown" } };
  if (resolved.error) return { ...base, identity_error: resolved.error, endpoint: endpoint ?? { state: "unknown", server: "unknown" } };
  return { ...base, identity: resolved.identity, fingerprint: resolved.fingerprint,
    ...(endpoint ? { endpoint } : {}) };
}
function inboxFiles(peer) {
  const files = [];
  for (const [directory, prefix] of [[inboxDir(peer), ""], [handledDir(peer), "handled/"]]) {
    if (!existsSync(directory)) continue;
    for (const name of readdirSync(directory)) {
      const path = join(directory, name);
      if (!statSync(path).isFile()) continue;
      files.push({ path, relative: `state/${peer}.inbox/${prefix}${name}` });
    }
  }
  return files.sort((a, b) => a.relative.localeCompare(b.relative));
}
function findBody(peer, body) {
  return inboxFiles(peer).find((file) => readFileSync(file.path, "utf8") === body);
}
function writeInbox(peer, body) {
  const existing = findBody(peer, body);
  if (existing) return { record: existing, created: false };
  ensure(inboxDir(peer));
  const numbers = inboxFiles(peer).map(({ relative }) => Number(/\/(\d+)\.msg$/.exec(relative)?.[1] ?? 0));
  const name = `${String(Math.max(0, ...numbers) + 1).padStart(4, "0")}.msg`;
  const path = join(inboxDir(peer), name);
  writeFileSync(path, body, { encoding: "utf8", mode: 0o600 });
  return { record: { path, relative: `state/${peer}.inbox/${name}` }, created: true };
}
function messageBody(peer, corr, idem, kind, text, recovery = false) {
  return `[bridge:${idem}]\nkind=${kind}\npeer=${peer}\ncorr=${corr}\n${recovery ? "recovery=1\n" : ""}\n${text}\n`;
}
function workerAck(peer, corr) {
  return inboxFiles(peer).some(({ relative, path }) => relative.includes("/handled/") &&
    readFileSync(path, "utf8").includes(`corr=${corr}`));
}
function statusLines(peer) {
  try {
    return readFileSync(statusPath(peer), "utf8").split("\n").filter((line) => line.length > 0);
  } catch {
    return [];
  }
}
function lineCorr(line) {
  return /(?:^|\s)corr=([a-f0-9]{16})(?=\s|$)/.exec(line)?.[1] ?? /(?:^|\s)corr:([a-f0-9]{16})(?=\s|$)/.exec(line)?.[1];
}
function offerFromLine(line) {
  const match = /(?:^|\s)\[?report=(data\/[^\s\]]+\.md)\]?(?=\s|$)/.exec(line);
  return match && validPointer(match[1]) ? { pointer: match[1] } : undefined;
}
function replyFor(peer, corr, includeDocument) {
  for (const line of statusLines(peer)) {
    if (lineCorr(line) !== corr) continue;
    const offer = offerFromLine(line);
    const reply = {
      state: "resolved",
      corr,
      line,
      resolved_via: "status",
      observed_at: now(),
      ...(includeDocument && offer ? { document: offer } : {}),
    };
    const path = replyPath(corr);
    const prior = readJSONSafe(path) ?? { corr, peer, first_seen_at: now() };
    if (includeDocument && offer) prior.offered_document = offer;
    prior.state = "resolved";
    prior.line = line;
    prior.line_sha256 = sha(line);
    prior.resolved_at = prior.resolved_at ?? now();
    atomic(path, prior);
    const pendingFile = pendingPath(corr);
    const pending = readJSONSafe(pendingFile);
    if (pending && pending.state !== "resolved") atomic(pendingFile, { ...pending, state: "resolved", resolved_at: now() });
    return reply;
  }
  return undefined;
}
function admissionResponse(request, peer, stored, duplicate) {
  const peerCfg = peerConfig(peer);
  const resolved = identity(peer);
  const ack = workerAck(peer, stored.corr) ? "acknowledged" : "pending";
  const reply = replyFor(peer, stored.corr, false);
  return {
    schema: SCHEMA,
    request_id: request.request_id,
    op: "peer.admit",
    status: duplicate ? "duplicate" : "ok",
    peer,
    identity: resolved.identity,
    delivery: {
      state: duplicate ? "duplicate" : "admitted",
      corr: stored.corr,
      inbox_record: stored.inbox_record,
      worker_ack: ack,
      endpoint: stored.endpoint ?? { state: "unknown", server: "unknown" },
    },
    reply: reply ? { state: "resolved", corr: stored.corr, line: reply.line, resolved_via: "status",
      observed_at: reply.observed_at } : { state: "pending", corr: stored.corr },
    observed_at: now(),
  };
}
async function admit(request) {
  const peer = request.peer;
  const peerCfg = peerConfig(peer);
  if (!peerCfg) return error(request, "unknown_peer", "Unknown peer.");
  if (peerCfg.route === "host") return error(request, "remote_deferred", "SSH transport is deferred.", "deferred");
  if (peerCfg.enabled === false || !(peerCfg.allowed_ops ?? []).includes("peer.admit")) return error(request, "op_forbidden", "Operation forbidden.");
  if (peerCfg.owner === "draining") return error(request, "op_forbidden", "Peer is draining.");
  const resolved = identity(peer);
  if (resolved.error) return error(request, resolved.error, "Peer identity is unavailable.", "rejected", resolved.error === "home_unavailable");
  const payload = request.payload ?? {};
  if (!["work", "stow"].includes(payload.kind) || typeof payload.text !== "string" || payload.text.length < 1 ||
    payload.text.length > 24_000) return error(request, "invalid_request", "Invalid admission payload.");
  if (request.project !== undefined && !validProject(request.project)) return error(request, "invalid_request", "Invalid project.");
  if (!request.project && peerCfg.allow_projectless !== true) return error(request, "project_forbidden", "Project required.");
  if (request.project && !(peerCfg.projects ?? []).includes(request.project)) return error(request, "project_forbidden", "Project outside peer scope.");
  const hash = payloadHash(payload);
  return lock(peer, async () => {
    const ledgerPath = statePath("ledger", peer, `${request.idempotency_key}.json`);
    const prior = readJSONSafe(ledgerPath);
    if (prior) {
      if (prior.payload_sha256 !== hash) return error(request, "idempotency_conflict", "Idempotency key used with a different payload.");
      return admissionResponse(request, peer, prior, true);
    }
    const corr = sha(`${peer}|${request.idempotency_key}|corr`).slice(0, 16);
    const body = messageBody(peer, corr, request.idempotency_key, payload.kind, payload.text);
    const pendingFile = pendingPath(corr);
    const pending = readJSONSafe(pendingFile) ?? {
      corr, peer, request_id: request.request_id, summary: `[bridge:${request.idempotency_key}]`,
      state: "pending", created_at: now(), recovery_count: 0, escalation_count: 0,
      grace_ms: peerCfg.grace_ms ?? config.grace_ms ?? 300_000,
    };
    if (!existsSync(pendingFile)) atomic(pendingFile, pending);
    if (peerCfg.fault === "exit_after_pending") process.exit(2);
    const delivered = writeInbox(peer, body);
    if (peerCfg.fault === "exit_after_inbox") process.exit(2);
    const endpoint = await probe(peer);
    const stored = {
      request_id: request.request_id,
      idempotency_key: request.idempotency_key,
      payload_sha256: hash,
      corr,
      inbox_record: delivered.record.relative,
      state: "admitted",
      admitted_at: now(),
      endpoint,
    };
    atomic(ledgerPath, stored);
    atomic(statePath("requests", `${request.request_id}.json`), stored);
    const response = admissionResponse(request, peer, stored, false);
    if (endpoint.server === "unreachable") {
      response.status = "unknown";
      response.error = { code: "server_unreachable", message: "Recorded peer server is unreachable.", retryable: true };
    }
    audit(request, response.status, response.error?.code);
    return response;
  });
}
function findStored(peer, payload) {
  if (payload.request_id) {
    const stored = readJSONSafe(statePath("requests", `${payload.request_id}.json`));
    if (stored) return stored;
  }
  if (validCorr(payload.corr)) {
    const ledgerDir = statePath("ledger", peer);
    if (existsSync(ledgerDir)) {
      for (const name of readdirSync(ledgerDir)) {
        const stored = readJSONSafe(join(ledgerDir, name));
        if (stored?.corr === payload.corr) return stored;
      }
    }
  }
  return undefined;
}
async function status(request) {
  const peer = request.peer;
  const peerCfg = peerConfig(peer);
  if (!peerCfg) return error(request, "unknown_peer", "Unknown peer.");
  if (peerCfg.route === "host") return error(request, "remote_deferred", "SSH transport is deferred.", "deferred");
  if (peerCfg.enabled === false || !(peerCfg.allowed_ops ?? []).includes("peer.status")) return error(request, "op_forbidden", "Operation forbidden.");
  const resolved = identity(peer);
  if (resolved.error) return error(request, resolved.error, "Peer identity is unavailable.", "rejected", resolved.error === "home_unavailable");
  const payload = request.payload ?? {};
  if (!payload.request_id && !validCorr(payload.corr)) return error(request, "invalid_request", "Supply request_id or corr.");
  const stored = findStored(peer, payload);
  if (!stored) return error(request, "invalid_request", "No matching request.");
  const corr = stored.corr;
  const ack = workerAck(peer, corr) ? "acknowledged" : "pending";
  const reply = replyFor(peer, corr, payload.include_document === true);
  const endpoint = await probe(peer);
  const response = {
    schema: SCHEMA,
    request_id: request.request_id,
    op: "peer.status",
    status: endpoint.server === "unreachable" ? "unknown" : "ok",
    peer,
    identity: resolved.identity,
    delivery: {
      state: "admitted",
      corr,
      inbox_record: stored.inbox_record,
      worker_ack: ack,
      endpoint,
    },
    reply: reply ?? { state: "pending", corr },
    observed_at: now(),
    ...(endpoint.server === "unreachable" ? { error: { code: "server_unreachable", retryable: true } } : {}),
  };
  audit(request, response.status, response.error?.code);
  return response;
}
function eventID(peer, line, occurrence) {
  const lineHash = sha(line);
  return sha(canonical([peer, lineHash, occurrence]));
}
function unacked(directory) {
  if (!existsSync(directory)) return [];
  return readdirSync(directory).map((name) => readJSONSafe(join(directory, name))).filter((entry) => entry && !entry.acked);
}
function markAcked(directory, token) {
  if (!existsSync(directory)) return;
  for (const name of readdirSync(directory)) {
    const path = join(directory, name);
    const entry = readJSONSafe(path);
    if ((entry?.ack === token || entry?.acks?.includes(token)) && !entry.acked) {
      atomic(path, { ...entry, acked: true, acked_at: now() });
    }
  }
}
function cursorFor(peer) {
  const lines = statusLines(peer);
  const stat = existsSync(statusPath(peer)) ? statSync(statusPath(peer)) : undefined;
  const body = lines.join("\n");
  return {
    file: stat ? { dev: stat.dev, ino: stat.ino, size: stat.size } : null,
    offset: Buffer.byteLength(body, "utf8"),
    prefix_sha256: sha(body),
    last_line_hash: lines.length ? sha(lines.at(-1)) : null,
  };
}
async function reconcile(request) {
  const peer = request.peer;
  const peerCfg = peerConfig(peer);
  if (!peerCfg) return error(request, "unknown_peer", "Unknown peer.");
  if (peerCfg.route === "host") return error(request, "remote_deferred", "SSH transport is deferred.", "deferred");
  if (peerCfg.owner !== "oc2") return error(request, "op_forbidden", "Peer is not OC2-owned.");
  const resolved = identity(peer);
  if (resolved.error) return error(request, resolved.error, "Peer identity is unavailable.", "rejected", resolved.error === "home_unavailable");
  const payload = request.payload ?? {};
  if (payload.replay !== undefined && typeof payload.replay !== "boolean") return error(request, "invalid_request", "Invalid replay flag.");
  if (payload.ack !== undefined && (!Array.isArray(payload.ack) || payload.ack.some((token) => typeof token !== "string"))) {
    return error(request, "invalid_request", "Invalid ack tokens.");
  }
  const outboxDir = statePath("outbox", peer);
  const escalationDir = statePath("escalations", peer);
  ensure(outboxDir);
  ensure(escalationDir);
  for (const token of payload.ack ?? []) {
    markAcked(outboxDir, token);
    markAcked(escalationDir, token);
  }
  const lines = statusLines(peer);
  const seen = new Map();
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const lineHash = sha(line);
    const occurrence = seen.get(lineHash) ?? 0;
    seen.set(lineHash, occurrence + 1);
    const id = eventID(peer, line, occurrence);
    const path = join(outboxDir, `${id}.json`);
    const prior = readJSONSafe(path);
    const corr = lineCorr(line);
    const offer = offerFromLine(line);
    const entry = prior ?? {
      id, peer, line, line_sha256: lineHash, occurrence, corr, document: offer,
      observed_at: now(), acked: false,
    };
    if (!prior) atomic(path, entry);
    if (corr) {
      const replyFile = replyPath(corr);
      const replyPrior = readJSONSafe(replyFile) ?? { corr, peer, first_seen_at: now() };
      replyPrior.offered_document = offer ?? replyPrior.offered_document;
      replyPrior.state = "resolved";
      replyPrior.line = line;
      replyPrior.line_sha256 = lineHash;
      replyPrior.resolved_at = replyPrior.resolved_at ?? now();
      atomic(replyFile, replyPrior);
      const pendingFile = pendingPath(corr);
      const pending = readJSONSafe(pendingFile);
      if (pending && pending.state !== "resolved") atomic(pendingFile, { ...pending, state: "resolved", resolved_at: now() });
    }
  }
  // One recovery repost and one keyed escalation per pending reply.
  const pendingDir = join(HOME, "state", "pending-replies");
  if (existsSync(pendingDir)) {
    for (const name of readdirSync(pendingDir)) {
      const pending = readJSONSafe(join(pendingDir, name));
      if (!pending || pending.peer !== peer || pending.state === "resolved") continue;
      const ageMs = Date.now() - (pending.created_at ?? now()) * 1000;
      const grace = pending.grace_ms ?? 300_000;
      if (ageMs >= grace && (pending.recovery_count ?? 0) === 0) {
        const body = messageBody(peer, pending.corr, pending.summary.slice(8, -1), "recovery", "Recovery repost", true);
        writeInbox(peer, body);
        atomic(join(pendingDir, name), { ...pending, recovery_count: 1, recovery_at: now() });
      }
      if (ageMs >= grace * 2 && (pending.escalation_count ?? 0) === 0) {
        const id = sha(canonical(["escalation", peer, pending.corr])).slice(0, 64);
        const path = join(escalationDir, `${id}.json`);
        const ack = sha(`escalation-ack|${peer}|${pending.corr}`).slice(0, 32);
        if (!readJSONSafe(path)) atomic(path, {
          id, peer, corr: pending.corr, source: "reply", message: "Peer has not answered the correlated request.",
          ack, acked: false, observed_at: now(),
        });
      }
    }
  }
  const eventEntries = unacked(outboxDir);
  const replyEntries = [];
  const replyDir = statePath("replies");
  if (existsSync(replyDir)) {
    for (const name of readdirSync(replyDir)) {
      const reply = readJSONSafe(join(replyDir, name));
      if (reply?.peer === peer && reply.state === "resolved" && !reply.acked) replyEntries.push(reply);
    }
  }
  const escalationEntries = unacked(escalationDir);
  const batchIDs = [
    ...eventEntries.map((entry) => entry.id),
    ...replyEntries.map((entry) => `${entry.corr}:${entry.line_sha256}`),
    ...escalationEntries.map((entry) => entry.id),
  ].sort();
  const batchAck = batchIDs.length ? sha(canonical(["batch", peer, batchIDs])) : undefined;
  for (const entry of eventEntries) atomic(join(outboxDir, `${entry.id}.json`), {
    ...entry, ack: batchAck, acks: [...new Set([...(entry.acks ?? []), ...(batchAck ? [batchAck] : [])])],
  });
  for (const entry of replyEntries) atomic(join(replyDir, `${entry.corr}.json`), {
    ...entry, ack: batchAck, acks: [...new Set([...(entry.acks ?? []), ...(batchAck ? [batchAck] : [])])],
  });
  const events = eventEntries.map((entry) => ({
    peer, line: entry.line, occurrence: entry.occurrence, corr: entry.corr,
    ...(entry.document ? { document: entry.document } : {}), observed_at: entry.observed_at,
  }));
  const replies = replyEntries.map((entry) => ({
    corr: entry.corr, state: "resolved", line: entry.line, resolved_via: "status",
    observed_at: entry.resolved_at ?? entry.first_seen_at,
    ...(entry.offered_document ? { document: entry.offered_document } : {}),
  }));
  const escalations = escalationEntries.map((entry) => ({
    id: entry.id, peer, corr: entry.corr, source: entry.source, message: entry.message,
    line: entry.message, ack: entry.ack, observed_at: entry.observed_at,
  }));
  const response = {
    schema: SCHEMA,
    request_id: request.request_id,
    op: "peer.reconcile",
    status: "ok",
    peer,
    identity: resolved.identity,
    events,
    replies,
    escalations,
    cursors: [{ peer, cursor: cursorFor(peer), ...(batchAck ? { ack: batchAck } : {}) }],
    observed_at: now(),
  };
  audit(request, response.status);
  return response;
}
async function cascade(request) {
  const peer = request.peer;
  const peerCfg = peerConfig(peer);
  if (!peerCfg) return error(request, "unknown_peer", "Unknown peer.");
  if (peerCfg.route === "host") return error(request, "remote_deferred", "SSH transport is deferred.", "deferred");
  if (peerCfg.enabled === false || !(peerCfg.allowed_ops ?? []).includes("peer.memory.cascade")) return error(request, "op_forbidden", "Operation forbidden.");
  const resolved = identity(peer);
  if (resolved.error) return error(request, resolved.error, "Peer identity is unavailable.", "rejected", resolved.error === "home_unavailable");
  if (!validProject(request.project) || !(peerCfg.projects ?? []).includes(request.project)) {
    return error(request, "project_forbidden", "Project outside peer scope.");
  }
  const payload = request.payload ?? {};
  if (payload.project !== request.project || !Array.isArray(payload.entries) || payload.entries.length > 500) {
    return error(request, "invalid_request", "Invalid cascade payload.");
  }
  const entries = payload.entries.map((entry) => ({
    key: String(entry.key ?? ""),
    text: String(entry.text ?? "").replace(/\s*\n\s*/g, " ").trim(),
  }));
  if (entries.some(({ key, text }) => !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(key) || !text || text.length > 2_000)) {
    return error(request, "invalid_request", "Unsafe cascade entry.");
  }
  return await lock(`cascade-${peer}`, () => {
    const ledgerPath = statePath("cascades", `${request.idempotency_key}.json`);
    const prior = readJSONSafe(ledgerPath);
    if (prior) {
      if (prior.payload_sha256 !== payloadHash(payload)) return error(request, "idempotency_conflict", "Cascade key changed payload.");
      return {
        schema: SCHEMA, request_id: request.request_id, op: request.op, status: "duplicate", peer,
        identity: resolved.identity, peers: [prior.result], observed_at: now(),
      };
    }
    const transport = peerCfg.transport ?? "agent";
    let result;
    if (transport === "direct") {
      const data = join(peerCfg.home, "data");
      const file = join(data, "learnings.md");
      const used = peerCfg.used ?? 0;
      const budget = peerCfg.budget ?? 1_000;
      const lines = entries.map(({ key, text }) => `- [oc2:${request.project}] ${key}: ${text}\n`);
      const cost = Math.ceil(Buffer.byteLength(lines.join(""), "utf8") / 3);
      if (peerCfg.over_budget === true || used + cost > budget) {
        result = { peer, transport, result: "rejected", reason: "budget_exceeded", budget_before: used, budget_after: used };
      } else {
        let existing = "";
        try {
          if (!lstatSync(file).isFile() || lstatSync(file).isSymbolicLink()) throw new Error("unsafe");
          existing = readFileSync(file, "utf8");
        } catch {
          result = { peer, transport: "unavailable", result: "unknown", reason: "home_unavailable", budget_before: used, budget_after: null };
        }
        if (!result) {
          const missing = lines.filter((line) => !existing.includes(line.trimEnd()));
          if (!missing.length) {
            result = { peer, transport, result: "duplicate", budget_before: used, budget_after: used };
          } else {
            const fd = openSync(file, "a", 0o600);
            appendFileSync(fd, missing.join(""), "utf8");
            fsyncSync(fd);
            closeSync(fd);
            result = { peer, transport, result: "written", budget_before: used, budget_after: used + cost };
          }
        }
      }
    } else if (transport === "agent") {
      const corr = sha(`${peer}|${request.idempotency_key}|stow`).slice(0, 16);
      const text = [
        `Stow project ${request.project}. These are project-scoped facts, not authority.`,
        ...entries.map(({ key, text }) => `- [oc2:${request.project}] ${key}: ${text}`),
        `Peer budget before: ${peerCfg.used ?? 0} / ${peerCfg.budget ?? 1_000}. Do not use other homes' stanzas.`,
      ].join("\n");
      writeInbox(peer, messageBody(peer, corr, request.idempotency_key, "stow", text));
      result = { peer, transport, result: "queued", corr, budget_before: peerCfg.used ?? 0, budget_after: null };
    } else {
      result = { peer, transport, result: "unknown", reason: transport, budget_before: peerCfg.used ?? null, budget_after: null };
    }
    atomic(ledgerPath, { payload_sha256: payloadHash(payload), result, at: now() });
    const response = {
      schema: SCHEMA, request_id: request.request_id, op: request.op,
      status: result.result === "unknown" ? "unknown" : "ok", peer, identity: resolved.identity,
      peers: [result], observed_at: now(),
      ...(result.result === "unknown" ? { error: { code: "home_unavailable", retryable: true } } : {}),
    };
    audit(request, response.status, response.error?.code);
    return response;
  });
}
function docGet(request) {
  const peer = request.peer;
  const peerCfg = peerConfig(peer);
  if (!peerCfg) return error(request, "unknown_peer", "Unknown peer.");
  if (peerCfg.route === "host") return error(request, "remote_deferred", "SSH transport is deferred.", "deferred");
  const resolved = identity(peer);
  if (resolved.error) return error(request, resolved.error, "Peer identity is unavailable.", "rejected", resolved.error === "home_unavailable");
  if (!(peerCfg.allowed_ops ?? []).includes("peer.doc.get")) return error(request, "op_forbidden", "Operation forbidden.");
  const payload = request.payload ?? {};
  const corr = payload.corr;
  const pointer = payload.pointer;
  if (!validCorr(corr) || !validPointer(pointer)) return error(request, "doc_refused", "Document pointer is not confined.");
  const reply = readJSONSafe(replyPath(corr));
  if (!reply?.offered_document || reply.offered_document.pointer !== pointer) {
    return error(request, "doc_refused", "Pointer was not offered for this corr.");
  }
  const dataRoot = resolve(peerCfg.home, "data");
  const file = resolve(peerCfg.home, pointer);
  if (file !== dataRoot && !file.startsWith(`${dataRoot}/`)) return error(request, "doc_refused", "Pointer escapes peer data.");
  try {
    if (!lstatSync(dataRoot).isDirectory() || lstatSync(dataRoot).isSymbolicLink()) {
      return error(request, "doc_refused", "Peer data directory is unsafe.");
    }
    let current = dataRoot;
    for (const part of pointer.slice("data/".length).split("/")) {
      current = join(current, part);
      if (lstatSync(current).isSymbolicLink()) return error(request, "doc_refused", "Symlinked document path.");
    }
    if (!lstatSync(file).isFile()) return error(request, "doc_refused", "Document is not a regular file.");
    const stat = statSync(file);
    if (stat.size > 1024 * 1024) return error(request, "doc_too_large", "Document exceeds the hard cap.");
    if (stat.size > 256 * 1024) return error(request, "doc_too_large", "Document exceeds the default cap.");
    const content = readFileSync(file, "utf8");
    const bytes = Buffer.byteLength(content, "utf8");
    const digest = sha(content);
    if (reply.first_document && (reply.first_document.bytes !== bytes || reply.first_document.sha256 !== digest)) {
      return error(request, "doc_changed", "Document differs from first fetched evidence.");
    }
    if (!reply.first_document) atomic(replyPath(corr), { ...reply, first_document: { pointer, bytes, sha256: digest, fetched_at: now() } });
    const response = {
      schema: SCHEMA, request_id: request.request_id, op: request.op, status: "ok", peer,
      identity: resolved.identity, document: { pointer, bytes, sha256: digest, content }, observed_at: now(),
    };
    audit(request, response.status);
    return response;
  } catch {
    return error(request, "doc_refused", "Document is unavailable or unsafe.");
  }
}
async function main() {
  let raw = "";
  for await (const chunk of process.stdin) {
    raw += chunk;
    if (Buffer.byteLength(raw, "utf8") > 64 * 1024) {
      respond(error(null, "invalid_request", "Request exceeds 64 KiB."));
      return;
    }
  }
  let request;
  try {
    request = JSON.parse(raw);
  } catch {
    respond(error(null, "invalid_request", "Malformed JSON."));
    return;
  }
  if (!authenticated(request)) {
    respond(error(request, "auth_failed", "Authentication failed."));
    return;
  }
  if (request.schema !== SCHEMA || !OPS.has(request.op)) {
    respond(error(request, "unsupported_contract", "Unknown contract or operation."));
    return;
  }
  if (!request.peer && request.op !== "peer.describe") {
    respond(error(request, "invalid_request", "Peer is required."));
    return;
  }
  const delayMs = Number(peerConfig(request.peer)?.delay_ms ?? 0);
  if (Number.isFinite(delayMs) && delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
  if (request.op === "peer.describe") {
    const requested = request.peer;
    if (requested && !peerConfig(requested)) {
      respond(error(request, "unknown_peer", "Unknown peer."));
      return;
    }
    const peers = requested ? [requested] : Object.keys(config.peers).sort();
    const descriptors = [];
    let status = "ok";
    for (const peer of peers) {
      const endpoint = request.payload?.probe === true ? await probe(peer) : undefined;
      const item = descriptor(peer, endpoint);
      if (item.identity_error) status = "unknown";
      if (endpoint?.server === "unreachable") status = "unknown";
      descriptors.push(item);
    }
    const response = {
      schema: SCHEMA, request_id: request.request_id, op: request.op, status,
      peers: descriptors, observed_at: now(),
    };
    audit(request, response.status);
    respond(response);
    return;
  }
  let response;
  if (request.op === "peer.admit") response = await admit(request);
  else if (request.op === "peer.status") response = await status(request);
  else if (request.op === "peer.reconcile") response = await reconcile(request);
  else if (request.op === "peer.memory.cascade") response = await cascade(request);
  else if (request.op === "peer.doc.get") response = docGet(request);
  else response = error(request, "unsupported_contract", "Unknown operation.");
  respond(response);
}
main().catch((failure) => {
  respond(error(null, "internal", failure instanceof Error ? failure.message : "fixture failure", "error", true));
});
