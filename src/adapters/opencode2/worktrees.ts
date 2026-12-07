import type { Plugin } from "@opencode/plugin";
import { lstat } from "node:fs/promises";
import { basename } from "node:path";
import type { LandingPlan, ValidationResult, WorkspaceProvider, WorkspaceState } from "../../ports/workspace-provider.ts";
import { command, exitCode, git, gitBoolean } from "./git.ts";
import { findPull, mergedPull, mergePull, openPull, readComments, readReview } from "./github.ts";

const fields = (output: string) => output.split("\0").filter(Boolean);
type WorkspaceContext = {
  vcs: Pick<Plugin.Context["vcs"], "get" | "status">;
  worktree: Pick<Plugin.Context["worktree"], "create" | "list" | "refresh" | "remove">;
};
type StatusClient = { vcs: Pick<WorkspaceContext["vcs"], "status"> };

export class OpenCode2Worktrees implements WorkspaceProvider {
  private readonly root: string;
  private readonly projectID: string;
  private readonly ctx: WorkspaceContext;

  private readonly crossLocationClient?: () => Promise<StatusClient>;
  private readonly origin?: string;
  private readonly upstream?: string;

  constructor(ctx: WorkspaceContext, scope: { repoRoot: string; projectID: string; origin?: string; upstream?: string }, crossLocationClient?: () => Promise<StatusClient>) {
    this.ctx = ctx;
    this.root = scope.repoRoot;
    this.projectID = scope.projectID;
    this.crossLocationClient = crossLocationClient;
    this.origin = scope.origin;
    this.upstream = scope.upstream;
  }

  async defaultBranch() {
    const result = await this.ctx.vcs.get({ location: { directory: this.root } });
    return result.data.branch.default ?? result.data.branch.current;
  }

  async baseHead(branch: string) {
    if (!/^[\w][\w./-]{0,179}$/.test(branch)) throw new Error("Invalid base_branch.");
    const ref = `refs/heads/${branch}`;
    if (!await gitBoolean(this.root, "check-ref-format", ref)) throw new Error("Invalid base_branch.");
    return (await git(this.root, "rev-parse", "--verify", `${ref}^{commit}`)).trim();
  }

  async create(slug: string, branch: string, baseHead: string) {
    const { directory } = await this.ctx.worktree.create({
      projectID: this.projectID, from: this.root, name: slug, branch: baseHead,
    });
    return this.attach(directory, branch, baseHead);
  }

  async find(slug: string, branch: string, baseHead: string) {
    await this.ctx.worktree.refresh({ projectID: this.projectID });
    const inventory = await this.ctx.worktree.list({ projectID: this.projectID });
    const candidates = inventory.filter(({ directory, strategy }) =>
      directory !== this.root && strategy === "git" && basename(directory) === slug);
    if (candidates.length > 1) throw new Error("More than one native worktree matches the worker.");
    const entry = candidates[0];
    return entry && this.attach(entry.directory, branch, baseHead);
  }

  async inspect(directory: string, baseHead: string): Promise<WorkspaceState | undefined> {
    if (!await this.registered(directory)) return;
    const [status, branch, head, porcelain, paths, count, commits, descendsFromBase] = await Promise.all([
      this.workingStatus(directory),
      git(directory, "branch", "--show-current"),
      git(directory, "rev-parse", "--verify", "HEAD"),
      git(directory, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"),
      git(directory, "diff", "--name-only", "--no-renames", "-z", baseHead, "--"),
      git(directory, "rev-list", "--count", `${baseHead}..HEAD`),
      git(directory, "log", "-30", "--format=%H %s", `${baseHead}..HEAD`),
      gitBoolean(directory, "merge-base", "--is-ancestor", baseHead, "HEAD"),
    ]);
    const currentBranch = branch.trim();
    if (!currentBranch) throw new Error("Worker HEAD is detached.");
    const confirmedHead = (await git(directory, "rev-parse", "--verify", "HEAD")).trim();
    if (confirmedHead !== head.trim()) throw new Error("Worker HEAD changed while Git state was being read.");
    return {
      directory, branch: currentBranch, head: confirmedHead, clean: !porcelain && status.data.length === 0,
      changedFiles: [...new Set([...fields(paths), ...status.data.map(({ file }) => file)])].sort(),
      commitCount: Number(count.trim()), commits: commits.trim().split("\n").filter(Boolean), descendsFromBase,
    };
  }

  async identify(directory: string) {
    if (!await this.registered(directory)) return;
    const [branch, common, top] = (await git(directory, "rev-parse", "--abbrev-ref", "HEAD",
      "--path-format=absolute", "--git-common-dir", "--show-toplevel")).trimEnd().split("\n");
    const expected = (await git(this.root, "rev-parse", "--path-format=absolute", "--git-common-dir")).trimEnd();
    if (common !== expected || top !== directory) throw new Error("Worker directory belongs to another Git checkout.");
    return { directory, branch: branch ?? "" };
  }

  private async registered(directory: string) {
    if (directory === this.root) throw new Error("Refusing to inspect the canonical checkout as a worker.");
    const inventory = await this.ctx.worktree.list({ projectID: this.projectID });
    const registered = inventory.some((entry) => entry.directory === directory && entry.strategy === "git");
    try {
      if (!(await lstat(directory)).isDirectory()) throw new Error("Recorded worktree is no longer a directory.");
    } catch (error) {
      if (exitCode(error) === "ENOENT") {
        if (registered) throw new Error("Worktree is missing but OpenCode still lists it.");
        return;
      }
      throw error;
    }
    if (!registered) {
      throw new Error("Recorded path exists without a matching native Git worktree registration.");
    }
    return true;
  }

  async plan(input: Omit<LandingPlan, "resultHead">): Promise<LandingPlan> {
    const resultHead = input.strategy === "squash"
      ? (await git(this.root, "commit-tree", `${input.workerHead}^{tree}`, "-p", input.baseHead, "-m", `Firstmate: ${input.branch}`)).trim()
      : input.workerHead;
    const plan = { ...input, resultHead };
    if (plan.strategy === "pr" && !plan.review && !plan.previous) await findPull(this.root, plan, this.origin);
    return plan;
  }

  async land(plan: LandingPlan) {
    if (plan.review) return mergePull(this.root, plan, this.githubOrigin());
    if (!plan.previous && await this.baseHead(plan.baseBranch) !== plan.baseHead) throw new Error("Landing target moved.");
    if (plan.strategy === "pr") return openPull(this.root, plan, this.origin);
    await this.advance(plan.baseBranch, plan.baseHead, plan.resultHead, `Firstmate: ${plan.branch}`);
    const result = await this.landed(plan);
    if (!result) throw new Error("Local Git did not retain the expected landing commit.");
    return result;
  }

  async validate(directory: string, script: string): Promise<ValidationResult> {
    if (!await this.registered(directory)) return "failed";
    try {
      await command(directory, "bash", ["-e", "-o", "pipefail", "-c", script], 30 * 60 * 1_000);
      return "passed";
    } catch (error) {
      if (exitCode(error) === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return "exceeded the output limit";
      return typeof error === "object" && error !== null && "killed" in error && error.killed ? "timed out" : "failed";
    }
  }

  comments(plan: LandingPlan) {
    return readComments(this.root, plan, this.githubOrigin());
  }

  async sync(branch: string) {
    if (!this.upstream) return;
    const local = await this.baseHead(branch);
    const urls = await Promise.all([
      git(this.root, "remote", "get-url", "--all", "origin"), git(this.root, "remote", "get-url", "--push", "--all", "origin"),
    ]);
    if (urls.some((url) => url.trimEnd() !== this.upstream)) {
      throw new Error("Effective GitHub origin differs from the accepted project policy.");
    }
    const tracked = `refs/remotes/origin/${branch}`;
    await command(this.root, "git", ["fetch", "--no-tags", "origin", `+refs/heads/${branch}:${tracked}`], 10 * 60 * 1_000);
    const remote = (await git(this.root, "rev-parse", "--verify", `${tracked}^{commit}`)).trim();
    if (await gitBoolean(this.root, "merge-base", "--is-ancestor", remote, local)) return;
    if (!await gitBoolean(this.root, "merge-base", "--is-ancestor", local, remote)) {
      throw new Error(`Local ${branch} diverged from origin; reconcile it before dispatching.`);
    }
    await this.advance(branch, local, remote, "Firstmate: sync base");
  }

  async preserve(slug: string, head: string) {
    await git(this.root, "update-ref", `refs/firstmate/retired/${slug}`, head);
  }

  private async advance(branch: string, from: string, to: string, message: string) {
    const ref = `refs/heads/${branch}`;
    const checkouts = (await git(this.root, "worktree", "list", "--porcelain", "-z")).split("\0\0");
    const checkedOut = checkouts.find((entry) => fields(entry).includes(`branch ${ref}`));
    if (checkedOut) {
      const current = fields(checkedOut).find((field) => field.startsWith("worktree "))?.slice("worktree ".length);
      if (current !== this.root) throw new Error("Landing target is checked out in another worktree.");
      const porcelain = await git(this.root, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none");
      if (porcelain) throw new Error("Canonical checkout is dirty.");
      if ((await git(this.root, "branch", "--show-current")).trim() !== branch ||
        await this.baseHead(branch) !== from) throw new Error("Canonical checkout moved.");
      await git(this.root, "merge", "--ff-only", to);
    } else {
      await git(this.root, "update-ref", "-m", message, ref, to, from);
    }
  }

  async landed(plan: LandingPlan) {
    if (plan.review) return mergedPull(this.root, plan, this.githubOrigin());
    if (plan.strategy === "pr") return findPull(this.root, plan, this.origin);
    const base = await this.baseHead(plan.baseBranch);
    return await gitBoolean(this.root, "merge-base", "--is-ancestor", plan.resultHead, base)
      ? { head: plan.resultHead } : undefined;
  }

  review(plan: LandingPlan) {
    return readReview(this.root, plan, this.githubOrigin());
  }

  private githubOrigin() {
    if (!this.origin) throw new Error("No authorized GitHub origin was supplied.");
    return this.origin;
  }

  async remove(directory: string) {
    if (directory === this.root) throw new Error("Refusing to remove the canonical checkout.");
    await this.ctx.worktree.remove({ projectID: this.projectID, directory, force: false });
    const inventory = await this.ctx.worktree.list({ projectID: this.projectID });
    if (inventory.some((entry) => entry.directory === directory)) throw new Error("OpenCode still lists the removed worktree.");
    try {
      await lstat(directory);
    } catch (error) {
      if (exitCode(error) === "ENOENT") return;
      throw error;
    }
    throw new Error("The worktree path remains after removal.");
  }

  private async workingStatus(directory: string) {
    const input = { location: { directory } };
    const native = await this.ctx.vcs.status(input);
    if (native.location.directory === directory) return native;
    // The embedded VCS API can bind reads to the registering plugin's location.
    const remote = await (await this.crossLocationClient?.())?.vcs.status(input);
    if (remote?.location.directory !== directory) throw new Error("OpenCode VCS did not return the worker location.");
    return remote;
  }

  private async attach(directory: string, branch: string, head: string) {
    const actual = (await git(directory, "rev-parse", "--verify", "HEAD")).trim();
    const current = (await git(directory, "branch", "--show-current")).trim();
    if (actual !== head || (current && current !== branch)) throw new Error("Native worktree does not match the recorded start.");
    if (!current) await git(directory, "switch", "-c", branch, head);
    return { directory, branch };
  }
}
