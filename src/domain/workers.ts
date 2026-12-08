import { createHash, randomUUID } from "node:crypto";
import type { AgentRuntime, ModelSelection, RuntimeEvent, SessionIdentity } from "../ports/agent-runtime.ts";
import type { StateStore } from "../ports/state-store.ts";
import type { AttentionKind, AttentionSink } from "./attention.ts";
import { ReviewMismatchError } from "../ports/workspace-provider.ts";
import type { LandingPlan, ValidationResult, WorkspaceProvider, WorkspaceState } from "../ports/workspace-provider.ts";
import { completionNotice } from "../prompts/completion.ts";
import { workerInstructions } from "../prompts/worker.ts";
import type { WorkerRecord } from "./record.ts";
import type { Serial } from "./serial.ts";

export type SpawnInput = {
  task: string;
  branchSlug: string;
  baseBranch?: string;
  model?: ModelSelection;
  id?: string;
  branchPrefix?: string;
  contract?: WorkerRecord["contract"];
  evidence?: string;
  memory?: string;
};
type LandingStrategy = LandingPlan["strategy"];
type Scope = { projectID: string; repoRoot: string };
type FleetWorkerPolicy = {
  requireLiaison(parentID: string): Promise<void>;
  canWake(worker: WorkerRecord): Promise<boolean>;
};

const unsettledGraceMs = 2 * 60 * 1_000;
const stuckAfterMs = 30 * 60 * 1_000;
const unfailedChecks = new Set(["success", "neutral", "skipped", "queued", "in_progress", "pending", "waiting", "requested"]);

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
  private readonly fleet?: FleetWorkerPolicy;
  private readonly attention?: AttentionSink;

  constructor(scope: Scope, runtime: AgentRuntime, workspaces: WorkspaceProvider, store: StateStore, serial: Serial, fleet?: FleetWorkerPolicy, attention?: AttentionSink) {
    this.scope = scope;
    this.runtime = runtime;
    this.workspaces = workspaces;
    this.store = store;
    this.serial = serial;
    this.fleet = fleet;
    this.attention = attention;
  }

  async requireLiaison(parentID: string): Promise<void> {
    if (this.fleet) return this.fleet.requireLiaison(parentID);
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
    const id = input.id ?? `ses_${randomUUID().replaceAll("-", "")}`;
    return this.serial.run(id, async () => {
      if (await this.store.get(id)) {
        const existing = await this.owned(parentID, id);
        const resumed = existing.status === "creating" ? await this.resume(existing, () => this.create(existing, true)) : existing;
        return this.view(resumed);
      }
      const baseBranch = input.baseBranch ?? await this.workspaces.defaultBranch();
      if (!baseBranch) throw new Error("Base branch could not be determined; specify base_branch.");
      const baseHead = await this.workspaces.baseHead(baseBranch);
      const slug = `${input.branchSlug}-${id.slice(-12)}`;
      const now = Date.now();
      const worker: WorkerRecord = {
        schemaVersion: 1, revision: 0, id, parentID, ...this.scope,
        branch: `${input.branchPrefix ?? "fm/"}${slug}`, slug, baseBranch, baseHead, task: input.task, evidence: input.evidence,
        memory: input.memory, model: input.model, contract: input.contract, status: "creating", createdAt: now, updatedAt: now,
      };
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

  async steer(parentID: string, id: string, message: string, correlation?: string) {
    await this.requireLiaison(parentID);
    if (!message.trim()) throw new Error("The steering message is empty.");
    return this.serial.run(id, async () => {
      let worker = await this.owned(parentID, id);
      if (!["running", "paused", "complete", "review"].includes(worker.status)) {
        throw new Error(`Steering is unavailable while the worker is ${worker.status}.`);
      }
      const [session, workspace] = await Promise.all([
        this.runtime.session(id),
        worker.directory && this.workspaces.identify
          ? this.workspaces.identify(worker.directory) : this.workspace(worker),
      ]);
      if (!this.matches(worker, session) || session.archived) throw new Error("Worker identity or location changed.");
      if (workspace?.branch !== worker.branch) throw new Error("The worker worktree or branch changed.");
      if (worker.pendingPrompt) worker = await this.deliver(worker);
      const promptID = messageID(correlation === undefined ? randomUUID() : `steer:${id}:${correlation}`);
      if (worker.lastSteer === promptID) return this.view(worker);
      worker = await this.save(worker, {
        status: "running", completion: undefined, error: undefined,
        pendingPrompt: { id: promptID, text: message, delivery: "steer" },
      });
      return this.view(await this.resume(worker, () => this.deliver(worker)));
    });
  }

  async retained(parentID: string, id: string, correlation: string) {
    const worker = await this.owned(parentID, id);
    const promptID = messageID(`steer:${id}:${correlation}`);
    return worker.pendingPrompt?.id === promptID || worker.lastSteer === promptID;
  }

  async interrupt(parentID: string, id: string) {
    await this.requireLiaison(parentID);
    return this.serial.run(id, async () => {
      const worker = await this.owned(parentID, id);
      if (worker.status !== "running" || !this.runtime.interrupt) throw new Error("No running worker can be interrupted.");
      const session = await this.runtime.session(id);
      if (!this.matches(worker, session) || session.archived) throw new Error("Worker identity or location changed.");
      return { sessionID: id, interrupted: await this.runtime.interrupt(id) };
    });
  }

  async recoverMissing(parentID: string, id: string, directory: string) {
    await this.requireLiaison(parentID);
    return this.serial.run(id, async () => {
      let worker = await this.owned(parentID, id);
      if (worker.status === "running" && worker.directory === directory && worker.recoveryAt) {
        return this.view(await this.resume(worker, () => this.deliver(worker)));
      }
      if (worker.status === "recreating" && worker.directory === directory) {
        return this.view(await this.resume(worker, () => this.recreate(worker)));
      }
      if (worker.contract?.kind !== "ship" || worker.status !== "stale" || worker.directory !== directory ||
        worker.publication || worker.landing || await this.runtime.session(id)) {
        throw new Error("Only a missing unshipped session can be recovered in its existing worktree.");
      }
      const tree = await this.workspace(worker);
      if (!tree?.descendsFromBase) throw new Error("The recorded checkout or branch no longer matches this worker.");
      worker = await this.save(worker, {
        recoveryAt: Date.now(), status: "recreating", completion: undefined, error: undefined, lastEvent: undefined,
      });
      return this.view(await this.resume(worker, () => this.recreate(worker)));
    });
  }

  async land(
    parentID: string, id: string, strategy: LandingStrategy, confirm: boolean, approvedHead?: string,
    review?: LandingPlan["review"],
  ) {
    if (confirm !== true) throw new Error("Explicit landing confirmation is required.");
    await this.requireLiaison(parentID);
    return this.serial.run(`landing:${this.scope.repoRoot}`, () => this.serial.run(id, async () => {
      let worker = await this.owned(parentID, id);
      if (worker.contract && (worker.contract.kind !== "ship" || (
        worker.contract.mode === "local-only" ? strategy !== "ff" || !!review
          : strategy !== "pr" || !review || worker.publication?.receipt?.prURL !== review.url
      ))) {
        throw new Error("The recorded fleet delivery contract does not allow this landing.");
      }
      if (worker.contract && (!approvedHead || approvedHead !== worker.completion?.workspace.head)) {
        throw new Error("Approval must name this worker's current reviewed head.");
      }
      if (worker.landing && !worker.receipt) worker = await this.readLanding(worker);
      if (worker.landing && worker.landing.strategy !== strategy) throw new Error("The recorded landing uses a different strategy.");
      if (worker.status === "cleaned") return this.current(worker);
      if (worker.receipt) return this.view(await this.resume(worker, () => this.clean(worker)));

      const workspace = await this.ready(worker, review ? "review" : "complete");
      if (!review && await this.workspaces.baseHead(worker.baseBranch) !== worker.baseHead) {
        throw new Error("Base branch moved since spawn; review and start from the updated base.");
      }
      const plan = await this.workspaces.plan({
        strategy, branch: worker.branch, baseBranch: worker.baseBranch, baseHead: worker.baseHead, workerHead: workspace.head, review,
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
      if (review && result.status === "cleaned") {
        const landed = result;
        result = await this.resume(landed, async () => {
          await this.workspaces.sync?.(landed.baseBranch);
          return landed;
        });
      }
      return this.view(result);
    }));
  }

  async publish(parentID: string, id: string, head: string, pipeline?: { prURL: string; runID: string }) {
    await this.requireLiaison(parentID);
    return this.serial.run(id, async () => {
      let worker = await this.owned(parentID, id);
      if (worker.contract?.kind !== "ship" ||
        (pipeline ? worker.contract.mode !== "no-mistakes" : worker.contract.mode !== "direct-PR")) {
        throw new Error("The recorded delivery mode does not authorize this publication path.");
      }
      if (worker.status === "publishing") worker = await this.readPublication(worker);
      if (worker.status === "review" && worker.publication?.receipt?.head === head &&
        (!pipeline || pipeline.prURL === worker.publication.receipt.prURL)) return this.view(worker);
      const workspace = await this.ready(worker, pipeline ? ["complete", "paused"] : "complete", pipeline ? head : undefined);
      if (workspace.head !== head) throw new Error("Publication approval is for a different head.");
      const plan = await this.workspaces.plan({
        strategy: "pr", branch: worker.branch, baseBranch: worker.baseBranch, baseHead: worker.baseHead, workerHead: head,
        previous: pipeline ? undefined : worker.publication?.receipt,
      });
      if (pipeline) {
        const receipt = await this.workspaces.landed(plan);
        if (receipt?.prURL !== pipeline.prURL || receipt.head !== head) {
          throw new Error("The pipeline pull request does not match the recorded project, branch, base and head.");
        }
        return this.view(await this.save(worker, {
          status: "review", publication: { plan, receipt }, pipelineRunID: pipeline.runID, lastObservedHead: head, error: undefined,
          completion: { ...worker.completion!, workspace, validation: [] },
        }));
      }
      worker = await this.save(worker, { status: "publishing", publication: { plan }, error: undefined });
      return this.view(await this.resume(worker, async () => {
        const receipt = await this.workspaces.land(plan);
        return this.save(worker, { status: "review", publication: { plan, receipt } });
      }));
    });
  }

  async review(parentID: string, id: string, method: NonNullable<LandingPlan["review"]>["method"]) {
    await this.requireLiaison(parentID);
    return this.serial.run(id, async () => (await this.observeReview(await this.owned(parentID, id), method)).review);
  }

  async verify(parentID: string, id: string, head: string, command: string): Promise<ValidationResult> {
    await this.requireLiaison(parentID);
    return this.serial.run(id, async () => {
      const worker = await this.owned(parentID, id);
      if ((await this.ready(worker, "complete")).head !== head) return "changed the head or worktree";
      const result = await this.workspaces.validate?.(worker.directory!, command) ?? "failed";
      if (result !== "passed") return result;
      const after = await this.workspace(worker);
      return after?.clean && after.head === head ? result : "changed the head or worktree";
    });
  }

  async superviseReview(parentID: string, id: string) {
    await this.requireLiaison(parentID);
    await this.serial.run(id, async () => {
      const worker = await this.owned(parentID, id);
      if (worker.status !== "review" && worker.status !== "closed") return;
      await this.resume(worker, async () => (await this.observeReview(worker, "squash")).worker);
    });
  }

  async comments(parentID: string, id: string) {
    await this.requireLiaison(parentID);
    const publication = (await this.owned(parentID, id)).publication;
    if (!publication?.receipt?.prURL || !this.workspaces.comments) throw new Error("No matching forge review is recorded.");
    return this.workspaces.comments({ ...publication.plan, workerHead: publication.receipt.head,
      review: { url: publication.receipt.prURL, method: "squash" } });
  }

  async syncBase(branch: string) {
    await this.serial.run(`landing:${this.scope.repoRoot}`, async () => this.workspaces.sync?.(branch));
  }

  async releasePipeline(parentID: string, id: string) {
    await this.requireLiaison(parentID);
    await this.serial.run(id, async () => this.save(await this.owned(parentID, id), { pipelineRunID: undefined }));
  }

  async retirement(parentID: string, id: string) {
    await this.requireLiaison(parentID);
    return this.serial.run(id, async () => {
      const worker = await this.owned(parentID, id);
      const { head } = await this.retirable(worker);
      return { head, prURL: worker.publication?.receipt?.prURL };
    });
  }

  async retire(parentID: string, id: string, head?: string) {
    await this.requireLiaison(parentID);
    return this.serial.run(id, async () => {
      let worker = await this.owned(parentID, id);
      if (worker.status === "cleaned") return this.view(worker);
      if (worker.retiring === undefined) {
        const observed = await this.retirable(worker);
        if (observed.head !== head) throw new Error("The workspace head changed after the retirement request.");
        worker = await this.save(worker, {
          directory: observed.directory, status: "cleanup_pending", cleanup: "archive_pending", retiring: head ?? "",
          pendingPrompt: undefined, error: undefined,
        });
      }
      return this.view(await this.resume(worker, () => this.cleanRetired(worker)));
    });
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

  async retireScout(parentID: string, id: string, turnID: string) {
    await this.requireLiaison(parentID);
    return this.serial.run(id, async () => {
      let worker = await this.owned(parentID, id);
      if (worker.status === "cleaned") return this.view(worker);
      if (worker.contract?.kind !== "scout" || worker.completion?.turnID !== turnID ||
        !worker.completion.report || !worker.directory || worker.pendingPrompt ||
        !["complete", "cleanup_pending"].includes(worker.status)) {
        throw new Error("Scout retirement requires the exact retained report and a settled read-only worker.");
      }
      if (!worker.scoutRetiring) worker = await this.save(worker, {
        scoutRetiring: true, status: "cleanup_pending", cleanup: "archive_pending",
      });
      return this.view(await this.resume(worker, () => this.cleanScout(worker)));
    });
  }

  async event(event: RuntimeEvent, knownID?: string) {
    const direct = await this.store.get(event.sessionID);
    const id = knownID ?? direct?.id ?? await this.runtime.workerFor(event.sessionID);
    if (!id) return;
    await this.serial.run(id, async () => {
      let worker = await this.store.get(id);
      if (!worker || !this.inScope(worker) ||
        ["creating", "recreating", "cleaned", "publishing", "review", "closed", "landing", "cleanup_pending"].includes(worker.status)) return;
      if (id === event.sessionID && event.sequence !== undefined) {
        if (worker.lastEvent?.sequence !== undefined && worker.lastEvent.sequence >= event.sequence) return;
        worker = await this.save(worker, { lastEvent: { id: event.id, sequence: event.sequence } });
      }
      await this.refresh(worker);
    });
  }

  async recover(records?: WorkerRecord[]) {
    await Promise.all((records ?? await this.store.list()).filter((worker) =>
      this.inScope(worker) && worker.status !== "cleaned"
    ).map(({ id }) => this.serial.run(id, async () => {
      const worker = await this.store.get(id);
      if (!worker) return;
      await this.resume(worker, async () => {
        if (worker.status === "creating") {
          await this.requireLiaison(worker.parentID);
          return this.create(worker, true);
        }
        if (worker.status === "recreating") {
          await this.requireLiaison(worker.parentID);
          return this.recreate(worker);
        }
        if (worker.status === "landing") return this.readLanding(worker);
        if (worker.status === "publishing") return this.readPublication(worker);
        if (worker.status === "review" || worker.status === "closed") {
          if (!this.fleet || !this.workspaces.review) return worker;
          return (await this.observeReview(worker, "squash")).worker;
        }
        if (worker.status === "cleanup_pending") {
          if (worker.retiring !== undefined) return this.cleanRetired(worker);
          if (worker.scoutRetiring) return this.cleanScout(worker);
          if (worker.contract && worker.receipt) return this.clean(worker);
          return worker;
        }
        return this.refresh(worker);
      });
    })));
  }

  private async create(worker: WorkerRecord, recovering = false): Promise<WorkerRecord> {
    if (!worker.directory) {
      const workspace = (recovering ? await this.workspaces.find(worker.slug, worker.branch, worker.baseHead, worker.id) : undefined) ??
        await this.workspaces.create(worker.slug, worker.branch, worker.baseHead, worker.id);
      worker = await this.save(worker, { directory: workspace.directory });
    }
    const directory = worker.directory!;
    const workspace = await this.workspace(worker);
    if (!workspace?.clean || workspace.head !== worker.baseHead) throw new Error("New worktree does not match the recorded base.");
    const child = await this.runtime.createWorker({
      id: worker.id, parentID: worker.parentID, projectID: worker.projectID, directory,
      title: `Worker: ${worker.branch}`, model: worker.model, scout: worker.contract?.kind === "scout",
    });
    if (!this.matches(worker, child) || child.archived) throw new Error("OpenCode did not link the child at its recorded worktree.");
    worker = await this.save(worker, {
      status: "running", error: undefined, lastObservedHead: workspace.head,
      pendingPrompt: {
        id: messageID(`spawn:${worker.id}`),
        text: workerInstructions(worker.task, directory, worker.branch, worker.contract, worker.evidence, worker.memory),
        delivery: "queue",
      },
    });
    return this.resume(worker, () => this.deliver(worker));
  }

  private async deliver(worker: WorkerRecord): Promise<WorkerRecord> {
    const prompt = worker.pendingPrompt;
    if (!prompt) return worker;
    const session = await this.runtime.session(worker.id);
    if (!this.matches(worker, session) || session.archived) throw new Error("Cannot replay prompt for a changed worker identity.");
    if (worker.contract && this.workspaces.identify &&
      (await this.workspaces.identify(worker.directory!))?.branch !== worker.branch) {
      throw new Error("Cannot replay prompt for a changed worker checkout.");
    }
    const admittedAt = await this.runtime.prompt(worker.id, prompt.id, prompt.text, prompt.delivery);
    return this.save(worker, {
      pendingPrompt: undefined, admittedAt, status: "running", error: undefined,
      lastSteer: prompt.delivery === "steer" ? prompt.id : worker.lastSteer,
    });
  }

  private async recreate(worker: WorkerRecord) {
    const directory = worker.directory!;
    if (!(await this.workspace(worker))?.descendsFromBase) throw new Error("The recovery checkout or branch changed.");
    const child = await this.runtime.createWorker({
      id: worker.id, parentID: worker.parentID, projectID: worker.projectID, directory,
      title: `Recovered worker: ${worker.branch}`, model: worker.model,
    });
    if (!this.matches(worker, child) || child.archived) throw new Error("Recovered session did not retain the recorded identity.");
    const text = `The former session is missing. Inspect existing work in the recorded worktree and preserve it.\n${
      workerInstructions(worker.task, directory, worker.branch, worker.contract, worker.evidence, worker.memory)}`;
    const undelivered = worker.pendingPrompt?.delivery === "steer" ? worker.pendingPrompt : undefined;
    worker = await this.save(worker, {
      status: "running", error: undefined,
      pendingPrompt: undelivered
        ? { ...undelivered, text: `${text}\nThis message had not reached the former session:\n${undelivered.text}` }
        : { id: messageID(`recover:${worker.id}:${worker.recoveryAt}`), delivery: "queue", text },
    });
    return this.resume(worker, () => this.deliver(worker));
  }

  private async current(worker: WorkerRecord) {
    if (worker.status === "cleaned") {
      const session = await this.runtime.session(worker.id);
      const tree = worker.directory ? await this.workspaces.inspect(worker.directory, worker.baseHead) : undefined;
      if (tree || (session ? !this.matches(worker, session) || !session.archived : !worker.retired)) {
        return { ...this.view(worker), status: "stale", error: "Recorded cleanup no longer matches session or worktree state." };
      }
      return this.view(worker, worker.completion?.workspace);
    }
    if (worker.status === "creating") {
      worker = await this.resume(worker, () => this.create(worker, true));
    } else if (worker.status === "recreating") {
      worker = await this.resume(worker, () => this.recreate(worker));
    } else {
      if (worker.status === "landing") worker = await this.resume(worker, () => this.readLanding(worker));
      if (worker.status === "publishing") worker = await this.resume(worker, () => this.readPublication(worker));
      if (!["publishing", "review", "closed", "landing", "cleanup_pending"].includes(worker.status)) {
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
    if (worker.pendingPrompt) {
      const identity = await this.runtime.session(worker.id);
      if (!this.matches(worker, identity) || identity.archived) return this.stale(worker);
      worker = await this.deliver(worker);
    }
    const session = await this.runtime.inspect(worker.id);
    const workspace = await this.workspace(worker);
    if (!this.matches(worker, session) || session.archived || !workspace) {
      return this.stale(worker);
    }
    if (worker.status === "stale") await this.resolveAttention(worker, ["worker-stale"]);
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
      const active = await this.save(worker, { status: "running", lastObservedHead, background, error: undefined });
      await this.resolveAttention(active, ["worker-unsettled"]);
      if (Date.now() - (active.admittedAt ?? active.createdAt) < stuckAfterMs) return active;
      return this.alert(active, `stuck:${active.admittedAt}`,
        "The worker has not settled its turn for 30 minutes and may be stuck. Inspect it before deciding to steer or interrupt.",
        "worker-stuck");
    }
    if (!session.outcome || !session.turnID || !session.idleAt ||
      worker.admittedAt === undefined || session.idleAt < worker.admittedAt) {
      const paused = await this.save(worker, {
        status: "paused", lastObservedHead, background: undefined, error: `No settled worker turn (${session.outcome ?? "no outcome"}).`,
      });
      if (Date.now() - (paused.admittedAt ?? paused.createdAt) < unsettledGraceMs) return paused;
      return this.alert(paused, `unsettled:${paused.admittedAt}`,
        "The worker is idle without a settled turn. Inspect it before deciding to steer.",
        "worker-unsettled");
    }
    const status = session.outcome === "succeeded" ? "complete" : "paused";
    const error = status === "paused" ? `Worker execution ${session.outcome}.` : undefined;
    if (worker.completion?.turnID === session.turnID) {
      if (worker.completion.workspace.head !== workspace.head) {
        return this.save(worker, { status: "paused", lastObservedHead, error: "Worktree HEAD changed after completion; steer to reverify." });
      }
      return this.settle(await this.save(worker, { status, lastObservedHead, background: undefined, error }));
    }
    const report = worker.contract?.kind !== "scout" && session.report && session.report.length > 4_000
      ? `[Earlier report text omitted.]\n${session.report.slice(-4_000)}` : session.report;
    worker = await this.save(worker, {
      status, lastObservedHead, background: undefined, error,
      completion: {
        turnID: session.turnID, idleAt: session.idleAt, outcome: session.outcome,
        workspace, validation: session.validation, report, wake: "pending",
      },
    });
    return this.settle(worker);
  }

  private async settle(worker: WorkerRecord): Promise<WorkerRecord> {
    const outcome = worker.completion?.outcome;
    if (outcome === "failed" || outcome === "interrupted") {
      await this.resolveAttention(worker, ["worker-stuck", "worker-unsettled", "worker-stale"]);
      worker = await this.alert(worker, `failed:${worker.completion!.turnID}`,
        `Worker execution ${outcome}. Inspect the retained result before deciding to steer or recover.`,
        "worker-failed", false);
    } else if (outcome === "succeeded") {
      await this.resolveAttention(worker, ["worker-stuck", "worker-unsettled", "worker-stale", "worker-failed"]);
    }
    worker = await this.notify(worker);
    // Review workers are no longer refreshed, so a pending wake must be sent first.
    const published = worker.status === "complete" && worker.completion?.wake !== "pending" &&
      worker.publication?.receipt?.head === worker.completion?.workspace.head;
    return published ? this.save(worker, { status: "review" }) : worker;
  }

  private async notify(worker: WorkerRecord): Promise<WorkerRecord> {
    let completion = worker.completion;
    if (!completion || completion.wake !== "pending") return worker;
    try {
      await this.requireLiaison(worker.parentID);
      if (this.fleet && !await this.fleet.canWake(worker)) {
        return this.save(worker, { completion: { ...completion, wake: "suppressed" } });
      }
      const notice = completion.notice ??
        await completionNotice(worker, completion, this.fleet ? undefined : (prompt) => this.runtime.summarize(worker.parentID, prompt));
      completion = { ...completion, notice };
      if (!worker.completion?.notice) worker = await this.save(worker, { completion });
      await this.runtime.prompt(worker.parentID, messageID(`${worker.id}:${completion.turnID}`), notice, "queue");
      return this.save(worker, { completion: { ...completion, wake: "sent" } });
    } catch (error) {
      return this.save(worker, { error: `Completion notice pending: ${errorText(error)}` });
    }
  }

  private async stale(worker: WorkerRecord) {
    const stale = await this.save(worker, { status: "stale", error: "Worker session, location or branch no longer matches the registry." });
    return this.alert(stale, `stale:${stale.recoveryAt ?? 0}`,
      "The worker session is missing or its location or branch changed. Recovery and retirement need explicit authority.",
      "worker-stale");
  }

  private async alert(
    worker: WorkerRecord, key: string, text: string, kind: AttentionKind, notifyParent = true,
  ): Promise<WorkerRecord> {
    if (worker.alerted === key || (!this.fleet && !this.attention)) return worker;
    let failure: unknown;
    if (notifyParent && this.fleet) {
      try {
        await this.requireLiaison(worker.parentID);
        await this.runtime.prompt(worker.parentID, messageID(`alert:${worker.id}:${key}`),
          `Firstmate worker alert: ${worker.id}\n${text}`, "queue");
      } catch (error) {
        failure = error;
      }
    }
    if (this.attention) {
      try {
        await this.attention.raise({
          kind, subject: worker.id, key, sessionID: worker.parentID,
          title: `Firstmate: ${kind.replaceAll("-", " ")}`,
          body: `${worker.id}\n${text}`,
          attention: true,
        });
      } catch (error) {
        failure ??= error;
      }
    }
    if (failure) return this.save(worker, { error: `Worker alert pending: ${errorText(failure)}` });
    return this.save(worker, { alerted: key });
  }

  private async resolveAttention(worker: WorkerRecord, kinds: readonly AttentionKind[]) {
    try {
      await this.attention?.resolveSubject(worker.id, kinds);
    } catch {
      // Attention reconciliation must not block worker lifecycle recovery.
    }
  }

  private async observeReview(worker: WorkerRecord, method: NonNullable<LandingPlan["review"]>["method"]) {
    const publication = worker.publication;
    if (!publication?.receipt?.prURL || !this.workspaces.review) throw new Error("No matching forge review is recorded.");
    const { head, prURL } = publication.receipt;
    const published = worker.status === "review" || worker.status === "closed";
    const review = await this.workspaces.review({ ...publication.plan, workerHead: head, review: { url: prURL, method } })
      .catch(async (error: unknown) => {
        if (published && error instanceof ReviewMismatchError) {
          await this.alert(worker, `mismatch:${head}`,
            "The pull request no longer matches the published head or base, so its checks and reviews are not being observed. Inspect it on GitHub.",
            "pull-request");
        }
        throw error;
      });
    if (!published) return { worker, review };
    if (review.mergedHead) {
      await this.resolveAttention(worker, ["failed-check", "pull-request"]);
      worker = await this.alert(worker, `merged:${head}`,
        "The pull request was merged on GitHub. Request fleet_land to confirm the result and clean up.",
        "pull-request");
    } else if (review.open) {
      worker = await this.save(worker, { status: "review", error: undefined });
      const failedChecks = review.checks.filter(({ result }) => !unfailedChecks.has(result))
        .map(({ name }) => name).sort();
      if (failedChecks.length) {
        const key = `review:${head}:failed-check`;
        worker = await this.alert(worker, key, [
          "A check failed on the published head.",
          ...(review.changesRequested ? ["A reviewer requested changes."] : []),
          "Read fleet_forge before deciding whether to steer. This notice grants no authority.",
        ].join(" "), "failed-check");
      } else {
        await this.resolveAttention(worker, ["failed-check"]);
        if (review.changesRequested) {
          const key = `review:${head}:changes-requested`;
          worker = await this.alert(worker, key, [
            "A reviewer requested changes.",
            "Read fleet_forge before deciding whether to steer. This notice grants no authority.",
          ].join(" "), "pull-request");
        } else {
          await this.resolveAttention(worker, ["pull-request"]);
        }
      }
    } else {
        await this.resolveAttention(worker, ["failed-check", "pull-request"]);
        worker = await this.save(worker, { status: "closed", error: "The pull request was closed without merging." });
        worker = await this.alert(worker, `closed:${publication.receipt.head}`,
          "The pull request was closed without merging. Reopen it or request retirement of the workspace.",
          "pull-request");
    }
    return { worker, review };
  }

  private async readLanding(worker: WorkerRecord): Promise<WorkerRecord> {
    if (!worker.landing) return worker;
    const receipt = await this.workspaces.landed(worker.landing);
    return receipt
      ? this.save(worker, { status: "cleanup_pending", receipt, cleanup: "archive_pending", error: undefined })
      : this.save(worker, {
        status: worker.landing.review ? "review" : "complete", landing: undefined,
        error: worker.error ?? "Landing was not verified; review before retrying with explicit confirmation.",
      });
  }

  private async readPublication(worker: WorkerRecord): Promise<WorkerRecord> {
    const plan = worker.publication?.plan;
    if (!plan) throw new Error("Publication is missing its exact-head plan.");
    const receipt = await this.workspaces.landed(plan);
    return receipt
      ? this.save(worker, { status: "review", publication: { plan, receipt }, error: undefined })
      : this.save(worker, {
        status: "complete", publication: plan.previous ? { plan, receipt: plan.previous } : undefined,
        error: "No matching pull request was found after publication.",
      });
  }

  private async ready(worker: WorkerRecord, expected: WorkerRecord["status"] | WorkerRecord["status"][], pipelineHead?: string) {
    const [session, workspace] = await Promise.all([this.runtime.inspect(worker.id), this.workspace(worker)]);
    if (!this.matches(worker, session) || session.archived || session.busy || session.pending.length || session.background.length ||
      session.outcome !== "succeeded" || session.turnID !== worker.completion?.turnID || worker.pendingPrompt ||
      !workspace?.clean || !workspace.descendsFromBase || !workspace.commitCount ||
      workspace.head !== (pipelineHead ?? worker.completion?.workspace.head) ||
      !(Array.isArray(expected) ? expected.includes(worker.status) : worker.status === expected)) {
      throw new Error("Delivery requires an idle verified worker with committed changes, a clean worktree, and the reviewed head.");
    }
    return workspace;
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

  private async cleanScout(worker: WorkerRecord) {
    const directory = worker.directory!;
    const session = await this.runtime.inspect(worker.id);
    if (!this.matches(worker, session) || session.busy || session.pending.length || session.background.length ||
      session.turnID !== worker.completion?.turnID || (worker.cleanup === "remove_pending" && !session.archived)) {
      throw new Error("Scout retirement requires the exact inactive worker session.");
    }
    const workspace = await this.workspaces.inspect(directory, worker.baseHead);
    if (workspace ? workspace.branch !== worker.branch || !workspace.clean || workspace.head !== worker.baseHead
      : worker.cleanup !== "remove_pending") {
      throw new Error("Scout retirement refused: the report worktree changed or is missing.");
    }
    if (worker.cleanup !== "remove_pending") {
      if (!session.archived) await this.runtime.archive(worker.id);
      worker = await this.save(worker, { cleanup: "remove_pending" });
    }
    if (workspace) await this.workspaces.remove(directory);
    return this.save(worker, { status: "cleaned", cleanup: "removed", error: undefined });
  }

  private async retirable(worker: WorkerRecord) {
    if (["landing", "publishing", "cleaned"].includes(worker.status) || worker.receipt || worker.scoutRetiring) {
      throw new Error(`Retirement is unavailable while the worker is ${worker.status}.`);
    }
    const directory = worker.directory ?? (await this.workspaces.find(worker.slug, worker.branch, worker.baseHead, worker.id))?.directory;
    const session = await this.runtime.inspect(worker.id);
    if (session && (!this.matches({ ...worker, directory }, session) || session.busy || session.pending.length ||
      session.background.length)) {
      throw new Error("Retirement requires the exact inactive worker session, or a missing one.");
    }
    const tree = directory ? await this.workspaces.inspect(directory, worker.baseHead) : undefined;
    if (tree && (tree.branch !== worker.branch || !tree.clean)) {
      throw new Error("Retirement refused: the worktree has uncommitted work or another branch. Nothing was removed.");
    }
    return { directory, session, head: tree?.head };
  }

  private async cleanRetired(worker: WorkerRecord) {
    const { session, head } = await this.retirable(worker);
    if (head !== undefined && head !== worker.retiring) throw new Error("Retirement refused: the workspace head changed.");
    if (session && !session.archived) await this.runtime.archive(worker.id);
    if (head !== undefined) {
      await this.workspaces.preserve?.(worker.slug, head);
      await this.workspaces.remove(worker.directory!);
    }
    return this.save(worker, { status: "cleaned", cleanup: "removed", retired: true, error: undefined });
  }

  private async workspace(worker: WorkerRecord) {
    if (!worker.directory) return;
    const workspace = await this.workspaces.inspect(worker.directory, worker.baseHead);
    return workspace?.branch === worker.branch ? workspace : undefined;
  }

  private matches<T extends SessionIdentity>(worker: WorkerRecord, session?: T): session is T {
    return !!session && session.id === worker.id && session.parentID === worker.parentID &&
      session.directory === worker.directory && session.projectID === worker.projectID &&
      (worker.contract?.kind !== "scout" || session.agent === "firstmate-scout");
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
      retired: worker.retired,
      background: worker.background,
      clean: workspace?.clean, changedFiles: workspace?.changedFiles, commitCount: workspace?.commitCount,
      commits: workspace?.commits, validation: worker.completion?.validation, wake: worker.completion?.wake,
      landedHead: worker.receipt?.head, prURL: worker.receipt?.prURL ?? worker.publication?.receipt?.prURL,
      headRepository: worker.receipt?.headRepository ?? worker.publication?.receipt?.headRepository,
      baseRepository: worker.receipt?.baseRepository ?? worker.publication?.receipt?.baseRepository,
      cleanup: worker.cleanup, error: worker.error,
    };
  }
}
