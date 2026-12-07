import type { ModelSelection } from "../ports/agent-runtime.ts";
import type { LandingPlan, LandingReceipt, WorkspaceState } from "../ports/workspace-provider.ts";

export type WorkerStatus = "creating" | "running" | "paused" | "complete" | "stale" |
  "landing" | "cleanup_pending" | "cleaned";

export interface WorkerRecord {
  schemaVersion: 1;
  revision: number;
  id: string;
  parentID: string;
  projectID: string;
  repoRoot: string;
  task: string;
  model?: ModelSelection;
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
  completion?: {
    turnID: string;
    idleAt: number;
    outcome: "succeeded" | "failed" | "interrupted";
    workspace: WorkspaceState;
    validation: string[];
    report?: string;
    notice?: string;
    wake: "pending" | "sent";
  };
  landing?: LandingPlan;
  receipt?: LandingReceipt;
  cleanup?: "archive_pending" | "remove_pending" | "removed";
  error?: string;
}
