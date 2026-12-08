import assert from "node:assert/strict";
import { test } from "node:test";
import { parseQuotaAxiSnapshot } from "../../src/adapters/opencode2/quota.ts";
import { assessUsage, assertAdmissionMatchesEvidence } from "../../src/domain/usage.ts";
import type { QuotaSnapshot, UsageAdmission, UsageSelection } from "../../src/domain/usage.ts";

const selection: UsageSelection = { provider: "codex", model: "gpt-5.1-codex", variant: "high" };

function snapshot(providers: QuotaSnapshot["providers"], uncertainty: string[] = []): QuotaSnapshot {
  return { source: "fixture", observedAt: 1, providers, uncertainty };
}

function known(percent: number) {
  return snapshot([{
    provider: "codex",
    state: { status: "fresh", stale: false },
    windows: [{ id: "weekly", label: "week", kind: "weekly", percentRemaining: percent }],
    quotaSemantics: {
      status: "known",
      effectiveAvailability: [{
        scope: "all_models", status: "known", effectivePercentRemaining: percent,
        boundedBy: ["weekly"], limitingWindowIds: ["weekly"],
      }],
    },
  }]);
}

test("measured healthy and low quota dispatch without changing the selection", () => {
  const healthy = assessUsage(known(21), selection);
  assert.equal(healthy.outcome, "healthy");
  assert.equal(healthy.decision, "dispatch");
  assert.match(healthy.rationale, /21% effective quota/);
  const low = assessUsage(known(20), selection);
  assert.equal(low.outcome, "low");
  assert.equal(low.decision, "dispatch");
  assert.match(low.rationale, /low-quota warning/);
  assert.match(low.rationale, /codex\/gpt-5\.1-codex \(variant high\)/);
  assert.match(low.rationale, /unchanged/);
});

test("exhausted, unknown, and unmeasurable evidence hold and never claim healthy", () => {
  const exhausted = assessUsage(known(0), selection);
  assert.equal(exhausted.outcome, "exhausted");
  assert.equal(exhausted.decision, "hold");

  const stale = assessUsage(snapshot([{
    provider: "codex", state: { status: "stale", stale: true, error: "token expired" },
  }]), selection);
  assert.equal(stale.outcome, "unknown");
  assert.equal(stale.decision, "hold");
  assert.ok(stale.uncertainty.some((entry) => /token expired/.test(entry)));

  const unknown = assessUsage(snapshot([{
    provider: "codex",
    state: { status: "fresh", stale: false },
    quotaSemantics: { status: "known", effectiveAvailability: [{ scope: "all_models", status: "unknown" }] },
  }]), selection);
  assert.equal(unknown.outcome, "unknown");
  assert.equal(unknown.decision, "hold");
  assert.notEqual(unknown.outcome, "healthy");

  const unmeasurable = assessUsage(snapshot([{
    provider: "codex",
    state: { status: "fresh", stale: false },
    quotaSemantics: { status: "unknown", effectiveAvailability: [], unresolvedWindowIds: ["weekly"] },
    windows: [{ id: "weekly", label: "week", kind: "weekly", percentRemaining: 50 }],
  }]), selection);
  assert.equal(unmeasurable.outcome, "unmeasurable");
  assert.equal(unmeasurable.decision, "hold");
  assert.ok(unmeasurable.uncertainty.some((entry) => /unresolved quota windows/.test(entry)));
});

test("missing or ambiguous account evidence is unmeasurable, never an account switch", () => {
  const missing = assessUsage(snapshot([]), selection);
  assert.equal(missing.outcome, "unmeasurable");
  assert.equal(missing.decision, "hold");
  assert.match(missing.rationale, /manual operator boundaries/);

  const multiple = assessUsage(snapshot([
    { provider: "codex", state: { status: "fresh", stale: false } },
    { provider: "codex", state: { status: "fresh", stale: false } },
  ]), selection);
  assert.equal(multiple.outcome, "unmeasurable");
  assert.equal(multiple.decision, "hold");
  assert.match(multiple.rationale, /does not choose an account/);
  assert.ok(multiple.uncertainty.some((entry) => /active service credential/.test(entry)));
});

test("an explicitly unknown quota cannot be relabeled healthy", () => {
  const quota = snapshot([{
    provider: "codex",
    state: { status: "fresh", stale: false },
    quotaSemantics: { status: "known", effectiveAvailability: [{ scope: "all_models", status: "unknown" }] },
  }]);
  const assessed = assessUsage(quota, selection);
  const admission: UsageAdmission = {
    schemaVersion: 1, taskID: "ses_test", ...selection, quota, ...assessed, createdAt: 1,
  };
  assert.equal(admission.outcome, "unknown");
  assert.throws(() => assertAdmissionMatchesEvidence({ ...admission, outcome: "healthy", decision: "dispatch" }),
    /does not match its quota evidence/);
  assert.doesNotThrow(() => assertAdmissionMatchesEvidence(admission));
});

test("quota-axi fixtures retain unknown and unmeasurable semantics", () => {
  const observedAt = 1;
  const unknown = parseQuotaAxiSnapshot({
    generatedAt: "2026-12-08T00:00:00.000Z",
    schemaVersion: 5,
    providers: [{
      provider: "codex",
      state: { status: "fresh", stale: false },
      windows: [{ id: "weekly", label: "week", kind: "weekly", resetText: "weekly" }],
      quotaSemantics: {
        status: "known",
        effectiveAvailability: [{ scope: "all_models", status: "unknown", boundedBy: ["weekly"] }],
      },
    }],
  }, "codex", observedAt, "quota-axi --json --no-credential-refresh --provider codex");
  assert.equal(assessUsage(unknown, selection).outcome, "unknown");
  assert.equal(assessUsage(unknown, selection).decision, "hold");

  const unmeasurable = parseQuotaAxiSnapshot({
    generatedAt: "2026-12-08T00:00:00.000Z",
    schemaVersion: 5,
    providers: [{
      provider: "openrouter",
      state: { status: "fresh", stale: false },
      windows: [{ id: "key-limit", label: "Key spend cap", kind: "credits", percentRemaining: 100 }],
      quotaSemantics: { status: "unknown", effectiveAvailability: [], unresolvedWindowIds: ["key-limit"] },
    }],
  }, "openrouter", observedAt);
  assert.equal(assessUsage(unmeasurable, { provider: "openrouter", model: "fixture" }).outcome, "unmeasurable");
  assert.equal(assessUsage(unmeasurable, { provider: "openrouter", model: "fixture" }).decision, "hold");

  const absent = parseQuotaAxiSnapshot({ schemaVersion: 5, providers: [] }, "codex", observedAt);
  assert.deepEqual(absent.providers, []);
  assert.equal(assessUsage(absent, selection).outcome, "unmeasurable");
});
test("availability for another model does not measure the selected model", () => {
  const result = assessUsage(snapshot([{
    provider: "codex",
    state: { status: "fresh", stale: false },
    quotaSemantics: {
      status: "known",
      effectiveAvailability: [{ scope: "model:another-model", status: "known", effectivePercentRemaining: 90 }],
    },
    windows: [{ id: "weekly", label: "week", kind: "weekly", percentRemaining: 90 }],
  }]), selection);
  assert.equal(result.outcome, "unmeasurable");
  assert.equal(result.decision, "hold");
  assert.match(result.rationale, /no effective availability scope applies/);
});
