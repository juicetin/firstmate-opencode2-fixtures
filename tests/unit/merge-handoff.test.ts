import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assertEvidenceMatches, canonicalMergeHandoff, createMergeHandoff, createMergeHandoffEvidence,
  mergeHandoffHash, parseMergeHandoff, parseMergeHandoffEvidence, repositoryFromGitHubOrigin,
  requiredCheckState,
} from "../../src/domain/merge-handoff.ts";
import type { MergeHandoff } from "../../src/domain/merge-handoff.ts";

const input: Omit<MergeHandoff, "schemaVersion" | "id"> = {
  kind: "merge-queue",
  taskID: "ses_0123456789abcdef0123456789abcdef",
  project: "app",
  repository: "acme/app",
  pullRequest: { url: "https://github.com/acme/app/pull/7", number: 7 },
  base: { branch: "main", sha: "a".repeat(40) },
  head: { repository: "acme/app", branch: "fm/work", sha: "b".repeat(40) },
  mergeMethod: "squash",
  authority: { task: "Ship the reviewed worker head." },
  operation: { id: "attended-1" },
  createdAt: 1_700_000_000_000,
};

const waiverInput = (): Omit<MergeHandoff, "schemaVersion" | "id"> => ({
  ...input,
  kind: "attended-waiver",
  authority: {
    task: "Ship the reviewed worker head.",
    captainInstruction: "Waive only the named required check for this exact head.",
    scope: "https://github.com/acme/app/pull/7 at head " + "b".repeat(40) + ", check ci",
  },
  requiredCheck: "ci",
  operation: undefined,
});

test("handoff serialization is deterministic and validates malformed or mismatched fields", () => {
  const first = createMergeHandoff(input);
  const reordered = createMergeHandoff({
    createdAt: input.createdAt, operation: input.operation, authority: input.authority,
    mergeMethod: input.mergeMethod, head: input.head, base: input.base,
    pullRequest: input.pullRequest, repository: input.repository, project: input.project,
    taskID: input.taskID, kind: input.kind,
  });
  assert.equal(canonicalMergeHandoff(first), canonicalMergeHandoff(reordered));
  assert.equal(first.id, reordered.id, "identity excludes the emission timestamp");
  assert.equal(mergeHandoffHash(first), mergeHandoffHash(reordered));
  assert.deepEqual(parseMergeHandoff(JSON.parse(canonicalMergeHandoff(first))), first);
  assert.throws(() => createMergeHandoff({
    ...input, base: { branch: "main", sha: "short" },
  }), /base SHA/);
  assert.throws(() => createMergeHandoff({
    ...input, head: { ...input.head, sha: "not-a-sha" },
  }), /head SHA/);
  assert.throws(() => createMergeHandoff({
    ...input, pullRequest: { url: "https://github.com/evil/app/pull/7", number: 7 },
  }), /pull request URL/);
  assert.throws(() => createMergeHandoff({
    ...input, head: { ...input.head, repository: "not-a-repository" },
  }), /head repository/);
  assert.throws(() => createMergeHandoff({
    ...waiverInput(), authority: { task: "authority" },
  }), /captain instruction/);
  assert.throws(() => createMergeHandoff({
    ...waiverInput(), authority: { task: "authority", captainInstruction: "words", scope: "scope" }, requiredCheck: undefined,
  }), /required check/);
  assert.throws(() => createMergeHandoff({ ...input, requiredCheck: "ci" }), /cannot name a waived check/);
  assert.throws(() => createMergeHandoff({
    ...input, authority: { task: "authority", captainInstruction: "words", scope: "scope" },
  }), /task authority only/);
  assert.throws(() => parseMergeHandoff({ ...first, base: { branch: "main", sha: "c".repeat(40) } }),
    /id does not match/);
});

test("evidence is bound to the exact handoff, PR, base, head, and authority", () => {
  const handoff = createMergeHandoff(waiverInput());
  const evidence = createMergeHandoffEvidence(handoff, {
    outcome: "waived", at: 1_700_000_000_100,
    detail: "Attended fixture waiver; no standing authority.",
  }, { id: "waiver-1" });
  assert.deepEqual(parseMergeHandoffEvidence(JSON.parse(JSON.stringify(evidence))), evidence);
  assertEvidenceMatches(handoff, evidence);
  assert.throws(() => assertEvidenceMatches(handoff, {
    ...evidence, head: { ...evidence.head, sha: "d".repeat(40) },
  }), /head/);
  assert.throws(() => assertEvidenceMatches(handoff, {
    ...evidence, pullRequest: { url: "https://github.com/acme/app/pull/8", number: 8 },
  }), /pull request/);
  assert.throws(() => assertEvidenceMatches(handoff, {
    ...evidence, base: { ...evidence.base, sha: "e".repeat(40) },
  }), /base/);
  assert.throws(() => assertEvidenceMatches(handoff, {
    ...evidence, authority: { ...evidence.authority, scope: "a different scope" },
  }), /authority/);
  assert.throws(() => assertEvidenceMatches(handoff, {
    ...evidence, taskID: `ses_${"f".repeat(32)}`,
  }), /task/);
  assert.throws(() => createMergeHandoffEvidence(handoff, { outcome: "merged", at: 1 }), /merge commit/);
});

test("required checks distinguish green, red, missing, and non-required names", () => {
  const review = {
    checks: [{ name: "ci", result: "success", producer: 42 }, { name: "lint", result: "failure" }],
    requiredChecks: [{ name: "ci", producer: 42 }, { name: "lint" }, { name: "e2e" }],
  };
  assert.equal(requiredCheckState(review, "ci"), "green");
  assert.equal(requiredCheckState(review, "lint"), "red");
  assert.equal(requiredCheckState(review, "e2e"), "missing");
  assert.equal(requiredCheckState(review, "docs"), "not-required");
  assert.equal(requiredCheckState({ checks: [], requiredChecks: [{ name: "ci", producer: 7 }] }, "ci"), "missing");
  assert.equal(requiredCheckState({
    checks: [{ name: "ci", result: "success", producer: 99 }], requiredChecks: [{ name: "ci", producer: 7 }],
  }, "ci"), "missing");
});

test("repository identity comes from the authorized GitHub origin", () => {
  assert.equal(repositoryFromGitHubOrigin("git@github.com:Acme/App.git"), "acme/app");
  assert.equal(repositoryFromGitHubOrigin("ssh://git@github.com/acme/app.git"), "acme/app");
  assert.equal(repositoryFromGitHubOrigin("https://github.com/acme/app"), "acme/app");
  assert.throws(() => repositoryFromGitHubOrigin("https://gitlab.com/acme/app.git"), /GitHub/);
});