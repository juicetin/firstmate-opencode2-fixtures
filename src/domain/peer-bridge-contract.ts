import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const PEER_SCHEMA = "fm.peer-home.v1" as const;
export const PEER_REQUEST_LIMIT = 64 * 1024;
export const PEER_RESPONSE_LIMIT = 8 * 1024 * 1024;
export const PEER_DOCUMENT_LIMIT = 256 * 1024;
export const PEER_DOCUMENT_HARD_LIMIT = 1024 * 1024;
export const PEER_OPERATIONS = [
  "peer.describe", "peer.admit", "peer.status", "peer.reconcile", "peer.memory.cascade", "peer.doc.get",
] as const;
export const PEER_TOOL_NAMES = [
  "fleet_peer_list", "fleet_peer_route", "fleet_peer_status", "fleet_peer_reconcile",
] as const;

export type PeerOperation = typeof PEER_OPERATIONS[number];
export type PeerStatus = "ok" | "duplicate" | "rejected" | "deferred" | "unknown" | "error";
export type PeerDeliveryState = "admitted" | "duplicate" | "unknown" | "deferred";
export type PeerWorkerAck = "pending" | "acknowledged" | "unknown";
export type PeerReplyState = "pending" | "resolved" | "escalated";
export type PeerOwner = "legacy" | "draining" | "oc2";
export type PeerMemoryTransport = "agent" | "direct" | "deferred" | "unavailable";
export type PeerMemoryResult = "queued" | "written" | "duplicate" | "unknown" | "rejected";

export const PEER_ERROR_CODES = [
  "auth_failed", "unsupported_contract", "invalid_request", "unknown_peer", "op_forbidden",
  "project_forbidden", "remote_deferred", "identity_mismatch", "idempotency_conflict",
  "home_unavailable", "server_unreachable", "timeout", "endpoint_missing", "doc_refused",
  "doc_too_large", "doc_changed", "budget_exceeded", "internal",
] as const;
export type PeerErrorCode = typeof PEER_ERROR_CODES[number];

export interface PeerError {
  code: PeerErrorCode;
  message?: string;
  retryable?: boolean;
}

export interface PeerIdentity {
  home: string;
  home_key: string;
  parent: string;
  server: {
    profile: string;
    url: string;
    session: string;
  };
}

export interface PeerDescriptor {
  peer: string;
  projects: string[];
  owner: PeerOwner;
  enabled: boolean;
  allow_projectless: boolean;
  allowed_ops: PeerOperation[];
  identity?: PeerIdentity;
  identityError?: string;
  route?: "local" | "remote_deferred";
  endpoint?: PeerEndpoint;
  fingerprint?: string;
}

export interface PeerEndpoint {
  state: "busy" | "idle" | "missing" | "unreadable" | "unknown";
  server: "reachable" | "unreachable" | "unknown";
}

export interface PeerDelivery {
  state: PeerDeliveryState;
  corr?: string;
  inbox_record?: string;
  worker_ack: PeerWorkerAck;
  endpoint?: PeerEndpoint;
}

export interface PeerReply {
  state: PeerReplyState;
  corr?: string;
  line?: string;
  resolved_via?: "status" | "document";
  observed_at?: number;
  document?: PeerDocumentOffer;
}

export interface PeerDocumentOffer {
  pointer: string;
  bytes?: number;
  sha256?: string;
}

export interface PeerRequest {
  schema: typeof PEER_SCHEMA;
  request_id: string;
  idempotency_key: string;
  op: PeerOperation;
  peer: string;
  project?: string;
  client: { kind: "oc2-liaison"; liaison_id: string };
  payload: Record<string, unknown>;
  auth: { key_id: string; signature: string };
}

export interface PeerResponse {
  schema: typeof PEER_SCHEMA;
  request_id: string;
  op: PeerOperation;
  status: PeerStatus;
  peer?: string;
  identity?: PeerIdentity;
  delivery?: PeerDelivery;
  reply?: PeerReply;
  error?: PeerError;
  observed_at?: number;
  [key: string]: unknown;
}

export interface PeerTransportSuccess {
  ok: true;
  response: unknown;
  raw: string;
  durationMs: number;
}

export interface PeerTransportFailure {
  ok: false;
  code: "timeout" | "home_unavailable" | "internal";
  message: string;
  durationMs: number;
}

export type PeerTransportResult = PeerTransportSuccess | PeerTransportFailure;

export interface PeerTransport {
  call(request: PeerRequest, maxTimeoutMs?: number): Promise<PeerTransportResult>;
}

export interface PeerRequestRecord {
  schemaVersion: 1;
  revision: number;
  id: string;
  op: PeerOperation;
  peer: string;
  project?: string;
  idempotencyKey: string;
  payloadHash: string;
  payload: Record<string, unknown>;
  state: "prepared" | "admitted" | "acknowledged" | "resolved" | "unknown" | "rejected" | "deferred";
  corr?: string;
  delivery?: PeerDelivery;
  reply?: PeerReply;
  error?: PeerError;
  lastStatus?: PeerStatus;
  createdAt: number;
  updatedAt: number;
  admittedAt?: number;
  acknowledgedAt?: number;
  resolvedAt?: number;
}

export interface PeerReplyRecord {
  schemaVersion: 1;
  revision: number;
  corr: string;
  peer: string;
  requestID?: string;
  state: PeerReplyState;
  line?: string;
  lineHash: string;
  resolvedVia?: "status" | "document";
  observedAt: number;
  document?: PeerDocumentOffer;
  documentEvidence?: {
    pointer: string;
    bytes: number;
    sha256: string;
    content: string;
    fetchedAt: number;
  };
  documentError?: PeerError;
}

export interface PeerEventRecord {
  schemaVersion: 1;
  revision: number;
  id: string;
  peer: string;
  kind: "status" | "reply" | "escalation";
  line?: string;
  lineHash?: string;
  occurrence?: number;
  corr?: string;
  document?: PeerDocumentOffer;
  escalation?: {
    source: "reply" | "inbox" | "reconcile";
    message?: string;
    acknowledged?: boolean;
  };
  resolvedAt?: number;
  observedAt: number;
  ackTokens?: string[];
}

export interface PeerCursorRecord {
  schemaVersion: 1;
  revision: number;
  peer: string;
  cursor?: unknown;
  candidate?: {
    cursor: unknown;
    ack?: string;
    receivedAt: number;
  };
  pendingAcks: string[];
  updatedAt: number;
}

export interface PeerIdentityRecord {
  schemaVersion: 1;
  revision: number;
  peer: string;
  identity?: PeerIdentity;
  descriptor: Omit<PeerDescriptor, "identity">;
  identityError?: PeerError;
  updatedAt: number;
}

export interface PeerCascadeRecord {
  schemaVersion: 1;
  revision: number;
  id: string;
  project: string;
  payloadHash: string;
  entries: { key: string; text: string }[];
  peers: {
    peer: string;
    transport: PeerMemoryTransport;
    result: PeerMemoryResult;
    reason?: string;
    corr?: string;
    budget_before?: number | null;
    budget_after?: number | null;
    error?: PeerError;
  }[];
  createdAt: number;
  updatedAt: number;
}

export interface PeerAuditRecord {
  schemaVersion: 1;
  revision: number;
  id: string;
  op: PeerOperation;
  peer?: string;
  project?: string;
  payloadHash: string;
  status: PeerStatus | "prepared";
  error?: PeerError;
  durationMs?: number;
  responseBytes?: number;
  createdAt: number;
  updatedAt: number;
}

export class PeerBridgeError extends Error {
  readonly code: PeerErrorCode;
  readonly status: PeerStatus;
  readonly retryable: boolean;
  readonly peer?: string;
  readonly requestID?: string;

  constructor(code: PeerErrorCode, message: string, options: {
    status?: PeerStatus;
    retryable?: boolean;
    peer?: string;
    requestID?: string;
  } = {}) {
    super(message);
    this.name = "PeerBridgeError";
    this.code = code;
    this.status = options.status ?? (code === "remote_deferred" ? "deferred" : "rejected");
    this.retryable = options.retryable ?? false;
    this.peer = options.peer;
    this.requestID = options.requestID;
  }

  toJSON(): PeerError {
    return { code: this.code, message: this.message, ...(this.retryable ? { retryable: true } : {}) };
  }
}

function canonical(value: unknown, seen = new Set<unknown>()): string {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new PeerBridgeError("invalid_request", "Canonical JSON requires finite numbers.");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) throw new PeerBridgeError("invalid_request", "Canonical JSON cannot contain cycles.");
    seen.add(value);
    const result = `[${value.map((entry) => canonical(entry, seen)).join(",")}]`;
    seen.delete(value);
    return result;
  }
  if (typeof value === "object") {
    if (seen.has(value)) throw new PeerBridgeError("invalid_request", "Canonical JSON cannot contain cycles.");
    seen.add(value);
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonical(entry, seen)}`);
    seen.delete(value);
    return `{${entries.join(",")}}`;
  }
  throw new PeerBridgeError("invalid_request", "Canonical JSON supports only JSON values.");
}

export function canonicalJSON(value: unknown): string {
  return canonical(value);
}

export function payloadHash(payload: unknown): string {
  return createHash("sha256").update(canonicalJSON(payload), "utf8").digest("hex");
}

export function peerKeyID(key: Uint8Array): string {
  return `k_${createHash("sha256").update(key).digest("hex").slice(0, 16)}`;
}

/**
 * The signed representation is a canonical JSON object. `project` is the
 * empty string when the request has no project (including an explicitly empty
 * project); `payload_sha256` binds the exact canonical payload bytes. This
 * helper is shared by the fixture contract tests and is intentionally
 * independent of the transport.
 */
export function peerSignatureMaterial(request: Omit<PeerRequest, "auth">): string {
  return canonicalJSON({
    schema: request.schema,
    request_id: request.request_id,
    idempotency_key: request.idempotency_key,
    op: request.op,
    peer: request.peer,
    project: request.project ?? "",
    liaison_id: request.client.liaison_id,
    payload_sha256: payloadHash(request.payload),
  });
}

export function signPeerRequest(
  request: Omit<PeerRequest, "auth">,
  key: Uint8Array,
  keyID = peerKeyID(key),
): PeerRequest["auth"] {
  return {
    key_id: keyID,
    signature: createHmac("sha256", key).update(peerSignatureMaterial(request), "utf8").digest("base64"),
  };
}

export function verifyPeerSignature(
  request: PeerRequest,
  key: Uint8Array,
  expectedKeyID = peerKeyID(key),
): boolean {
  const signature = Buffer.from(request.auth.signature, "base64");
  const expected = Buffer.from(signPeerRequest(request, key, expectedKeyID).signature, "base64");
  return request.auth.key_id === expectedKeyID && signature.length === expected.length && timingSafeEqual(signature, expected);
}

export function newRequestID(prefix = "req"): string {
  return `${prefix}_${randomBytes(16).toString("hex")}`;
}

export function newIdempotencyKey(): string {
  return randomBytes(16).toString("hex");
}

export function deterministicPeerIDs(
  liaisonID: string,
  peer: string,
  _project: string | undefined,
  stableKey: string,
): { requestID: string; idempotencyKey: string } {
  // The project is deliberately excluded: reusing a key for another project
  // is a changed payload, not a new idempotency namespace.
  const basis = canonicalJSON([liaisonID, peer, stableKey]);
  return {
    requestID: `req_${createHash("sha256").update(`peer-request:${basis}`).digest("hex").slice(0, 32)}`,
    idempotencyKey: createHash("sha256").update(`peer-idempotency:${basis}`).digest("hex").slice(0, 32),
  };
}

export function peerEventID(peer: string, line: string, occurrence: number): string {
  const lineHash = createHash("sha256").update(line, "utf8").digest("hex");
  return createHash("sha256").update(canonicalJSON([peer, lineHash, occurrence]), "utf8").digest("hex");
}

export function peerReplyHash(corr: string, line: string): string {
  return createHash("sha256").update(canonicalJSON([corr, createHash("sha256").update(line, "utf8").digest("hex")]), "utf8")
    .digest("hex");
}

export function validPeerID(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9][a-z0-9-]{0,62}[a-z0-9]$|^[a-z0-9]$/.test(value);
}

export function validProject(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value) && value.length <= 64;
}

export function validCorr(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{16}$/.test(value);
}

export function validRequestID(value: unknown): value is string {
  return typeof value === "string" && /^req_[A-Za-z0-9_-]{1,80}$/.test(value);
}

export function validPointer(pointer: unknown): pointer is string {
  if (typeof pointer !== "string" || pointer.length < 8 || pointer.length > 512) return false;
  if (!pointer.startsWith("data/") || !pointer.endsWith(".md")) return false;
  if (pointer.includes("..") || pointer.includes("/.") || pointer.includes("//")) return false;
  if (/^[\x00-\x1f\x7f]/.test(pointer) || /[\x00-\x1f\x7f]/.test(pointer)) return false;
  return true;
}

export function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}