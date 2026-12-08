import type { ModelSelection } from "../ports/agent-runtime.ts";

/** Below this measured percentage, a dispatch is still allowed but carries a low-quota warning. */
export const LOW_QUOTA_PERCENT = 20;

export type UsageOutcome = "healthy" | "low" | "exhausted" | "unknown" | "unmeasurable";
export type AdmissionDecision = "dispatch" | "hold";

export interface QuotaWindowSnapshot {
  id?: string;
  label?: string;
  kind?: string;
  percentRemaining?: number;
  resetsAt?: string;
  [key: string]: unknown;
}

export interface QuotaAvailabilitySnapshot {
  scope?: string;
  status?: string;
  effectivePercentRemaining?: number;
  boundedBy?: string[];
  limitingWindowIds?: string[];
  [key: string]: unknown;
}

export interface QuotaProviderSnapshot {
  provider?: string;
  state?: {
    status?: string;
    stale?: boolean;
    error?: string;
    authStatus?: string;
    [key: string]: unknown;
  };
  quotaSemantics?: {
    status?: string;
    effectiveAvailability?: QuotaAvailabilitySnapshot[];
    unresolvedWindowIds?: string[];
    [key: string]: unknown;
  };
  windows?: QuotaWindowSnapshot[];
  [key: string]: unknown;
}

/** Read-only evidence. It never contains account credentials or a credential-selection instruction. */
export interface QuotaSnapshot {
  source: string;
  command?: string;
  generatedAt?: string;
  observedAt: number;
  providers: readonly QuotaProviderSnapshot[];
  uncertainty: readonly string[];
}

export interface UsageSelection {
  provider: string;
  model: string;
  variant?: string;
}

export interface UsageAdmission {
  schemaVersion: 1;
  taskID: string;
  provider?: string;
  model?: string;
  variant?: string;
  quota: QuotaSnapshot;
  outcome: UsageOutcome;
  decision: AdmissionDecision;
  rationale: string;
  uncertainty: readonly string[];
  createdAt: number;
}

export interface UsageAssessment {
  outcome: UsageOutcome;
  decision: AdmissionDecision;
  rationale: string;
  uncertainty: readonly string[];
}

export function selectionOf(model: ModelSelection | undefined): UsageSelection | undefined {
  if (!model) return;
  return { provider: model.providerID, model: model.id, ...(model.variant !== undefined ? { variant: model.variant } : {}) };
}

function label(selection: UsageSelection | undefined) {
  if (!selection) return "the unselected runtime model";
  return `${selection.provider}/${selection.model}${selection.variant !== undefined ? ` (variant ${selection.variant})` : ""}`;
}

function finitePercent(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100 ? value : undefined;
}

function measuredOutcome(percent: number, threshold: number): UsageOutcome {
  if (percent <= 0) return "exhausted";
  return percent <= threshold ? "low" : "healthy";
}

function decisionFor(outcome: UsageOutcome): AdmissionDecision {
  return outcome === "healthy" || outcome === "low" ? "dispatch" : "hold";
}

function uncertaintyFromAvailability(availability: QuotaAvailabilitySnapshot) {
  const uncertainty: string[] = [];
  for (const field of ["pace", "runway", "selection"] as const) {
    const value = availability[field];
    if (typeof value !== "object" || value === null) continue;
    const status = "status" in value ? value.status : undefined;
    if (status !== "unknown") continue;
    const ids = Object.entries(value)
      .filter(([key, entry]) => key.endsWith("Ids") && Array.isArray(entry) && entry.length)
      .map(([key, entry]) => `${field}.${key}=${(entry as unknown[]).join(",")}`);
    uncertainty.push(`quota ${field} is unknown${ids.length ? ` (${ids.join("; ")})` : ""}`);
  }
  return uncertainty;
}

function windowsForModel(windows: readonly QuotaWindowSnapshot[], model: string) {
  return windows.filter((window) => {
    const id = typeof window.id === "string" ? window.id : "";
    return !id.startsWith("model:") || id === `model:${model}`;
  });
}

function fromWindows(windows: readonly QuotaWindowSnapshot[], model: string) {
  const relevant = windowsForModel(windows, model);
  if (!relevant.length) return { unmeasurable: "no quota window applies to the selected model" };
  const missing = relevant.filter((window) => finitePercent(window.percentRemaining) === undefined);
  if (missing.length) {
    return {
      unmeasurable: `quota window ${missing.map((window) => window.id ?? "unknown").join(", ")} has no measurable percent remaining`,
    };
  }
  const percent = Math.min(...relevant.map((window) => finitePercent(window.percentRemaining)!));
  return { percent, scope: relevant.map((window) => window.id ?? "unknown").join(",") };
}

function fromAvailability(snapshot: QuotaProviderSnapshot, model: string) {
  const availability = snapshot.quotaSemantics?.effectiveAvailability;
  if (!Array.isArray(availability)) return { none: true as const };
  if (!availability.length) return { none: true as const };
  const exact = availability.filter((entry) => entry.scope === `model:${model}`);
  const selected = exact.length ? exact : availability.filter((entry) => entry.scope === "all_models");
  if (!selected.length) {
    return { unmeasurable: `no effective availability scope applies to model ${model}` };
  }
  if (selected.some((entry) => entry.status === "unknown")) {
    return {
      unknown: `quota evidence reports ${selected.map((entry) => entry.scope ?? "unknown").join(", ")} as unknown`,
      uncertainty: selected.flatMap(uncertaintyFromAvailability),
    };
  }
  if (selected.some((entry) => entry.status !== "known")) {
    return { unknown: `quota evidence has unsupported availability status for ${selected.map((entry) => entry.scope ?? "unknown").join(", ")}` };
  }
  const percents = selected.map((entry) => finitePercent(entry.effectivePercentRemaining));
  if (percents.some((percent) => percent === undefined)) {
    return { unmeasurable: `quota availability for ${selected.map((entry) => entry.scope ?? "unknown").join(", ")} has no measurable percent remaining` };
  }
  const percent = Math.min(...percents as number[]);
  const boundedBy = [...new Set(selected.flatMap((entry) => entry.limitingWindowIds ?? entry.boundedBy ?? []))];
  return {
    percent,
    scope: selected.map((entry) => entry.scope ?? "unknown").join(","),
    boundedBy,
    uncertainty: selected.flatMap(uncertaintyFromAvailability),
  };
}

/**
 * Pure, conservative admission policy. Only a measured percentage above zero can dispatch.
 * Unknown and unmeasurable evidence always holds, and can never be represented as healthy.
 */
export function assessUsage(
  snapshot: QuotaSnapshot,
  selection: UsageSelection | undefined,
  threshold = LOW_QUOTA_PERCENT,
): UsageAssessment {
  const uncertainty = [...snapshot.uncertainty];
  const target = label(selection);
  if (!selection) {
    uncertainty.push("No explicit provider/model/variant was selected for this task.");
    return {
      outcome: "unmeasurable",
      decision: "hold",
      rationale: `Hold: ${target} has no measurable quota. Select an explicit model; OC2 does not choose a fallback model or variant.`,
      uncertainty,
    };
  }
  if (!Number.isFinite(threshold) || threshold < 0 || threshold >= 100) {
    throw new Error("The low-quota threshold must be at least 0 and less than 100.");
  }
  const matching = snapshot.providers.filter((entry) => entry.provider === selection.provider);
  if (!matching.length) {
    uncertainty.push(`No provider entry for ${selection.provider} was present in ${snapshot.source} evidence.`);
    return {
      outcome: "unmeasurable",
      decision: "hold",
      rationale: `Hold: quota for ${target} is unmeasurable because ${snapshot.source} returned no evidence for provider ${selection.provider}. The provider account and credential are manual operator boundaries.`,
      uncertainty,
    };
  }
  if (matching.length > 1) {
    uncertainty.push(`${matching.length} account entries for ${selection.provider} were present; the active service credential is not identified.`);
    return {
      outcome: "unmeasurable",
      decision: "hold",
      rationale: `Hold: quota for ${target} is unmeasurable because ${matching.length} ${selection.provider} account entries were reported and OC2 does not choose an account. Resolve the active credential manually.`,
      uncertainty,
    };
  }
  const entry = matching[0]!;
  const state = entry.state;
  if (!state || state.stale === true || state.status !== "fresh") {
    const status = state?.status ?? "missing";
    uncertainty.push(`provider state is ${status}${state?.error ? `: ${state.error}` : ""}${state?.authStatus ? ` (${state.authStatus})` : ""}`);
    return {
      outcome: "unknown",
      decision: "hold",
      rationale: `Hold: quota for ${target} is unknown because the provider state is ${status}. Unknown quota is not treated as healthy.`,
      uncertainty,
    };
  }

  const availability = fromAvailability(entry, selection.model);
  if (entry.quotaSemantics?.status !== undefined && entry.quotaSemantics.status !== "known" &&
    entry.quotaSemantics.status !== "unknown") {
    uncertainty.push(`quota semantics status is ${entry.quotaSemantics.status}.`);
    return {
      outcome: "unknown",
      decision: "hold",
      rationale: `Hold: quota for ${target} is unknown because the provider reports an unsupported quota-semantics status. Unknown quota is not treated as healthy.`,
      uncertainty,
    };
  }
  if (entry.quotaSemantics?.status === "unknown" && !("none" in availability)) {
    uncertainty.push("quota semantics status is unknown even though an availability entry is present; the evidence is inconsistent.");
    return {
      outcome: "unknown",
      decision: "hold",
      rationale: `Hold: quota for ${target} is unknown because the provider's quota semantics are unknown. Unknown quota is not treated as healthy.`,
      uncertainty,
    };
  }
  if ("unknown" in availability) {
    uncertainty.push(availability.unknown ?? "quota evidence is unknown", ...(availability.uncertainty ?? []));
    return {
      outcome: "unknown",
      decision: "hold",
      rationale: `Hold: quota for ${target} is unknown. Unknown quota is not treated as healthy; resolve it with readable provider evidence or a manual account/credential change.`,
      uncertainty,
    };
  }
  if ("unmeasurable" in availability) {
    uncertainty.push(availability.unmeasurable ?? "no measurable quota percentage");
    return {
      outcome: "unmeasurable",
      decision: "hold",
      rationale: `Hold: quota for ${target} is unmeasurable: ${availability.unmeasurable}. No healthy quota is assumed.`,
      uncertainty,
    };
  }

  let measured: { percent?: number; scope?: string; boundedBy?: string[]; uncertainty?: string[]; unmeasurable?: string };
  if ("none" in availability) {
    if (entry.quotaSemantics?.status === "unknown") {
      uncertainty.push("quota semantics report the provider's effective availability as unknown.");
      if (entry.quotaSemantics.unresolvedWindowIds?.length) {
        uncertainty.push(`unresolved quota windows: ${entry.quotaSemantics.unresolvedWindowIds.join(", ")}`);
      }
      return {
        outcome: "unmeasurable",
        decision: "hold",
        rationale: `Hold: quota for ${target} is unmeasurable because no effective availability can be derived from the provider evidence. No healthy quota is assumed.`,
        uncertainty,
      };
    }
    measured = fromWindows(entry.windows ?? [], selection.model);
  } else {
    measured = availability;
  }
  if (measured.unmeasurable || measured.percent === undefined) {
    const reason = measured.unmeasurable ?? "no measurable quota percentage";
    uncertainty.push(reason);
    return {
      outcome: "unmeasurable",
      decision: "hold",
      rationale: `Hold: quota for ${target} is unmeasurable: ${reason}. No healthy quota is assumed.`,
      uncertainty,
    };
  }
  uncertainty.push(...(measured.uncertainty ?? []));
  const outcome = measuredOutcome(measured.percent, threshold);
  const decision = decisionFor(outcome);
  const scope = measured.scope ? ` scope ${measured.scope}` : "";
  const bounded = measured.boundedBy?.length ? ` (limiting windows: ${measured.boundedBy.join(", ")})` : "";
  if (outcome === "healthy") {
    return {
      outcome,
      decision,
      rationale: `Dispatch: ${target} has ${measured.percent}% effective quota remaining${scope}${bounded}.`,
      uncertainty,
    };
  }
  if (outcome === "low") {
    return {
      outcome,
      decision,
      rationale: `Dispatch with low-quota warning: ${target} has ${measured.percent}% effective quota remaining${scope}${bounded}, at or below the ${threshold}% threshold. The selected model and variant are unchanged; no account or credential was switched.`,
      uncertainty,
    };
  }
  return {
    outcome,
    decision,
    rationale: `Hold: ${target} has ${measured.percent}% effective quota remaining${scope}${bounded}. Restore quota or change the selected route manually; OC2 does not switch accounts, credentials, models, or variants.`,
    uncertainty,
  };
}

/** Reject a record whose decision or outcome does not match its retained evidence. */
export function assertAdmissionMatchesEvidence(admission: UsageAdmission, threshold = LOW_QUOTA_PERCENT) {
  const selection = admission.provider !== undefined && admission.model !== undefined
    ? { provider: admission.provider, model: admission.model, ...(admission.variant !== undefined ? { variant: admission.variant } : {}) }
    : undefined;
  const expected = assessUsage(admission.quota, selection, threshold);
  if (admission.outcome !== expected.outcome || admission.decision !== expected.decision) {
    throw new Error(`Usage admission ${admission.taskID} does not match its quota evidence.`);
  }
}