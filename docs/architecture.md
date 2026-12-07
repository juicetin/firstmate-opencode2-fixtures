# Architecture

The server plugin registers a liaison profile, four tools, and native session hooks.
Only a root `liaison` session at the canonical checkout may call the worker tools.
The worker's ordinary `build` session has its own native transcript and runs at the recorded worktree location.

## Ownership

- `src/domain/workers.ts` owns creation, reconciliation, notifications, and confirmation-gated landing transitions.
- `src/ports/` defines the three boundaries: `AgentRuntime`, `WorkspaceProvider`, and `StateStore`.
- `src/adapters/opencode2/` implements those boundaries using the published plugin and SDK contracts, Git, and `gh-axi`.
- `src/prompts/` contains role instructions and the evidence-bound completion notice.

Git is the authority for refs and committed contents.
OpenCode is the authority for session identity, execution, job state, inbox admission, worktree registration and archive state.
The registry links these independent records and never treats its cached status as proof that a session or worktree still exists.

## Lifecycle

Before any external side effect, spawn stores the worker ID, parent, base SHA, and unique branch name.
The plugin records the worktree and links the child before admitting its task.
The same session and prompt IDs are reused if setup must resume.

Idle hooks and native events trigger reconciliation.
The coordinator checks the worker and its descendants, including active execution, inboxes, and native running jobs.
A clean or dirty worktree can be reported as settled; landing checks cleanliness separately.
Successful completion is keyed by the worker's final assistant message rather than an idle event.
A recorded failed or interrupted turn leaves the worker paused and sends its observed outcome to the liaison.
The native prompt ID for the parent wake combines the worker and completion IDs, so repeating an admission cannot enqueue another wake for that turn.

The liaison's model writes a short prose summary from the task, the worker's final report, and the recorded evidence.
That prose is unverified; the notice keeps deterministic branch, HEAD, changed files, commits, validation receipts, and caveats in a separate evidence block.
If generation fails or returns nothing, the plugin uses a deterministic summary.
The notice is stored before it is sent, so a retry admits identical text.

Compaction adds a small table scoped to the owning liaison session.
The table omits task prompts and worker transcripts.

## Persistence and landing

The registry uses one schema-versioned OpenCode plugin-storage record per worker and scopes keys to the project and canonical checkout.
Revision comparisons and a service-process serializer protect transitions from concurrent tool calls, events, and location reloads.
Run a single OpenCode service for a given OpenCode data directory; native storage has no cross-process compare-and-set method.

Landing records the exact operation before changing a local ref or submitting a PR.
A local landing counts as applied while the base contains the recorded result commit; a PR landing counts as applied when a matching PR exists in any state.
When the result check proves neither, the plugin drops the record and returns the worker to `complete`.
A check that cannot run keeps the record.
Before cleanup, the plugin verifies the resulting ref or PR, the child identity, and the worker's clean reviewed head.
A local squash uses the worker tree and recorded base as the single parent, so Git can fast-forward to the new commit.
An unchecked-out target ref uses Git's expected-old-value update; a target checked out in the canonical checkout uses Git's `--ff-only` merge so the index and working tree stay in sync.
Avoid concurrent manual Git operations on the target checkout while landing.
