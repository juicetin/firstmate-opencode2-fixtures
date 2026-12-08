import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { drivePipeline, inspectPipeline } from "../../src/adapters/opencode2/pipeline.ts";
import type { WorkerRecord } from "../../src/domain/record.ts";
import { fixture } from "./server.ts";

test("the validation driver keeps gates, responses and green receipts bound to one run", async (t) => {
  const lab = await fixture();
  t.after(() => lab.dispose());
  const branch = "fm/pipeline-test";
  lab.git("switch", "-c", branch);
  const head = lab.git("rev-parse", "HEAD");
  const pipelineHead = "f".repeat(40);
  const run = "01M993H7HB93YQ2S2MPPQ4G1GN";
  const executable = join(lab.root, "bin");
  const state = join(lab.root, "pipeline.json");
  const events = join(lab.root, "events.ndjson");
  await mkdir(executable);
  await writeFile(join(executable, "no-mistakes"), `#!/usr/bin/env node
const fs = require("node:fs");
const { encode } = require(${JSON.stringify(fileURLToPath(import.meta.resolve("@toon-format/toon")))});
const args = process.argv.slice(2);
const path = ${JSON.stringify(state)};
const eventPath = ${JSON.stringify(events)};
const branch = ${JSON.stringify(branch)};
const id = ${JSON.stringify(run)};
const submitted = ${JSON.stringify(head)};
const head = ${JSON.stringify(pipelineHead)};
const finding = { id: "r1", severity: "error", file: "feature.txt", action: "ask-user", description: "Confirm the operator's required behavior." };
const print = (value) => console.log(encode(value));
const mode = fs.existsSync(path) ? fs.readFileSync(path, "utf8") : "";
const runInfo = (state) => ({
  id, branch, status: "running", head: (state === "green" ? submitted : head).slice(0, 8),
  ...(state === "green" ? { pr: "https://github.com/fixture/pipeline/pull/1" } : {}),
  steps: [{step: state === "gate" ? "review" : "ci", status: state === "gate" ? "awaiting_approval" : "running"}],
});
const branchSync = {
  local: {branch, head: submitted},
  pipeline: {run: id, submitted_head: submitted, current_head: mode === "green" ? submitted : head, pushed_head: ""},
};
if (args.includes("--yes") || args.includes("-y")) process.exit(2);
if (args[1] === "status") {
  if (!mode) print({current_branch: branch, runs_on_current_branch: 0});
  else print({run: runInfo(mode), ...(mode === "green" ? {} : {branch_sync: branchSync})});
} else if (args[1] === "run" || args[1] === "respond") {
  fs.appendFileSync(eventPath, JSON.stringify(args) + "\\n");
  if (args[1] === "respond") {
    if (mode !== "gate" || !args.includes("review")) process.exit(2);
    fs.writeFileSync(path, "green");
    print({run: runInfo("green"), outcome: "checks-passed"});
  } else if (mode === "green") {
    print({run: runInfo("green"), outcome: "checks-passed"});
  } else {
    fs.writeFileSync(path, "gate");
    print({ run: runInfo("gate"), gate: {step: "review", status: "awaiting_approval", findings: [finding]} });
  }
} else process.exit(2);
`, { mode: 0o700 });
  const previous = process.env.PATH;
  process.env.PATH = `${executable}:${previous}`;
  t.after(() => { process.env.PATH = previous; });
  const worker: WorkerRecord = {
    schemaVersion: 1, revision: 0, id: "ses_worker", parentID: "ses_liaison", projectID: "fixture",
    repoRoot: lab.repo, directory: lab.repo, task: "Keep the exact intent, including --yes as plain text.",
    slug: "pipeline-test", branch, baseBranch: "main", baseHead: head, status: "complete", createdAt: 0, updatedAt: 0,
  };
  assert.equal(await inspectPipeline(worker), undefined);
  const gate = await drivePipeline(worker, { kind: "start" });
  assert.equal(gate.run?.id, run);
  assert.equal(gate.run?.head, pipelineHead);
  assert.equal(gate.run?.submittedHead, head);
  assert.equal(gate.gate?.step, "review");
  assert.equal(gate.gate?.findings[0]?.action, "ask-user");
  await assert.rejects(drivePipeline(worker, { kind: "answer", head: pipelineHead, run: "an-unrelated-run", step: "review", action: "approve" }),
    /current validation run changed/);
  await assert.rejects(drivePipeline(worker, { kind: "answer", head: pipelineHead, run, step: "test", action: "approve" }),
    /no longer waiting for approval/);
  await assert.rejects(drivePipeline(worker, { kind: "answer", head, run, step: "review", action: "approve" }),
    /no longer waiting for approval/);
  const result = await drivePipeline(worker, { kind: "answer", head: pipelineHead, run, step: "review", action: "fix", findings: ["r1"],
    instructions: "Keep the operator's required behavior." });
  assert.equal(result.outcome, "checks-passed");
  assert.equal(result.run?.passed, false, "CI monitoring status alone is not green proof");
  assert.equal((await drivePipeline(worker, { kind: "attach", run })).outcome, "checks-passed");
  assert.deepEqual((await readFile(events, "utf8")).trim().split("\n").map((line) => JSON.parse(line)), [
    ["axi", "run", "--intent", worker.task, "--base-branch", "main"],
    ["axi", "respond", "--step", "review", "--action", "fix", "--findings", "r1", "--instructions", "Keep the operator's required behavior."],
    ["axi", "run"],
  ]);
});
