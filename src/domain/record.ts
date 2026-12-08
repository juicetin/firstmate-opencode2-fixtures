import type { ModelSelection } from "../ports/agent-runtime.ts";
import type { LandingPlan, LandingReceipt, WorkspaceState } from "../ports/workspace-provider.ts";
import type { Mode } from "./fleet-records.ts";

export type WorkerStatus = "creating" | "recreating" | "running" | "paused" | "complete" | "stale" |
  "publishing" | "review" | "closed" | "landing" | "cleanup_pending" | "cleaned";

export interface WorkerRecord {
  schemaVersion: 1;
  revision: number;
  id: string;
  parentID: string;
  projectID: string;
  repoRoot: string;
  task: string;
  evidence?: string;
  memory?: string;
  model?: ModelSelection;
  contract?: { project: string; kind: "ship" | "scout"; mode: Mode; issues?: readonly string[] };
  slug: string;
  branch: string;
  directory?: string;
  baseBranch: string;
  baseHead: string;
  status: WorkerStatus;
  createdAt: number;
  updatedAt: number;
  lastObservedHead?: string;
  background?: string[];
  lastEvent?: { id: string; sequence?: number };
  pendingPrompt?: { id: string; text: string; delivery: "steer" | "queue" };
  admittedAt?: number;
  recoveryAt?: number;
  lastSteer?: string;
  completion?: {
    turnID: string;
    idleAt: number;
    outcome: "succeeded" | "failed" | "interrupted";
    workspace: WorkspaceState;
    validation: string[];
    report?: string;
    notice?: string;
    wake: "pending" | "sent" | "suppressed";
  };
  landing?: LandingPlan;
  publication?: { plan: LandingPlan; receipt?: LandingReceipt };
  pipelineRunID?: string;
  receipt?: LandingReceipt;
  cleanup?: "archive_pending" | "remove_pending" | "removed";
  scoutRetiring?: boolean;
  retiring?: string;
  retired?: boolean;
  alerted?: string;
  error?: string;
}
