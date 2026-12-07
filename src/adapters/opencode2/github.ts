import { decode } from "@toon-format/toon";
import { Schema } from "effect";
import type { LandingPlan, LandingReceipt } from "../../ports/workspace-provider.ts";
import { command, git } from "./git.ts";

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

async function origin(root: string) {
  const url = (await git(root, "config", "--get", "remote.origin.url")).trim();
  const match = /^(?:git@github\.com:|ssh:\/\/git@github\.com\/|https:\/\/github\.com\/)([\w.-]+)\/([\w.-]+?)(?:\.git)?$/.exec(url);
  if (!match?.[1] || !match[2]) throw new Error("PR landing requires a GitHub origin.");
  return { owner: match[1], repo: `${match[1]}/${match[2]}` };
}

function receipt(pull: GitHubPull, repo: string, plan: LandingPlan): LandingReceipt {
  if (pull.base.ref !== plan.baseBranch || pull.head.ref !== plan.branch || pull.head.sha !== plan.workerHead ||
    pull.head.repo.full_name.toLowerCase() !== repo.toLowerCase() ||
    !pull.html_url.toLowerCase().startsWith(`https://github.com/${repo.toLowerCase()}/pull/`)) {
    throw new Error("GitHub pull request does not match the recorded repository, base, and head.");
  }
  return { head: pull.head.sha, prURL: pull.html_url };
}

export async function findPull(root: string, plan: LandingPlan): Promise<LandingReceipt | undefined> {
  const { owner, repo } = await origin(root);
  const query = new URLSearchParams({ state: "all", head: `${owner}:${plan.branch}` });
  const response = await command(root, "gh-axi", [
    "api", `/repos/${repo}/pulls?${query}`, "--full", "--jq", `map(${pullFields})`,
  ]);
  const pulls = parsePulls(decode(response));
  if (pulls.length > 1) throw new Error("Multiple GitHub pull requests match the worker branch.");
  return pulls[0] && receipt(pulls[0], repo, plan);
}

export async function openPull(root: string, plan: LandingPlan): Promise<LandingReceipt> {
  const { repo } = await origin(root);
  const remoteRef = `refs/heads/${plan.baseBranch}`;
  const assertRemote = async () => {
    const remote = (await git(root, "ls-remote", "--refs", "origin", remoteRef)).trim();
    if (remote !== `${plan.baseHead}\t${remoteRef}`) throw new Error("GitHub base does not match the recorded base commit.");
  };
  await assertRemote();
  const existing = await findPull(root, plan);
  if (existing) return existing;
  await git(root, "push", "--porcelain", "origin", `${plan.workerHead}:refs/heads/${plan.branch}`);
  await assertRemote();
  const created = await command(root, "gh-axi", [
    "api", "POST", `/repos/${repo}/pulls`, "--full", "--jq", pullFields,
    "--field", `title=Firstmate: ${plan.branch}`,
    "--field", `body=Worker head: ${plan.workerHead}\nRecorded base: ${plan.baseHead}`,
    "--field", `base=${plan.baseBranch}`,
    "--field", `head=${plan.branch}`,
  ], 30_000);
  const pull = parsePull(decode(created));
  if (pull.base.sha !== plan.baseHead) throw new Error(`GitHub base moved during PR creation: ${pull.html_url}`);
  return receipt(pull, repo, plan);
}
