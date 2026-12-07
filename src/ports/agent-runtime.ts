export interface ModelSelection {
  providerID: string;
  id: string;
}

export interface SessionIdentity {
  id: string;
  parentID?: string;
  projectID: string;
  directory: string;
  agent?: string;
  archived: boolean;
}

export interface SessionState extends SessionIdentity {
  busy: boolean;
  idleAt?: number;
  outcome?: "succeeded" | "failed" | "interrupted";
  turnID?: string;
  background: string[];
  pending: string[];
  cancelledNotice?: string;
  validation: string[];
  report?: string;
}

export interface RuntimeEvent {
  sessionID: string;
  id: string;
  sequence?: number;
}

export interface AgentRuntime {
  session(id: string): Promise<SessionIdentity | undefined>;
  inspect(id: string): Promise<SessionState | undefined>;
  workerFor(sessionID: string): Promise<string | undefined>;
  createWorker(input: {
    id: string;
    parentID: string;
    directory: string;
    title: string;
    model?: ModelSelection;
  }): Promise<SessionIdentity>;
  prompt(id: string, messageID: string, text: string, delivery: "steer" | "queue"): Promise<number>;
  summarize(id: string, prompt: string): Promise<string>;
  archive(id: string): Promise<void>;
}
