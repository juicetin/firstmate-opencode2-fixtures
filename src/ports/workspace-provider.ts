export interface WorkspaceIdentity {
  branch: string;
  directory: string;
}

export interface WorkspaceState extends WorkspaceIdentity {
  head: string;
  clean: boolean;
  changedFiles: string[];
  commitCount: number;
  commits: string[];
  descendsFromBase: boolean;
}

export interface LandingPlan {
  strategy: "ff" | "squash" | "pr";
  branch: string;
  baseBranch: string;
  baseHead: string;
  workerHead: string;
  resultHead: string;
  review?: { url: string; method: "merge" | "squash" | "rebase"; acknowledgedChanges?: boolean };
  previous?: LandingReceipt;
}

export interface LandingReceipt {
  head: string;
  prURL?: string;
}

export interface ForgeReview {
  url: string;
  head: string;
  /** Exact PR head and base identities read from the forge. */
  headRepository?: string;
  headBranch?: string;
  base?: { repository: string; branch: string; sha: string };
  mergedHead?: string;
  draft: boolean;
  open: boolean;
  mergeable: boolean;
  state: string;
  checks: { name: string; result: string; producer?: number }[];
  /** Exact checks required by classic protection or branch rules at the base branch. */
  requiredChecks?: readonly { name: string; producer?: number }[];
  blockers: string[];
  changesRequested?: boolean;
}

export type ValidationResult = "passed" | "failed" | "timed out" | "exceeded the output limit" | "changed the head or worktree";

export class ReviewMismatchError extends Error {}

export interface WorkspaceProvider {
  defaultBranch(): Promise<string | undefined>;
  baseHead(branch: string): Promise<string>;
  create(slug: string, branch: string, baseHead: string): Promise<WorkspaceIdentity>;
  find(slug: string, branch: string, baseHead: string): Promise<WorkspaceIdentity | undefined>;
  identify?(directory: string): Promise<WorkspaceIdentity | undefined>;
  inspect(directory: string, baseHead: string): Promise<WorkspaceState | undefined>;
  plan(input: Omit<LandingPlan, "resultHead">): Promise<LandingPlan>;
  land(plan: LandingPlan): Promise<LandingReceipt>;
  landed(plan: LandingPlan): Promise<LandingReceipt | undefined>;
  review?(plan: LandingPlan): Promise<ForgeReview>;
  validate?(directory: string, command: string): Promise<ValidationResult>;
  comments?(plan: LandingPlan): Promise<{ id: string; source: string; text: string }[]>;
  sync?(branch: string): Promise<void>;
  preserve?(slug: string, head: string): Promise<void>;
  remove(directory: string): Promise<void>;
}
