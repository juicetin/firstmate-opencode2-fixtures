import type { Plugin } from "@opencode/plugin";
import { lstat } from "node:fs/promises";
import { basename } from "node:path";
import type { LandingPlan, WorkspaceProvider, WorkspaceState } from "../../ports/workspace-provider.ts";
import { exitCode, git, gitBoolean } from "./git.ts";
import { findPull, openPull } from "./github.ts";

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

  constructor(ctx: WorkspaceContext, scope: { repoRoot: string; projectID: string }, crossLocationClient?: () => Promise<StatusClient>) {
    this.ctx = ctx;
    this.root = scope.repoRoot;
    this.projectID = scope.projectID;
    this.crossLocationClient = crossLocationClient;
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

  async plan(input: Omit<LandingPlan, "resultHead">): Promise<LandingPlan> {
    const resultHead = input.strategy === "squash"
      ? (await git(this.root, "commit-tree", `${input.workerHead}^{tree}`, "-p", input.baseHead, "-m", `Firstmate: ${input.branch}`)).trim()
      : input.workerHead;
    const plan = { ...input, resultHead };
    if (plan.strategy === "pr") await findPull(this.root, plan);
    return plan;
  }

  async land(plan: LandingPlan) {
    if (await this.baseHead(plan.baseBranch) !== plan.baseHead) throw new Error("Landing target moved.");
    if (plan.strategy === "pr") return openPull(this.root, plan);
    const ref = `refs/heads/${plan.baseBranch}`;
    const checkouts = (await git(this.root, "worktree", "list", "--porcelain", "-z")).split("\0\0");
    const checkedOut = checkouts.find((entry) => fields(entry).includes(`branch ${ref}`));
    if (checkedOut) {
      const current = fields(checkedOut).find((field) => field.startsWith("worktree "))?.slice("worktree ".length);
      if (current !== this.root) throw new Error("Landing target is checked out in another worktree.");
      const porcelain = await git(this.root, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none");
      if (porcelain) throw new Error("Canonical checkout is dirty.");
      if ((await git(this.root, "branch", "--show-current")).trim() !== plan.baseBranch ||
        await this.baseHead(plan.baseBranch) !== plan.baseHead) throw new Error("Canonical checkout moved.");
      await git(this.root, "merge", "--ff-only", plan.resultHead);
    } else {
      await git(this.root, "update-ref", "-m", `Firstmate: ${plan.branch}`, ref, plan.resultHead, plan.baseHead);
    }
    const result = await this.landed(plan);
    if (!result) throw new Error("Local Git did not retain the expected landing commit.");
    return result;
  }

  async landed(plan: LandingPlan) {
    if (plan.strategy === "pr") return findPull(this.root, plan);
    const base = await this.baseHead(plan.baseBranch);
    return await gitBoolean(this.root, "merge-base", "--is-ancestor", plan.resultHead, base)
      ? { head: plan.resultHead } : undefined;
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
