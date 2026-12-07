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
}

export interface LandingReceipt {
  head: string;
  prURL?: string;
}

export interface WorkspaceProvider {
  defaultBranch(): Promise<string | undefined>;
  baseHead(branch: string): Promise<string>;
  create(slug: string, branch: string, baseHead: string): Promise<WorkspaceIdentity>;
  find(slug: string, branch: string, baseHead: string): Promise<WorkspaceIdentity | undefined>;
  inspect(directory: string, baseHead: string): Promise<WorkspaceState | undefined>;
  plan(input: Omit<LandingPlan, "resultHead">): Promise<LandingPlan>;
  land(plan: LandingPlan): Promise<LandingReceipt>;
  landed(plan: LandingPlan): Promise<LandingReceipt | undefined>;
  remove(directory: string): Promise<void>;
}
