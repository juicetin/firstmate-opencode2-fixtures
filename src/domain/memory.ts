export type MemoryTier = "pinned" | "aging" | "perishable";

export interface MemoryNote {
  key: string;
  text: string;
  updatedAt: number;
  tier?: MemoryTier;
  reinforcedAt?: string;
  passes?: number;
  grace?: boolean;
  source?: string;
}

export interface ArchivedMemory extends MemoryNote {
  scope: string;
  tier: MemoryTier;
  archivedAt: number;
  reason: string;
}

export interface MemoryEvidence {
  project?: string;
  key: string;
  evidence: string;
}

export interface MemoryScope {
  scope: string;
  defaultTier: MemoryTier;
  notes: readonly MemoryNote[];
}

export interface MemoryScopeReport {
  scope: string;
  entries: number;
  estimatedTokens: number;
}

export interface MemoryBudgetReport {
  budget: number;
  estimatedTokens: number;
  overBudget: boolean;
  shortfall: number;
  scopes: MemoryScopeReport[];
  floor: { scope: string; key: string; tier: MemoryTier; reason: string }[];
}

export interface CurationResult {
  scopes: MemoryScope[];
  archived: ArchivedMemory[];
  actions: { scope: string; key: string; action: "unchanged" | "rewritten" | "archived"; reason?: string }[];
  budget: MemoryBudgetReport;
}

const marker = /<!--([ap]):(\d{4}-\d{2}-\d{2})(?:\/(\d+))?-->|<!--(P|g)-->/g;
const dayMs = 24 * 60 * 60 * 1_000;

export function isoDay(now: number) {
  return new Date(now).toISOString().slice(0, 10);
}

export function estimateTokens(text: string) {
  return Math.ceil(Buffer.byteLength(text, "utf8") / 3);
}

export function noteCost(note: Pick<MemoryNote, "key" | "text">) {
  return estimateTokens(`- ${note.key}: ${note.text}\n`);
}

export function parseMarkers(text: string) {
  let tier: MemoryTier | undefined;
  let reinforcedAt: string | undefined;
  let passes: number | undefined;
  let grace: boolean | undefined;
  for (const match of text.matchAll(marker)) {
    if (match[4] === "P") tier = "pinned";
    else if (match[4] === "g") grace = true;
    else {
      tier = match[1] === "a" ? "aging" : "perishable";
      reinforcedAt = match[2];
      passes = match[3] === undefined ? 0 : Number(match[3]);
    }
  }
  return { tier, reinforcedAt, passes, grace: grace === true };
}

function stripMarkers(text: string) {
  return text.replace(marker, "").replace(/[ \t]+$/gm, "").trimEnd();
}

function stamp(text: string, tier: MemoryTier, day: string, passes: number | undefined, defaultTier: MemoryTier, grace = false) {
  const body = stripMarkers(text);
  if (grace) return `${body} <!--g-->`;
  if (tier === "pinned") return defaultTier === "pinned" ? body : `${body} <!--P-->`;
  const suffix = passes ? `/${passes}` : "";
  return `${body} <!--${tier === "aging" ? "a" : "p"}:${day}${suffix}-->`;
}

export function normalizeNote(
  note: MemoryNote, defaultTier: MemoryTier, now: number, reset = false,
): MemoryNote {
  const parsed = parseMarkers(note.text);
  const tier = reset ? note.tier ?? parsed.tier ?? defaultTier : parsed.tier ?? note.tier ?? defaultTier;
  const grace = reset ? note.grace === true : parsed.grace || note.grace === true;
  const reinforcedAt = grace ? undefined : reset
    ? note.reinforcedAt ?? (tier === "pinned" ? undefined : isoDay(now))
    : parsed.reinforcedAt ?? note.reinforcedAt ?? (tier === "pinned" ? undefined : isoDay(now));
  const passes = grace ? 0 : reset ? note.passes ?? 0 : parsed.passes ?? note.passes ?? 0;
  const text = grace
    ? stamp(note.text, tier, isoDay(now), passes, defaultTier, true)
    : stamp(note.text, tier, reinforcedAt ?? isoDay(now), passes, defaultTier);
  return { ...note, text, tier, reinforcedAt, passes, grace: grace || undefined };
}

export function effectiveTier(note: MemoryNote, defaultTier: MemoryTier): MemoryTier {
  return parseMarkers(note.text).tier ?? note.tier ?? defaultTier;
}

export function memoryLine(note: Pick<MemoryNote, "key" | "text">) {
  return `- ${note.key}: ${note.text}`;
}

function ageDays(day: string, now: number) {
  const then = Date.parse(`${day}T00:00:00.000Z`);
  return Number.isFinite(then) ? Math.floor((now - then) / dayMs) : 0;
}

function evidenceFor(evidence: readonly MemoryEvidence[], scope: string, key: string) {
  return evidence.find((entry) => entry.key === key &&
    (scope === "operator" ? entry.project === undefined : entry.project === scope));
}

export function curateMemory(
  scopes: readonly MemoryScope[], options: {
    now: number;
    budget: number;
    passHorizon: boolean;
    evidence?: readonly MemoryEvidence[];
  },
): CurationResult {
  const evidence = options.evidence ?? [];
  const archived: ArchivedMemory[] = [];
  const actions: CurationResult["actions"] = [];
  const keptScopes: MemoryScope[] = scopes.map((scope) => {
    const kept: MemoryNote[] = [];
    for (const original of scope.notes) {
      const parsed = parseMarkers(original.text);
      const tier = effectiveTier(original, scope.defaultTier);
      const reinforcedAt = parsed.reinforcedAt ?? original.reinforcedAt;
      const passes = parsed.passes ?? original.passes ?? 0;
      const grace = parsed.grace || original.grace === true;
      const proof = evidenceFor(evidence, scope.scope, original.key);
      let note: MemoryNote = { ...original, tier, reinforcedAt, passes, grace: grace || undefined };
      let action: CurationResult["actions"][number]["action"] = "unchanged";
      let reason: string | undefined;
      if (proof) {
        if (!proof.evidence.trim()) throw new Error(`Reinforcement for ${original.key} needs independent session evidence.`);
        note = normalizeNote({ ...note, reinforcedAt: isoDay(options.now), passes: 0, grace: undefined },
          scope.defaultTier, options.now, true);
        action = "rewritten";
      } else if (tier !== "pinned") {
        if (grace) {
          reason = "legacy-unvalidated";
        } else if (!reinforcedAt) {
          note = normalizeNote({ ...note, grace: true }, scope.defaultTier, options.now);
          action = "rewritten";
        } else {
          const nextPasses = options.passHorizon ? passes + 1 : passes;
          const days = ageDays(reinforcedAt, options.now);
          const passStale = options.passHorizon &&
            (tier === "aging" ? nextPasses >= 10 : nextPasses >= 3);
          const dateStale = tier === "aging" ? days >= 30 : days >= 7;
          if (passStale || dateStale) {
            reason = passStale && !dateStale ? `unreinforced ${nextPasses}p` : `unreinforced ${days}d`;
          } else if (options.passHorizon && nextPasses !== passes) {
            note = normalizeNote({ ...note, passes: nextPasses }, scope.defaultTier, options.now, true);
            action = "rewritten";
          }
        }
      }
      if (reason) {
        archived.push({
          ...note, scope: scope.scope, tier, reinforcedAt, passes, grace: grace || undefined,
          archivedAt: options.now, reason,
        });
        actions.push({ scope: scope.scope, key: original.key, action: "archived", reason });
      } else {
        kept.push(note);
        actions.push({ scope: scope.scope, key: original.key, action });
      }
    }
    return { ...scope, notes: kept };
  });
  const budget = budgetReport(keptScopes, options.budget);
  if (budget.overBudget) {
    const candidates = keptScopes.flatMap((scope) => scope.notes.map((note) => ({ scope, note })))
      .filter(({ scope, note }) => effectiveTier(note, scope.defaultTier) === "aging" &&
        !(parseMarkers(note.text).grace || note.grace) && !!note.reinforcedAt)
      .sort((a, b) => (a.note.reinforcedAt ?? "").localeCompare(b.note.reinforcedAt ?? "") ||
        a.scope.scope.localeCompare(b.scope.scope) || a.note.key.localeCompare(b.note.key));
    for (const candidate of candidates) {
      if (!budget.overBudget) break;
      const scope = keptScopes.find(({ scope }) => scope === candidate.scope.scope)!;
      scope.notes = scope.notes.filter((note) => note.key !== candidate.note.key);
      archived.push({
        ...candidate.note, scope: scope.scope, tier: "aging", archivedAt: options.now, reason: "budget oldest-first",
      });
      actions.push({ scope: scope.scope, key: candidate.note.key, action: "archived", reason: "budget oldest-first" });
      const next = budgetReport(keptScopes, options.budget);
      budget.estimatedTokens = next.estimatedTokens;
      budget.overBudget = next.overBudget;
      budget.shortfall = next.shortfall;
      budget.scopes = next.scopes;
      budget.floor = next.floor;
    }
  }
  return { scopes: keptScopes, archived, actions, budget };
}

export function budgetReport(scopes: readonly MemoryScope[], budget: number): MemoryBudgetReport {
  const scopeReports = scopes.map((scope) => ({
    scope: scope.scope, entries: scope.notes.length,
    estimatedTokens: scope.notes.reduce((total, note) => total + noteCost(note), 0),
  }));
  const estimatedTokens = scopeReports.reduce((total, scope) => total + scope.estimatedTokens, 0);
  const floor = scopes.flatMap((scope) => scope.notes.flatMap((note) => {
    const tier = effectiveTier(note, scope.defaultTier);
    const grace = parseMarkers(note.text).grace || note.grace === true;
    return tier === "pinned" || grace
      ? [{ scope: scope.scope, key: note.key, tier, reason: grace ? "pending legacy validation" : "pinned" }]
      : [];
  }));
  return {
    budget, estimatedTokens, overBudget: estimatedTokens > budget,
    shortfall: Math.max(0, estimatedTokens - budget), scopes: scopeReports, floor,
  };
}

export function memoryContext(title: string, scopes: readonly MemoryScope[], budget: number) {
  const notes = scopes.flatMap((scope) => scope.notes.map((note) => ({ scope: scope.scope, note })));
  if (!notes.length) return;
  const lines: string[] = [];
  let used = 0;
  for (const { scope, note } of notes) {
    const line = scope === "operator" ? memoryLine(note) : `- [${scope}] ${note.key}: ${note.text}`;
    const cost = estimateTokens(`${line}\n`);
    if (used + cost > budget) continue;
    used += cost;
    lines.push(line);
  }
  return [
    title,
    ...lines,
    ...(lines.length < notes.length ? [`[${notes.length - lines.length} notes omitted by the startup memory budget; list them with fleet_stow.]`] : []),
  ].join("\n");
}
