# Worker recovery

These steps cover single-project mode.
For fleet tasks, use the [fleet recovery tools](operator.md#supervise-and-recover).

Start with `worker_status` and the exact session ID.
The response carries the recorded worktree path and any reconciliation error.

- **`creating`:** The registry exists before the worktree or child is created.
  On `worker_status`, or on plugin activation, Firstmate looks for that draft across OpenCode's worktree inventory and resumes with the same IDs.
  If it reports a mismatch, inspect the recorded directory and native child; leave ambiguous worktrees in place.
- **Cancelled background job:** A service restart cancels running jobs and queues the result without waking the worker.
  Firstmate sends that idle worker one follow-up so it reads the result and finishes the task.
- **`paused`:** The session did not finish a newer verified turn, or its HEAD changed after completion.
  Inspect the transcript and Git state.
  Steer the exact child after resolving the blocker so OpenCode can produce fresh evidence.
- **`stale`:** The parent link, location, session archive state, worktree registration or branch no longer matches.
  Keep the worktree until you identify the mismatch.
  Firstmate cannot substitute a different session or path.
- **`landing` or `cleanup_pending`:** The recorded strategy or receipt may exist even if cleanup stopped.
  A `landing` worker whose result check finds nothing returns to `complete`, where you can choose any strategy or steer it.
  Check the recorded base/head or PR URL.
  Use the same strategy with fresh confirmation to retry.
  The plugin checks the recorded outcome before it attempts any further side effect.
- **`cleaned`:** OpenCode archived the session and removed the worktree.
  Use the recorded landing SHA or PR URL to review delivered work.

If a completion notice shows `wake: pending`, status or the next relevant native event retries the same prompt ID.
If OpenCode cannot inspect jobs and inboxes, restore access to the same loopback service before relying on completion or attempting to land.
If the base branch advanced after spawn, start from the updated base and reverify the intended changes.
