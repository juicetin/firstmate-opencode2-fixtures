import { ClientError, isSessionNotFoundError } from "@opencode/client";
import type { OpenCodeClient, SessionInfo, SessionMessageInfo } from "@opencode/client";
import type { Plugin } from "@opencode/plugin";
import type { AgentRuntime, RuntimeEvent, SessionIdentity, SessionState } from "../../ports/agent-runtime.ts";
import type { StateStore } from "../../ports/state-store.ts";
import { connectLocalService } from "./service.ts";

const validationCommand = /\b(?:test|tests|pytest|vitest|typecheck|tsc|lint|eslint|check|verify|shellcheck)\b/;
const server = globalThis as typeof globalThis & { [key: symbol]: Map<string, string[]> | undefined };
const idleHints = server[Symbol.for("firstmate.idle-hints.v1")] ??= new Map();

function missing(error: unknown): boolean {
  return isSessionNotFoundError(error) ||
    (error instanceof ClientError && error.reason === "UnexpectedStatus" &&
      typeof error.cause === "object" && error.cause !== null && "status" in error.cause && error.cause.status === 404);
}

function validation(messages: SessionMessageInfo[]): string[] {
  return messages.flatMap((message) => {
    if (message.type === "shell" && validationCommand.test(message.command)) {
      return [`${message.command.slice(0, 400)}: native shell ${message.status}, exit ${message.exit ?? "unknown"}`];
    }
    if (message.type !== "assistant") return [];
    return message.content.flatMap((part) => {
      if (part.type !== "tool" || part.name !== "shell" ||
        (part.state.status !== "completed" && part.state.status !== "error")) return [];
      const command = part.state.input.command;
      if (typeof command !== "string" || !validationCommand.test(command)) return [];
      const exit = part.state.metadata?.exit ?? part.state.metadata?.exitCode;
      return [`${command.slice(0, 400)}: tool ${part.state.status}, exit ${typeof exit === "number" ? exit : "unknown"}`];
    });
  }).slice(-15);
}

function identity(session: SessionInfo): SessionIdentity {
  return {
    id: session.id, parentID: session.parentID, projectID: session.projectID,
    directory: session.location.directory, agent: session.agent, archived: session.time.archived !== undefined,
  };
}

export class OpenCode2Runtime implements AgentRuntime {
  private connection?: Promise<OpenCodeClient>;
  private readonly ctx: Plugin.Context;
  private readonly store: StateStore;

  constructor(ctx: Plugin.Context, store: StateStore) {
    this.ctx = ctx;
    this.store = store;
  }

  async session(id: string) {
    const session = await this.nativeSession(id);
    return session && identity(session);
  }

  async workerFor(sessionID: string): Promise<string | undefined> {
    let current = await this.nativeSession(sessionID);
    const visited = new Set<string>();
    while (current?.parentID && !visited.has(current.id)) {
      if (await this.store.get(current.id)) return current.id;
      visited.add(current.id);
      current = await this.nativeSession(current.parentID);
    }
  }

  async createWorker(input: Parameters<AgentRuntime["createWorker"]>[0]) {
    const parent = await this.ctx.session.get({ sessionID: input.parentID });
    let child = await this.nativeSession(input.id) ?? await this.ctx.session.create({
      id: input.id, parentID: input.parentID, location: { directory: input.directory },
      title: input.title, agent: input.scout ? "firstmate-scout" : "build", model: input.model,
      ...(input.scout ? {
        permissions: [
          { action: "*", resource: "*", effect: "deny" },
          ...["read", "grep", "glob"].map((action) => ({ action, resource: "*", effect: "allow" as const })),
        ],
      } : {}),
    });
    if (child.parentID !== input.parentID || child.time.archived !== undefined) {
      throw new Error("OpenCode child identity does not match the recorded worker.");
    }
    if (child.location.directory !== input.directory && child.location.directory === parent.location.directory &&
      child.projectID === parent.projectID) {
      // 2.4.5 inherits the parent Location when a parentID is supplied.
      await this.ctx.session.move({ sessionID: child.id, directory: input.directory });
      await this.ctx.session.wait({ sessionID: child.id }, { signal: AbortSignal.timeout(10_000) });
      child = await this.ctx.session.get({ sessionID: child.id });
    }
    if (child.projectID !== input.projectID || child.location.directory !== input.directory ||
      child.parentID !== input.parentID || child.time.archived !== undefined) {
      throw new Error("OpenCode child move did not retain the expected project, worktree and parent.");
    }
    return identity(child);
  }

  async inspect(id: string): Promise<SessionState | undefined> {
    const before = await this.nativeSession(id);
    if (!before) return;
    const client = await this.client();
    const remote = await client.session.get({ sessionID: id }, { signal: AbortSignal.timeout(5_000) });
    if (before.time.created !== remote.time.created || before.projectID !== remote.projectID ||
      before.location.directory !== remote.location.directory || before.parentID !== remote.parentID) {
      throw new Error("Background inspection endpoint does not match this OpenCode session.");
    }
    const signal = AbortSignal.timeout(8_000);
    const sessions = [before];
    for (const parent of sessions) {
      let cursor: string | undefined;
      do {
        const page = await this.ctx.session.list({ parentID: parent.id, cursor, limit: 100 }, { signal });
        sessions.push(...page.data);
        cursor = page.cursor.next ?? undefined;
      } while (cursor);
    }
    const [active, jobs, inboxes, messages] = await Promise.all([
      client.session.active({ signal }),
      client.experimental.job.list({ sessionID: id, descendants: true, status: "running" }, { signal }),
      Promise.all(sessions.map(({ id: sessionID }) => client.session.inbox.list({ sessionID }, { signal }))),
      this.ctx.session.context({ sessionID: id }, { signal }),
    ]);
    const after = await this.ctx.session.get({ sessionID: id }, { signal });
    // A restart queues cancelled-job results without waking their session, so they are not work in progress.
    const cancelled = (entry: (typeof inboxes)[number][number]) =>
      entry.type === "synthetic" && entry.payload.metadata?.state === "cancelled";
    const pending = inboxes.flat().filter((entry) => !cancelled(entry)).map((entry) => entry.id);
    const observed = idleHints.get(id);
    const background = jobs.map((job) => `${job.kind}:${job.sessionID}`);
    // The hook can run before the durable job list catches up. Keep its blocking reading
    // until the model exits this execution or a newer hook supersedes it.
    if (observed?.length && active[id]) background.push(...observed);
    const lastUser = messages.findLastIndex((message) => message.type === "user");
    const turnMessages = messages.slice(Math.max(0, lastUser));
    const finalAssistant = turnMessages.filter((message) => message.type === "assistant")
      .findLast((message) => message.finish === "stop");
    const finalIdle = turnMessages.findLast((message) => message.type === "idle" && message.outcome === after.outcome);
    const turnID = after.outcome === "succeeded" ? finalAssistant?.id : finalIdle?.id;
    return {
      ...identity(after),
      busy: sessions.some(({ id: sessionID }) => !!active[sessionID]) ||
        before.time.busy !== after.time.busy || before.time.idle !== after.time.idle,
      idleAt: after.time.idle ?? finalIdle?.time.created, outcome: after.outcome, turnID,
      background: [...new Set(background)], pending, cancelledNotice: inboxes[0]?.find(cancelled)?.id, validation: validation(turnMessages),
      report: finalAssistant?.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n"),
    };
  }

  async prompt(id: string, messageID: string, text: string, delivery: "steer" | "queue") {
    return (await this.ctx.session.prompt({ sessionID: id, id: messageID, text, delivery })).time.created;
  }

  async summarize(id: string, prompt: string) {
    const model = (await this.ctx.session.get({ sessionID: id })).model;
    if (!model) throw new Error("Liaison has no selected summary model.");
    return (await this.ctx.experimental.generate.text({ model, prompt }, { signal: AbortSignal.timeout(12_000) })).text;
  }

  async transcript(id: string) {
    type Entry = { id: string; role: "user" | "assistant" | "compaction"; text: string; opaque?: boolean };
    return (await this.ctx.session.context({ sessionID: id })).flatMap((message): Entry[] => {
      if (message.type === "user") return [{ id: message.id, role: "user", text: message.text }];
      if (message.type === "compaction" && message.status === "completed") {
        if (!message.native) return [{ id: message.id, role: "compaction", text: message.summary }];
        const marker = "[Provider compaction: the earlier detail cannot be read by this sweep and has not been swept.]";
        return [{ id: message.id, role: "compaction", opaque: true, text: [marker, message.summary].filter(Boolean).join("\n") }];
      }
      if (message.type !== "assistant") return [];
      const text = message.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n");
      return text ? [{ id: message.id, role: "assistant", text }] : [];
    });
  }

  async archive(id: string) {
    await this.ctx.session.update({ sessionID: id, archived: true });
    if (!(await this.ctx.session.get({ sessionID: id })).time.archived) throw new Error("OpenCode did not archive the worker.");
    idleHints.delete(id);
  }

  async interrupt(sessionID: string) {
    return (await this.ctx.session.interrupt({ sessionID, resume: false })).interrupted;
  }

  idleHook(dispatch: (event: RuntimeEvent) => void) {
    return this.ctx.session.hook("experimental.idle", async (event) => {
      const kinds: Record<(typeof event.background)[number]["kind"], true> = {
        shell: true, subagent: true, codemode: true, image: true, video: true,
      };
      if (!Array.isArray(event.background) || event.background.some((job) =>
        !Object.hasOwn(kinds, job.kind) || typeof job.sessionID !== "string")) {
        throw new Error("Unsupported OpenCode experimental.idle background payload.");
      }
      if (!await this.store.get(event.sessionID)) return;
      idleHints.set(event.sessionID, event.background.map((job) => `${job.kind}:${job.sessionID}`));
      dispatch({ sessionID: event.sessionID, id: `idle-hook:${event.sessionID}` });
    });
  }

  async events(signal: AbortSignal, dispatch: (event: RuntimeEvent) => void) {
    for await (const event of this.ctx.event.subscribe({
      signal,
      types: [
        "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted",
        "session.idle", "session.deleted", "session.moved", "session.archived", "experimental.job.updated",
      ],
    })) {
      if (event.type === "experimental.job.updated") {
        dispatch({ id: event.id, sessionID: event.data.info.sessionID });
      } else if (event.type === "session.idle") {
        dispatch({ id: event.id, sessionID: event.data.sessionID });
      } else {
        dispatch({ id: event.id, sessionID: event.data.sessionID, sequence: event.durable.seq });
      }
    }
  }

  private async nativeSession(id: string) {
    try {
      return await this.ctx.session.get({ sessionID: id });
    } catch (error) {
      if (missing(error)) return;
      // Embedded API errors and HTTP SDK errors have distinct wrappers in 2.4.5.
      const client = await this.client();
      try {
        await client.session.get({ sessionID: id }, { signal: AbortSignal.timeout(5_000) });
      } catch (readError) {
        if (missing(readError)) return;
      }
      throw error;
    }
  }

  async client() {
    this.connection ??= this.connect().catch((error: unknown) => {
      this.connection = undefined;
      throw error;
    });
    return this.connection;
  }

  private async connect() {
    return connectLocalService({ version: this.ctx.app.version, pid: process.pid });
  }
}
