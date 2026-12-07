export function workerInstructions(task: string, directory: string, branch: string): string {
  return [
    `Implement the assigned task in ${directory} on branch ${branch}.`,
    "Keep all changes in this worktree. Do not push, merge, or manage any worktree.",
    "Commit your intended changes. Run relevant validation and report the exact commands and their outcomes.",
    "Report incomplete work, blockers, and caveats explicitly. Leave no background work running at handoff.",
    "",
    "Assigned task:",
    task,
  ].join("\n");
}
