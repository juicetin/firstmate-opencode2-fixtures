import type { Plugin } from "@opencode/plugin";
import { Agent } from "@opencode/plugin";
import { Schema } from "effect";
import { Workers } from "../../domain/workers.ts";
import type { RuntimeEvent } from "../../ports/agent-runtime.ts";
import { liaisonInstructions } from "../../prompts/liaison.ts";
import { attentionHook, createAttention } from "./attention.ts";
import { setupFleet } from "./fleet.ts";
import { OpenCode2Runtime } from "./runtime.ts";
import { OpenCode2Storage, OpenCodeRecords, openCodeScope, openCodeSerial } from "./storage.ts";
import { OpenCode2Worktrees } from "./worktrees.ts";

const sessionID = Schema.String.check(Schema.isPattern(/^ses_[A-Za-z0-9]+$/));
const spawnInput = Schema.Struct({
  task: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(24_000)),
  branch_slug: Schema.String,
  base_branch: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[^/\s]+\/\S+$/))),
});
const statusInput = Schema.Struct({ session_id: Schema.optionalKey(sessionID) });
const steerInput = Schema.Struct({
  session_id: sessionID, message: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(24_000)),
});
const landInput = Schema.Struct({
  session_id: sessionID, strategy: Schema.Literals(["ff", "squash", "pr"]), confirm: Schema.Boolean,
});
// Keep unknown keys until the strict decoder runs. Normal Struct decoding strips them.
const rawLandInput = Schema.StructWithRest(landInput, [Schema.Record(Schema.String, Schema.Unknown)]);
const readLandingInput = Schema.decodeUnknownSync(landInput, { onExcessProperty: "error" });

export async function setup(ctx: Plugin.Context): Promise<Plugin.Cleanup | void> {
  const version = /^2\.(\d+)\.(\d+)(?:\+\S+)?$/.exec(ctx.app.version);
  if (!version || Number(version[1]) < 4 || (Number(version[1]) === 4 && Number(version[2]) < 5)) {
    throw new Error("Firstmate requires OpenCode 2.4.5 or a newer compatible OpenCode 2 release.");
  }
  if (ctx.options.fleet_directory !== undefined || ctx.options.fleet_liaison_id !== undefined) {
    return setupFleet(ctx);
  }
  const { id: projectID, canonical: repoRoot } = ctx.location.project;
  const scope = { projectID, repoRoot };
  const store = new OpenCode2Storage(ctx, projectID, repoRoot);
  const runtime = new OpenCode2Runtime(ctx, store);
  const workspaces = new OpenCode2Worktrees(ctx, scope, () => runtime.client());
  const attention = createAttention(ctx, new OpenCodeRecords(ctx, `attention/v1/${openCodeScope(projectID, repoRoot)}/`), openCodeSerial);
  const workers = new Workers(scope, runtime, workspaces, store, openCodeSerial, undefined, attention);
  const shutdown = new AbortController();
  const report = (error: unknown) => console.error("Firstmate reconciliation:", error instanceof Error ? error.message : String(error));
  const dispatch = (event: RuntimeEvent) => {
    if (!shutdown.signal.aborted) void workers.event(event).catch(report);
  };
  await runtime.idleHook(dispatch);
  await ctx.session.hook("prompt", async ({ sessionID: id }) => {
    const worker = await store.get(id);
    if (worker && ["landing", "cleanup_pending", "cleaned"].includes(worker.status)) {
      throw new Error("This Firstmate worker is in landing or cleanup and cannot accept input.");
    }
  });
  if (ctx.location.directory !== repoRoot) return () => shutdown.abort();

  await ctx.experimental.push.hook("send", attentionHook(attention, report));
  await attention.replay();
  await ctx.agent.transform((editor) => {
    editor.update("liaison", (agent) => {
      agent.name = Agent.Name.make("liaison");
      agent.mode = "primary";
      agent.description = "Coordinate Firstmate workers and review their evidence.";
      agent.system = liaisonInstructions;
      agent.permissions = [
        { action: "*", resource: "*", effect: "deny" },
        ...["read", "glob", "grep", "question", "worker_spawn", "worker_status", "worker_steer"].map(
          (action) => ({ action, resource: "*", effect: "allow" as const })),
        { action: "worker_merge_and_clean", resource: "*", effect: "ask" },
      ];
    });
  });
  await ctx.session.hook("compaction", async (event) => {
    const table = await workers.compaction(event.sessionID, event.agent);
    if (table) event.system.push({ type: "text", text: table });
  });
  await ctx.tool.transform((editor) => {
    editor.add({
      name: "worker_spawn", description: "Start a scoped OpenCode child in a new Git worktree.",
      input: spawnInput, options: { codemode: false },
      execute: async ({ task, branch_slug, base_branch, model }, context) => {
        const separator = model?.indexOf("/") ?? -1;
        const selection = model ? { providerID: model.slice(0, separator), id: model.slice(separator + 1) } : undefined;
        const out = await workers.spawn(context.sessionID, { task, branchSlug: branch_slug, baseBranch: base_branch, model: selection });
        return { content: JSON.stringify(out) };
      },
    });
    editor.add({
      name: "worker_status", description: "Inspect one worker by session ID, or list this liaison's active workers.",
      input: statusInput, options: { codemode: false },
      execute: async ({ session_id }, context) =>
        ({ content: JSON.stringify(await workers.status(context.sessionID, session_id)) }),
    });
    editor.add({
      name: "worker_steer", description: "Admit a follow-up to a specific Firstmate child.",
      input: steerInput, options: { codemode: false },
      execute: async ({ session_id, message }, context) =>
        ({ content: JSON.stringify(await workers.steer(context.sessionID, session_id, message)) }),
    });
    editor.add({
      name: "worker_merge_and_clean", description: "After explicit human approval, land the reviewed changes and safely clean up.",
      input: rawLandInput, options: { codemode: false },
      execute: async (input, context) => {
        const { session_id, strategy, confirm } = readLandingInput(input);
        if (!confirm) throw new Error("Explicit landing confirmation is required.");
        await workers.requireLiaison(context.sessionID);
        await ctx.permission.assert({
          sessionID: context.sessionID, agent: context.agent,
          source: { type: "tool", messageID: context.messageID, id: context.id },
          action: "worker_merge_and_clean", resources: [`${strategy}:${session_id}`], save: [],
        });
        return { content: JSON.stringify(await workers.land(context.sessionID, session_id, strategy, confirm)) };
      },
    });
  });
  void runtime.events(shutdown.signal, dispatch).catch((error: unknown) => {
    if (!shutdown.signal.aborted) report(error);
  });
  setImmediate(() => {
    if (!shutdown.signal.aborted) void workers.recover().catch(report);
  });
  return () => shutdown.abort();
}
