import { createHash } from "node:crypto";
import type { ForgeReview } from "../ports/workspace-provider.ts";

// OC2 never submits a merge queue entry and never waives a required check.
// These records are the entire boundary: OC2 emits one, the separately owned
// main-firstmate T09 attended break-glass tool performs the operation, and OC2
// imports its evidence without gaining any delivery authority.
export const MERGE_QUEUE_BLOCKER = "Merge queue requires handling on GitHub.";
export const MERGE_HANDOFF_SCHEMA = 1;

export type MergeHandoffKind = "merge-queue" | "attended-waiver";
export type MergeMethod = "merge" | "squash" | "rebase";
export type MergeOutcome = "queued" | "merged" | "waived" | "refused" | "failed";

export interface MergeOperationIdentity {
  id?: string;
  queueEntryID?: string;
}

export interface MergeAuthority {
  /** The authority recorded on the OC2 task at intake. */
  task: string;
  /** The current captain words, required for an attended waiver. */
  captainInstruction?: string;
  /** The exact operation the captain words cover. */
  scope?: string;
}

export interface MergeHandoff {
  schemaVersion: typeof MERGE_HANDOFF_SCHEMA;
  id: string;
  kind: MergeHandoffKind;
  taskID: string;
  project: string;
  /** GitHub `owner/repo` that owns the pull request and base branch. */
  repository: string;
  pullRequest: { url: string; number: number };
  base: { branch: string; sha: string };
  head: { repository: string; branch: string; sha: string };
  mergeMethod: MergeMethod;
  authority: MergeAuthority;
  /** Required only for an attended-waiver handoff. */
  requiredCheck?: string;
  /** Known queue/operation identity, when the operator already has it. */
  operation?: MergeOperationIdentity;
  createdAt: number;
}

export interface MergeHandoffResult {
  outcome: MergeOutcome;
  at: number;
  mergeCommitSha?: string;
  /** T09's audit detail. It is evidence, never authority. */
  detail?: string;
}

export interface MergeHandoffEvidence {
  schemaVersion: typeof MERGE_HANDOFF_SCHEMA;
  handoffID: string;
  handoffHash: string;
  taskID: string;
  kind: MergeHandoffKind;
  repository: string;
  pullRequest: { url: string; number: number };
  base: { branch: string; sha: string };
  head: { repository: string; branch: string; sha: string };
  mergeMethod: MergeMethod;
  authority: MergeAuthority;
  requiredCheck?: string;
  operation?: MergeOperationIdentity;
  result: MergeHandoffResult;
}

export interface ImportedMergeEvidence {
  /** Deterministic id of the evidence document; multiple results may be appended. */
  id: string;
  evidence: MergeHandoffEvidence;
  importedAt: number;
}

export interface MergeHandoffRequest {
  kind: MergeHandoffKind;
  /** The exact head the caller reviewed. It must match the recorded publication. */
  head: string;
  /** The exact pull request the caller reviewed. It must match the recorded publication. */
  prURL: string;
  requiredCheck?: string;
  captainInstruction?: string;
  scope?: string;
  operation?: MergeOperationIdentity;
}

const taskIDPattern = /^ses_[a-f0-9]{32}$/;
const handoffIDPattern = /^mho_[a-f0-9]{32}$/;
const shaPattern = /^[a-f0-9]{40}$/;
const hashPattern = /^[a-f0-9]{64}$/;
const repositoryPattern = /^[\w.-]+\/[\w.-]+$/;
const goodCheckResults = new Set(["success", "neutral", "skipped"]);

function object(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be an object.`);
  }
  return value as Record<string, unknown>;
}

function string(value: unknown, label: string, max = 4_096) {
  if (typeof value !== "string" || !value.trim() || value.length > max) {
    throw new Error(`${label} must be a nonempty string of at most ${max} characters.`);
  }
  return value;
}

function sha(value: unknown, label: string) {
  if (typeof value !== "string" || !shaPattern.test(value)) throw new Error(`${label} must be a full 40-character commit SHA.`);
  return value;
}

function timestamp(value: unknown, label: string) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} must be a nonnegative Unix timestamp.`);
  }
  return value;
}

function normalize(value: unknown): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("Canonical records require finite numbers.");
    return value;
  }
  if (Array.isArray(value)) return value.map(normalize);
  if (typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) result[key] = normalize(entry);
    }
    return result;
  }
  throw new Error("Canonical records require JSON values.");
}

/** Stable JSON with recursively sorted object keys; arrays keep their order. */
export function canonicalMergeHandoff(handoff: MergeHandoff): string {
  return JSON.stringify(normalize(handoff));
}

export function canonicalMergeHandoffEvidence(evidence: MergeHandoffEvidence): string {
  return JSON.stringify(normalize(evidence));
}

function identityHash(handoff: Omit<MergeHandoff, "id" | "createdAt"> & { id?: string; createdAt?: number }) {
  const { id: _id, createdAt: _createdAt, ...identity } = handoff;
  return createHash("sha256").update(JSON.stringify(normalize(identity))).digest("hex");
}

export function mergeHandoffHash(handoff: MergeHandoff): string {
  return createHash("sha256").update(canonicalMergeHandoff(handoff)).digest("hex");
}

export function repositoryFromGitHubOrigin(origin: string): string {
  const match = /^(?:git@github\.com:|ssh:\/\/git@github\.com\/|https:\/\/github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(origin);
  if (!match?.[1]) throw new Error("The recorded project origin is not a GitHub repository.");
  return match[1].toLowerCase();
}

function parseRepository(value: unknown, label: string) {
  const repository = string(value, label, 200).toLowerCase();
  if (!repositoryPattern.test(repository)) throw new Error(`${label} must be a GitHub owner/repo identity.`);
  return repository;
}

function parsePullRequest(value: unknown, repository: string, label: string) {
  const pull = object(value, label);
  const url = string(pull.url, `${label} URL`, 2_048);
  const number = pull.number;
  if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 1) {
    throw new Error(`${label} number must be a positive integer.`);
  }
  const expected = `https://github.com/${repository}/pull/${number}`;
  if (url.toLowerCase() !== expected) throw new Error(`${label} URL does not match the recorded repository and pull request number.`);
  return { url: expected, number };
}

function parseBase(value: unknown, label: string) {
  const base = object(value, label);
  return { branch: string(base.branch, `${label} branch`, 256), sha: sha(base.sha, `${label} SHA`) };
}

function parseHead(value: unknown, label: string) {
  const head = object(value, label);
  return {
    repository: parseRepository(head.repository, `${label} repository`),
    branch: string(head.branch, `${label} branch`, 256),
    sha: sha(head.sha, `${label} SHA`),
  };
}

function parseOperation(value: unknown, label: string): MergeOperationIdentity | undefined {
  if (value === undefined) return undefined;
  const operation = object(value, label);
  const id = operation.id === undefined ? undefined : string(operation.id, `${label} id`, 512);
  const queueEntryID = operation.queueEntryID === undefined
    ? undefined : string(operation.queueEntryID, `${label} queue entry ID`, 512);
  if (!id && !queueEntryID) throw new Error(`${label} must name an operation id or queue entry ID.`);
  return { id, queueEntryID };
}

function parseAuthority(value: unknown, kind: MergeHandoffKind, label: string): MergeAuthority {
  const authority = object(value, label);
  const task = string(authority.task, `${label} task authority`, 24_000);
  const captainInstruction = authority.captainInstruction === undefined
    ? undefined : string(authority.captainInstruction, `${label} captain instruction`, 24_000);
  const scope = authority.scope === undefined
    ? undefined : string(authority.scope, `${label} scope`, 24_000);
  if ((captainInstruction === undefined) !== (scope === undefined)) {
    throw new Error(`${label} requires both the captain instruction and its scope.`);
  }
  if (kind === "merge-queue" && (captainInstruction !== undefined || scope !== undefined)) {
    throw new Error("A merge-queue handoff carries task authority only; captain words and scope belong to an attended waiver.");
  }
  if (kind === "attended-waiver" && (!captainInstruction || !scope)) {
    throw new Error("An attended-waiver handoff requires the current captain instruction and its exact scope.");
  }
  return { task, captainInstruction, scope };
}

function parseKind(value: unknown, label: string): MergeHandoffKind {
  if (value !== "merge-queue" && value !== "attended-waiver") {
    throw new Error(`${label} must be merge-queue or attended-waiver.`);
  }
  return value;
}

function parseMergeMethod(value: unknown, label: string): MergeMethod {
  if (value !== "merge" && value !== "squash" && value !== "rebase") {
    throw new Error(`${label} must be merge, squash, or rebase.`);
  }
  return value;
}

/** Validate a handoff read from storage, another process, or an untrusted caller. */
export function parseMergeHandoff(value: unknown): MergeHandoff {
  const input = object(value, "Merge handoff");
  if (input.schemaVersion !== MERGE_HANDOFF_SCHEMA) throw new Error("Unsupported merge handoff schema version.");
  const kind = parseKind(input.kind, "Merge handoff kind");
  const repository = parseRepository(input.repository, "Merge handoff repository");
  const requiredCheck = input.requiredCheck === undefined
    ? undefined : string(input.requiredCheck, "Merge handoff required check", 512);
  if (kind === "merge-queue" && requiredCheck !== undefined) {
    throw new Error("A merge-queue handoff cannot name a waived check.");
  }
  if (kind === "attended-waiver" && requiredCheck === undefined) {
    throw new Error("An attended-waiver handoff must name its required check.");
  }
  const handoff: MergeHandoff = {
    schemaVersion: MERGE_HANDOFF_SCHEMA,
    id: string(input.id, "Merge handoff id", 64),
    kind,
    taskID: string(input.taskID, "Merge handoff task ID", 64),
    project: string(input.project, "Merge handoff project", 64),
    repository,
    pullRequest: parsePullRequest(input.pullRequest, repository, "Merge handoff pull request"),
    base: parseBase(input.base, "Merge handoff base"),
    head: parseHead(input.head, "Merge handoff head"),
    mergeMethod: parseMergeMethod(input.mergeMethod, "Merge handoff merge method"),
    authority: parseAuthority(input.authority, kind, "Merge handoff authority"),
    requiredCheck,
    operation: parseOperation(input.operation, "Merge handoff operation"),
    createdAt: timestamp(input.createdAt, "Merge handoff createdAt"),
  };
  if (!handoffIDPattern.test(handoff.id)) throw new Error("Merge handoff id must be mho_ followed by 32 lowercase hex characters.");
  if (!taskIDPattern.test(handoff.taskID)) throw new Error("Merge handoff task ID is not a fleet task ID.");
  if (identityHash(handoff).slice(0, 32) !== handoff.id.slice(4)) {
    throw new Error("Merge handoff id does not match its contents.");
  }
  return handoff;
}

/** Create the deterministic handoff document OC2 emits for T09. */
export function createMergeHandoff(
  input: Omit<MergeHandoff, "schemaVersion" | "id">,
): MergeHandoff {
  const candidate: Omit<MergeHandoff, "id"> = { ...input, schemaVersion: MERGE_HANDOFF_SCHEMA };
  const id = `mho_${identityHash({ ...candidate, createdAt: undefined }).slice(0, 32)}`;
  return parseMergeHandoff({ ...candidate, id });
}

/** Create the evidence document T09 returns to OC2. */
export function createMergeHandoffEvidence(
  handoff: MergeHandoff,
  result: MergeHandoffResult,
  operation?: MergeOperationIdentity,
): MergeHandoffEvidence {
  return parseMergeHandoffEvidence({
    schemaVersion: MERGE_HANDOFF_SCHEMA,
    handoffID: handoff.id,
    handoffHash: mergeHandoffHash(handoff),
    taskID: handoff.taskID,
    kind: handoff.kind,
    repository: handoff.repository,
    pullRequest: handoff.pullRequest,
    base: handoff.base,
    head: handoff.head,
    mergeMethod: handoff.mergeMethod,
    authority: handoff.authority,
    requiredCheck: handoff.requiredCheck,
    operation: operation ?? handoff.operation,
    result,
  });
}

function parseResult(value: unknown, label: string): MergeHandoffResult {
  const result = object(value, label);
  const outcome = result.outcome;
  if (outcome !== "queued" && outcome !== "merged" && outcome !== "waived" &&
    outcome !== "refused" && outcome !== "failed") {
    throw new Error(`${label} outcome must be queued, merged, waived, refused, or failed.`);
  }
  const mergeCommitSha = result.mergeCommitSha === undefined
    ? undefined : sha(result.mergeCommitSha, `${label} merge commit SHA`);
  if (outcome === "merged" && !mergeCommitSha) {
    throw new Error("A merged result must name the merge commit SHA.");
  }
  return {
    outcome,
    at: timestamp(result.at, `${label} timestamp`),
    mergeCommitSha,
    detail: result.detail === undefined ? undefined : string(result.detail, `${label} detail`, 24_000),
  };
}

/** Validate the evidence T09 returns. Binding checks use assertEvidenceMatches. */
export function parseMergeHandoffEvidence(value: unknown): MergeHandoffEvidence {
  const input = object(value, "Merge handoff evidence");
  if (input.schemaVersion !== MERGE_HANDOFF_SCHEMA) throw new Error("Unsupported merge evidence schema version.");
  const kind = parseKind(input.kind, "Merge evidence kind");
  const repository = parseRepository(input.repository, "Merge evidence repository");
  const handoffHash = string(input.handoffHash, "Merge evidence handoff hash", 64);
  if (!hashPattern.test(handoffHash)) throw new Error("Merge evidence handoff hash must be 64 lowercase hex characters.");
  const requiredCheck = input.requiredCheck === undefined
    ? undefined : string(input.requiredCheck, "Merge evidence required check", 512);
  if (kind === "merge-queue" && requiredCheck !== undefined) {
    throw new Error("Merge-queue evidence cannot name a waived check.");
  }
  if (kind === "attended-waiver" && requiredCheck === undefined) {
    throw new Error("Attended-waiver evidence must name its required check.");
  }
  const handoffID = string(input.handoffID, "Merge evidence handoff ID", 64);
  if (!handoffIDPattern.test(handoffID)) throw new Error("Merge evidence handoff ID is malformed.");
  const taskID = string(input.taskID, "Merge evidence task ID", 64);
  if (!taskIDPattern.test(taskID)) throw new Error("Merge evidence task ID is not a fleet task ID.");
  return {
    schemaVersion: MERGE_HANDOFF_SCHEMA,
    handoffID,
    handoffHash,
    taskID,
    kind,
    repository,
    pullRequest: parsePullRequest(input.pullRequest, repository, "Merge evidence pull request"),
    base: parseBase(input.base, "Merge evidence base"),
    head: parseHead(input.head, "Merge evidence head"),
    mergeMethod: parseMergeMethod(input.mergeMethod, "Merge evidence merge method"),
    authority: parseAuthority(input.authority, kind, "Merge evidence authority"),
    requiredCheck,
    operation: parseOperation(input.operation, "Merge evidence operation"),
    result: parseResult(input.result, "Merge evidence result"),
  };
}

/**
 * Bind imported evidence to the exact emitted handoff. A T09 success for another
 * head, pull request, base, or authority is rejected and grants no authority.
 */
export function assertEvidenceMatches(handoff: MergeHandoff, evidence: MergeHandoffEvidence) {
  if (evidence.handoffID !== handoff.id) throw new Error("Evidence belongs to a different merge handoff.");
  if (evidence.handoffHash !== mergeHandoffHash(handoff)) {
    throw new Error("Evidence does not match the exact emitted handoff document.");
  }
  if (evidence.taskID !== handoff.taskID) throw new Error("Evidence belongs to a different OC2 task.");
  if (evidence.kind !== handoff.kind) throw new Error("Evidence uses a different handoff operation kind.");
  if (evidence.repository !== handoff.repository ||
    JSON.stringify(normalize(evidence.pullRequest)) !== JSON.stringify(normalize(handoff.pullRequest))) {
    throw new Error("Evidence pull request does not match the handoff.");
  }
  if (evidence.base.branch !== handoff.base.branch || evidence.base.sha !== handoff.base.sha) {
    throw new Error("Evidence base branch or base SHA does not match the handoff.");
  }
  if (evidence.head.repository !== handoff.head.repository || evidence.head.branch !== handoff.head.branch ||
    evidence.head.sha !== handoff.head.sha) {
    throw new Error("Evidence head repository, branch, or SHA does not match the handoff.");
  }
  if (evidence.mergeMethod !== handoff.mergeMethod) throw new Error("Evidence merge method does not match the handoff.");
  if (JSON.stringify(normalize(evidence.authority)) !== JSON.stringify(normalize(handoff.authority))) {
    throw new Error("Evidence authority does not match the handoff's current authority.");
  }
  if (evidence.requiredCheck !== handoff.requiredCheck) {
    throw new Error("Evidence required check does not match the handoff.");
  }
  if (handoff.operation) {
    for (const key of ["id", "queueEntryID"] as const) {
      const expected = handoff.operation[key];
      if (expected !== undefined && evidence.operation?.[key] !== expected) {
        throw new Error("Evidence operation identity does not match the handoff.");
      }
    }
  }
}

/** Classify the exact required check without treating a missing check as success. */
export function requiredCheckState(
  review: Pick<ForgeReview, "checks" | "requiredChecks">, name: string,
): "not-required" | "green" | "red" | "missing" {
  const required = review.requiredChecks?.filter((check) => check.name === name) ?? [];
  if (!required.length) return "not-required";
  const checks = review.checks.filter((check) => check.name === name);
  const satisfied = required.every((rule) => checks.some((check) => goodCheckResults.has(check.result) &&
    (rule.producer == null || rule.producer === -1 || rule.producer === check.producer)));
  if (satisfied) return "green";
  return checks.some((check) => !goodCheckResults.has(check.result)) ? "red" : "missing";
}