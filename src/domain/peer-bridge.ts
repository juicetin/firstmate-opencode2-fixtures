import { isAbsolute, resolve } from "node:path";
import type { Records } from "./fleet-records.ts";
import {
  canonicalJSON,
  deterministicPeerIDs,
  newIdempotencyKey,
  newRequestID,
  payloadHash,
  PEER_DOCUMENT_HARD_LIMIT,
  PEER_DOCUMENT_LIMIT,
  PEER_ERROR_CODES,
  PEER_OPERATIONS,
  PEER_REQUEST_LIMIT,
  PEER_SCHEMA,
  peerEventID,
  PeerBridgeError,
  sha256,
  signPeerRequest,
  validCorr,
  validPeerID,
  validPointer,
  validProject,
  validRequestID,
} from "./peer-bridge-contract.ts";
import type {
  PeerAuditRecord,
  PeerCascadeRecord,
  PeerCursorRecord,
  PeerDelivery,
  PeerDescriptor,
  PeerEndpoint,
  PeerErrorCode,
  PeerError,
  PeerEventRecord,
  PeerIdentity,
  PeerIdentityRecord,
  PeerMemoryResult,
  PeerMemoryTransport,
  PeerOperation,
  PeerOwner,
  PeerReply,
  PeerReplyRecord,
  PeerReplyState,
  PeerRequest,
  PeerRequestRecord,
  PeerResponse,
  PeerStatus,
  PeerTransport,
} from "./peer-bridge-contract.ts";
import type { Serial } from "./serial.ts";

type Revisioned = { revision: number };
type Mutation<T> = (current: T | undefined) => T | undefined | Promise<T | undefined>;

/**
 * Records adds an optional native compare-and-set operation. The fallback
 * still enforces revisions, but uses the service-process serializer, matching
 * the rest of OC2's single-service storage contract.
 */
class PeerRecordStore {
  private readonly records: Records;
  private readonly serial: Serial;

  constructor(records: Records, serial: Serial) {
    this.records = records;
    this.serial = serial;
  }

  get<T>(key: string) {
    return this.records.get<T>(key);
  }

  list<T>(prefix: string) {
    return this.records.list<T>(prefix);
  }

  async create<T extends Revisioned>(key: string, value: T): Promise<T> {
    const created = { ...value, revision: 0 };
    if (this.records.compareAndSet) {
      if (!await this.records.compareAndSet(key, undefined, created)) {
        throw new PeerBridgeError("internal", `Peer record already exists: ${key}`);
      }
      return created;
    }
    return this.serial.run(`peer-record:${key}`, async () => {
      if (await this.records.get(key) !== undefined) {
        throw new PeerBridgeError("internal", `Peer record already exists: ${key}`);
      }
      await this.records.set(key, created);
      return created;
    });
  }

  async update<T extends Revisioned>(key: string, mutate: Mutation<T>): Promise<{ value: T | undefined; changed: boolean }> {
    if (this.records.compareAndSet) {
      for (let attempt = 0; attempt < 20; attempt++) {
        const current = await this.records.get<T>(key);
        const proposed = await mutate(current);
        if (!proposed) return { value: current, changed: false };
        const next = { ...proposed, revision: current ? current.revision + 1 : 0 };
        if (await this.records.compareAndSet(key, current?.revision, next)) return { value: next, changed: true };
      }
      throw new PeerBridgeError("internal", `Peer record changed repeatedly: ${key}`, { retryable: true });
    }
    return this.serial.run(`peer-record:${key}`, async () => {
      const current = await this.records.get<T>(key);
      const proposed = await mutate(current);
      if (!proposed) return { value: current, changed: false };
      const next = { ...proposed, revision: current ? current.revision + 1 : 0 };
      await this.records.set(key, next);
      return { value: next, changed: true };
    });
  }
}

export interface PeerBridgeOptions {
  liaisonID: string;
  transport: PeerTransport;
  records: Records;
  serial: Serial;
  key: Uint8Array;
  keyID: string;
  now?: () => number;
}

export interface PeerRouteInput {
  peer: string;
  project?: string;
  kind?: "work" | "stow";
  text: string;
  key?: string;
  requestID?: string;
}

export interface PeerStatusInput {
  peer?: string;
  requestID?: string;
  corr?: string;
  includeDocument?: boolean;
}

export interface PeerReconcileInput {
  peer?: string;
  replay?: boolean;
}

export interface PeerCascadeInput {
  cascadeID: string;
  project: string;
  entries: readonly { key: string; text: string }[];
  peers?: readonly string[];
}

export interface PeerRouteResult extends PeerResponse {
  request_state?: PeerRequestRecord["state"];
  replay?: boolean;
}

export interface PeerDescribeResult extends PeerResponse {
  peers: PeerDescriptor[];
  replay?: boolean;
}

export interface PeerReconcileResult {
  status: PeerStatus;
  request_id?: string;
  replay: boolean;
  peers: {
    peer: string;
    status: PeerStatus;
    events: number;
    duplicates: number;
    replies: number;
    escalations: number;
    inbox?: { state: "ring" | "retry" | "unknown" | "escalated"; record?: string; reason?: string; count?: number };
    error?: PeerError;
  }[];
  events: PeerEventRecord[];
  replies: PeerReplyRecord[];
  escalations: PeerEventRecord[];
  errors: PeerError[];
}

export interface PeerCascadeResult {
  status: PeerStatus;
  cascade_id: string;
  project: string;
  peers: PeerCascadeRecord["peers"];
  replay: boolean;
  error?: PeerError;
}

export interface PeerDocumentResult {
  status: PeerStatus;
  corr: string;
  pointer: string;
  bytes?: number;
  sha256?: string;
  content?: string;
  replay?: boolean;
  error?: PeerError;
}

function record<T extends Revisioned>(value: Omit<T, "schemaVersion" | "revision">): T {
  return { ...value, schemaVersion: 1, revision: 0 } as unknown as T;
}

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function text(value: unknown, max = 1_000): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= max ? value : undefined;
}

function integer(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && Number.isFinite(value) ? value : undefined;
}

function canonical(value: unknown) {
  return canonicalJSON(value);
}

const requestStateRank: Record<PeerRequestRecord["state"], number> = {
  prepared: 0,
  unknown: 1,
  rejected: 2,
  deferred: 2,
  admitted: 3,
  acknowledged: 4,
  resolved: 5,
};

function mergeRequest(current: PeerRequestRecord | undefined, incoming: PeerRequestRecord): PeerRequestRecord {
  if (!current) return incoming;
  const state = requestStateRank[incoming.state] >= requestStateRank[current.state] ? incoming.state : current.state;
  const ackRank = { pending: 0, unknown: 1, acknowledged: 2 } as const;
  const replyRank = { pending: 0, escalated: 1, resolved: 2 } as const;
  const incomingAck = incoming.delivery?.worker_ack;
  const currentAck = current.delivery?.worker_ack;
  const delivery = incoming.delivery && current.delivery
    ? {
      state: (incoming.delivery.state === "admitted" || current.delivery.state === "admitted" ? "admitted" :
        incoming.delivery.state === "duplicate" || current.delivery.state === "duplicate" ? "duplicate" :
          incoming.delivery.state === "deferred" || current.delivery.state === "deferred" ? "deferred" : "unknown") as PeerDelivery["state"],
      corr: current.delivery.corr ?? incoming.delivery.corr,
      inbox_record: current.delivery.inbox_record ?? incoming.delivery.inbox_record,
      worker_ack: incomingAck && currentAck
        ? ackRank[incomingAck] >= ackRank[currentAck] ? incomingAck : currentAck
        : incomingAck ?? currentAck ?? "pending",
      endpoint: incoming.delivery.endpoint ?? current.delivery.endpoint,
    }
    : incoming.delivery ?? current.delivery;
  const reply = incoming.reply && current.reply
    ? {
      ...current.reply,
      ...incoming.reply,
      state: replyRank[incoming.reply.state] >= replyRank[current.reply.state]
        ? incoming.reply.state : current.reply.state,
      line: incoming.reply.line ?? current.reply.line,
      document: current.reply.document ?? incoming.reply.document,
      corr: incoming.reply.corr ?? current.reply.corr,
      resolved_via: incoming.reply.resolved_via ?? current.reply.resolved_via,
      observed_at: incoming.reply.observed_at ?? current.reply.observed_at,
    }
    : incoming.reply ?? current.reply;
  const earliest = (a?: number, b?: number) => a === undefined ? b : b === undefined ? a : Math.min(a, b);
  return {
    ...current,
    ...incoming,
    state,
    corr: current.corr ?? incoming.corr,
    delivery,
    reply,
    error: incoming.updatedAt >= current.updatedAt ? incoming.error : current.error,
    admittedAt: earliest(current.admittedAt, incoming.admittedAt),
    acknowledgedAt: earliest(current.acknowledgedAt, incoming.acknowledgedAt),
    resolvedAt: earliest(current.resolvedAt, incoming.resolvedAt),
    createdAt: Math.min(current.createdAt, incoming.createdAt),
    updatedAt: Math.max(current.updatedAt, incoming.updatedAt),
  };
}

function safeError(error: PeerError): PeerError {
  return {
    code: error.code,
    ...(error.message ? { message: error.message.slice(0, 512) } : {}),
    ...(error.retryable ? { retryable: true } : {}),
  };
}

function operationStatus(status: unknown): status is PeerStatus {
  return status === "ok" || status === "duplicate" || status === "rejected" || status === "deferred" ||
    status === "unknown" || status === "error";
}

function errorCode(value: unknown): value is PeerErrorCode {
  return typeof value === "string" && (PEER_ERROR_CODES as readonly string[]).includes(value);
}

function cascadeStatus(peers: PeerCascadeRecord["peers"]): PeerStatus {
  // Transport progress and identity validation are separate facts. A queued
  // delivery whose response identity cannot be verified is not an aggregate
  // success, and replay must reach the same conclusion.
  if (peers.some(({ result, error }) => result === "unknown" || (error !== undefined && result !== "rejected"))) {
    return "unknown";
  }
  if (peers.some(({ result }) => result === "rejected")) return "rejected";
  return "ok";
}

function descriptorIdentityError(descriptor: PeerDescriptor): PeerError | undefined {
  if (!descriptor.identityError || descriptor.identity) return undefined;
  const code = errorCode(descriptor.identityError) ? descriptor.identityError : "identity_mismatch";
  return {
    code,
    message: `Peer ${descriptor.peer} identity is unavailable.`,
    ...(["home_unavailable", "server_unreachable", "timeout"].includes(code) ? { retryable: true } : {}),
  };
}

export class PeerBridge {
  private readonly liaisonID: string;
  private readonly transport: PeerTransport;
  private readonly store: PeerRecordStore;
  private readonly records: Records;
  private readonly serial: Serial;
  private readonly key: Uint8Array;
  private readonly keyID: string;
  private readonly now: () => number;

  constructor(options: PeerBridgeOptions) {
    this.liaisonID = options.liaisonID;
    this.transport = options.transport;
    this.store = new PeerRecordStore(options.records, options.serial);
    this.records = options.records;
    this.serial = options.serial;
    this.key = options.key;
    this.keyID = options.keyID;
    this.now = options.now ?? Date.now;
  }

  private redact(message: string) {
    let result = message;
    for (const secret of [Buffer.from(this.key).toString("utf8"), Buffer.from(this.key).toString("base64")]) {
      if (secret.length >= 4) result = result.replaceAll(secret, "[redacted]");
    }
    return result.slice(0, 512);
  }

  private async audit(
    request: Pick<PeerRequest, "request_id" | "op" | "peer" | "project" | "payload">,
    status: PeerStatus | "prepared",
    extra: { error?: PeerError; durationMs?: number; responseBytes?: number } = {},
  ) {
    const key = `peer/audit/${request.request_id}`;
    const at = this.now();
    await this.store.update<PeerAuditRecord>(key, (current) => record<PeerAuditRecord>({
      id: request.request_id,
      op: request.op,
      peer: request.peer || undefined,
      project: request.project,
      payloadHash: payloadHash(request.payload),
      status,
      error: extra.error ? safeError(extra.error) : undefined,
      durationMs: extra.durationMs,
      responseBytes: extra.responseBytes,
      createdAt: current?.createdAt ?? at,
      updatedAt: at,
    }));
  }

  private build(
    op: PeerOperation,
    peer: string,
    project: string | undefined,
    payload: Record<string, unknown>,
    ids: { requestID?: string; idempotencyKey?: string } = {},
  ): PeerRequest {
    if (!(PEER_OPERATIONS as readonly string[]).includes(op)) {
      throw new PeerBridgeError("unsupported_contract", `Unsupported peer operation: ${op}`);
    }
    if (peer && !validPeerID(peer)) throw new PeerBridgeError("invalid_request", "Invalid peer ID.", { peer });
    if (project !== undefined && !validProject(project)) throw new PeerBridgeError("invalid_request", "Invalid project key.", { peer });
    const requestID = ids.requestID ?? newRequestID();
    const idempotencyKey = ids.idempotencyKey ?? newIdempotencyKey();
    if (!validRequestID(requestID)) throw new PeerBridgeError("invalid_request", "Invalid peer request ID.", { peer });
    if (!/^[a-f0-9]{32}$/.test(idempotencyKey)) {
      throw new PeerBridgeError("invalid_request", "Invalid peer idempotency key.", { peer, requestID });
    }
    const unsigned: Omit<PeerRequest, "auth"> = {
      schema: PEER_SCHEMA,
      request_id: requestID,
      idempotency_key: idempotencyKey,
      op,
      peer,
      ...(project === undefined ? {} : { project }),
      client: { kind: "oc2-liaison", liaison_id: this.liaisonID },
      payload,
    };
    const bytes = Buffer.byteLength(JSON.stringify(unsigned), "utf8");
    if (bytes > PEER_REQUEST_LIMIT) throw new PeerBridgeError("invalid_request", "Peer request exceeds 64 KiB.", { peer, requestID });
    return { ...unsigned, auth: signPeerRequest(unsigned, this.key, this.keyID) };
  }

  private synthetic(request: PeerRequest, status: PeerStatus, error: PeerError): PeerResponse {
    return {
      schema: PEER_SCHEMA,
      request_id: request.request_id,
      op: request.op,
      status,
      peer: request.peer || undefined,
      error: safeError({ ...error, message: error.message ? this.redact(error.message) : undefined }),
      observed_at: this.now(),
    };
  }

  private validateEnvelope(request: PeerRequest, response: unknown): PeerResponse {
    const value = object(response);
    const fail = (code: PeerErrorCode, message: string) => new PeerBridgeError(code, message, {
      status: "error", peer: request.peer || undefined, requestID: request.request_id,
    });
    if (!value) throw fail("unsupported_contract", "Peer adapter returned a non-object response.");
    if (value.schema !== PEER_SCHEMA) throw fail("unsupported_contract", "Unsupported peer response schema.");
    if (value.request_id !== request.request_id) throw fail("unsupported_contract", "Peer response request_id does not match.");
    if (value.op !== request.op) throw fail("unsupported_contract", "Peer response operation does not match.");
    if (!operationStatus(value.status)) throw fail("unsupported_contract", "Peer response status is invalid.");
    if (value.peer !== undefined && typeof value.peer !== "string") {
      throw fail("unsupported_contract", "Peer response peer is invalid.");
    }
    let error: PeerError | undefined;
    if (value.error !== undefined) {
      const raw = object(value.error);
      if (!raw || !errorCode(raw.code)) throw fail("unsupported_contract", "Peer response error code is invalid.");
      error = safeError({ code: raw.code, message: typeof raw.message === "string" ? this.redact(raw.message) : undefined,
        retryable: raw.retryable === true });
    }
    return { ...value, schema: PEER_SCHEMA, request_id: request.request_id, op: request.op, status: value.status,
      ...(error ? { error } : {}) } as PeerResponse;
  }

  private async call(request: PeerRequest, maxTimeoutMs?: number): Promise<PeerResponse> {
    await this.audit(request, "prepared");
    let result;
    try {
      result = await this.transport.call(request, maxTimeoutMs);
    } catch (error) {
      result = {
        ok: false as const,
        code: "internal" as const,
        message: error instanceof Error ? error.message : String(error),
        durationMs: 0,
      };
    }
    if (!result.ok) {
      const code: PeerErrorCode = result.code === "timeout" ? "timeout" :
        result.code === "home_unavailable" ? "home_unavailable" : "internal";
      const error: PeerError = {
        code,
        message: this.redact(result.message),
        ...(code === "internal" ? {} : { retryable: true }),
      };
      const response = this.synthetic(request, "unknown", error);
      await this.audit(request, "unknown", { error, durationMs: result.durationMs });
      return response;
    }
    try {
      const response = this.validateEnvelope(request, result.response);
      await this.audit(request, response.status, {
        error: response.error, durationMs: result.durationMs, responseBytes: Buffer.byteLength(result.raw, "utf8"),
      });
      return response;
    } catch (error) {
      const failure = error instanceof PeerBridgeError ? error : new PeerBridgeError(
        "unsupported_contract", error instanceof Error ? error.message : String(error),
        { status: "error", peer: request.peer || undefined, requestID: request.request_id },
      );
      // A valid response may have caused a durable admission before its
      // envelope became untrustworthy, so the caller sees unknown, not success.
      const response = this.synthetic(request, "unknown", {
        code: failure.code, message: failure.message, retryable: failure.retryable,
      });
      await this.audit(request, "unknown", { error: response.error, durationMs: result.durationMs,
        responseBytes: Buffer.byteLength(result.raw, "utf8") });
      return response;
    }
  }

  private parseIdentity(value: unknown, peer: string): PeerIdentity {
    const identity = object(value);
    const fail = () => new PeerBridgeError("identity_mismatch", `Peer ${peer} returned an invalid identity.`, { peer });
    if (!identity) throw fail();
    const home = text(identity.home, 1_024);
    const homeKey = text(identity.home_key, 1_100);
    const parent = text(identity.parent, 1_100);
    const server = object(identity.server);
    const profile = text(server?.profile, 128);
    const url = text(server?.url, 2_048);
    const session = text(server?.session, 128);
    if (!home || !isAbsolute(home) || resolve(home) !== home || !homeKey || !parent || !profile || !url || !session) throw fail();
    if (!/^local:\//.test(homeKey) || !/^local:\//.test(parent) || !/^ses_[A-Za-z0-9]+$/.test(session) ||
      !/^[a-z0-9][a-z0-9-]{0,62}$/.test(profile)) throw fail();
    let parsedURL: URL;
    try {
      parsedURL = new URL(url);
    } catch {
      throw fail();
    }
    if (!["http:", "https:"].includes(parsedURL.protocol) || parsedURL.username || parsedURL.password || parsedURL.hash) throw fail();
    return { home, home_key: homeKey, parent, server: { profile, url, session } };
  }

  private parseEndpoint(value: unknown): PeerEndpoint | undefined {
    const endpoint = object(value);
    if (!endpoint) return undefined;
    const state = endpoint.state;
    const server = endpoint.server;
    if (!["busy", "idle", "missing", "unreadable", "unknown"].includes(String(state)) ||
      !["reachable", "unreachable", "unknown"].includes(String(server))) return undefined;
    return { state: state as PeerEndpoint["state"], server: server as PeerEndpoint["server"] };
  }

  private parseDescriptor(value: unknown, fallbackPeer?: string): PeerDescriptor {
    const raw = object(value);
    const peer = text(raw?.peer, 64) ?? text(raw?.id, 64) ?? fallbackPeer;
    if (!raw || !validPeerID(peer)) throw new PeerBridgeError("unsupported_contract", "Peer descriptor has an invalid peer ID.", { peer });
    const projectsRaw = raw.projects;
    if (projectsRaw !== undefined && (!Array.isArray(projectsRaw) || projectsRaw.some((project) => !validProject(project)))) {
      throw new PeerBridgeError("unsupported_contract", `Peer ${peer} returned invalid project scopes.`, { peer });
    }
    const projects = [...new Set((projectsRaw as string[] | undefined) ?? [])].sort();
    const owner = raw.owner === undefined ? "legacy" : raw.owner;
    if (!["legacy", "draining", "oc2"].includes(String(owner))) {
      throw new PeerBridgeError("unsupported_contract", `Peer ${peer} returned an unknown owner.`, { peer });
    }
    const allowedRaw = raw.allowed_ops ?? raw.allowed_operations;
    if (allowedRaw !== undefined && (!Array.isArray(allowedRaw) || allowedRaw.some((op) =>
      !(PEER_OPERATIONS as readonly string[]).includes(String(op))))) {
      throw new PeerBridgeError("unsupported_contract", `Peer ${peer} returned an unknown operation grant.`, { peer });
    }
    const allowed = (allowedRaw as PeerOperation[] | undefined) ?? [];
    const routeRaw = raw.route ?? (raw.remote_deferred === true ? "remote_deferred" : undefined);
    if (routeRaw !== undefined && routeRaw !== "local" && routeRaw !== "remote_deferred") {
      throw new PeerBridgeError("unsupported_contract", `Peer ${peer} returned an unknown route.`, { peer });
    }
    const identityValue = raw.identity;
    const identity = identityValue === undefined ? undefined : this.parseIdentity(identityValue, peer);
    const identityError = text(raw.identity_error, 512);
    if (routeRaw !== "remote_deferred" && !identity && !identityError) {
      throw new PeerBridgeError("identity_mismatch", `Peer ${peer} has no verified identity.`, { peer });
    }
    if (!routeRaw && !identity && !identityError) {
      throw new PeerBridgeError("identity_mismatch", `Peer ${peer} has no verified identity.`, { peer });
    }
    return {
      peer,
      projects,
      owner: owner as PeerOwner,
      enabled: raw.enabled !== false,
      allow_projectless: raw.allow_projectless === true,
      allowed_ops: [...new Set(allowed)],
      ...(identity ? { identity } : {}),
      ...(identityError ? { identityError } : {}),
      ...(routeRaw ? { route: routeRaw } : {}),
      ...(this.parseEndpoint(raw.endpoint) ? { endpoint: this.parseEndpoint(raw.endpoint) } : {}),
      ...(typeof raw.fingerprint === "string" ? { fingerprint: raw.fingerprint.slice(0, 256) } : {}),
    };
  }

  private parseDescriptors(response: PeerResponse, fallbackPeer?: string): PeerDescriptor[] {
    const raw = response.peers ?? response.peer_descriptions ?? response.peerDescriptors;
    if (raw === undefined && (response.identity || response.peer)) {
      return [this.parseDescriptor({
        peer: response.peer ?? fallbackPeer,
        identity: response.identity,
        projects: response.projects,
        owner: response.owner,
        allowed_ops: response.allowed_ops,
        allow_projectless: response.allow_projectless,
      }, fallbackPeer)];
    }
    if (Array.isArray(raw)) return raw.map((entry) => this.parseDescriptor(entry));
    const map = object(raw);
    if (map) return Object.entries(map).map(([peer, descriptor]) => this.parseDescriptor(descriptor, peer));
    if (raw === undefined) return [];
    throw new PeerBridgeError("unsupported_contract", "Peer describe returned an invalid peer set.", {
      peer: fallbackPeer, status: "error",
    });
  }

  private async saveDescriptor(descriptor: PeerDescriptor): Promise<PeerError | undefined> {
    const key = `peer/identities/${descriptor.peer}`;
    let mismatch: PeerError | undefined;
    await this.store.update<PeerIdentityRecord>(key, (current) => {
      const identity = descriptor.identity;
      if (current?.identity && identity && canonical(current.identity) !== canonical(identity)) {
        mismatch = { code: "identity_mismatch", message: `Peer ${descriptor.peer} identity changed; operator re-description is required.` };
        return {
          ...current,
          descriptor: { ...current.descriptor, identityError: undefined },
          identityError: mismatch,
          updatedAt: this.now(),
        };
      }
      if (current?.identity && !identity && descriptor.route !== "remote_deferred") {
        mismatch = { code: "identity_mismatch", message: `Peer ${descriptor.peer} identity is no longer available.` };
        return { ...current, identityError: mismatch, updatedAt: this.now() };
      }
      const { identity: _identity, ...policy } = descriptor;
      return record<PeerIdentityRecord>({
        peer: descriptor.peer,
        identity,
        descriptor: { ...policy },
        // An identity-less local descriptor is evidence of an unavailable
        // peer, never a usable authorization. Persist the explicit error on
        // the identity record so descriptor() cannot later treat the policy
        // portion as valid merely because allowed_ops is present.
        identityError: descriptorIdentityError(descriptor),
        updatedAt: this.now(),
      });
    });
    return mismatch;
  }

  private async descriptor(peer: string, probe = false): Promise<PeerDescriptor> {
    const existing = await this.store.get<PeerIdentityRecord>(`peer/identities/${peer}`);
    if (existing) {
      if (existing.identityError) {
        const unavailable = ["home_unavailable", "server_unreachable", "timeout"].includes(existing.identityError.code);
        throw new PeerBridgeError(existing.identityError.code, existing.identityError.message ?? "Peer identity changed.", {
          peer, status: unavailable ? "unknown" : "rejected", retryable: existing.identityError.retryable === true,
        });
      }
      const stored: PeerDescriptor = {
        ...existing.descriptor,
        ...(existing.identity ? { identity: existing.identity } : {}),
      };
      // Records written before the identity-error quarantine may carry an
      // identity-less local descriptor with only its policy. Never let that
      // shape authorize an operation.
      if (stored.route !== "remote_deferred" && !stored.identity) {
        const failure = descriptorIdentityError(stored);
        throw new PeerBridgeError(failure?.code ?? "identity_mismatch",
          failure?.message ?? `Peer ${peer} has no verified identity.`, {
            peer,
            status: failure && ["home_unavailable", "server_unreachable", "timeout"].includes(failure.code)
              ? "unknown" : "rejected",
            retryable: failure?.retryable === true,
          });
      }
      return stored;
    }
    const result = await this.describe({ peer, probe });
    const found = result.peers.find((entry) => entry.peer === peer);
    if (!found) {
      throw new PeerBridgeError(result.error?.code ?? "unknown_peer",
        result.error?.message ?? `Peer ${peer} is not registered.`, { peer, status: result.status === "deferred" ? "deferred" : "rejected" });
    }
    if (result.error) {
      const unavailable = ["home_unavailable", "server_unreachable", "timeout"].includes(result.error.code);
      throw new PeerBridgeError(result.error.code, result.error.message ?? "Peer description failed.", {
        peer,
        status: result.status === "deferred" ? "deferred" : result.status === "unknown" || unavailable ? "unknown" : "rejected",
      });
    }
    const persisted = await this.store.get<PeerIdentityRecord>(`peer/identities/${peer}`);
    if (persisted?.identityError) {
      throw new PeerBridgeError(persisted.identityError.code, persisted.identityError.message ?? "Peer identity changed.", { peer });
    }
    return found;
  }

  private requireAllowed(descriptor: PeerDescriptor, op: PeerOperation) {
    if (descriptor.route === "remote_deferred") {
      throw new PeerBridgeError("remote_deferred", `Peer ${descriptor.peer} uses a deferred remote route.`, {
        status: "deferred", peer: descriptor.peer,
      });
    }
    if (!descriptor.enabled || !descriptor.allowed_ops.includes(op)) {
      throw new PeerBridgeError("op_forbidden", `Peer ${descriptor.peer} does not allow ${op}.`, { peer: descriptor.peer });
    }
  }

  private requireProject(descriptor: PeerDescriptor, project?: string) {
    if (!project) {
      if (!descriptor.allow_projectless) {
        throw new PeerBridgeError("project_forbidden", `Peer ${descriptor.peer} requires an authorized project.`, { peer: descriptor.peer });
      }
      return;
    }
    if (!descriptor.projects.includes(project)) {
      throw new PeerBridgeError("project_forbidden", `Project ${project} is outside peer ${descriptor.peer} scope.`, { peer: descriptor.peer });
    }
  }

  private requireIdentity(descriptor: PeerDescriptor, identity: PeerIdentity | undefined) {
    if (!identity || !descriptor.identity || canonical(descriptor.identity) !== canonical(identity)) {
      throw new PeerBridgeError("identity_mismatch", `Peer ${descriptor.peer} response identity does not match the configured expectation.`, {
        peer: descriptor.peer,
      });
    }
  }

  private async updateIdentityError(peer: string, error: PeerError) {
    await this.store.update<PeerIdentityRecord>(`peer/identities/${peer}`, (current) => current
      ? { ...current, identityError: error, updatedAt: this.now() } : undefined);
  }

  async describe(input: { peer?: string; probe?: boolean; refresh?: boolean } = {}): Promise<PeerDescribeResult> {
    const peer = input.peer ?? "";
    if (input.peer !== undefined && !validPeerID(input.peer)) {
      throw new PeerBridgeError("invalid_request", "Invalid peer ID.", { peer: input.peer });
    }
    const payload: Record<string, unknown> = {};
    if (input.probe === true) payload.probe = true;
    const request = this.build("peer.describe", peer, undefined, payload);
    const response = await this.call(request);
    if (response.status !== "ok" && response.status !== "duplicate" && response.peers === undefined) {
      return { ...response, peers: [] };
    }
    let descriptors: PeerDescriptor[];
    try {
      descriptors = this.parseDescriptors(response, input.peer);
    } catch (error) {
      const failure = error instanceof PeerBridgeError ? error : new PeerBridgeError(
        "unsupported_contract", error instanceof Error ? error.message : String(error), { status: "error" });
      return { ...this.synthetic(request, "unknown", { code: failure.code, message: failure.message }), peers: [] };
    }
    const errors: PeerError[] = [];
    for (const descriptor of descriptors) {
      const mismatch = await this.saveDescriptor(descriptor);
      if (mismatch) errors.push(mismatch);
      if (descriptor.identityError) {
        const code = errorCode(descriptor.identityError) ? descriptor.identityError : "identity_mismatch";
        errors.push({
          code,
          message: `Peer ${descriptor.peer} identity is unavailable.`,
          ...(["home_unavailable", "server_unreachable", "timeout"].includes(code) ? { retryable: true } : {}),
        });
      }
    }
    if (input.peer && descriptors.length === 0) {
      return { ...this.synthetic(request, "rejected", { code: "unknown_peer", message: `Peer ${input.peer} is not registered.` }), peers: [] };
    }
    const failureStatus: PeerStatus = errors.some(({ code }) =>
      ["home_unavailable", "server_unreachable", "timeout", "internal"].includes(code)) ? "unknown" : "rejected";
    return {
      ...response,
      status: errors.length ? failureStatus : response.status,
      ...(errors.length ? { error: errors[0] } : {}),
      peers: descriptors,
    };
  }

  private async requestRecord(id: string) {
    return this.store.get<PeerRequestRecord>(`peer/requests/${id}`);
  }

  private async requestByCorr(corr: string) {
    const requests = await this.store.list<PeerRequestRecord>("peer/requests/");
    return requests.find((request) => request.corr === corr);
  }

  private async saveRequest(request: PeerRequestRecord) {
    const saved = await this.store.update<PeerRequestRecord>(`peer/requests/${request.id}`, (current) => ({
      ...mergeRequest(current, request),
      revision: current?.revision ?? 0,
    }));
    return saved.value!;
  }

  private admissionResult(request: PeerRequestRecord, identity: PeerIdentity | undefined, replay: boolean): PeerRouteResult {
    return {
      schema: PEER_SCHEMA,
      request_id: request.id,
      op: "peer.admit",
      status: "duplicate",
      peer: request.peer,
      identity,
      delivery: {
        state: "duplicate",
        corr: request.corr,
        inbox_record: request.delivery?.inbox_record,
        worker_ack: request.delivery?.worker_ack ?? "pending",
        ...(request.delivery?.endpoint ? { endpoint: request.delivery.endpoint } : {}),
      },
      reply: request.reply ?? { state: "pending", ...(request.corr ? { corr: request.corr } : {}) },
      observed_at: this.now(),
      request_state: request.state,
      replay,
    };
  }

  async route(input: PeerRouteInput): Promise<PeerRouteResult> {
    if (!validPeerID(input.peer)) throw new PeerBridgeError("invalid_request", "Invalid peer ID.", { peer: input.peer });
    if (input.project !== undefined && !validProject(input.project)) {
      throw new PeerBridgeError("invalid_request", "Invalid project key.", { peer: input.peer });
    }
    if (typeof input.text !== "string" || input.text.length < 1 || input.text.length > 24_000) {
      throw new PeerBridgeError("invalid_request", "Peer work text must contain from 1 to 24000 characters.", { peer: input.peer });
    }
    const kind = input.kind ?? "work";
    if (kind !== "work" && kind !== "stow") {
      throw new PeerBridgeError("invalid_request", "Peer admission kind must be work or stow.", { peer: input.peer });
    }
    const stableKey = input.key;
    if (stableKey !== undefined && (typeof stableKey !== "string" || stableKey.length < 1 || stableKey.length > 128)) {
      throw new PeerBridgeError("invalid_request", "Peer route key must contain from 1 to 128 characters.", { peer: input.peer });
    }
    if (input.requestID !== undefined && !validRequestID(input.requestID)) {
      throw new PeerBridgeError("invalid_request", "Invalid peer request ID.", { peer: input.peer });
    }

    const descriptor = await this.descriptor(input.peer);
    this.requireAllowed(descriptor, "peer.admit");
    this.requireProject(descriptor, input.project);
    const payload: Record<string, unknown> = { kind, text: input.text };
    const hash = payloadHash(payload);
    let requestID = input.requestID;
    let idempotencyKey: string | undefined;
    if (requestID) {
      const prior = await this.requestRecord(requestID);
      if (prior) {
        if (stableKey && prior.idempotencyKey !== deterministicPeerIDs(this.liaisonID, input.peer, input.project, stableKey).idempotencyKey) {
          return this.synthetic(this.build("peer.admit", input.peer, input.project, payload, {
            requestID, idempotencyKey: prior.idempotencyKey,
          }), "rejected", { code: "idempotency_conflict", message: "The request ID is bound to a different idempotency key." });
        }
        if (prior.op !== "peer.admit" || prior.peer !== input.peer || prior.project !== input.project) {
          return this.synthetic(this.build("peer.admit", input.peer, input.project, payload, {
            requestID, idempotencyKey: prior.idempotencyKey,
          }), "rejected", { code: "idempotency_conflict", message: "The request ID identifies different work." });
        }
        if (prior.payloadHash !== hash) {
          return this.synthetic(this.build("peer.admit", input.peer, input.project, payload, {
            requestID, idempotencyKey: prior.idempotencyKey,
          }), "rejected", { code: "idempotency_conflict", message: "The idempotency key was already used with a different payload." });
        }
        idempotencyKey = prior.idempotencyKey;
        if (["admitted", "acknowledged", "resolved"].includes(prior.state)) {
          return this.admissionResult(prior, descriptor.identity, true);
        }
        if (prior.state === "rejected" || prior.state === "deferred") {
          return {
            ...this.synthetic(this.build("peer.admit", input.peer, input.project, prior.payload, {
              requestID, idempotencyKey,
            }), prior.state === "deferred" ? "deferred" : "rejected", prior.error ?? { code: "invalid_request" }),
            request_state: prior.state,
            replay: true,
          };
        }
      } else if (stableKey) {
        idempotencyKey = deterministicPeerIDs(this.liaisonID, input.peer, input.project, stableKey).idempotencyKey;
      }
    } else if (stableKey) {
      const ids = deterministicPeerIDs(this.liaisonID, input.peer, input.project, stableKey);
      requestID = ids.requestID;
      idempotencyKey = ids.idempotencyKey;
      const prior = await this.requestRecord(requestID);
      if (prior) {
        if (prior.op !== "peer.admit" || prior.peer !== input.peer || prior.project !== input.project ||
          prior.idempotencyKey !== idempotencyKey) {
          return this.synthetic(this.build("peer.admit", input.peer, input.project, payload, {
            requestID, idempotencyKey: prior.idempotencyKey,
          }), "rejected", { code: "idempotency_conflict", message: "The request ID identifies different work." });
        }
        if (prior.payloadHash !== hash) {
          return this.synthetic(this.build("peer.admit", input.peer, input.project, payload, {
            requestID, idempotencyKey: prior.idempotencyKey,
          }), "rejected", { code: "idempotency_conflict", message: "The idempotency key was already used with a different payload." });
        }
        if (["admitted", "acknowledged", "resolved"].includes(prior.state)) {
          return this.admissionResult(prior, descriptor.identity, true);
        }
        if (prior.state === "rejected" || prior.state === "deferred") {
          return {
            ...this.synthetic(this.build("peer.admit", input.peer, input.project, prior.payload, {
              requestID, idempotencyKey,
            }), prior.state === "deferred" ? "deferred" : "rejected", prior.error ?? { code: "invalid_request" }),
            request_state: prior.state,
            replay: true,
          };
        }
      }
    } else {
      requestID = newRequestID();
      idempotencyKey = newIdempotencyKey();
    }
    if (!requestID || !idempotencyKey) {
      const prior = requestID ? await this.requestRecord(requestID) : undefined;
      idempotencyKey = prior?.idempotencyKey ?? newIdempotencyKey();
      requestID = requestID ?? newRequestID();
    }
    const request = this.build("peer.admit", input.peer, input.project, payload, { requestID, idempotencyKey });
    const existing = await this.requestRecord(requestID);
    if (existing && existing.payloadHash !== hash) {
      return {
        ...this.synthetic(request, "rejected", { code: "idempotency_conflict", message: "The idempotency key was already used with a different payload." }),
        request_state: existing.state,
        replay: true,
      };
    }
    const at = this.now();
    let current = existing ?? record<PeerRequestRecord>({
      id: requestID,
      op: "peer.admit",
      peer: input.peer,
      project: input.project,
      idempotencyKey,
      payloadHash: hash,
      payload,
      state: "prepared",
      createdAt: at,
      updatedAt: at,
    });
    if (!existing) await this.saveRequest(current);
    const response = await this.call(request);
    let responseStatus = response.status;
    let responseIdentity: PeerIdentity | undefined;
    let responseError = response.error;
    let delivery: PeerDelivery | undefined;
    let reply: PeerReply | undefined;
    if (response.status === "ok" || response.status === "duplicate") {
      try {
        if (response.peer !== input.peer) {
          throw new PeerBridgeError("identity_mismatch", "Admission response peer does not match the request.", { peer: input.peer });
        }
        responseIdentity = this.parseIdentity(response.identity, input.peer);
        this.requireIdentity(descriptor, responseIdentity);
        delivery = this.parseDelivery(response.delivery);
        reply = this.parseReply(response.reply, delivery?.corr);
        if (!delivery || !["admitted", "duplicate"].includes(delivery.state) || !delivery.corr) {
          throw new PeerBridgeError("unsupported_contract",
            "Successful admission requires a durable admitted state and corr.", { peer: input.peer, status: "error" });
        }
      } catch (error) {
        responseError = error instanceof PeerBridgeError ? error.toJSON() : { code: "unsupported_contract" };
        responseStatus = "unknown";
      }
    } else if (response.status === "unknown" || response.status === "error") {
      try {
        if (response.peer !== undefined && response.peer !== input.peer) {
          throw new PeerBridgeError("identity_mismatch", "Admission response peer does not match the request.", { peer: input.peer });
        }
        if (response.identity !== undefined) {
          responseIdentity = this.parseIdentity(response.identity, input.peer);
          this.requireIdentity(descriptor, responseIdentity);
        }
        delivery = this.parseDelivery(response.delivery);
        reply = this.parseReply(response.reply);
      } catch (error) {
        responseError = error instanceof PeerBridgeError ? error.toJSON() : { code: "unsupported_contract" };
        delivery = undefined;
        reply = undefined;
      }
    }
    if (responseError && !response.error) response.error = responseError;
    if (delivery) {
      const corr = delivery.corr;
      if (corr !== undefined && !validCorr(corr)) {
        responseError = { code: "unsupported_contract", message: "Adapter returned an invalid correlation token." };
        delivery = undefined;
      } else if (corr !== undefined && current.corr && corr !== current.corr) {
        responseError = { code: "idempotency_conflict", message: "Adapter changed the correlation token for this request." };
        delivery = undefined;
      } else if (corr !== undefined && !current.corr) {
        current.corr = corr;
      }
    }
    if (delivery) {
      current.delivery = delivery;
      if (delivery.state === "admitted" || delivery.state === "duplicate") {
        current.admittedAt ??= this.now();
        current.state = "admitted";
      }
      if (delivery.worker_ack === "acknowledged") {
        current.acknowledgedAt ??= this.now();
        current.state = "acknowledged";
      }
    }
    if (reply) {
      current.reply = reply;
      if (reply.state === "resolved") {
        current.resolvedAt ??= this.now();
        current.state = "resolved";
      }
    }
    if (responseStatus === "unknown" || responseStatus === "error") {
      current.state = current.admittedAt ? current.state : "unknown";
    }
    if (responseStatus === "rejected") current.state = "rejected";
    if (responseStatus === "deferred") current.state = "deferred";
    if (responseError && !current.admittedAt && !delivery) current.state = "unknown";
    if (responseError) current.error = responseError;
    current.updatedAt = this.now();
    current = await this.saveRequest(current);
    if (reply && (reply.state === "resolved" || reply.state === "escalated") && reply.line) {
      const recorded = await this.recordReply({
        peer: input.peer,
        corr: reply.corr ?? current.corr,
        requestID,
        state: reply.state,
        line: reply.line,
        resolvedVia: reply.resolved_via,
        observedAt: reply.observed_at,
        document: reply.document,
      });
      if (recorded) await this.updateRequestFromReply(recorded.record);
    }
    return { ...response, status: responseStatus, error: responseError, request_state: current.state, replay: false };
  }

  private parseDelivery(value: unknown): PeerDelivery | undefined {
    if (value === undefined) return undefined;
    const raw = object(value);
    const state = raw?.state;
    const worker = raw?.worker_ack;
    if (!raw || !["admitted", "duplicate", "unknown", "deferred"].includes(String(state)) ||
      !["pending", "acknowledged", "unknown"].includes(String(worker))) {
      throw new PeerBridgeError("unsupported_contract", "Peer delivery state is invalid.", { status: "error" });
    }
    const corr = raw.corr;
    if (corr !== undefined && !validCorr(corr)) {
      throw new PeerBridgeError("unsupported_contract", "Peer correlation token is invalid.", { status: "error" });
    }
    const endpoint = this.parseEndpoint(raw.endpoint);
    return {
      state: state as PeerDelivery["state"],
      worker_ack: worker as PeerDelivery["worker_ack"],
      ...(typeof corr === "string" ? { corr } : {}),
      ...(typeof raw.inbox_record === "string" ? { inbox_record: raw.inbox_record.slice(0, 512) } : {}),
      ...(endpoint ? { endpoint } : {}),
    };
  }

  private parseDocumentOffer(value: unknown): PeerReply["document"] | undefined {
    if (typeof value === "string") return { pointer: value };
    const raw = object(value);
    if (!raw) return undefined;
    const pointer = raw.pointer ?? raw.path;
    if (typeof pointer !== "string") return undefined;
    const bytes = integer(raw.bytes);
    const digest = typeof raw.sha256 === "string" && /^[a-f0-9]{64}$/.test(raw.sha256) ? raw.sha256 : undefined;
    return { pointer, ...(bytes !== undefined && bytes >= 0 ? { bytes } : {}), ...(digest ? { sha256: digest } : {}) };
  }

  private parseReply(value: unknown, expectedCorr?: string): PeerReply | undefined {
    if (value === undefined) return undefined;
    const raw = object(value);
    const state = raw?.state;
    if (!raw || !["pending", "resolved", "escalated"].includes(String(state))) {
      throw new PeerBridgeError("unsupported_contract", "Peer reply state is invalid.", { status: "error" });
    }
    if ((state === "resolved" || state === "escalated") && typeof raw.line !== "string") {
      throw new PeerBridgeError("unsupported_contract", "Resolved or escalated reply is missing its status line.", {
        status: "error",
      });
    }
    const corr = raw.corr;
    if (corr !== undefined && !validCorr(corr)) {
      throw new PeerBridgeError("unsupported_contract", "Peer reply correlation token is invalid.", { status: "error" });
    }
    // Main labels a report posted through fm-secondmate-report.sh as "helper".
    // It is still a correlated status-channel reply from the same peer.
    const helperCorr = typeof raw.line === "string" ? /\[corr=([0-9a-f]{16})\]/.exec(raw.line)?.[1] : undefined;
    const helperReport = raw.resolved_via === "helper" && state === "resolved" && typeof raw.line === "string" &&
      helperCorr !== undefined && helperCorr === (expectedCorr ?? raw.corr) &&
      /\((?:data\/[^()\s]+ )?via-helper(?: [^()]*)?\)$/.test(raw.line);
    const resolvedVia = helperReport ? "status" : raw.resolved_via;
    if (resolvedVia !== undefined && resolvedVia !== "status" && resolvedVia !== "document") {
      throw new PeerBridgeError("unsupported_contract", "Peer reply resolution path is invalid.", { status: "error" });
    }
    return {
      state: state as PeerReplyState,
      ...(typeof corr === "string" ? { corr } : {}),
      ...(typeof raw.line === "string" ? { line: raw.line.slice(0, 64 * 1024) } : {}),
      ...(resolvedVia ? { resolved_via: resolvedVia } : {}),
      ...(integer(raw.observed_at) !== undefined ? { observed_at: integer(raw.observed_at) } : {}),
      ...(this.parseDocumentOffer(raw.document) ? { document: this.parseDocumentOffer(raw.document) } : {}),
    };
  }

  private async recordReply(input: {
    peer: string;
    corr?: string;
    requestID?: string;
    state: PeerReplyState;
    line: string;
    resolvedVia?: "status" | "document";
    observedAt?: number;
    document?: PeerReply["document"];
  }): Promise<{ record: PeerReplyRecord; fresh: boolean } | undefined> {
    if (!input.corr || !validCorr(input.corr)) return undefined;
    const key = `peer/replies/${input.corr}`;
    const lineHash = sha256(input.line);
    const existing = await this.store.get<PeerReplyRecord>(key);
    if (existing) {
      if (existing.peer !== input.peer) {
        await this.updateIdentityError(input.peer, { code: "identity_mismatch", message: "A reply correlation token belongs to another peer." });
        return undefined;
      }
      const rank = { pending: 0, escalated: 1, resolved: 2 } as const;
      const sameLine = existing.lineHash === lineHash;
      // Once a correlated reply is resolved, later lines cannot replace that
      // evidence. Before resolution, a terminal state supersedes an earlier
      // pending/escalated observation while keeping one record per corr.
      if (existing.state === "resolved" && !sameLine) return { record: existing, fresh: false };
      if (!sameLine && rank[input.state] <= rank[existing.state]) return { record: existing, fresh: false };
      if (sameLine && rank[input.state] <= rank[existing.state] && (!input.document || existing.document)) {
        return { record: existing, fresh: false };
      }
      const updated = await this.store.update<PeerReplyRecord>(key, (current) => current ? {
        ...current,
        requestID: current.requestID ?? input.requestID,
        state: rank[input.state] > rank[current.state] ? input.state : current.state,
        line: sameLine ? current.line : input.line,
        lineHash: sameLine ? current.lineHash : lineHash,
        resolvedVia: input.resolvedVia ?? current.resolvedVia,
        observedAt: input.observedAt ?? current.observedAt,
        document: current.document ?? input.document,
      } : undefined);
      return { record: updated.value!, fresh: !sameLine && input.state === "resolved" };
    }
    const reply = record<PeerReplyRecord>({
      corr: input.corr,
      peer: input.peer,
      requestID: input.requestID,
      state: input.state,
      line: input.line,
      lineHash,
      resolvedVia: input.resolvedVia,
      observedAt: input.observedAt ?? this.now(),
      ...(input.document ? { document: input.document } : {}),
    });
    try {
      const created = await this.store.create(key, reply);
      return { record: created, fresh: true };
    } catch (error) {
      if (!(error instanceof PeerBridgeError)) throw error;
      const concurrent = await this.store.get<PeerReplyRecord>(key);
      return concurrent ? { record: concurrent, fresh: false } : undefined;
    }
  }

  private async updateRequestFromReply(reply: PeerReplyRecord) {
    const request = reply.requestID ? await this.requestRecord(reply.requestID) : await this.requestByCorr(reply.corr);
    if (!request) return;
    const updated: PeerRequestRecord = {
      ...request,
      corr: request.corr ?? reply.corr,
      reply: {
        state: reply.state,
        corr: reply.corr,
        line: reply.line,
        resolved_via: reply.resolvedVia,
        observed_at: reply.observedAt,
        document: reply.document,
      },
      resolvedAt: reply.state === "resolved" ? request.resolvedAt ?? this.now() : request.resolvedAt,
      state: reply.state === "resolved" ? "resolved" : request.state,
      updatedAt: this.now(),
    };
    await this.saveRequest(updated);
    if (reply.state === "resolved") {
      const events = await this.store.list<PeerEventRecord>(`peer/events/${reply.peer}/`);
      for (const event of events) {
        if (event.corr === reply.corr && event.kind === "escalation" && !event.resolvedAt) {
          await this.store.update<PeerEventRecord>(`peer/events/${reply.peer}/${event.id}`, (current) => current
            ? { ...current, resolvedAt: this.now() } : undefined);
        }
      }
    }
  }

  async status(input: PeerStatusInput): Promise<PeerResponse & { document_result?: PeerDocumentResult; request_state?: string; replay?: boolean }> {
    if (!input.requestID && !input.corr) {
      throw new PeerBridgeError("invalid_request", "Supply an exact request_id or corr.");
    }
    if (input.requestID && input.corr) {
      throw new PeerBridgeError("invalid_request", "Supply either request_id or corr, not both.");
    }
    if (input.requestID && !validRequestID(input.requestID)) {
      throw new PeerBridgeError("invalid_request", "Invalid peer request ID.");
    }
    if (input.corr && !validCorr(input.corr)) throw new PeerBridgeError("invalid_request", "Invalid correlation token.");
    const requestRecord = input.requestID ? await this.requestRecord(input.requestID) :
      input.corr ? await this.requestByCorr(input.corr) : undefined;
    if (input.requestID && !requestRecord) {
      throw new PeerBridgeError("invalid_request", "No durable peer request matches that request ID.", { requestID: input.requestID });
    }
    const peer = input.peer ?? requestRecord?.peer;
    if (!peer) throw new PeerBridgeError("invalid_request", "Supply the exact peer for a correlation not created by this liaison.");
    if (input.peer && requestRecord && input.peer !== requestRecord.peer) {
      throw new PeerBridgeError("invalid_request", "The peer does not own that request.", { peer: input.peer });
    }
    const descriptor = await this.descriptor(peer);
    this.requireAllowed(descriptor, "peer.status");
    const payload: Record<string, unknown> = input.corr ? { corr: input.corr } : { request_id: input.requestID };
    if (input.includeDocument) payload.include_document = true;
    const request = this.build("peer.status", peer, requestRecord?.project, payload);
    const response = await this.call(request);
    let result: PeerResponse & { document_result?: PeerDocumentResult; request_state?: string; replay?: boolean } = response;
    let resolvedCorr = input.corr ?? requestRecord?.corr;
    if (response.status === "ok" || response.status === "duplicate" || response.status === "unknown") {
      try {
        if (response.status === "ok" || response.status === "duplicate") {
          if (response.peer !== peer) {
            throw new PeerBridgeError("identity_mismatch", "Status response peer does not match.", { peer });
          }
          this.requireIdentity(descriptor, this.parseIdentity(response.identity, peer));
        } else {
          if (response.peer !== undefined && response.peer !== peer) {
            throw new PeerBridgeError("identity_mismatch", "Status response peer does not match.", { peer });
          }
          if (response.identity !== undefined) {
            this.requireIdentity(descriptor, this.parseIdentity(response.identity, peer));
          }
        }
        const delivery = this.parseDelivery(response.delivery);
        const reply = this.parseReply(response.reply, input.corr ?? delivery?.corr ?? requestRecord?.corr);
        if ((response.status === "ok" || response.status === "duplicate") &&
          (!delivery || !["admitted", "duplicate"].includes(delivery.state))) {
          throw new PeerBridgeError("unsupported_contract", "Successful status requires a durable delivery state.", {
            peer, status: "error",
          });
        }
        if (input.corr && ((reply?.corr && reply.corr !== input.corr) || (delivery?.corr && delivery.corr !== input.corr))) {
          throw new PeerBridgeError("identity_mismatch", "Status reply correlation does not match.", { peer });
        }
        if (reply) result.reply = reply;
        resolvedCorr = reply?.corr ?? delivery?.corr ?? resolvedCorr;
        if (requestRecord) {
          const updated: PeerRequestRecord = {
            ...requestRecord,
            corr: requestRecord.corr ?? delivery?.corr,
            delivery: delivery ?? requestRecord.delivery,
            reply: reply ?? requestRecord.reply,
            acknowledgedAt: delivery?.worker_ack === "acknowledged"
              ? requestRecord.acknowledgedAt ?? this.now() : requestRecord.acknowledgedAt,
            resolvedAt: reply?.state === "resolved" ? requestRecord.resolvedAt ?? this.now() : requestRecord.resolvedAt,
            state: reply?.state === "resolved" ? "resolved" :
              delivery?.worker_ack === "acknowledged" ? "acknowledged" :
                delivery?.state === "admitted" || delivery?.state === "duplicate" ? "admitted" : requestRecord.state,
            updatedAt: this.now(),
          };
          await this.saveRequest(updated);
          result.request_state = updated.state;
        }
        if (resolvedCorr && reply && (reply.state === "resolved" || reply.state === "escalated") && reply.line) {
          const recorded = await this.recordReply({
            peer,
            corr: resolvedCorr,
            requestID: requestRecord?.id,
            state: reply.state,
            line: reply.line,
            resolvedVia: reply.resolved_via,
            observedAt: reply.observed_at,
            document: reply.document,
          });
          if (recorded) await this.updateRequestFromReply(recorded.record);
        }
      } catch (error) {
        const failure = error instanceof PeerBridgeError ? error : new PeerBridgeError(
          "unsupported_contract", error instanceof Error ? error.message : String(error), { status: "error", peer });
        if (failure.code === "identity_mismatch") await this.updateIdentityError(peer, failure.toJSON());
        result = { ...result, status: result.status === "ok" || result.status === "duplicate" ? "unknown" : result.status,
          error: { code: failure.code, message: failure.message, retryable: failure.retryable } };
      }
    }
    if (input.includeDocument) {
      if (!resolvedCorr) {
        result.document_result = { status: "rejected", corr: "", pointer: "", error: { code: "doc_refused" } };
      } else {
        result.document_result = await this.fetchDocument(peer, resolvedCorr);
        if (result.document_result.status === "ok" || result.document_result.status === "duplicate") {
          result.reply = { ...result.reply, state: result.reply?.state ?? "resolved", corr: resolvedCorr,
            resolved_via: result.reply?.resolved_via ?? "document", document: { pointer: result.document_result.pointer,
              bytes: result.document_result.bytes, sha256: result.document_result.sha256 } };
        }
      }
    }
    return result;
  }

  private async fetchDocument(peer: string, corr: string): Promise<PeerDocumentResult> {
    const key = `peer/replies/${corr}`;
    const reply = await this.store.get<PeerReplyRecord>(key);
    const pointer = reply?.document?.pointer;
    if (!reply || !pointer || !validPointer(pointer)) {
      return { status: "rejected", corr, pointer: pointer ?? "", error: { code: "doc_refused",
        message: "No exact confined document was offered for this correlation." } };
    }
    const descriptor = await this.descriptor(peer);
    try {
      this.requireAllowed(descriptor, "peer.doc.get");
    } catch (error) {
      const failure = error instanceof PeerBridgeError ? error : new PeerBridgeError("op_forbidden", String(error), { peer });
      return { status: failure.status, corr, pointer, error: failure.toJSON() };
    }
    const request = this.build("peer.doc.get", peer, undefined, { corr, pointer });
    const response = await this.call(request);
    if (response.status !== "ok" && response.status !== "duplicate") {
      const error = response.error ?? { code: "internal", message: "Document fetch failed.", retryable: true };
      await this.store.update<PeerReplyRecord>(key, (current) => current
        ? { ...current, documentError: error } : undefined);
      return { status: response.status, corr, pointer, error };
    }
    try {
      if (response.peer !== undefined && response.peer !== peer) {
        throw new PeerBridgeError("identity_mismatch", "Document response peer does not match.", { peer });
      }
      this.requireIdentity(descriptor, this.parseIdentity(response.identity, peer));
      const raw = object(response.document) ?? response;
      const returnedPointer = raw.pointer;
      const content = raw.content;
      const bytes = integer(raw.bytes);
      const digest = typeof raw.sha256 === "string" && /^[a-f0-9]{64}$/.test(raw.sha256) ? raw.sha256 : undefined;
      if (returnedPointer !== pointer || typeof content !== "string" || bytes === undefined || !digest) {
        throw new PeerBridgeError("doc_changed", "Document response does not match the exact offered pointer.", { peer });
      }
      const actualBytes = Buffer.byteLength(content, "utf8");
      const actualHash = sha256(content);
      if (actualBytes > PEER_DOCUMENT_HARD_LIMIT) {
        return { status: "rejected", corr, pointer, error: { code: "doc_too_large" } };
      }
      if (bytes !== actualBytes || digest !== actualHash ||
        (reply.document?.bytes !== undefined && reply.document.bytes !== actualBytes) ||
        (reply.document?.sha256 !== undefined && reply.document.sha256 !== actualHash) ||
        (reply.documentEvidence && (reply.documentEvidence.bytes !== actualBytes || reply.documentEvidence.sha256 !== actualHash))) {
        throw new PeerBridgeError("doc_changed", "Document bytes or SHA-256 differ from the offered evidence.", { peer });
      }
      const evidence = { pointer, bytes: actualBytes, sha256: actualHash, content, fetchedAt: this.now() };
      if (actualBytes > PEER_DOCUMENT_LIMIT) {
        return { status: "rejected", corr, pointer, error: { code: "doc_too_large" } };
      }
      const replay = !!reply.documentEvidence;
      await this.store.update<PeerReplyRecord>(key, (current) => current
        ? { ...current, documentEvidence: current.documentEvidence ?? evidence, documentError: undefined } : undefined);
      return { status: replay ? "duplicate" : "ok", corr, pointer, bytes: actualBytes,
        sha256: actualHash, content, replay };
    } catch (error) {
      const failure = error instanceof PeerBridgeError ? error : new PeerBridgeError(
        "doc_changed", error instanceof Error ? error.message : String(error), { peer });
      await this.store.update<PeerReplyRecord>(key, (current) => current
        ? { ...current, documentError: failure.toJSON() } : undefined);
      return { status: failure.status, corr, pointer, error: failure.toJSON() };
    }
  }

  private async saveEvent(event: Omit<PeerEventRecord, "schemaVersion" | "revision">): Promise<{ event: PeerEventRecord; fresh: boolean }> {
    const key = `peer/events/${event.peer}/${event.id}`;
    const existing = await this.store.get<PeerEventRecord>(key);
    if (existing) return { event: existing, fresh: false };
    try {
      return { event: await this.store.create(key, record<PeerEventRecord>(event)), fresh: true };
    } catch (error) {
      if (!(error instanceof PeerBridgeError)) throw error;
      const concurrent = await this.store.get<PeerEventRecord>(key);
      if (concurrent) return { event: concurrent, fresh: false };
      throw error;
    }
  }

  private parseCursorEntries(value: unknown): { peer: string; cursor: unknown; ack?: string }[] {
    const entries = Array.isArray(value) ? value : Object.entries(object(value) ?? {}).map(([peer, entry]) => ({
      ...(object(entry) ?? {}), peer,
    }));
    const result: { peer: string; cursor: unknown; ack?: string }[] = [];
    for (const entry of entries) {
      const raw = object(entry);
      const peer = text(raw?.peer, 64);
      if (!raw || !validPeerID(peer)) continue;
      const ack = text(raw.ack, 512) ?? text(raw.ack_token, 512);
      result.push({ peer, cursor: raw.cursor ?? raw.position, ...(ack ? { ack } : {}) });
    }
    return result;
  }

  private productionReconcileRow(response: PeerResponse, descriptor: PeerDescriptor) {
    const { peer } = descriptor;
    const invalid = (message: string) => new PeerBridgeError("unsupported_contract", message, { peer, status: "error" });
    const rows = response.peers;
    if (!Array.isArray(rows) || rows.length !== 1) throw invalid("Reconcile must return exactly the requested peer row.");
    const row = object(rows[0]);
    if (!row || row.peer !== peer || response.peer !== peer) {
      throw new PeerBridgeError("identity_mismatch", "Reconcile row does not name the requested peer.", { peer });
    }
    if (!operationStatus(row.status)) throw invalid("Reconcile row is missing its operation status.");
    if (row.error !== undefined) {
      const error = object(row.error);
      const code = error?.code ?? row.error;
      if (!errorCode(code)) throw invalid("Reconcile row has an invalid error code.");
      throw new PeerBridgeError(code, typeof error?.message === "string" ? this.redact(error.message) :
        response.error?.code === code ? response.error.message ?? "Peer reconcile failed." : "Peer reconcile failed.",
      { peer, status: row.status === "ok" || row.status === "duplicate" ? "unknown" : row.status,
        retryable: error?.retryable === true || response.error?.retryable === true });
    }
    if ((row.status !== "ok" && row.status !== "duplicate") ||
      (response.status !== "ok" && response.status !== "duplicate") || response.error) {
      throw invalid("An unsuccessful reconcile row must carry its own error.");
    }
    this.requireIdentity(descriptor, this.parseIdentity(row.identity, peer));

    const cursor = object(row.cursor);
    if (!cursor || cursor.schema !== "fm.peer-cursor.v1" || cursor.peer !== peer) {
      throw invalid("Reconcile cursor is not bound to the requested peer.");
    }
    if (row.cursor_ack !== null && !validCorr(row.cursor_ack)) throw invalid("Invalid reconcile cursor acknowledgement.");
    if (!Array.isArray(row.events) || !Array.isArray(row.replies) || !Array.isArray(row.escalations)) {
      throw invalid("Reconcile row must carry event, reply and escalation arrays.");
    }
    const corrLines = new Set<string>();
    const keyedEscalations: { corr: string; line: string; source: "reply" }[] = [];
    for (const value of row.events) {
      const event = object(value);
      const line = event?.line;
      const occurrence = integer(event?.occurrence);
      if (typeof line !== "string" || occurrence === undefined || occurrence < 1 ||
        event?.line_sha256 !== sha256(line) || event?.event_id !== sha256(`${peer}\n${line}\n${occurrence}`) ||
        (event?.corr !== undefined && !validCorr(event.corr))) {
        throw invalid("Reconcile event has invalid line or replay identity.");
      }
      const keyedCorr = /^blocked \[key=pending-reply-([0-9a-f]{16})\](?: \[at=\d+\])?:/.exec(line)?.[1];
      if (keyedCorr) keyedEscalations.push({ corr: keyedCorr, line, source: "reply" });
      else if (validCorr(event.corr)) corrLines.add(event.corr);
    }
    const offeredReplies = new Set<string>();
    for (const value of row.replies) {
      const reply = object(value);
      if (!validCorr(reply?.corr) || typeof reply?.line !== "string" ||
        (reply.pointer !== undefined && typeof reply.pointer !== "string")) {
        throw invalid("Reconcile reply is missing its correlation or status line.");
      }
      offeredReplies.add(reply.corr);
    }
    const escalations: { source: "reply" | "inbox"; line: string; corr?: string; ack?: string }[] = row.escalations.map((value) => {
      const escalation = object(value);
      if (!validCorr(escalation?.corr) || typeof escalation.line !== "string") {
        throw invalid("Reconcile escalation is missing its correlation or status line.");
      }
      return { corr: escalation.corr, line: escalation.line, source: "reply" };
    });

    const inbox = object(row.inbox);
    if (!inbox) throw invalid("Reconcile row must carry an inbox result.");
    const state = inbox.state;
    let inboxResult: PeerReconcileResult["peers"][number]["inbox"];
    if (state === "ring" || state === "retry" || state === "unknown" || state === "escalated") {
      const record = text(inbox.record, 4096);
      const reason = text(inbox.reason, 512);
      const count = typeof inbox.count === "string" && /^\d+$/.test(inbox.count) ? Number(inbox.count) : inbox.count;
      if (state === "escalated") {
        if (!record || !validCorr(inbox.ack) || !Number.isSafeInteger(count) || Number(count) < 0) {
          throw invalid("Reconcile inbox escalation is missing its record, count or acknowledgement.");
        }
        escalations.push({ source: "inbox", line: `Peer inbox record ${record} is still unhandled after ${count} rings.`,
          ack: inbox.ack });
      } else if (inbox.ack !== undefined || ((state === "ring" || state === "retry") && !record)) {
        throw invalid("Reconcile inbox action has an invalid record or acknowledgement.");
      }
      inboxResult = { state, record, reason, ...(typeof count === "number" ? { count } : {}) };
    } else if (Object.keys(inbox).length) {
      throw invalid("Unknown reconcile inbox action.");
    }
    return { cursor, ack: row.cursor_ack ?? undefined, events: row.events,
      escalations: [...escalations, ...keyedEscalations], offeredReplies, corrLines, inbox: inboxResult };
  }

  private async confirmReconcileReplies(descriptor: PeerDescriptor,
    batch: ReturnType<PeerBridge["productionReconcileRow"]>) {
    const confirmed: PeerReplyRecord[] = [];
    // Main's rows name correlated status lines but do not assert reply state.
    // Use the independently granted status operation before resolving a request.
    if (!descriptor.allowed_ops.includes("peer.status")) return confirmed;
    const correlations = new Set([...batch.offeredReplies, ...batch.corrLines]);
    for (const corr of correlations) {
      const existing = await this.store.get<PeerReplyRecord>(`peer/replies/${corr}`);
      if (existing?.state === "resolved") continue;
      if (!batch.offeredReplies.has(corr) && (await this.requestByCorr(corr))?.peer !== descriptor.peer) continue;
      const result = await this.status({ peer: descriptor.peer, corr });
      if (result.status !== "ok" && result.status !== "duplicate") {
        throw new PeerBridgeError(result.error?.code ?? "unsupported_contract",
          result.error?.message ?? "Could not verify the state of a correlated reconcile reply.",
          { peer: descriptor.peer, status: result.status, retryable: result.error?.retryable });
      }
      const saved = await this.store.get<PeerReplyRecord>(`peer/replies/${corr}`);
      if (saved?.peer === descriptor.peer && saved.state === "resolved" && saved.revision !== existing?.revision) {
        confirmed.push(saved);
      }
    }
    return confirmed;
  }

  private async reconcilePeer(peer: string, replay: boolean) {
    const descriptor = await this.descriptor(peer);
    if (descriptor.owner !== "oc2") {
      return { peer, status: "ok" as PeerStatus, events: [], replies: [], escalations: [], duplicates: 0, replyCount: 0,
      error: undefined };
    }
    this.requireAllowed(descriptor, "peer.reconcile");
    const cursorKey = `peer/cursors/${peer}`;
    const cursor = await this.store.get<PeerCursorRecord>(cursorKey);
    const sentAcks = [...new Set(cursor?.pendingAcks ?? [])];
    const request = this.build("peer.reconcile", peer, undefined, { replay, ack: sentAcks });
    const response = await this.call(request);
    const events: PeerEventRecord[] = [];
    const replies: PeerReplyRecord[] = [];
    const escalations: PeerEventRecord[] = [];
    let duplicates = 0;
    let replyCount = 0;
    const newAcks = new Set<string>();
    let candidate: PeerCursorRecord["candidate"];
    let committedCursor = response.committed_cursor;
    let inbox: PeerReconcileResult["peers"][number]["inbox"];
    let protocolOK = false;

    if (response.status === "ok" || response.status === "duplicate" || response.status === "unknown") {
      protocolOK = response.status === "ok" || response.status === "duplicate";
      try {
        if (response.peer !== undefined && response.peer !== peer) {
          throw new PeerBridgeError("identity_mismatch", "Reconcile response peer does not match.", { peer });
        }
        if (response.identity !== undefined) this.requireIdentity(descriptor, this.parseIdentity(response.identity, peer));
        const production = response.peers === undefined ? undefined : this.productionReconcileRow(response, descriptor);
        const rawEvents = production ? production.events : response.events;
        if (rawEvents !== undefined && !Array.isArray(rawEvents)) {
          throw new PeerBridgeError("unsupported_contract", "Reconcile events must be an array.", { peer, status: "error" });
        }
        for (const value of rawEvents ?? []) {
          const raw = object(value);
          const eventPeer = text(raw?.peer, 64) ?? peer;
          const line = typeof raw?.line === "string" ? raw.line : undefined;
          const occurrence = integer(raw?.occurrence);
          if (eventPeer !== peer || line === undefined || occurrence === undefined || occurrence < 0) {
            throw new PeerBridgeError("unsupported_contract", "Reconcile event is missing its replay identity.", {
              peer, status: "error",
            });
          }
          const id = peerEventID(peer, line, occurrence);
          const corr = validCorr(raw?.corr) ? raw.corr : undefined;
          const document = this.parseDocumentOffer(raw?.document);
          const ackTokens = [text(raw?.ack, 512), text(raw?.ack_token, 512)].filter((token): token is string => !!token);
          const saved = await this.saveEvent({
            id,
            peer,
            kind: "status",
            line,
            lineHash: sha256(line),
            occurrence,
            corr,
            document,
            observedAt: integer(raw?.observed_at) ?? this.now(),
            ...(ackTokens.length ? { ackTokens } : {}),
          });
          if (!saved.fresh) duplicates++;
          else events.push(saved.event);
          for (const token of ackTokens) newAcks.add(token);
        }
        if (production) {
          replies.push(...await this.confirmReconcileReplies(descriptor, production));
          replyCount += replies.length;
          inbox = production.inbox;
        }
        const rawReplies = production ? undefined : response.replies;
        if (rawReplies !== undefined && !Array.isArray(rawReplies)) {
          throw new PeerBridgeError("unsupported_contract", "Reconcile replies must be an array.", { peer, status: "error" });
        }
        for (const value of rawReplies ?? []) {
          const raw = object(value);
          const reply = this.parseReply(value);
          const corr = validCorr(raw?.corr) ? raw.corr : undefined;
          if (!reply || !corr) throw new PeerBridgeError("unsupported_contract", "Reconcile reply is missing corr.", {
            peer, status: "error",
          });
          if (!reply.line && reply.state !== "pending") {
            throw new PeerBridgeError("unsupported_contract", "Resolved or escalated reply is missing its status line.", {
              peer, status: "error",
            });
          }
          if (reply.line) {
            const saved = await this.recordReply({
              peer,
              corr,
              state: reply.state,
              line: reply.line,
              resolvedVia: reply.resolved_via,
              observedAt: reply.observed_at,
              document: reply.document,
            });
            if (saved) {
              await this.updateRequestFromReply(saved.record);
              if (saved.fresh) { replies.push(saved.record); replyCount++; }
              else duplicates++;
            }
          }
          for (const token of [text(raw?.ack, 512), text(raw?.ack_token, 512)]) {
            if (token) newAcks.add(token);
          }
        }
        const rawEscalations = production ? production.escalations : response.escalations;
        if (rawEscalations !== undefined && !Array.isArray(rawEscalations)) {
          throw new PeerBridgeError("unsupported_contract", "Reconcile escalations must be an array.", { peer, status: "error" });
        }
        for (const value of rawEscalations ?? []) {
          const raw = object(value);
          if (!raw) throw new PeerBridgeError("unsupported_contract", "Invalid peer escalation.", { peer, status: "error" });
          const corr = validCorr(raw.corr) ? raw.corr : undefined;
          const message = text(raw.message, 4_000);
          const line = text(raw.line, 64 * 1024) ?? message;
          if (!line) throw new PeerBridgeError("unsupported_contract", "Peer escalation is missing its content.", {
            peer, status: "error",
          });
          const source = raw.source === "inbox" || raw.source === "reply" ? raw.source : "reconcile";
          const identity = typeof raw.id === "string" && /^[a-f0-9]{64}$/.test(raw.id)
            ? raw.id : peerEventID(peer, `escalation:${source}:${corr ?? ""}:${line}`, 0);
          const document = this.parseDocumentOffer(raw.document);
          const ackTokens = [text(raw.ack, 512), text(raw.ack_token, 512)].filter((token): token is string => !!token);
          if (production && corr) {
            const reply = await this.store.get<PeerReplyRecord>(`peer/replies/${corr}`);
            // A batch can include the escalation and the late reply together.
            if (reply && (reply.peer !== peer || reply.state === "resolved")) continue;
          }
          const saved = await this.saveEvent({
            id: identity,
            peer,
            kind: "escalation",
            line,
            lineHash: sha256(line),
            corr,
            document,
            escalation: { source, message, acknowledged: false },
            observedAt: integer(raw.observed_at) ?? this.now(),
            ...(ackTokens.length ? { ackTokens } : {}),
          });
          if (!saved.fresh) duplicates++;
          else escalations.push(saved.event);
          for (const token of ackTokens) newAcks.add(token);
        }
        const cursorEntries = production ? [] : this.parseCursorEntries(response.cursors);
        const ownCursor = production ?? cursorEntries.find((entry) => entry.peer === peer) ??
          (response.cursor !== undefined ? { peer, cursor: response.cursor,
            ack: text(response.ack, 512) ?? text(response.ack_token, 512) } : undefined);
        if (ownCursor) {
          if (production && !ownCursor.ack) committedCursor = ownCursor.cursor;
          else candidate = { cursor: ownCursor.cursor, ...(ownCursor.ack ? { ack: ownCursor.ack } : {}), receivedAt: this.now() };
          if (ownCursor.ack) newAcks.add(ownCursor.ack);
        }
      } catch (error) {
        const failure = error instanceof PeerBridgeError ? error : new PeerBridgeError(
          "unsupported_contract", error instanceof Error ? error.message : String(error), { status: "error", peer });
        if (failure.code === "identity_mismatch") await this.updateIdentityError(peer, failure.toJSON());
        return { peer, status: failure.status, events, replies, escalations, error: failure.toJSON(), duplicates, replyCount };
      }
    }

    // Events and replies are durable before this cursor update adds their ack
    // tokens. A crash therefore replays from the adapter outbox and dedupes by
    // event/reply identity rather than acknowledging unwritten records.
    await this.store.update<PeerCursorRecord>(cursorKey, (current) => {
      let pending = current?.pendingAcks ?? [];
      if (protocolOK) pending = pending.filter((token) => !sentAcks.includes(token));
      for (const token of newAcks) if (!pending.includes(token)) pending.push(token);
      return record<PeerCursorRecord>({
        peer,
        cursor: committedCursor ?? (protocolOK ? current?.candidate?.cursor ?? current?.cursor : current?.cursor),
        candidate: candidate ?? (protocolOK ? undefined : current?.candidate),
        pendingAcks: pending,
        updatedAt: this.now(),
      });
    });

    return {
      peer,
      status: response.status,
      events,
      replies,
      escalations,
      duplicates,
      replyCount,
      inbox,
      error: response.error,
    };
  }

  async reconcile(input: PeerReconcileInput = {}): Promise<PeerReconcileResult> {
    const replay = input.replay === true;
    const owned: string[] = [];
    const errors: PeerError[] = [];
    if (input.peer) {
      if (!validPeerID(input.peer)) throw new PeerBridgeError("invalid_request", "Invalid peer ID.", { peer: input.peer });
      // Re-read the live registry/owner before consuming a single peer's
      // attention stream; a cached owner must not survive a transfer.
      await this.describe({ peer: input.peer });
      const descriptor = await this.descriptor(input.peer);
      if (descriptor.owner !== "oc2") {
        return { status: "rejected", replay, peers: [{ peer: input.peer, status: "rejected", events: 0,
          duplicates: 0, replies: 0, escalations: 0, error: { code: "op_forbidden",
            message: "Only oc2-owned peers are reconciled." } }], events: [], replies: [], escalations: [],
        errors: [{ code: "op_forbidden", message: "Only oc2-owned peers are reconciled." }] };
      }
      owned.push(input.peer);
    } else {
      const described = await this.describe({ probe: false });
      if (described.error) errors.push(described.error);
      const records = await this.store.list<PeerIdentityRecord>("peer/identities/");
      for (const record of records) {
        if (record.descriptor.owner === "oc2" && record.descriptor.enabled && !record.identityError) owned.push(record.peer);
      }
    }
    const peers: PeerReconcileResult["peers"] = [];
    const events: PeerEventRecord[] = [];
    const replies: PeerReplyRecord[] = [];
    const escalations: PeerEventRecord[] = [];
    const results = await Promise.all([...new Set(owned)].sort().map(async (peer) => {
      try {
        return { peer, result: await this.serial.run(`peer-reconcile:${peer}`, () => this.reconcilePeer(peer, replay)) };
      } catch (error) {
        const failure = error instanceof PeerBridgeError ? error : new PeerBridgeError(
          "internal", error instanceof Error ? error.message : String(error), { peer, retryable: true });
        return { peer, failure };
      }
    }));
    for (const { peer, result, failure } of results) {
      if (result) {
        peers.push({ peer, status: result.status, events: result.events.length, duplicates: result.duplicates,
          replies: result.replyCount, escalations: result.escalations.length,
          ...(result.inbox ? { inbox: result.inbox } : {}),
          ...(result.error ? { error: result.error } : {}) });
        events.push(...result.events);
        replies.push(...result.replies);
        escalations.push(...result.escalations);
        if (result.error) errors.push(result.error);
      } else if (failure) {
        peers.push({ peer, status: failure.status, events: 0, duplicates: 0, replies: 0, escalations: 0,
          error: failure.toJSON() });
        errors.push(failure.toJSON());
      }
    }
    const peerFailure = peers.some(({ status }) => status !== "ok" && status !== "duplicate");
    return {
      status: errors.length || peerFailure ? "unknown" : "ok",
      replay,
      peers,
      events,
      replies,
      escalations,
      errors,
    };
  }

  async recover() {
    return this.reconcile({ replay: true });
  }

  async cascade(input: PeerCascadeInput): Promise<PeerCascadeResult> {
    if (!/^csc_[A-Za-z0-9_-]{1,80}$/.test(input.cascadeID)) {
      throw new PeerBridgeError("invalid_request", "Invalid cascade ID.");
    }
    if (!validProject(input.project)) throw new PeerBridgeError("invalid_request", "Invalid project key.");
    if (input.entries.length > 500) throw new PeerBridgeError("invalid_request", "A cascade carries at most 500 project entries.");
    const entries = [...input.entries].map(({ key, text }) => {
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(key) || key.length > 64 || !text.trim() ||
        /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) {
        throw new PeerBridgeError("invalid_request", "A project memory entry is not cascade-safe.");
      }
      const clean = text.replace(/\s*\r?\n\s*/g, " ").trim();
      if (!clean || clean.length > 2_000) {
        throw new PeerBridgeError("invalid_request", "A project memory entry is not cascade-safe.");
      }
      return { key, text: clean };
    }).sort((a, b) => a.key.localeCompare(b.key));
    const hash = payloadHash(entries);
    const key = `peer/cascades/${input.cascadeID}`;
    const prior = await this.store.get<PeerCascadeRecord>(key);
    if (prior) {
      if (prior.project !== input.project || prior.payloadHash !== hash) {
        return {
          status: "rejected", cascade_id: input.cascadeID, project: input.project, peers: [], replay: true,
          error: { code: "idempotency_conflict", message: "Cascade ID was already used with a different payload." },
        };
      }
      const status = cascadeStatus(prior.peers);
      return { status, cascade_id: prior.id, project: prior.project, peers: prior.peers, replay: true };
    }
    let targets: string[];
    if (input.peers?.length) {
      targets = [...new Set(input.peers)].sort();
    } else {
      await this.describe({ probe: false });
      const descriptors = await this.store.list<PeerIdentityRecord>("peer/identities/");
      targets = descriptors.filter(({ descriptor }) => descriptor.enabled && descriptor.projects.includes(input.project))
        .map(({ peer }) => peer).sort();
    }
    const deadline = Date.now() + 90_000;
    const peers = await Promise.all(targets.map(async (peer): Promise<PeerCascadeRecord["peers"][number]> => {
      if (!validPeerID(peer)) {
        return { peer, transport: "unavailable", result: "unknown", error: { code: "unknown_peer" } };
      }
      try {
        const descriptor = await this.descriptor(peer);
        this.requireProject(descriptor, input.project);
        this.requireAllowed(descriptor, "peer.memory.cascade");
        const idempotencyKey = sha256(canonicalJSON([
          "peer-memory-cascade", input.cascadeID, peer, input.project, hash,
        ])).slice(0, 32);
        const requestID = `req_${sha256(canonicalJSON([
          "peer-memory-request", input.cascadeID, peer, input.project, hash,
        ])).slice(0, 32)}`;
        const payload = {
          cascade_id: input.cascadeID,
          project: input.project,
          entries,
          peers: [peer],
        };
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new PeerBridgeError("timeout", "The memory cascade deadline elapsed.", {
            peer, status: "unknown", retryable: true,
          });
        }
        const request = this.build("peer.memory.cascade", peer, input.project, payload, { requestID, idempotencyKey });
        const response = await this.call(request, remaining);
        let result = response;
        if (response.status === "ok" || response.status === "duplicate") {
          try {
            if (response.peer !== undefined && response.peer !== peer) {
              throw new PeerBridgeError("identity_mismatch", "Cascade response peer does not match.", { peer });
            }
            this.requireIdentity(descriptor, this.parseIdentity(response.identity, peer));
          } catch (error) {
            const failure = error instanceof PeerBridgeError ? error : new PeerBridgeError(
              "unsupported_contract", error instanceof Error ? error.message : String(error), { peer });
            result = { ...response, status: "unknown", error: failure.toJSON() };
          }
        }
        const raw = object(result.peers) ?? object(result.cascade) ?? result;
        const rawPeers = Array.isArray(result.peers) ? result.peers :
          Array.isArray(raw?.peers) ? raw.peers : [raw];
        const found = rawPeers.map((entry) => object(entry)).find((entry) =>
          (entry?.peer === undefined || entry.peer === peer) && entry !== undefined);
        const transport = found?.transport;
        const outcome = found?.result;
        const validTransport = ["agent", "direct", "deferred", "unavailable"].includes(String(transport));
        const validResult = ["queued", "written", "duplicate", "unknown", "rejected"].includes(String(outcome));
        const error = result.error ?? (object(found?.error) && errorCode(object(found?.error)?.code)
          ? object(found?.error) as unknown as PeerError : undefined);
        const retryableFailure = error?.retryable === true ||
          ["home_unavailable", "server_unreachable", "timeout"].includes(error?.code ?? "");
        const normalizedTransport: PeerMemoryTransport = validTransport ? transport as PeerMemoryTransport :
          retryableFailure ? "unavailable" : result.status === "deferred" ? "deferred" : "unavailable";
        const normalizedResult: PeerMemoryResult = validResult ? outcome as PeerMemoryResult :
          retryableFailure ? "unknown" : result.status === "ok" || result.status === "duplicate" ? "duplicate" :
            result.status === "rejected" ? "rejected" : "unknown";
        return {
          peer,
          transport: normalizedTransport,
          result: normalizedResult,
          ...(typeof found?.reason === "string" ? { reason: found.reason.slice(0, 512) } :
            error?.code === "budget_exceeded" ? { reason: "budget_exceeded" } : {}),
          ...(validCorr(found?.corr) ? { corr: found.corr } : {}),
          budget_before: integer(found?.budget_before) ?? null,
          budget_after: integer(found?.budget_after) ?? null,
          ...(error ? { error: safeError(error) } : {}),
        };
      } catch (error) {
        const failure = error instanceof PeerBridgeError ? error : new PeerBridgeError(
          "internal", error instanceof Error ? error.message : String(error), { peer, retryable: true });
        return {
          peer,
          transport: failure.code === "remote_deferred" ? "deferred" : "unavailable",
          result: ["budget_exceeded", "project_forbidden", "op_forbidden", "unknown_peer"].includes(failure.code)
            ? "rejected" : "unknown",
          reason: failure.code,
          budget_before: null,
          budget_after: null,
          error: failure.toJSON(),
        };
      }
    }));
    const at = this.now();
    let saved: PeerCascadeRecord;
    try {
      saved = await this.store.create(key, record<PeerCascadeRecord>({
        id: input.cascadeID,
        project: input.project,
        payloadHash: hash,
        entries: [...entries],
        peers,
        createdAt: at,
        updatedAt: at,
      }));
    } catch (error) {
      if (!(error instanceof PeerBridgeError)) throw error;
      const concurrent = await this.store.get<PeerCascadeRecord>(key);
      if (!concurrent) throw error;
      const status = cascadeStatus(concurrent.peers);
      return { status, cascade_id: concurrent.id, project: concurrent.project, peers: concurrent.peers, replay: true };
    }
    const status = cascadeStatus(saved.peers);
    return { status, cascade_id: saved.id, project: saved.project, peers: saved.peers, replay: false };
  }

  async statusView() {
    const all = (await this.store.list<PeerRequestRecord>("peer/requests/"))
      .sort((a, b) => b.updatedAt - a.updatedAt);
    const pending = all.filter(({ state }) => !["resolved", "rejected", "deferred"].includes(state)).length;
    const requests = all
      .slice(0, 100)
      .map((request) => ({
        id: request.id,
        op: request.op,
        peer: request.peer,
        project: request.project,
        state: request.state,
        corr: request.corr,
        delivery: request.delivery,
        reply: request.reply,
        error: request.error,
        createdAt: request.createdAt,
        updatedAt: request.updatedAt,
      }));
    return {
      requests,
      pending,
      cursors: (await this.store.list<PeerCursorRecord>("peer/cursors/")).map((cursor) => ({
        peer: cursor.peer,
        pendingAcks: cursor.pendingAcks.length,
        hasCandidate: !!cursor.candidate,
        updatedAt: cursor.updatedAt,
      })),
    };
  }

  async escalations() {
    const [events, replies] = await Promise.all([
      this.store.list<PeerEventRecord>("peer/events/"),
      this.store.list<PeerReplyRecord>("peer/replies/"),
    ]);
    const unresolved = new Map<string, {
      id: string; peer: string; corr?: string; line?: string; source?: string; document?: PeerReply["document"]; observedAt: number;
    }>();
    for (const event of events) {
      if (event.kind !== "escalation" || event.resolvedAt) continue;
      unresolved.set(event.corr ?? event.id, {
        id: event.id,
        peer: event.peer,
        corr: event.corr,
        line: event.line,
        source: event.escalation?.source,
        document: event.document,
        observedAt: event.observedAt,
      });
    }
    for (const reply of replies) {
      if (reply.state !== "escalated") continue;
      if (unresolved.has(reply.corr)) continue;
      unresolved.set(reply.corr, {
        id: `reply:${reply.corr}`,
        peer: reply.peer,
        corr: reply.corr,
        line: reply.line,
        source: "reply",
        document: reply.document,
        observedAt: reply.observedAt,
      });
    }
    return [...unresolved.values()].sort((a, b) => b.observedAt - a.observedAt);
  }

  async documents() {
    const replies = await this.store.list<PeerReplyRecord>("peer/replies/");
    return replies.filter((reply) => reply.document).sort((a, b) => b.observedAt - a.observedAt)
      .map((reply) => ({
        peer: reply.peer,
        corr: reply.corr,
        state: reply.state,
        pointer: reply.document!.pointer,
        bytes: reply.documentEvidence?.bytes ?? reply.document!.bytes,
        sha256: reply.documentEvidence?.sha256 ?? reply.document!.sha256,
        fetched: !!reply.documentEvidence,
        error: reply.documentError,
      }));
  }
}
