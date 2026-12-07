# Operator parity acceptance inventory

This inventory tracks the OpenCode 2.4.5 replacement for the workflows in legacy Firstmate's architecture, configuration reference, `AGENTS.md` section 7, and operator README.
An **implemented** item needs runnable evidence for the stated outcome.
**In progress** means the outcome still blocks parity, including where the single-project foundation already covers part of it.
**Dispositioned** items name a deliberate boundary and the behavior an operator can use or must retain elsewhere.

## Fleet and intake

| Workflow | Status | Acceptance evidence needed |
| --- | --- | --- |
| Persistent liaison | Implemented | `tests/integration/fleet.test.ts` exercises two distinct project IDs, one neutral parent, concurrent native children, and the same parent and results after restart. |
| Project registry and authority | Implemented | The native test checks explicit clone and registration, wrong-session and wrong-project refusal, same-filesystem rebind, and child project instructions. |
| Project policy | Implemented | The fleet run proves different project modes, capacity refusal and denial of local-only publication; `tests/unit/fleet.test.ts` covers the conditional mode and branch prefix. |
| Intake and backlog | Implemented | The native run covers queue, hold, unblock, dispatch, report and delivery; unit tests cover dependencies on retired work and capacity release for a missing worker. |
| Model routing and quota choice | Implemented | The native run selects the project model and the unit test keeps a task's provider, model and variant; quota enforcement is dispositioned under Usage limits. |

## Execution and supervision

| Workflow | Status | Acceptance evidence needed |
| --- | --- | --- |
| Ships and scouts | Implemented | The fleet run lands an isolated ship and confirms a separate read-only scout report, retirement, and approved promotion into the ship queue. |
| Exact steering | Implemented | The fleet test observes the message in only the selected child's transcript and replays its admission key; exact location and scope are checked before input. |
| Background and failure handling | Implemented | The suites exercise native shell and descendant jobs, failures, interrupted-run restart and approved recreation of a missing session; unit tests cover one liaison alert for a missing or silent worker. |
| Decisions and notices | Implemented | The fleet test checks wrong-session form reply, stale posture decision, pending form across restart, and one wake per settled worker. |
| Away and quiet | In progress | The native test observes quiet suppression and a stale posture form, and the unit test refuses an expired away grant; away grant expiry and scheduled authority still need an end-to-end run. |
| Ahoy | Implemented | The fleet run shows the open decision and recent task outcomes after restart through `fleet_ahoy`. |
| Bearings | Implemented | The fleet run returns bounded status across both projects; forge enrichment is opt-in and depends on readable GitHub policy. |
| Stow | In progress | The maintenance run imports list entries after approval, loads operator memory into the liaison, and completes a paged sweep of its context with notes and a receipt. Legacy memory tiers, decay, the startup budget, the cold archive and the remote-lead cascade are not implemented. |

## Delivery, review, and maintenance

| Workflow | Status | Acceptance evidence needed |
| --- | --- | --- |
| Local-only | Implemented | The native test requires a human decision before landing, verifies the exact branch result, and observes archive and native worktree removal; tests also reject a moved base, dirty tree, and wrong head. |
| Direct-PR | In progress | Forge stand-ins exercise publication, review follow-up, checks, drafts, head-bound merges, and scheduled check-failure and closed-unmerged alerts; live GitHub write acceptance remains open. |
| No-mistakes | In progress | AXI stand-ins exercise exact run and head, gate findings, green receipts and custody release; live gate and publication acceptance remain open. |
| GitHub policy enrichment | In progress | Ready state, exact-head checks and requested changes are read on request and every five minutes; forge webhooks, merge queues and attended check waivers still need an operator path. |
| Additional forge bindings | Dispositioned | GitHub Enterprise, GitLab, Forgejo, Gerrit review-only, and external snapshot review stay with the existing operator path; the pilot accepts only `github.com` and local Git. |
| Landing and cleanup | In progress | Git fast-forward, scout retirement, approved retirement and upstream base fast-forward are exercised; cleanup after a confirmed external forge merge and interrupted remote delivery need live acceptance. |
| Review evidence and feedback | In progress | The maintenance run hands a report to a native form and routes the reply to the exact worker; stand-ins ingest pull request reviews and line comments. Annotatable visual artifacts and Lavish capture are not implemented. |
| Recovery, audit, and upgrade | In progress | The maintenance run drains, changes the plugin files, restarts, removes the plugin, restores it, resumes and lands retained work on the same record schema. An upgrade and rollback between two released revisions, and one with a held validation run, have not run. |
| Migration | Dispositioned | A fresh fleet can run alongside legacy; no active task, approval, validation-run, worktree or ledger import is supported. See [migration and rollback](operator.md#migration-and-rollback). |

## Optional workflows

| Workflow | Status | Acceptance evidence needed |
| --- | --- | --- |
| Remote leads and routed replies | Dispositioned | OpenCode's native worktree API provisions local locations; remote lead placement, transport, and reply obligations stay on legacy. |
| Relay | Dispositioned | Native OpenCode events do not supply a public mention identity, trust policy, or final-reply contract; keep the existing Relay connector. |
| Voice | Dispositioned | OpenCode's experimental voice endpoint is separate from correlated Firstmate Relay voice requests; the pilot provides no spoken route. |
| Alerts | Dispositioned | The pilot retains outcomes and essential wakes in the liaison; OpenCode's experimental push is not a verified replacement for away wedge alarms, so keep external alerting with its existing owner. |
| Usage limits | Dispositioned | A native provider/model/variant chooses a route; the plugin neither switches the service's active credential nor enforces provider-specific allowance windows. |
| Calm | Dispositioned | Quiet suppresses routine Firstmate notices; full client presentation controls for prompts, narration and child work stay with the client. |

## Follow-up objective

This release is a partial pilot, not a replacement for legacy Firstmate.
The full-parity objective stays open until none of these rows is in progress: Away and quiet, Stow, Direct-PR, No-mistakes, GitHub policy enrichment, Landing and cleanup, Review evidence and feedback, and Recovery, audit, and upgrade.
Each row above states the evidence or behavior it still needs.

## Release run

Run the plugin on OpenCode 2.4.5 with one neutral liaison and two independently registered Git repositories with different delivery policies.
Exercise concurrent workers, scout report and promotion, a ship approval gate, exact-session steering, restart continuity, fleet status, landing, cleanup, and a readable record of both outcomes.
Record dispatch admission, fleet status, steer admission, and event-to-notice latency under concurrent work.
Keep the raw receipts with the acceptance record.
Open rows and dispositions that keep work on the existing path mean this pilot is not a full replacement.
The inventory and evidence must support a cutover before an existing Firstmate installation can switch.
