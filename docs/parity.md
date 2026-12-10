# Operator parity acceptance inventory

This inventory tracks the OpenCode 2.4.5 replacement for the workflows in legacy Firstmate's architecture, configuration reference, `AGENTS.md` section 7, and operator README.
An **implemented** item needs runnable evidence for the stated outcome.
**In progress** means the outcome still blocks parity, including where the single-project foundation already covers part of it.
**Dispositioned** items name a deliberate boundary and the behavior an operator can use or must retain elsewhere.

## Fleet and intake

| Workflow | Status | Acceptance evidence needed |
| --- | --- | --- |
| Persistent liaison | Implemented | `tests/integration/t13-rehearsal.test.ts` exercises two distinct project IDs, one neutral parent, concurrent native children, and the same parent and results after restart. |
| Project registry and authority | Implemented | The native test checks explicit clone and registration, wrong-session and wrong-project refusal, same-filesystem rebind, and child project instructions. |
| Project policy | Implemented | The fleet run proves different project modes, capacity refusal and denial of local-only publication; `tests/unit/fleet.test.ts` covers the conditional mode and branch prefix. `tests/unit/project-policy.test.ts` and `tests/integration/t13-rehearsal.test.ts` cover the P04 matrix: local-only GitHub/Bitbucket context, fork base/push separation, and `worktreeRoot` validation. |
| Intake and backlog | Implemented | The native run covers queue, hold, unblock, dispatch, report and delivery; unit tests cover dependencies on retired work and capacity release for a missing worker. An intake hold is not imported as a captain call. |
| Captain holds and completion attestation | Implemented | `tests/unit/fleet.test.ts` covers hold/answer/release/reconcile/complete, invalid transitions, exact-answer and evidence separation, PR settlement, divergence, and no inferred legacy import. `tests/integration/t13-rehearsal.test.ts` proves active calls, exact answers, and empty/non-empty attestations survive real service restarts and appear in status/Bearings. Reports, promotions, visual-review imports, and scout teardown require `fleet_captain_verify`; only an exact answer, evidence-backed reconciliation, or a declared forge event resolves a call. |
| Model routing and quota choice | Implemented | The native run selects the project model and the unit test keeps a task's provider, model and variant; dispatch records quota admission under Usage limits without changing the selection. |

## Execution and supervision

| Workflow | Status | Acceptance evidence needed |
| --- | --- | --- |
| Ships and scouts | Implemented | The fleet run lands an isolated ship and confirms a separate read-only scout report, retirement, and approved promotion into the ship queue. |
| Exact steering | Implemented | The fleet test observes the message in only the selected child's transcript and replays its admission key; exact location and scope are checked before input. |
| Background and failure handling | Implemented | The suites exercise native shell and descendant jobs, failures, interrupted-run restart and approved recreation of a missing session; unit tests cover one liaison alert for a missing or silent worker. |
| Decisions and notices | Implemented | The fleet test checks wrong-session form reply, stale posture decision, pending form across restart, and one wake per settled worker. |
| Away and quiet | Implemented | `tests/integration/posture.test.ts` restarts the real service with a durable away grant, runs scheduled supervision before and after expiry, and proves the expired grant cannot land or create a decision; the existing native and unit tests cover quiet suppression and stale posture forms. |
| Ahoy | Implemented | The fleet run shows the open decision and recent task outcomes after restart through `fleet_ahoy`. |
| Bearings | Implemented | The fleet run returns bounded status across both projects; forge enrichment is opt-in and depends on readable GitHub policy. `fleet_status`, `fleet_captain_status`, and `fleet_ahoy` expose active captain calls, recent outcomes, divergences, and attestations, including after restart. |
| Stow | Implemented | `tests/unit/fleet.test.ts` covers tier defaults and markers, evidence-bound reinforcement, date and pass-horizon decay, legacy grace, cold-archive provenance, oldest-first budget archival, and project-only worker cascade; `tests/integration/t13-rehearsal.test.ts` exercises import, sweep, budget readback and project memory through the public tools. Registered-project cascade is implemented; remote secondmate and remote-lead cascade remains dispositioned with [Remote leads](#optional-workflows). |

## Delivery, review, and maintenance

| Workflow | Status | Acceptance evidence needed |
| --- | --- | --- |
| Local-only | Implemented | The native test requires a human decision before landing, verifies the exact branch result, and observes archive and native worktree removal; tests also reject a moved base, dirty tree, and wrong head. `tests/integration/local-landing.test.ts` registers local-only projects with remotes and proves no fetch, push, or publication occurs while the guarded local landing advances only the local base. |
| Direct-PR | Implemented | `tests/integration/live-delivery.test.ts` publishes and merges a real pull request on the authorized public fixture repository, including an interrupted publication, one recovered PR, green checks, exact-head merge, archive, and remote branch deletion; native and unit tests cover follow-up, drafts, requested changes and alerts. `tests/integration/fork-publication.test.ts` proves fork-only push, upstream PR/head identity, exact SHA receipt, and guard-hook acceptance. |
| No-mistakes | Implemented | `tests/integration/live-pipeline.test.ts` drives a real pipeline through `fleet_validate`, a review gate, restart and `fleet_validate_resume`, gate approval, CI-ready publication and `fleet_land`; the AXI unit test covers exact run/head correlation and green receipts. |
| GitHub policy enrichment | Dispositioned | Ready state, exact-head checks, required checks and requested changes are read on request and every five minutes; `tests/integration/live-policy.test.ts` proves a live required-check refusal. OpenCode supplies no authenticated forge-webhook identity, a merge-queue entry can outlive its authority, and administrator check waivers stay outside OC2; the fixture also records GitHub's user-repository merge-queue rule boundary. |
| Merge queue and attended waiver handoff | Dispositioned | OC2 refuses automatic landing when a `merge_queue` rule exists and cannot waive a red or missing required check. `tests/integration/landing.test.ts` proves the queue refusal; `tests/unit/fleet.test.ts` and `tests/unit/merge-handoff.test.ts` prove deterministic exact-PR/base/head/authority hand-offs, exact-task evidence import, restart persistence, and no standing authority. The attended queue submission and named-check waiver remain with the separately owned main-firstmate T09 break-glass tool. |
| Additional forge bindings | Dispositioned | GitHub Enterprise, GitLab, Forgejo, Gerrit review-only, and external snapshot review stay with the existing operator path; publication bindings accept only `github.com` and local Git. Local-only registration may record GitHub or Bitbucket remotes as non-publishing context without adding a forge binding. |
| Landing and cleanup | Implemented | Git fast-forward, squash, scout retirement, approved retirement and upstream base fast-forward are exercised; the live direct-PR run confirms an externally merged PR, interrupted publication recovery, archive/worktree cleanup, and deletion of the remote worker branch. `tests/integration/worktree-policy.test.ts` and `tests/integration/worktree-adapter.test.ts` cover P05: exact `.worktrees/<task-id>` create/reuse across restart, recovery, promotion and cleanup, plus unsafe-path and native-fallback refusal. |
| Review evidence and feedback | Implemented | The maintenance run hands a report to a native form and routes the reply to the exact worker; stand-ins ingest pull request reviews and line comments; `fleet_review_artifact` writes an approved standalone annotatable HTML artifact whose exported JSON imports and routes through the public tools. Report handoff acceptance and annotation import require the captain-call completion attestation, and a visual review cannot silently resolve a hold. Lavish capture remains an authenticated external integration on the existing `/lavish-url` path. |
| Recovery, audit, and upgrade | Implemented | The maintenance run drains, changes the plugin files, restarts, removes the plugin, restores it, resumes and lands retained work on the same record schema. `tests/integration/upgrade.test.ts` drains and resumes between two verified release manifests with a held validation run, then rolls back and rereads exact heads, worktrees, runs, gates, decisions and supervision schedules with mismatch lists `[]`. `tests/unit/release.test.ts` covers deterministic manifests, artifact verification, and refusal of incompatible or unverified transitions. |
| Migration | Dispositioned | A fresh fleet can run alongside legacy; no active task, approval, validation-run, worktree or ledger import is supported. Existing legacy captain holds stay in legacy until answered there or explicitly re-registered with `fleet_captain_hold`; no hold is inferred from legacy files, status, or an OC2 intake hold. See [migration and rollback](operator.md#migration-and-rollback). |
| Captain-call bridge | Dispositioned | T03 needs no main-firstmate bridge: holds, exact answers, reconcile requests, PR policies, status decisions, and completion attestations are OC2-native records and survive restart. The accepted boundary is that legacy holds are not imported, and cross-home/secondmate captain-call routing remains outside this contract. |

## Optional workflows

| Workflow | Status | Acceptance evidence needed |
| --- | --- | --- |
| Remote leads and routed replies | Dispositioned | OpenCode's native worktree API provisions local locations; remote lead placement, transport, and reply obligations stay on legacy. |
| Peer-home bridge client | Dispositioned | The OC2-side `fm.peer-home.v1` client is implemented and fixture-tested: signed bounded transport, exact identity, durable requests/replies/events/cursors/cascades/audit, replay-safe reconcile, liaison-only tools, and project-scoped memory. `tests/integration/peer-bridge.test.ts`, `peer-tools.test.ts`, and the [P15 matrix](p15-peer-matrix.md) retain OC2 fixture evidence. `tests/integration/peer-bridge-joint.test.ts` invokes the production main adapter when available and skips otherwise, but its success assertions are gated on the separate main-side payload-newline hash fix; real legacy watcher/owner-guard coordination, live owner transfer, and live P15 rehearsal remain deferred, and live routes stay legacy-owned. |
| Relay | Dispositioned | Native OpenCode events do not supply a public mention identity, trust policy, or final-reply contract; keep the existing Relay connector. |
| Voice | Dispositioned | OpenCode's experimental voice endpoint is separate from correlated Firstmate Relay voice requests; the pilot provides no spoken route. |
| Alerts | Dispositioned | `tests/unit/attention.test.ts` and `tests/integration/t13-rehearsal.test.ts` prove stable native attention for decisions, worker conditions, failed checks, client-closed push delivery, restart dedupe, and heartbeat/gap records. The captain's later ruling makes the ntfy disable intentional and removes external delivery and duplicate-channel requirements. Actual device delivery needs the running service and a registered phone; real-time service-down alerting remains an explicit OC2-only gap. See the [acceptance matrix](#native-attention-acceptance-matrix-t05-replaces-p13-external-channel-wording). |
| Usage limits | Implemented | `fleet_dispatch` runs a read-only `quota-axi` preflight and retains the exact provider/model/variant, quota evidence, outcome, uncertainty, and a durable dispatch/hold rationale. Unit and integration fixture tests cover healthy, low, exhausted, unknown, and unmeasurable snapshots; low dispatches with a warning, while exhausted, unknown, and unmeasurable evidence holds. Unknown quota cannot be recorded as healthy and the rationale survives restart. Automatic account-array switching and credential mutation remain retired: account and credential changes are manual operator actions, and any future account-array requirement needs a separate task. |
| Calm | Dispositioned | Quiet suppresses routine Firstmate notices; full client presentation controls for prompts, narration and child work stay with the client. |

## Native attention acceptance matrix (T05, replaces P13 external-channel wording)

This matrix supersedes the old P13 ntfy/OS/external-watchdog wording for the OC2-native scope.
The captain's later ruling makes the ntfy disable intentional and removes external-channel and cross-channel duplicate-alert requirements.

| Required condition | Native evidence | Result | Residual gap |
| --- | --- | --- | --- |
| Pending decision or ask-user state | `tests/unit/fleet.test.ts` verifies the stable record, native form id, and clear on answer. `tests/integration/t13-rehearsal.test.ts` observes the native push hook and an isolated phone-relay delivery with no event-stream client attached. | Pass | Device delivery requires a registered phone. The separate T03 captain-hold contract is not in this base; intake holds are not inferred to be captain calls. |
| Stuck worker | `tests/unit/fleet.test.ts` exercises the 30-minute condition, stable id, repeated supervision, and restart. | Pass | Detection depends on OC2's scheduled supervision or an event while the service is running. |
| Unsettled worker | `tests/unit/fleet.test.ts` exercises the unsettled condition, stable id, repeated supervision, and restart. | Pass | Detection depends on OC2's scheduled supervision or an event while the service is running. |
| Stale or missing worker | `tests/unit/fleet.test.ts` exercises the stale condition, stable id, repeated supervision, and restart. Existing fleet integration covers missing-session recovery. | Pass | Recovery and retirement still require their existing explicit authority. |
| Failed or interrupted worker | `tests/unit/fleet.test.ts` exercises failed-turn attention and the existing completion wake without a duplicate liaison wake. | Pass | The worker remains paused until the operator steers or recovers it. |
| Failed check | `tests/unit/fleet.test.ts` verifies one stable failed-check record and clearing after recovery. `tests/integration/t13-rehearsal.test.ts` observes the native push and isolated phone-relay delivery. | Pass | Check state is observed by the existing five-minute supervision/polling boundary, not a forge webhook. |
| Client-closed delivery | `tests/integration/t13-rehearsal.test.ts` aborts the event-stream client, triggers a decision, and observes both the native push hook and the isolated phone relay. | Pass | The service must remain running and a phone must be registered; no OpenCode client window is required. |
| Service down while it is down | `tests/integration/t13-rehearsal.test.ts` kills the isolated service and proves the native API is unreachable. | Fail for real-time OC2-only delivery | OC2 cannot report its own dead service. No external watchdog is substituted; the last heartbeat is the only during-outage evidence. |
| Service recovery evidence | `tests/unit/attention.test.ts` and `tests/integration/t13-rehearsal.test.ts` verify the stale heartbeat, stable `service-gap` record, and post-restart push. | Pass | This records the outage after recovery and does not close the real-time gap above. |
| Stable ids and restart dedupe | `tests/unit/attention.test.ts`, `tests/unit/fleet.test.ts`, and `tests/integration/t13-rehearsal.test.ts` compare ids and native deliveries across repeated events, restart replay, and recovery. | Pass | A push that never reached OpenCode's native API is retried with the same id; a delivered notification is not re-emitted. |
| Resolution and clearing | `tests/unit/attention.test.ts`, `tests/unit/fleet.test.ts`, and `tests/integration/t13-rehearsal.test.ts` verify decision answers and recovered checks clear the native id once. | Pass | Native clear is also subject to OpenCode's own notification lifecycle for the session. |
| No external or duplicate channel | `tests/unit/attention.test.ts` blocks external module imports, `fetch`, and child-process builtins, then exercises only the injected native transport. The source audit finds no ntfy, Herdr, webhook, OS-notification, or external-watchdog implementation. | Pass | The captain's ruling removes cross-channel duplicate-suppression work; native form id reuse avoids an OC2-side duplicate. |

## Follow-up objective

No required row remains in progress: each is implemented and exercised, or explicitly dispositioned with a demonstrated boundary.
This is not a legacy cutover while the dispositioned rows keep work on existing operator paths.
The migration boundary below remains authoritative.

## Release run

Run the plugin on OpenCode 2.4.5 with one neutral liaison and two independently registered Git repositories with different delivery policies.
Exercise concurrent workers, scout report and promotion, a ship approval gate, exact-session steering, restart continuity, fleet status, landing, cleanup, and a readable record of both outcomes.
Record dispatch admission, fleet status, steer admission, and event-to-notice latency under concurrent work.
The full-parity acceptance run additionally exercises live direct-PR interruption, recovery, merge and remote cleanup; a real no-mistakes start, gate, restart resume, publication and merge; away expiry across restart and scheduled checks; Stow tiers, budget, decay and archive; annotatable review artifacts; guarded upgrade and rollback with a held validation run; and quota admission with healthy, low, exhausted, unknown, and unmeasurable fixture evidence.
Keep the raw receipts with the acceptance record.
Dispositions that keep work on the existing path mean this fleet is not a legacy replacement.
The inventory and evidence must support a cutover before an existing Firstmate installation can switch.
