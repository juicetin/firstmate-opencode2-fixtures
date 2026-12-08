import { decode } from "@toon-format/toon";
import { Schema } from "effect";
import { MERGE_QUEUE_BLOCKER } from "../../domain/merge-handoff.ts";
import type { ProjectRemote } from "../../domain/fleet-records.ts";
import { ReviewMismatchError } from "../../ports/workspace-provider.ts";
import type { ForgeReview, LandingPlan, LandingReceipt } from "../../ports/workspace-provider.ts";
import { command, git } from "./git.ts";

export interface GitHubRepositoryTarget {
  remote: string;
  url: string;
  repo: string;
}

export interface GitHubTarget {
  base: GitHubRepositoryTarget;
  head: GitHubRepositoryTarget;
}

type TargetInput = string | GitHubTarget;

const githubURL = /^(?:git@github\.com:|ssh:\/\/git@github\.com\/|https:\/\/github\.com\/)([\w.-]+)\/([\w.-]+?)(?:\.git)?$/;

export function parseGitHubRepository(url: string) {
  const match = githubURL.exec(url);
  return match?.[1] && match[2] ? `${match[1]}/${match[2]}` : undefined;
}

export function gitHubTarget(origin: string, pushRemote?: ProjectRemote): GitHubTarget {
  const repo = parseGitHubRepository(origin);
  if (!repo) throw new Error("PR landing requires a GitHub origin.");
  const base = { remote: "origin", url: origin, repo };
  if (!pushRemote) return { base, head: base };
  const headRepo = parseGitHubRepository(pushRemote.url);
  if (!headRepo) throw new Error("PR landing requires a GitHub fork push remote.");
  return { base, head: { remote: pushRemote.name, url: pushRemote.url, repo: headRepo } };
}

function normalizeTarget(input?: TargetInput): GitHubTarget | undefined {
  if (input === undefined) return undefined;
  if (typeof input !== "string") return input;
  return gitHubTarget(input);
}

const pullSchema = Schema.Struct({
  html_url: Schema.String,
  base: Schema.Struct({ ref: Schema.String, sha: Schema.String }),
  head: Schema.Struct({
    ref: Schema.String,
    sha: Schema.String,
    repo: Schema.Struct({ full_name: Schema.String }),
  }),
});
type GitHubPull = typeof pullSchema.Type;
const parsePull = Schema.decodeUnknownSync(pullSchema);
const parsePulls = Schema.decodeUnknownSync(Schema.Array(pullSchema));
const pullFields = "{html_url, base: {ref: .base.ref, sha: .base.sha}, head: {ref: .head.ref, sha: .head.sha, repo: {full_name: .head.repo.full_name}}}";
const pullDetailFields = "{html_url, state, draft, merged, merge_commit_sha, mergeable, mergeable_state, " +
  "base: {ref: .base.ref, sha: .base.sha, repo: {full_name: .base.repo.full_name}}, " +
  "head: {ref: .head.ref, sha: .head.sha, repo: {full_name: .head.repo.full_name}}}";
const details = Schema.Struct({
  ...pullSchema.fields,
  state: Schema.Literals(["open", "closed"]), draft: Schema.Boolean,
  merged: Schema.Boolean, merge_commit_sha: Schema.NullOr(Schema.String),
  mergeable: Schema.NullOr(Schema.Boolean), mergeable_state: Schema.String,
  base: Schema.Struct({ ...pullSchema.fields.base.fields, repo: Schema.Struct({ full_name: Schema.String }) }),
});
const required = Schema.Struct({ context: Schema.String, app_id: Schema.optionalKey(Schema.NullOr(Schema.Number)) });
const legacyProtection = Schema.Struct({
  protected: Schema.Boolean,
  protection: Schema.Struct({
    required_status_checks: Schema.Struct({ checks: Schema.Array(required), contexts: Schema.Array(Schema.String) }),
  }),
});
const branchRule = Schema.Struct({
  type: Schema.String,
  parameters: Schema.optionalKey(Schema.Struct({
    required_status_checks: Schema.optionalKey(Schema.Array(Schema.Struct({
      context: Schema.String, integration_id: Schema.optionalKey(Schema.Number),
    }))),
  })),
});
const checkRuns = Schema.Struct({
  total_count: Schema.Number,
  check_runs: Schema.Array(Schema.Struct({
    name: Schema.String, head_sha: Schema.String, status: Schema.String, conclusion: Schema.NullOr(Schema.String),
    app: Schema.NullOr(Schema.Number),
  })),
});
const pullReviews = Schema.Array(Schema.Struct({
  id: Schema.Number, state: Schema.String, user: Schema.NullOr(Schema.String), body: Schema.optionalKey(Schema.NullOr(Schema.String)),
}));
const pullComments = Schema.Array(Schema.Struct({
  id: Schema.Number, user: Schema.NullOr(Schema.String), path: Schema.String, body: Schema.String,
  line: Schema.NullOr(Schema.Number), original_line: Schema.NullOr(Schema.Number),
}));
const combinedStatus = Schema.Struct({
  sha: Schema.String, total_count: Schema.Number,
  statuses: Schema.Array(Schema.Struct({ context: Schema.String, state: Schema.String })),
});

async function api<S extends Schema.Codec<unknown, unknown, never, never>>(
  root: string, schema: S, path: string, ...args: string[]
): Promise<S["Type"]> {
  return Schema.decodeUnknownSync(schema)(decode(await command(root, "gh-axi", [
    "api", path, "--hostname", "github.com", "--full", ...args,
  ])));
}

async function pages<A>(
  root: string, schema: Schema.Codec<readonly A[], unknown, never, never>, path: string, jq: string,
): Promise<A[]> {
  const entries: A[] = [];
  for (let page = 1; page <= 50; page++) {
    const batch = await api(root, schema, `${path}?per_page=100&page=${page}`, "--jq", jq);
    entries.push(...batch);
    if (batch.length < 100) return entries;
  }
  throw new Error("GitHub review history is incomplete.");
}

function commandText(error: unknown) {
  if (typeof error !== "object" || error === null) return String(error);
  const record = error as Record<string, unknown>;
  return [error instanceof Error ? error.message : String(error),
    ...(["stdout", "stderr"] as const).flatMap((key) => typeof record[key] === "string" ? [record[key]] : [])]
    .join("\n");
}

const planWithoutRules = /Upgrade to GitHub Pro or make this repository public/;

// A private repository on a plan without branch rules cannot have a merge queue.
// gh-axi flattens every 403, so ask gh for the raw body only to classify that boundary.
async function branchRules(root: string, path: string) {
  const read = () => api(root, Schema.Array(branchRule), `${path}?per_page=100`, "--jq",
    "map({type} + (if .type == \"required_status_checks\" then {parameters: {required_status_checks: .parameters.required_status_checks}} else {} end))");
  try {
    return await read();
  } catch (error) {
    if (planWithoutRules.test(commandText(error))) return [];
    if (/FORBIDDEN|Insufficient permissions/.test(commandText(error))) {
      const raw = await command(root, "gh", ["api", `${path}?per_page=100`, "--hostname", "github.com"])
        .then(() => undefined, (readError: unknown) => commandText(readError));
      if (raw && planWithoutRules.test(raw)) return [];
    }
    throw error;
  }
}

const reviewFields = "map({id, state, user: .user.login, body})";

export async function readComments(root: string, plan: LandingPlan, expectedOrigin?: TargetInput) {
  const { path } = await pullDetail(root, plan, expectedOrigin);
  const [reviews, comments] = await Promise.all([
    pages(root, pullReviews, `${path}/reviews`, reviewFields),
    pages(root, pullComments, `${path}/comments`, "map({id, user: .user.login, path, line, original_line, body})"),
  ]);
  return [
    ...reviews.filter(({ body }) => body?.trim())
      .map(({ id, user, state, body }) => ({
        id: `review:${id}`, source: `GitHub review ${id} (${state}) by ${user ?? "unknown"}`, text: body!,
      })),
    ...comments.map(({ id, user, path: file, line, original_line, body }) => {
      const at = line !== null ? `:${line}` : original_line !== null ? `:${original_line} (outdated)` : "";
      return { id: `comment:${id}`, source: `GitHub comment ${id} by ${user ?? "unknown"} on ${file}${at}`, text: body };
    }),
  ];
}

async function repository(root: string, target: GitHubRepositoryTarget, verifyEffective: boolean) {
  const url = (await git(root, "config", "--get", `remote.${target.remote}.url`)).trim();
  const repo = parseGitHubRepository(url);
  if (!repo || repo.toLowerCase() !== target.repo.toLowerCase()) throw new Error("PR landing requires the recorded GitHub repository.");
  if (verifyEffective) {
    const effective = await Promise.all([
      git(root, "remote", "get-url", "--all", target.remote), git(root, "remote", "get-url", "--push", "--all", target.remote),
    ]);
    if (url !== target.url || effective.some((value) => value.trimEnd() !== target.url)) {
      throw new Error(`Effective GitHub ${target.remote} remote differs from the accepted project policy.`);
    }
  }
  return target;
}

async function resolveTarget(root: string, input?: TargetInput) {
  const target = normalizeTarget(input);
  if (target) {
    await repository(root, target.base, true);
    if (target.head.remote !== target.base.remote || target.head.url !== target.base.url) {
      await repository(root, target.head, true);
    }
    return target;
  }
  const url = (await git(root, "config", "--get", "remote.origin.url")).trim();
  const repo = parseGitHubRepository(url);
  if (!repo) throw new Error("PR landing requires a GitHub origin.");
  const base = { remote: "origin", url, repo };
  return { base, head: base };
}

function boundRepositories(plan: LandingPlan, target: GitHubTarget) {
  if (plan.baseRepository && plan.baseRepository.toLowerCase() !== target.base.repo.toLowerCase()) {
    throw new ReviewMismatchError("GitHub pull request base repository differs from the recorded project policy.");
  }
  if (plan.headRepository && plan.headRepository.toLowerCase() !== target.head.repo.toLowerCase()) {
    throw new ReviewMismatchError("GitHub pull request head repository differs from the recorded project policy.");
  }
  return { base: target.base.repo, head: plan.headRepository ?? target.head.repo };
}

function receipt(pull: GitHubPull, repo: string, plan: LandingPlan, headRepo: string): LandingReceipt {
  if (pull.base.ref !== plan.baseBranch || pull.head.ref !== plan.branch || pull.head.sha !== plan.workerHead ||
    pull.head.repo.full_name.toLowerCase() !== headRepo.toLowerCase() ||
    !pull.html_url.toLowerCase().startsWith(`https://github.com/${repo.toLowerCase()}/pull/`)) {
    throw new ReviewMismatchError("GitHub pull request does not match the recorded repository, base, and head.");
  }
  return {
    head: pull.head.sha, prURL: pull.html_url,
    ...(plan.baseRepository || plan.headRepository ? { headRepository: headRepo, baseRepository: repo } : {}),
  };
}

export async function findPull(root: string, plan: LandingPlan, expectedOrigin?: TargetInput): Promise<LandingReceipt | undefined> {
  const target = await resolveTarget(root, expectedOrigin);
  const { base: repo, head: headRepo } = boundRepositories(plan, target);
  const head = `${headRepo.split("/")[0]}:${plan.branch}`;
  const query = new URLSearchParams({ state: "all", head });
  const response = await command(root, "gh-axi", [
    "api", `/repos/${repo}/pulls?${query}`, "--hostname", "github.com", "--full", "--jq", `map(${pullFields})`,
  ]);
  const pulls = parsePulls(decode(response));
  if (pulls.length > 1) throw new Error("Multiple GitHub pull requests match the worker branch.");
  if (plan.previous && plan.previous.head !== plan.workerHead && pulls[0]?.head.sha === plan.previous.head) return;
  return pulls[0] && receipt(pulls[0], repo, plan, headRepo);
}

export async function openPull(root: string, plan: LandingPlan, expectedOrigin?: TargetInput): Promise<LandingReceipt> {
  if (plan.previous) return updatePull(root, plan, plan.previous, expectedOrigin);
  const target = await resolveTarget(root, expectedOrigin);
  const { base: repo, head: headRepo } = boundRepositories(plan, target);
  const remoteRef = `refs/heads/${plan.baseBranch}`;
  const assertRemote = async () => {
    const remote = (await git(root, "ls-remote", "--refs", target.base.remote, remoteRef)).trim();
    if (remote !== `${plan.baseHead}\t${remoteRef}`) throw new Error("GitHub base does not match the recorded base commit.");
  };
  await assertRemote();
  const nested = expectedOrigin === undefined ? undefined : target;
  const existing = await findPull(root, plan, nested);
  if (existing) return existing;
  const ref = `refs/heads/${plan.branch}`;
  if (ref === remoteRef) throw new Error("Refusing to publish directly to the target branch.");
  const remote = (await git(root, "ls-remote", "--refs", target.head.remote, ref)).trim();
  if (remote && remote !== `${plan.workerHead}\t${ref}`) throw new Error("The remote worker branch already exists at a different head.");
  if (!remote) await git(root, "push", "--porcelain", `--force-with-lease=${ref}:`, target.head.remote, `${plan.workerHead}:${ref}`);
  await assertRemote();
  const sameRepository = repo.toLowerCase() === headRepo.toLowerCase();
  const head = sameRepository ? plan.branch : `${headRepo.split("/")[0]}:${plan.branch}`;
  const created = await command(root, "gh-axi", [
    "api", "POST", `/repos/${repo}/pulls`, "--hostname", "github.com", "--full", "--jq", pullFields,
    "--field", `title=Firstmate: ${plan.branch}`,
    "--field", `body=Worker head: ${plan.workerHead}\nRecorded base: ${plan.baseHead}`,
    "--field", `base=${plan.baseBranch}`,
    "--field", `head=${head}`,
  ], 30_000);
  const pull = parsePull(decode(created));
  if (pull.base.sha !== plan.baseHead) throw new Error(`GitHub base moved during PR creation: ${pull.html_url}`);
  return receipt(pull, repo, plan, headRepo);
}

async function updatePull(root: string, plan: LandingPlan, previous: LandingReceipt, expectedOrigin?: TargetInput) {
  const target = await resolveTarget(root, expectedOrigin);
  const { base: repo, head: headRepo } = boundRepositories(plan, target);
  const nested = expectedOrigin === undefined ? undefined : target;
  const ref = `refs/heads/${plan.branch}`;
  if (!previous.prURL || plan.branch === plan.baseBranch) throw new Error("No recorded worker pull request can be updated.");
  const remote = (await git(root, "ls-remote", "--refs", target.head.remote, ref)).trim().split("\t")[0];
  if (remote !== previous.head && remote !== plan.workerHead) throw new Error("The remote worker branch moved outside Firstmate.");
  if (remote !== plan.workerHead) {
    const { pull } = await pullDetail(root,
      { ...plan, workerHead: previous.head, review: { url: previous.prURL, method: "squash" } }, nested);
    if (pull.state !== "open") throw new Error("The recorded pull request is closed.");
    await git(root, "merge-base", "--is-ancestor", previous.head, plan.workerHead);
    await git(root, "push", "--porcelain", `--force-with-lease=${ref}:${previous.head}`, target.head.remote, `${plan.workerHead}:${ref}`);
  }
  const updated = await findPull(root, plan, nested);
  if (updated?.prURL !== previous.prURL) throw new Error("GitHub has not confirmed the updated pull request head.");
  return updated;
}

async function pullDetail(root: string, plan: LandingPlan, expectedOrigin?: TargetInput) {
  if (!plan.review) throw new Error("Supply a recorded GitHub review.");
  const target = await resolveTarget(root, expectedOrigin);
  const { base: repo, head: headRepo } = boundRepositories(plan, target);
  const url = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/([1-9]\d*)$/.exec(plan.review.url);
  if (!url || url[1]?.toLowerCase() !== repo.toLowerCase()) throw new Error("This review is outside the authorized GitHub repository.");
  const path = `/repos/${repo}/pulls/${url[2]}`;
  const pull = await api(root, details, path, "--jq", pullDetailFields);
  receipt(pull, repo, plan, headRepo);
  if (pull.html_url.toLowerCase() !== plan.review.url.toLowerCase() || pull.base.repo.full_name.toLowerCase() !== repo.toLowerCase()) {
    throw new ReviewMismatchError("GitHub review no longer matches the recorded repository and pull request.");
  }
  return { pull, path, repo, headRepo };
}

export async function mergedPull(root: string, plan: LandingPlan, expectedOrigin?: TargetInput): Promise<LandingReceipt | undefined> {
  const { pull, repo, headRepo } = await pullDetail(root, plan, expectedOrigin);
  if (pull.state === "closed" && pull.merged && /^[a-f0-9]{40}$/.test(pull.merge_commit_sha ?? "")) {
    return {
      head: pull.merge_commit_sha!, prURL: pull.html_url,
      ...(plan.baseRepository || plan.headRepository ? { headRepository: headRepo, baseRepository: repo } : {}),
    };
  }
}

export async function readReview(root: string, plan: LandingPlan, expectedOrigin?: TargetInput): Promise<ForgeReview> {
  const { pull, path, repo, headRepo } = await pullDetail(root, plan, expectedOrigin);
  const result: ForgeReview = {
    url: pull.html_url, head: pull.head.sha,
    headRepository: pull.head.repo.full_name.toLowerCase(), headBranch: pull.head.ref,
    base: {
      repository: pull.base.repo.full_name.toLowerCase(), branch: pull.base.ref, sha: pull.base.sha,
    },
    mergedHead: pull.merged && /^[a-f0-9]{40}$/.test(pull.merge_commit_sha ?? "") ? pull.merge_commit_sha! : undefined,
    draft: pull.draft, open: pull.state === "open", mergeable: pull.mergeable === true, state: pull.mergeable_state,
    checks: [], blockers: [],
  };
  if (!result.open || result.draft || !result.mergeable || result.state !== "clean") {
    result.blockers.push(`GitHub state: ${pull.state}, ${pull.draft ? "draft" : "ready"}, ${pull.mergeable_state}.`);
    if (!result.open) return result;
  }
  const branch = encodeURIComponent(plan.baseBranch);
  const commit = `/repos/${headRepo}/commits/${plan.workerHead}`;
  const [reviews, runs, statuses, classic, rules] = await Promise.all([
    pages(root, pullReviews, `${path}/reviews`, reviewFields),
    api(root, checkRuns, `${commit}/check-runs?filter=latest&per_page=100`, "--jq",
      "{total_count, check_runs: [.check_runs[] | {name, head_sha, status, conclusion, app: .app.id}]}"),
    api(root, combinedStatus, `${commit}/status?per_page=100`, "--jq", "{sha, total_count, statuses: [.statuses[] | {context, state}]}"),
    api(root, legacyProtection, `/repos/${repo}/branches/${branch}`, "--jq", "{protected, protection: {required_status_checks: .protection.required_status_checks}}"),
    branchRules(root, `/repos/${repo}/rules/branches/${branch}`),
  ]);
  if (runs.total_count !== runs.check_runs.length || statuses.total_count !== statuses.statuses.length ||
    rules.length >= 100 || statuses.sha !== plan.workerHead || runs.check_runs.some(({ head_sha }) => head_sha !== plan.workerHead)) {
    throw new Error("GitHub checks or rules are incomplete or not at the approved head.");
  }
  const verdicts = new Map(reviews.filter(({ state }) => state !== "COMMENTED" && state !== "PENDING")
    .map(({ user, state }) => [user, state]));
  result.changesRequested = [...verdicts.values()].includes("CHANGES_REQUESTED");
  const good = new Set(["success", "neutral", "skipped"]);
  result.checks = [
    ...runs.check_runs.map((run) => ({
      name: run.name, result: run.status === "completed" ? run.conclusion ?? "unknown" : run.status,
      producer: run.app ?? undefined,
    })),
    ...statuses.statuses.map(({ context, state }) => ({ name: context, result: state })),
  ];
  const checks = classic.protection.required_status_checks;
  const contexts: (typeof required.Type)[] = [
    ...checks.checks,
    ...checks.contexts.filter((name) => !checks.checks.some(({ context }) => context === name)).map((context) => ({ context })),
  ];
  for (const rule of rules) {
    if (rule.type === "required_status_checks") {
      if (!rule.parameters?.required_status_checks) throw new Error("Required status rule did not return its check names.");
      contexts.push(...rule.parameters.required_status_checks.map(({ context, integration_id }) => ({ context, app_id: integration_id })));
    }
    if (rule.type === "merge_queue") result.blockers.push(MERGE_QUEUE_BLOCKER);
  }
  result.requiredChecks = contexts.map(({ context, app_id }) => ({ name: context, producer: app_id ?? undefined }));
  for (const check of result.checks) {
    if (!good.has(check.result)) result.blockers.push(`${check.name}: ${check.result}`);
  }
  for (const check of contexts) {
    if (!result.checks.some(({ name, producer, result }) => name === check.context && good.has(result) &&
      (check.app_id == null || check.app_id === -1 || check.app_id === producer))) {
      result.blockers.push(`Required check missing at this head: ${check.context}`);
    }
  }
  return result;
}

export async function mergePull(root: string, plan: LandingPlan, expectedOrigin?: TargetInput): Promise<LandingReceipt> {
  const review = await readReview(root, plan, expectedOrigin);
  if (review.mergedHead) {
    const target = await resolveTarget(root, expectedOrigin);
    const { base: repo, head: headRepo } = boundRepositories(plan, target);
    return {
      head: review.mergedHead, prURL: review.url,
      ...(plan.baseRepository || plan.headRepository ? { headRepository: headRepo, baseRepository: repo } : {}),
    };
  }
  if (review.blockers.length) throw new Error(review.blockers.join("; "));
  if (review.changesRequested && !plan.review?.acknowledgedChanges) throw new Error("A reviewer requested changes.");
  const { path, pull } = await pullDetail(root, plan, expectedOrigin);
  if (pull.state !== "open" || pull.draft || !pull.mergeable || pull.mergeable_state !== "clean") {
    throw new Error("GitHub review state changed after the check read.");
  }
  const response = Schema.decodeUnknownSync(Schema.Struct({ merged: Schema.Boolean, sha: Schema.String }))(
    decode(await command(root, "gh-axi", [
      "api", "PUT", `${path}/merge`, "--hostname", "github.com", "--full", "--jq", "{merged, sha}",
      "--field", `sha=${plan.workerHead}`, "--field", `merge_method=${plan.review!.method}`,
    ])),
  );
  const receipt = await mergedPull(root, plan, expectedOrigin);
  if (!response.merged || receipt?.head !== response.sha) throw new Error("GitHub did not confirm the requested merge commit.");
  return receipt;
}
