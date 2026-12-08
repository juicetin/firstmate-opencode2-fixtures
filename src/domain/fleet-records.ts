import type { ModelSelection } from "../ports/agent-runtime.ts";

export type Mode = "local-only" | "direct-PR" | "no-mistakes";
export type Posture = "attended" | "quiet" | "away";

/** A named Git remote recorded by project policy. */
export interface ProjectRemote {
  name: string;
  url: string;
}

export interface ProjectPolicy {
  key: string;
  root: string;
  base: string;
  allowedBases?: readonly string[];
  branchPrefix?: string;
  capacity: number;
  mode: Mode | "no-mistakes-prod-only";
  forge: "none" | "github";
  /** Base repository for GitHub delivery, or the primary non-publishing remote for local-only projects. */
  origin?: string;
  /** Additional non-publishing remote context. Valid only for local-only projects. */
  remotes?: readonly ProjectRemote[];
  /** Fork push target for direct-PR delivery. The PR is still opened against origin. */
  pushRemote?: ProjectRemote;
  /** Repo-managed worktree root; workers use exactly <root>/<task-id>. */
  worktreeRoot?: string;
  yolo: boolean;
  validation?: string;
  model?: ModelSelection;
  mergeMethod?: "merge" | "squash" | "rebase";
}

export interface Project extends ProjectPolicy {
  projectID: string;
  lineage: string;
}

export interface TaskInput {
  slug: string;
  project: string;
  kind: "ship" | "scout";
  intent: string;
  authority: string;
  issues?: readonly string[];
  dependencies?: readonly string[];
  base?: string;
  surface?: "internal" | "product";
  mode?: Mode;
  yolo?: boolean;
  exception?: string;
  model?: ModelSelection;
  sensitive?: boolean;
}

export type CaptainResolutionMode = "answered" | "released" | "reconciled" | "forge-closed" | "forge-released";

export interface CaptainResolution {
  mode: CaptainResolutionMode;
  at: number;
  source: string;
  text?: string;
  evidence?: string;
  pr?: { url: string; event: "merged" | "closed"; observedAt: number; action: "close" | "release" };
}

export interface CaptainNote {
  at: number;
  source: string;
  text: string;
}

export interface CaptainReconcileRequest {
  at: number;
  source: string;
  note?: string;
  lifecycle: number;
  question: string;
}

export interface CaptainPrPolicy {
  url: string;
  on: "merged" | "closed" | "terminal";
  action: "close" | "release";
  declaredAt: number;
  fingerprint: string;
  occurrence: number;
}

export interface CaptainHold {
  reason: string;
  origin?: string;
  heldAt: number;
  until?: number;
  lifecycle: number;
  active: boolean;
  closedAt?: number;
  resolutions: readonly CaptainResolution[];
  notes: readonly CaptainNote[];
  reconcile?: CaptainReconcileRequest;
  prPolicy?: CaptainPrPolicy;
}

export interface CaptainAttestationEntry {
  id: string;
  lifecycle: number;
  resolutions: number;
  question: string;
}

export interface CaptainAttestation {
  at: number;
  empty: boolean;
  entries: readonly CaptainAttestationEntry[];
}

export interface CaptainStatusDecision {
  id: string;
  state: "open" | "closed";
  openedAt: number;
  closedAt?: number;
  closedBy?: "resolved" | "captain-held" | CaptainResolutionMode;
  generation: number;
}

export interface Task extends TaskInput {
  id: string;
  base: string;
  mode: Mode;
  yolo: boolean;
  policy: string;
  createdAt: number;
  dispatchRequested?: boolean;
  hold?: string;
  captain?: CaptainHold;
  captainAttestation?: CaptainAttestation;
  promotedFrom?: string;
  report?: { text: string; turnID: string };
  error?: string;
}

export interface PipelineRun {
  id: string;
  branch: string;
  head: string;
  status: string;
  pr?: string;
  findings?: unknown;
  steps: readonly { step: string; status: string }[];
  passed: boolean;
  submittedHead?: string;
  pushedHead?: string;
}

export function terminalRun(status: string) {
  return status === "completed" || status === "failed" || status === "cancelled";
}

export interface PipelineUpdate {
  run?: PipelineRun;
  outcome?: string;
  gate?: { step: string; findings: readonly { id: string; [key: string]: unknown }[] };
}

export type PipelineDrive =
  | { kind: "start"; after?: string }
  | { kind: "attach"; run: string }
  | { kind: "answer"; run: string; head: string; step: string; action: "approve" | "fix"; findings?: readonly string[]; instructions?: string };

export interface Records {
  get<T>(key: string): Promise<T | undefined>;
  set<T>(key: string, value: T): Promise<void>;
  remove(key: string): Promise<void>;
  list<T>(prefix: string, limit?: number, cursor?: string): Promise<T[]>;
  /**
   * Optional atomic revision check supplied by native plugin storage. Peer
   * records use it when available and a serializer-backed revision check for
   * in-memory fixtures and runtimes that do not expose one.
   */
  compareAndSet?<T extends { revision: number }>(
    key: string, expected: number | undefined, value: T,
  ): Promise<boolean>;
}
