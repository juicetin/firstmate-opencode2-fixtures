import { decode } from "@toon-format/toon";
import { Schema } from "effect";
import { terminalRun } from "../../domain/fleet-records.ts";
import type { PipelineDrive, PipelineRun, PipelineUpdate } from "../../domain/fleet-records.ts";
import type { WorkerRecord } from "../../domain/record.ts";
import { command, git } from "./git.ts";

const runInfo = Schema.Struct({
  id: Schema.String,
  branch: Schema.String,
  status: Schema.String,
  head: Schema.String,
  pr: Schema.optionalKey(Schema.String),
  findings: Schema.optionalKey(Schema.Unknown),
  steps: Schema.Array(Schema.Struct({ step: Schema.String, status: Schema.String })),
});
const finding = Schema.StructWithRest(Schema.Struct({ id: Schema.String }), [Schema.Record(Schema.String, Schema.Unknown)]);
const gateInfo = Schema.Struct({
  step: Schema.String,
  status: Schema.Literal("awaiting_approval"),
  findings: Schema.optionalKey(Schema.Array(finding)),
});
const branchSync = Schema.Struct({
  local: Schema.Struct({ branch: Schema.String, head: Schema.String }),
  pipeline: Schema.Struct({ run: Schema.String, submitted_head: Schema.String, current_head: Schema.String, pushed_head: Schema.String }),
});
const fullSHA = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;

function document(text: string) {
  const response = decode(text);
  if (typeof response !== "object" || !response || Array.isArray(response)) throw new Error("Unsupported pipeline status response.");
  return response as Record<string, unknown>;
}

export async function inspectPipeline(worker: WorkerRecord, runID?: string): Promise<PipelineRun | undefined> {
  if ((runID !== undefined && !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(runID)) || !worker.directory) {
    throw new Error("Supply an exact no-mistakes run ID and a registered worker checkout.");
  }
  const directory = worker.directory;
  const branch = (await git(directory, "branch", "--show-current")).trim();
  if (branch !== worker.branch) throw new Error("The no-mistakes worker branch changed.");
  const record = document(await command(directory, "no-mistakes", ["axi", "status", ...(runID ? ["--run", runID] : [])]));
  if (record.error && !["failed", "cancelled"].includes(String(record.outcome))) {
    throw new Error(`Pipeline status unavailable: ${JSON.stringify(record.error)}`);
  }
  // AXI omits current_branch while a run is active; the run's own branch is checked below.
  if (record.current_branch !== undefined && record.current_branch !== branch) {
    throw new Error("The pipeline status is not scoped to the recorded branch.");
  }
  if (!record.run && !runID && record.runs_on_current_branch === 0) return;
  const run = Schema.decodeUnknownSync(runInfo)(record.run);
  if (!/^[0-9A-HJKMNP-TV-Z]{26}$/.test(run.id) || (runID && run.id !== runID)) {
    throw new Error("The validation service did not return this exact run.");
  }
  if (run.branch !== branch || !/^[a-f0-9]{7,64}$/.test(run.head)) throw new Error("The validation run is for another branch or head.");
  const sync = record.branch_sync ? Schema.decodeUnknownSync(branchSync)(record.branch_sync) : undefined;
  if (sync && (sync.pipeline.run !== run.id || sync.local.branch !== branch ||
    !fullSHA.test(sync.pipeline.submitted_head) || !fullSHA.test(sync.pipeline.current_head) ||
    !sync.pipeline.current_head.startsWith(run.head) || (sync.pipeline.pushed_head !== "" && !fullSHA.test(sync.pipeline.pushed_head)) ||
    (await git(directory, "rev-parse", "--verify", "HEAD")).trim() !== sync.local.head)) {
    throw new Error("Pipeline custody no longer matches the recorded run and local checkout.");
  }
  const head = sync?.pipeline.current_head ?? (await git(directory, "rev-parse", "--verify", `${run.head}^{commit}`)).trim();
  const required = ["intent", "rebase", "review", "test", "document", "lint", "push", "pr", "ci"];
  const passed = record.outcome === "passed" && run.status === "completed" &&
    required.every((step) => run.steps.some((entry) => entry.step === step && entry.status === "completed"));
  return { ...run, head, passed, submittedHead: sync?.pipeline.submitted_head, pushedHead: sync?.pipeline.pushed_head || undefined };
}

export async function drivePipeline(worker: WorkerRecord, drive: PipelineDrive): Promise<PipelineUpdate> {
  const previous = await inspectPipeline(worker);
  let args = ["axi", "run"];
  const fresh = drive.kind === "start" && (!previous || previous.id === drive.after);
  if (fresh) args.push("--intent", worker.task, "--base-branch", worker.baseBranch);
  if (drive.kind !== "start" && previous?.id !== drive.run) throw new Error("The current validation run changed.");
  if (drive.kind === "answer") {
    if (previous?.head !== drive.head || !previous.steps.some(({ step, status }) => step === drive.step && status === "awaiting_approval")) {
      throw new Error("The recorded step is no longer waiting for approval.");
    }
    args = ["axi", "respond", "--step", drive.step, "--action", drive.action];
    if (drive.findings?.length) args.push("--findings", drive.findings.join(","));
    if (drive.instructions) args.push("--instructions", drive.instructions);
  }
  if (!fresh && previous && terminalRun(previous.status)) {
    return { run: previous, outcome: previous.passed ? "passed" : previous.status };
  }
  const output = await command(worker.directory!, "no-mistakes", args, 45 * 60 * 1_000).catch((error: unknown) => {
    if (typeof error === "object" && error !== null && "code" in error && error.code === 1 &&
      "stdout" in error && typeof error.stdout === "string" && error.stdout.trim()) return error.stdout;
    throw error;
  });
  const response = document(output);
  if (response.error && !["failed", "cancelled"].includes(String(response.outcome))) {
    throw new Error(`Pipeline driver refused: ${JSON.stringify(response.error)}`);
  }
  const reported = Schema.decodeUnknownSync(runInfo)(response.run);
  const run = await inspectPipeline(worker);
  if (!run || run.id !== reported.id || run.branch !== reported.branch || !/^[a-f0-9]{7,64}$/.test(reported.head) ||
    !run.head.startsWith(reported.head) || (previous && (run.id === previous.id) === fresh)) {
    throw new Error("Cannot correlate the driver response to the authorized run and head.");
  }
  if (response.gate) {
    const gate = Schema.decodeUnknownSync(gateInfo)(response.gate);
    if (!run.steps.some(({ step, status }) => step === gate.step && status === gate.status)) {
      throw new Error("Pipeline advanced after returning the gate.");
    }
    return { run, gate: { step: gate.step, findings: gate.findings ?? [] } };
  }
  if (typeof response.outcome !== "string") throw new Error("Validation driver returned without a decision or outcome; reattach the exact run.");
  if (response.outcome === "checks-passed" && (
    (run.pushedHead !== undefined && run.pushedHead !== run.head) || !run.pr || run.pr !== reported.pr)) {
    throw new Error("The checks-passed response does not match the recorded pushed head and pull request.");
  }
  return { run, outcome: response.outcome };
}
