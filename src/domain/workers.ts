import { createHash, randomUUID } from "node:crypto";
import type { AgentRuntime, ModelSelection, RuntimeEvent, SessionIdentity } from "../ports/agent-runtime.ts";
import type { StateStore } from "../ports/state-store.ts";
import type { LandingPlan, WorkspaceProvider, WorkspaceState } from "../ports/workspace-provider.ts";
import { completionNotice } from "../prompts/completion.ts";
import { workerInstructions } from "../prompts/worker.ts";
import type { WorkerRecord } from "./record.ts";
import type { Serial } from "./serial.ts";

type SpawnInput = { task: string; branchSlug: string; baseBranch?: string; model?: ModelSelection };
type LandingStrategy = LandingPlan["strategy"];
type Scope = { projectID: string; repoRoot: string };

function messageID(text: string): string {
  return `msg_${createHash("sha256").update(text).digest("hex").slice(0, 32)}`;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class Workers {
  private readonly scope: Scope;
  private readonly runtime: AgentRuntime;
  private readonly workspaces: WorkspaceProvider;
  private readonly store: StateStore;
  private readonly serial: Serial;

  constructor(scope: Scope, runtime: AgentRuntime, workspaces: WorkspaceProvider, store: StateStore, serial: Serial) {
    this.scope = scope;
    this.runtime = runtime;
    this.workspaces = workspaces;
    this.store = store;
    this.serial = serial;
  }

  async requireLiaison(parentID: string): Promise<void> {
    const parent = await this.runtime.session(parentID);
    if (!parent || parent.parentID || parent.archived || parent.agent !== "liaison" ||
      parent.projectID !== this.scope.projectID || parent.directory !== this.scope.repoRoot) {
      throw new Error("Open an unarchived liaison session in the canonical checkout.");
    }
  }

  async spawn(parentID: string, input: SpawnInput) {
    await this.requireLiaison(parentID);
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(input.branchSlug) || input.branchSlug.length > 48 || !input.task.trim()) {
      throw new Error("Supply a nonempty task and a branch slug of up to 48 lowercase letters, digits and hyphens.");
    }
    const baseBranch = input.baseBranch ?? await this.workspaces.defaultBranch();
    if (!baseBranch) throw new Error("Base branch could not be determined; specify base_branch.");
    const baseHead = await this.workspaces.baseHead(baseBranch);
    const suffix = randomUUID().replaceAll("-", "");
    const id = `ses_${suffix}`;
    const slug = `${input.branchSlug}-${suffix.slice(0, 12)}`;
    const now = Date.now();
    const worker: WorkerRecord = {
      schemaVersion: 1, revision: 0, id, parentID, ...this.scope,
      branch: `fm/${slug}`, slug, baseBranch, baseHead, task: input.task, model: input.model,
      status: "creating", createdAt: now, updatedAt: now,
    };
    return this.serial.run(id, async () => {
      if (!await this.store.compareAndSet(id, undefined, worker)) throw new Error("Worker ID already exists.");
      const started = await this.resume(worker, () => this.create(worker));
      return this.view(started);
    });
  }

  async status(parentID: string, id?: string) {
    await this.requireLiaison(parentID);
    if (id) return this.serial.run(id, async () => {
      const worker = await this.owned(parentID, id);
      return this.current(worker);
    });
    const records = (await this.store.list()).filter((worker) => this.inScope(worker) &&
      worker.parentID === parentID && worker.status !== "cleaned");
    return Promise.all(records.map(({ id }) => this.serial.run(id, async () =>
      this.current(await this.owned(parentID, id)))));
  }

  async steer(parentID: string, id: string, message: string) {
    await this.requireLiaison(parentID);
    if (!message.trim()) throw new Error("The steering message is empty.");
    return this.serial.run(id, async () => {
      let worker = await this.owned(parentID, id);
      if (!["running", "paused", "complete"].includes(worker.status)) {
        throw new Error(`Steering is unavailable while the worker is ${worker.status}.`);
      }
      const session = await this.runtime.session(id);
      if (!this.matches(worker, session) || session.archived) throw new Error("Worker identity or location changed.");
      const workspace = await this.workspace(worker);
      if (!workspace) throw new Error("The worker worktree or branch changed.");
      if (worker.pendingPrompt) worker = await this.deliver(worker);
      worker = await this.save(worker, {
        status: "running", completion: undefined, error: undefined,
        pendingPrompt: { id: messageID(randomUUID()), text: message, delivery: "steer" },
      });
      return this.view(await this.resume(worker, () => this.deliver(worker)));
    });
  }

  async land(parentID: string, id: string, strategy: LandingStrategy, confirm: boolean) {
    if (confirm !== true) throw new Error("Explicit landing confirmation is required.");
    await this.requireLiaison(parentID);
    return this.serial.run(`landing:${this.scope.repoRoot}`, () => this.serial.run(id, async () => {
      let worker = await this.owned(parentID, id);
      if (worker.landing && !worker.receipt) worker = await this.readLanding(worker);
      if (worker.landing && worker.landing.strategy !== strategy) throw new Error("The recorded landing uses a different strategy.");
      if (worker.status === "cleaned") return this.current(worker);
      if (worker.receipt) return this.view(await this.resume(worker, () => this.clean(worker)));

      const session = await this.runtime.inspect(worker.id);
      const workspace = await this.workspace(worker);
      if (!this.matches(worker, session) || session.archived || session.busy || session.pending.length || session.background.length ||
        session.outcome !== "succeeded" || session.turnID !== worker.completion?.turnID || worker.pendingPrompt ||
        !workspace?.clean || !workspace.descendsFromBase || !workspace.commitCount ||
        workspace.head !== worker.completion?.workspace.head || worker.status !== "complete") {
        throw new Error("Landing requires an idle verified worker with committed changes, a clean worktree, and the reviewed head.");
      }
      if (await this.workspaces.baseHead(worker.baseBranch) !== worker.baseHead) {
        throw new Error("Base branch moved since spawn; review and start from the updated base.");
      }
      const plan = await this.workspaces.plan({
        strategy, branch: worker.branch, baseBranch: worker.baseBranch, baseHead: worker.baseHead, workerHead: workspace.head,
      });
      worker = await this.save(worker, { status: "landing", landing: plan, error: undefined });
      let result = await this.resume(worker, async () => {
        const fresh = await this.runtime.inspect(worker.id);
        const snapshot = await this.workspace(worker);
        if (!this.matches(worker, fresh) || fresh.archived || fresh.busy || fresh.pending.length || fresh.background.length ||
          fresh.turnID !== worker.completion?.turnID || !snapshot?.clean || snapshot.head !== plan.workerHead) {
          throw new Error("Worker state changed while preparing the landing.");
        }
        const receipt = await this.workspaces.land(plan);
        const landed = await this.save(worker, { status: "cleanup_pending", receipt, cleanup: "archive_pending" });
        return this.resume(landed, () => this.clean(landed));
      });
      if (result.status === "landing") result = await this.resume(result, () => this.readLanding(result));
      return this.view(result);
    }));
  }

  async compaction(parentID: string, agent: string): Promise<string | undefined> {
    if (agent !== "liaison") return;
    const rows = (await this.store.list()).filter((worker) => this.inScope(worker) &&
      worker.parentID === parentID && worker.status !== "cleaned");
    if (!rows.length) return;
    return `Firstmate active worker table (coordination data only):\n${JSON.stringify(rows.map((worker) => ({
      sessionID: worker.id, branch: worker.branch, worktree: worker.directory, status: worker.status, prURL: worker.receipt?.prURL,
    })))}`;
  }

  async event(event: RuntimeEvent) {
    const direct = await this.store.get(event.sessionID);
    const id = direct?.id ?? await this.runtime.workerFor(event.sessionID);
    if (!id) return;
    await this.serial.run(id, async () => {
      let worker = await this.store.get(id);
      if (!worker || !this.inScope(worker) || ["creating", "cleaned", "landing", "cleanup_pending"].includes(worker.status)) return;
      if (id === event.sessionID && event.sequence !== undefined) {
        if (worker.lastEvent?.sequence !== undefined && worker.lastEvent.sequence >= event.sequence) return;
        worker = await this.save(worker, { lastEvent: { id: event.id, sequence: event.sequence } });
      }
      await this.refresh(worker);
    });
  }

  async recover() {
    await Promise.all((await this.store.list()).filter((worker) =>
      this.inScope(worker) && worker.status !== "cleaned"
    ).map(({ id }) => this.serial.run(id, async () => {
      const worker = await this.store.get(id);
      if (!worker) return;
      await this.resume(worker, async () => {
        if (worker.status === "creating") {
          await this.requireLiaison(worker.parentID);
          return this.create(worker, true);
        }
        if (worker.status === "landing") return this.readLanding(worker);
        if (worker.status === "cleanup_pending") return worker;
        return this.refresh(worker);
      });
    })));
  }

  private async create(worker: WorkerRecord, recovering = false): Promise<WorkerRecord> {
    if (!worker.directory) {
      const workspace = (recovering ? await this.workspaces.find(worker.slug, worker.branch, worker.baseHead) : undefined) ??
        await this.workspaces.create(worker.slug, worker.branch, worker.baseHead);
      worker = await this.save(worker, { directory: workspace.directory });
    }
    const directory = worker.directory!;
    const workspace = await this.workspace(worker);
    if (!workspace?.clean || workspace.head !== worker.baseHead) throw new Error("New worktree does not match the recorded base.");
    const child = await this.runtime.createWorker({
      id: worker.id, parentID: worker.parentID, directory, title: `Worker: ${worker.branch}`, model: worker.model,
    });
    if (!this.matches(worker, child) || child.archived) throw new Error("OpenCode did not link the child at its recorded worktree.");
    worker = await this.save(worker, {
      status: "running", error: undefined, lastObservedHead: workspace.head,
      pendingPrompt: { id: messageID(`spawn:${worker.id}`), text: workerInstructions(worker.task, directory, worker.branch), delivery: "queue" },
    });
    return this.resume(worker, () => this.deliver(worker));
  }

  private async deliver(worker: WorkerRecord): Promise<WorkerRecord> {
    const prompt = worker.pendingPrompt;
    if (!prompt) return worker;
    const session = await this.runtime.session(worker.id);
    if (!this.matches(worker, session) || session.archived) throw new Error("Cannot replay prompt for a changed worker identity.");
    const admittedAt = await this.runtime.prompt(worker.id, prompt.id, prompt.text, prompt.delivery);
    return this.save(worker, { pendingPrompt: undefined, admittedAt, status: "running", error: undefined });
  }

  private async current(worker: WorkerRecord) {
    if (worker.status === "cleaned") {
      const session = await this.runtime.session(worker.id);
      const tree = await this.workspaces.inspect(worker.directory!, worker.baseHead);
      if (!this.matches(worker, session) || !session.archived || tree) {
        return { ...this.view(worker), status: "stale", error: "Recorded cleanup no longer matches session or worktree state." };
      }
      return this.view(worker, worker.completion?.workspace);
    }
    if (worker.status === "creating") {
      worker = await this.resume(worker, () => this.create(worker, true));
    } else {
      if (worker.status === "landing") worker = await this.resume(worker, () => this.readLanding(worker));
      if (!["landing", "cleanup_pending"].includes(worker.status)) {
        worker = await this.resume(worker, () => this.refresh(worker));
      }
    }
    try {
      return this.view(worker, await this.workspace(worker));
    } catch (error) {
      return { ...this.view(worker), error: errorText(error) };
    }
  }

  private async refresh(worker: WorkerRecord): Promise<WorkerRecord> {
    if (worker.pendingPrompt) worker = await this.deliver(worker);
    const session = await this.runtime.inspect(worker.id);
    const workspace = await this.workspace(worker);
    if (!this.matches(worker, session) || session.archived || !workspace) {
      return this.save(worker, { status: "stale", error: "Worker session, location or branch no longer matches the registry." });
    }
    const lastObservedHead = workspace.head;
    if (session.cancelledNotice && !session.busy && !session.background.length) {
      return this.deliver(await this.save(worker, {
        status: "running", lastObservedHead, background: undefined,
        pendingPrompt: {
          id: messageID(`resume:${worker.id}:${session.cancelledNotice}`),
          text: "A background job was cancelled before it finished. Check its result, rerun it if the task still needs it, and finish the task.",
          delivery: "steer",
        },
      }));
    }
    if (session.busy || session.background.length || session.pending.length) {
      const running = session.background.slice().sort();
      const background = JSON.stringify(worker.background ?? []) === JSON.stringify(running) ? worker.background : running;
      return this.save(worker, { status: "running", lastObservedHead, background, error: undefined });
    }
    if (!session.outcome || !session.turnID || !session.idleAt ||
      worker.admittedAt === undefined || session.idleAt < worker.admittedAt) {
      return this.save(worker, {
        status: "paused", lastObservedHead, background: undefined, error: `No settled worker turn (${session.outcome ?? "no outcome"}).`,
      });
    }
    const status = session.outcome === "succeeded" ? "complete" : "paused";
    const error = status === "paused" ? `Worker execution ${session.outcome}.` : undefined;
    if (worker.completion?.turnID === session.turnID) {
      if (worker.completion.workspace.head !== workspace.head) {
        return this.save(worker, { status: "paused", lastObservedHead, error: "Worktree HEAD changed after completion; steer to reverify." });
      }
      return this.notify(await this.save(worker, { status, lastObservedHead, background: undefined, error }));
    }
    worker = await this.save(worker, {
      status, lastObservedHead, background: undefined, error,
      completion: {
        turnID: session.turnID, idleAt: session.idleAt, outcome: session.outcome,
        workspace, validation: session.validation, report: session.report, wake: "pending",
      },
    });
    return this.notify(worker);
  }

  private async notify(worker: WorkerRecord): Promise<WorkerRecord> {
    let completion = worker.completion;
    if (!completion || completion.wake === "sent") return worker;
    try {
      await this.requireLiaison(worker.parentID);
      const notice = completion.notice ??
        await completionNotice(worker, completion, (prompt) => this.runtime.summarize(worker.parentID, prompt));
      completion = { ...completion, notice };
      if (!worker.completion?.notice) worker = await this.save(worker, { completion });
      await this.runtime.prompt(worker.parentID, messageID(`${worker.id}:${completion.turnID}`), notice, "queue");
      return this.save(worker, { completion: { ...completion, wake: "sent" } });
    } catch (error) {
      return this.save(worker, { error: `Completion notice pending: ${errorText(error)}` });
    }
  }

  private async readLanding(worker: WorkerRecord): Promise<WorkerRecord> {
    if (!worker.landing) return worker;
    const receipt = await this.workspaces.landed(worker.landing);
    return receipt
      ? this.save(worker, { status: "cleanup_pending", receipt, cleanup: "archive_pending", error: undefined })
      : this.save(worker, {
        status: "complete", landing: undefined,
        error: worker.error ?? "Landing was not verified; review before retrying with explicit confirmation.",
      });
  }

  private async clean(worker: WorkerRecord): Promise<WorkerRecord> {
    const { directory, landing } = worker;
    if (!directory || !landing || !await this.workspaces.landed(landing)) throw new Error("Landing receipt could not be verified.");
    const session = await this.runtime.inspect(worker.id);
    if (!this.matches(worker, session) || session.busy || session.pending.length || session.background.length) {
      throw new Error("Cleanup requires the exact inactive worker session.");
    }
    if (worker.cleanup !== "remove_pending") {
      await this.assertRemovable(worker, landing);
      if (!session.archived) await this.runtime.archive(worker.id);
      worker = await this.save(worker, { cleanup: "remove_pending" });
    } else if (!session.archived) {
      throw new Error("Worker is no longer archived.");
    }
    if (await this.assertRemovable(worker, landing)) await this.workspaces.remove(directory);
    return this.save(worker, { status: "cleaned", cleanup: "removed", error: undefined });
  }

  private async assertRemovable(worker: WorkerRecord, landing: LandingPlan): Promise<boolean> {
    const workspace = await this.workspaces.inspect(worker.directory!, worker.baseHead);
    if (!workspace && worker.cleanup === "remove_pending") return false;
    if (!workspace || workspace.branch !== worker.branch || !workspace.clean || workspace.head !== landing.workerHead) {
      throw new Error("Cleanup refused: worktree is dirty, missing, or no longer at the landed head.");
    }
    return true;
  }

  private async workspace(worker: WorkerRecord) {
    if (!worker.directory) return;
    const workspace = await this.workspaces.inspect(worker.directory, worker.baseHead);
    return workspace?.branch === worker.branch ? workspace : undefined;
  }

  private matches<T extends SessionIdentity>(worker: WorkerRecord, session?: T): session is T {
    return !!session && session.id === worker.id && session.parentID === worker.parentID &&
      session.directory === worker.directory && session.projectID === worker.projectID;
  }

  private inScope(worker: WorkerRecord): boolean {
    return worker.projectID === this.scope.projectID && worker.repoRoot === this.scope.repoRoot;
  }

  private async owned(parentID: string, id: string): Promise<WorkerRecord> {
    const worker = await this.store.get(id);
    if (!worker || !this.inScope(worker) || worker.parentID !== parentID) throw new Error("Worker not found in this liaison session.");
    return worker;
  }

  private async resume(worker: WorkerRecord, action: () => Promise<WorkerRecord>): Promise<WorkerRecord> {
    try {
      return await action();
    } catch (error) {
      const latest = await this.store.get(worker.id) ?? worker;
      return this.save(latest, { error: errorText(error) });
    }
  }

  private async save(worker: WorkerRecord, change: Partial<WorkerRecord>): Promise<WorkerRecord> {
    if (Object.entries(change).every(([key, value]) => worker[key as keyof WorkerRecord] === value)) return worker;
    const next = { ...worker, ...change, revision: worker.revision + 1, updatedAt: Date.now() };
    if (!await this.store.compareAndSet(worker.id, worker.revision, next)) throw new Error("Worker changed during reconciliation; retry.");
    return next;
  }

  private view(worker: WorkerRecord, workspace?: WorkspaceState) {
    return {
      sessionID: worker.id, branch: worker.branch, worktree: worker.directory, baseBranch: worker.baseBranch,
      baseHead: worker.baseHead, status: worker.status, head: workspace?.head ?? worker.lastObservedHead,
      background: worker.background,
      clean: workspace?.clean, changedFiles: workspace?.changedFiles, commitCount: workspace?.commitCount,
      commits: workspace?.commits, validation: worker.completion?.validation, wake: worker.completion?.wake,
      landedHead: worker.receipt?.head, prURL: worker.receipt?.prURL, cleanup: worker.cleanup, error: worker.error,
    };
  }
}
