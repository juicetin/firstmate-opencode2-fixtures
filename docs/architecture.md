# Architecture

Fleet mode binds a single root `liaison` session at a neutral location.
`src/domain/fleet.ts` owns project policy, task intake, correlated forms, posture, and validation-run custody.
`src/domain/usage.ts` classifies read-only quota evidence into dispatch or hold outcomes; `src/adapters/opencode2/quota.ts` is the only quota-axi reader.
`src/domain/memory.ts` owns tier markers, decay, the startup budget and cold-archive curation.
`src/review/artifact.ts` renders the standalone annotatable review artifact.
It selects `Workers` using the exact authorized project's native ID and canonical checkout.
Single-project mode still exposes the four original tools to a root `liaison` at the canonical checkout.
A worker session has its own native transcript and runs at the recorded worktree location.
A project's `worktreeRoot` policy replaces native pool path selection with an exact `<root>/<task-id>` Git worktree; creation, recovery, promotion and cleanup all resolve that same path and refuse unsafe existing locations.
Ships and single-project workers use the ordinary `build` agent; fleet scouts use the read-only `firstmate-scout` agent.

## Ownership

- `src/domain/workers.ts` owns creation, reconciliation, notifications, and confirmation-gated landing transitions.
- `src/domain/attention.ts` owns durable attention records, stable dedupe identities, service heartbeat/gap records, and the native push delivery boundary.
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

Attention records use stable `attn_…` IDs derived from kind, subject, and condition key, so repeated events and restart replay reuse the same record.
Pending decisions and failed checks are delivered through OpenCode's native experimental push API.
Native form/permission notifications are observed, and pending-decision pushes reuse the native form id so a native notification with that id is replaced rather than duplicated.
A decision or recovered check resolves its record and clears the native notification.
Heartbeat records are refreshed at startup, recovery, and scheduled supervision; a stale heartbeat can only be reported after the service returns, never while it is down.
The OC2 plugin contains no ntfy, Herdr, OS-notification, webhook, or external-watchdog transport.

Fleet notices carry the worker's report with deterministic branch, HEAD, changed files, commits, validation receipts, and caveats.
Single-project notices can add liaison-model prose, with a deterministic fallback.
The notice is stored before it is sent, so a retry admits identical text.

Compaction adds a small table scoped to the owning liaison session.
The table omits task prompts and worker transcripts.

## Persistence and landing

The worker registry uses one schema-versioned OpenCode plugin-storage record per worker.
Single-project keys use the project and canonical checkout; fleet keys use the configured liaison ID and neutral location.
Revision comparisons and a service-process serializer protect transitions from concurrent tool calls, events, and location reloads.
Run a single OpenCode service for a given OpenCode data directory; native storage has no cross-process compare-and-set method.

Landing records the exact operation before changing a local ref or submitting a PR.
A local landing counts as applied while the base contains the recorded result commit; a single-project PR landing counts as applied when a matching PR exists in any state.
A fleet pull-request landing counts as applied only when GitHub reports the matching PR merged.
When the result check cannot confirm the landing, the plugin drops the record and returns the worker to `complete`, or to `review` for a fleet pull request.
A check that cannot run keeps the record.
Before cleanup, the plugin verifies the resulting ref or PR, the child identity, and the worker's clean reviewed head.
A local squash uses the worker tree and recorded base as the single parent, so Git can fast-forward to the new commit.
An unchecked-out target ref uses Git's expected-old-value update; a target checked out in the canonical checkout uses Git's `--ff-only` merge so the index and working tree stay in sync.
Avoid concurrent manual Git operations on the target checkout while landing.

## Fleet boundaries

Fleet storage holds project bindings, queued tasks, approvals, feedback, tiered memory, cold-archive records, validation receipts, captain holds with exact answers and reconcile evidence, keyed status decisions, PR settlement declarations, completion attestations, and usage-admission records; OpenCode owns the actual sessions and forms.
A first dispatch consults `quota-axi` without credential refresh, records the exact selected provider/model/variant and the provider evidence, and holds exhausted, unknown, or unmeasurable quota before worker creation.
Admission never changes the selected route or switches an account; healthy and low quota dispatch, with low carrying a warning.
Stow reinforcement is a recorded operator assertion with independent evidence, not a side effect of reading memory.
A completed sweep curates every registered scope under the one fleet budget and records the per-project cascade that a later worker prompt carries.
An exact task ID doubles as its reserved native session ID.
OpenCode 2.4.5 initially places a new child in its parent's location, so Firstmate moves it and verifies project, worktree and parent before admitting input.
An interrupted create resumes from the reserved record.
A scout report is retained before its unchanged workspace is retired.

Fleet status reads a bounded page of task records and their worker records without refreshing worktrees or requesting model output.
The liaison plugin's OpenCode event subscription drives reconciliation while it is loaded, and an OpenCode automation runs [scheduled supervision](operator.md#supervise-and-recover).
Startup and explicit reconciliation reread persisted decisions and native state.
The plugin stores notices before replay boundaries and uses stable native message IDs, so rereading an outcome does not start a second notice for that turn.

## Peer-home bridge client

`src/domain/peer-bridge.ts` is the dedicated `fm.peer-home.v1` client boundary;
`src/adapters/opencode2/peer-transport.ts` owns the pinned subprocess, digest,
key-file checks, and HMAC signing. Fleet does not scatter subprocess calls
through its worker paths. The four liaison-only peer tools are registered only
when the bridge is configured, and the native build and supervision agents are
explicitly denied those tool names.

The client stores revision-checked request, reply, event, cursor, cascade, and
redacted audit records under the fleet control prefix. Admission, worker
acknowledgement, and correlated reply are separate facts. Reconcile persists
events before sending candidate-cursor/ack tokens, startup recovery replays
with the same handshake, and ownership is re-read before a peer's attention
stream is consumed. `fleet_status` exposes request state and `fleet_ahoy`
exposes unresolved escalations and offered document pointers.

Memory cascade is an internal `completeSweep` operation, never an arbitrary
peer write tool. Only curated project entries are sent, operator memory stays
local, and per-home transport/budget results remain separate. The adapter
owns physical registry, identity, inbox, pending-reply, document, and memory
file semantics. See [the client contract](peer-bridge.md) and [P15 matrix](p15-peer-matrix.md).

The main-firstmate adapter and live logical-owner transfer are separate
deliverables. The OC2 fixture suite does not change owner records or claim
live P15 completion.

Git handles ref and ancestry proof.
Project policy distinguishes non-publishing local-only remotes from the GitHub base and fork push repositories; a remote's presence never supplies publication authority.
The GitHub adapter uses the existing `gh-axi` transport, pushes a fork direct-PR branch only to the configured fork, opens the PR against the upstream base, and binds a direct merge to the verified pull head, head repository, and SHA.
Because `gh-axi` flattens a rules 403, a raw `gh api` read classifies only the plan-without-branch-rules body; every other unreadable rules response still refuses.
GitHub's synchronous endpoint does not bind the base in that request, so the adapter rereads the base and review before submission and confirms the result afterward.
The no-mistakes adapter uses its existing AXI CLI, stores exact gates and outcomes, and reattaches to the daemon after an interrupted drive.
These external adapters do not introduce a fleet polling service.
`src/domain/release.ts` owns the deterministic manifest schema and explicit upgrade/rollback policy, while `src/release/` builds and verifies tagged artifacts.
Release adoption reuses the fleet maintenance decisions and never writes release metadata into live fleet storage.
