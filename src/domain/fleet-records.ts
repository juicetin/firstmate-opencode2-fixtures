import type { ModelSelection } from "../ports/agent-runtime.ts";

export type Mode = "local-only" | "direct-PR" | "no-mistakes";
export type Posture = "attended" | "quiet" | "away";

export interface ProjectPolicy {
  key: string;
  root: string;
  base: string;
  allowedBases?: readonly string[];
  branchPrefix?: string;
  capacity: number;
  mode: Mode | "no-mistakes-prod-only";
  forge: "none" | "github";
  origin?: string;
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

export interface Task extends TaskInput {
  id: string;
  base: string;
  mode: Mode;
  yolo: boolean;
  policy: string;
  createdAt: number;
  dispatchRequested?: boolean;
  hold?: string;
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
}
