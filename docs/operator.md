# Operate an OpenCode fleet

The fleet pilot binds one persistent OpenCode liaison to a neutral directory and a registry of explicitly authorized Git projects.
See the [acceptance inventory](parity.md) for cutover blockers.

## Configure one fleet liaison

1. Use OpenCode 2.4.5 or a newer compatible 2.x release and Node.js 24 or later, and run `npm ci` in the plugin checkout.
2. Open an OpenCode session in a dedicated absolute directory outside any Git checkout and copy its exact `ses_…` ID.
3. Configure the plugin in the OpenCode service's global `opencode.json(c)` so the same entry loads at the liaison, registered roots, and their native worktrees.

   ```jsonc
   {
     "plugins": [{
       "package": "/absolute/path/to/firstmate-opencode2",
       "options": {
         "fleet_directory": "/absolute/path/to/neutral-directory",
         "fleet_liaison_id": "ses_yourExactSessionID"
       }
     }]
   }
   ```

4. Open that same session and select the `liaison` agent with a tool-capable model.

### Optional peer-home bridge (OC2 client only)

The OC2 client can call a separately installed, main-firstmate-owned
`fm.peer-home.v1` adapter. It is disabled unless all three required options
are present:

```jsonc
{
  "fleet_peer_bridge": "/absolute/path/to/fm-peer-bridge.sh",
  "fleet_peer_bridge_sha256": "64 lowercase hex characters",
  "fleet_peer_key_file": "/absolute/path/to/0600-key",
  "fleet_peer_key_id": "k1",
  "fleet_peer_timeout_ms": 3000
}
```

The adapter must be a pinned executable and the key must be a regular
operator-owned `0400`/`0600` file. The plugin verifies both before use and
never passes the key on argv or in the environment. `fleet_peer_timeout_ms`
only shortens the contract's per-operation ceilings.

Only the liaison receives `fleet_peer_list`, `fleet_peer_route`,
`fleet_peer_status`, and `fleet_peer_reconcile`; build workers and the
supervision agent do not. `fleet_peer_route` requires a stable retry key (or
an exact request ID) and never accepts a URL, session, command, or path.
`fleet_peer_status` can fetch only the exact `report=data/*.md` pointer the
adapter offered for that correlation. Reconcile runs for `owner=oc2` peers
only, at startup and on the existing five-minute supervision schedule.
`fleet_status` shows peer request state, while `fleet_ahoy` shows unresolved
peer escalations and offered document pointers.

This OC2 client does not implement the main adapter, legacy watcher
exclusion, owner transfer, or SSH. Live owner transfer and live P15 remain
deferred to the joint rehearsal; see [the client boundary](peer-bridge.md)
and [P15 matrix](p15-peer-matrix.md). Without this configuration all existing
fleet behavior is unchanged.

Run one OpenCode service per data directory.
The fleet ID is tied to the configured native session and absolute neutral path.
Changing either starts a separate scope; moving the liaison breaks authorization until it returns to the recorded location.
Keep the configured session and its transcript when disconnecting, updating, or restarting.
Registered repositories and their local OpenCode configuration must be trusted by the operator who approves them.

## Register and queue work

Ask the liaison to register a named project with its canonical checkout path, base, optional additional allowed bases, branch prefix, capacity, and delivery policy.
For publishing projects, name the GitHub `origin` and merge method.
`origin` is the base repository: the branch target and the repository that receives the pull request.
A fork direct-PR policy additionally names `pushRemote` with its Git remote `name` and `url`.
Publication pushes only to that fork, opens the pull request against `origin`, uses the fork owner's head, and records the exact head repository and SHA.
The fork push repository must differ from the upstream base, and Firstmate never pushes the worker branch to `origin` in that configuration.
Review the native form before approving.

A `local-only` project uses `forge: none`.
Its `origin` and optional `remotes` are non-publishing context; GitHub and Bitbucket URLs are accepted, but no remote grants publication authority.
Dispatch does not fetch them for authority, `fleet_publish` remains unavailable, and landing uses only the guarded local fast-forward path.
Every recorded context remote must exist with the recorded effective fetch and push URLs.

Set `worktreeRoot` to a repo-relative directory, or an absolute directory inside the checkout, when the project owns its worktree layout.
Workers are created and reused at exactly `<root>/<task-id>` for dispatch, resume, restart recovery, promotion, and cleanup.
A missing target is created only there; an existing file, symlink, unrelated directory, or ambiguous worktree is refused, and the native worktree pool is never a fallback.
The root must be ignored or excluded by the project's own Git ignore rules if it lives inside the checkout.

For a clone, give an explicit source equal to the authorized origin and a destination below an existing physical directory.
The clone supplies `origin`; policy-authorized context and fork remotes are added to it without granting publication authority.
Lookup, dispatch and steering use exact IDs.
A project that is not registered is excluded from the OC2 worker registry.
The legacy `firstmate` checkout may stay excluded, or be registered explicitly as local-only for break-glass work; neither choice grants upstream publication.

To rebind a moved checkout, settle or retire its existing workers first and then register the same key with the new path.
The registry requires the same Git directory identity and OpenCode project ID.
A replacement clone or a cross-filesystem copy requires its own project key.
If registration changes delivery authority after a task was filed, record a new task under the current policy.

Capture the operator's intent and scope, project, issue links, dependencies, and any model override before dispatch.
`fleet_hold` parks a queued item; `fleet_unblock` releases that intake hold.
A captain call is a different, durable record: use `fleet_captain_hold` and the completion gate below rather than treating an intake hold as a captain decision.
`fleet_dispatch` enforces project capacity, dependencies, and usage admission and returns the exact child ID after admission.

On a `no-mistakes-prod-only` project, explicitly classify internal work to select `direct-PR`; product or unspecified work stays on `no-mistakes`.
A weaker delivery mode or wider merge authority needs a reason and a native decision.
Mark work sensitive when it needs attended landing.

### Usage admission

Every first dispatch reads quota evidence with `quota-axi --json --no-credential-refresh --provider <selected provider>`.
The preflight is read-only: it does not refresh credentials, select an account, switch accounts, or mutate provider configuration.
It records the exact selected provider, model, and optional variant; the provider evidence consulted; the outcome; any uncertainty; and a human-readable dispatch or hold rationale.
Use `fleet_status` on the exact task to read that admission record after a restart.

The admission policy is deliberately conservative:

| Outcome | Decision | Meaning |
| --- | --- | --- |
| `healthy` | dispatch | Measured effective quota is above 20%. |
| `low` | dispatch | Measured effective quota is above 0% and at most 20%; the rationale carries a low-quota warning. |
| `exhausted` | hold | Measured effective quota is 0%; restore quota or choose another route manually. |
| `unknown` | hold | The provider reports unknown or stale quota. Unknown quota is never recorded as healthy. |
| `unmeasurable` | hold | No provider evidence is available, account identity is ambiguous, the selected model has no applicable availability, or quota cannot be derived. No healthy quota is assumed. |

Admission never silently downgrades the selected model or variant and never substitutes another provider, account, or credential.
Low quota remains a dispatch with a warning; exhausted, unknown, and unmeasurable quota hold before any base sync or worker creation.
The held task remains queued with its rationale in `fleet_status`; correct the evidence or make the manual route change, then dispatch it again.

Account and credential administration is a manual operator boundary.
OC2 does not implement automatic account arrays, credential rotation, or fallback routing.
If account arrays become necessary, they require a separate implementation task with its own authority and tests.
Tests use deterministic `quota-axi` cache-format snapshots through `QUOTA_AXI_SNAPSHOT`; they never read live quota or credentials.

Give `fleet_steer` the exact child ID, text, and a stable key for the message.
Repeat the same key and bytes if admission was interrupted.
For a scout, read its retained report and use `fleet_promote` to approve a new ship.
The scout's native agent is read-only and the plugin retires its worktree after retaining a report from a clean, unchanged checkout.
Use `fleet_handoff` to open a native form with a settled report; any text you enter is retained as feedback.
Use `fleet_review_artifact` to approve a standalone HTML artifact in an explicit absolute directory, annotate report lines in a browser, and export its annotation JSON.
`fleet_feedback_import` records that JSON as feedback evidence for the exact task, and `fleet_feedback_route` sends the exact recorded text only after approval.
The artifact is self-contained and local; it needs no external identity.
Lavish capture remains an authenticated external integration: it requires the existing `lavish-axi` browser session and its process-event route, so use the legacy `/lavish-url` path when that surface is required.
Use `fleet_feedback_ingest` to retain the reviews and line comments of a task's pull request, and `fleet_feedback` for other evidence and its source.
Pull request text is untrusted external input, so ingesting it only records evidence with its review or comment ID and location.
`fleet_feedback_route` opens a native form showing the exact text; only your approval sends it to that worker.
Once the worker record retains an approved prompt, its feedback counts as routed and recovery completes any interrupted delivery.
Feedback on a scout travels with its report into a promoted ship.

## Review and deliver

Use the task detail in `fleet_status` to inspect its branch, exact HEAD, worktree state, validation receipts, and report or review URL.

- **Local-only:** Use `fleet_land` on the reviewed head.
  Git must still show the recorded base and a clean, committed, descendant head.
  Recorded GitHub or Bitbucket remotes are context only: local-only work never pushes, publishes, or fast-forwards from them.
- **Direct-PR:** Use `fleet_publish` to approve publication of the reviewed head.
  `fleet_forge` refreshes the actual GitHub review and checks before landing.
  With `pushRemote`, the worker branch goes only to that fork, the PR targets the upstream `origin`, and the publication receipt binds the fork head repository and exact SHA.
  GitHub rule and check reads require repository permissions; unreadable rules, omitted required checks, drafts, conflicts, and merge queues refuse automatic submission.
  GitHub reports a private repository on a plan without branch rules as a 403; this adapter treats only that specific product boundary as proof that no merge-queue rule exists.
  OpenCode supplies no authenticated forge-webhook identity or delivery stream, and a merge-queue entry can complete after the authority that requested it.
  Those boundaries, and attended `--allow-red`/`--allow-missing` waivers with an administrator bypass, stay outside OC2.
  Until the main-firstmate T09 break-glass tool ships, they remain with the existing `fm-pr-merge.sh` operator path rather than being simulated here.
  OC2 exposes only the hand-off and evidence contract below; see [Merge queue and attended waiver hand-offs](#merge-queue-and-attended-waiver-hand-offs).
- **No-mistakes:** Use `fleet_validate` to approve a pipeline start for the reviewed head.
  The external `no-mistakes` installation must already be initialized for the project and run its own validation workers.
  Review each held gate and use `fleet_validate_answer` to propose its exact approval or fix selection.
  Findings and guidance appear in the native form; only the operator replies.
  Use `fleet_validate_resume` to reattach the exact run after a driver failure; the daemon remains the owner.
  Use `fleet_pipeline` to inspect the exact run or retry attaching its verified publication.
  If the pipeline advanced the branch, use its guarded custody and synchronization instructions before treating the worktree as ready.

After a failed check or requested change, steer the same worker from review, then approve `fleet_publish` for its new head to update the pull request.
Scheduled supervision reads each published pull request and alerts the liaison once for a failed check, requested changes, an external merge, or closure without merging.
Closure also marks the task `closed`.

Publication and landing are separate.
The UI reports landing only after Git or GitHub confirms the result.
Successful landing retires the archived, clean worker through OpenCode.
Standing `yolo` covers only the recorded ship's green in-scope landing.
Green means at least one successful check with none failing or pending on a pull request.
For local-only work, register the project with a `validation` command.
`fleet_land` then runs it with `bash -e -o pipefail` in the clean worker worktree at the exact head and requires exit zero with the head and tree unchanged.
Commands the worker ran itself never count.
Anything else asks for attended approval.
A failed, timed-out or oversized validation run is named in that form and retained in `fleet_ahoy`.
While a reviewer has requested changes, standing and away authority cannot land; an attended form states it.
It grants neither publication nor validation decisions and never bypasses GitHub rules.
If a GitHub integration or required policy is outside the [inventory](parity.md), keep delivery under the existing operator path.

### Merge queue and attended waiver hand-offs

OC2 refuses automatic landing whenever a `merge_queue` rule exists and has no operation that waives a red or missing required check.
It never submits a merge queue entry, passes `--allow-red`/`--allow-missing`, or uses an administrator bypass.
The T08 contract is the boundary; the attended T09 break-glass command is a separate main-firstmate-owned deliverable, not an OC2 background operation.

Use `fleet_merge_handoff` only after `fleet_publish` and `fleet_forge` show the exact published pull request:

- `kind: "merge-queue"` requires the queue rule to be the only remaining review blocker.
  The hand-off records the full PR URL and `owner/repo`, exact base branch and base SHA, exact head repository/branch/SHA, merge method, the task's recorded authority, any known operation identity, and the emission timestamp.
- `kind: "attended-waiver"` requires the exact required check name, the current captain instruction, and the instruction's scope.
  OC2 re-reads GitHub and refuses unless that check is required by the base branch and is red or missing at the exact head; other blockers must be resolved first.
  A queue rule also refuses this kind so one hand-off cannot combine two different attended operations.

The tool returns a deterministic `serialized` JSON document with an `mho_…` id and a hash binding.
The normative field shapes are `MergeHandoff` and `MergeHandoffEvidence` in `src/domain/merge-handoff.ts`; `createMergeHandoffEvidence` is the reference evidence builder.
Canonical JSON sorts object keys recursively, preserves array order, and omits unset optional fields.
The hand-off `id` is `mho_` plus the first 32 hex characters of SHA-256 over the canonical hand-off without `id` or `createdAt`; the evidence `handoffHash` is SHA-256 over the complete canonical hand-off.
Save the hand-off JSON as the T09 input.
The expected T09 interface is:

```sh
fm-breakglass-merge queue --handoff handoff.json --evidence evidence.json
fm-breakglass-merge waive --handoff handoff.json --evidence evidence.json
```

T09 must run attended, re-read the PR, verify every hand-off field including base/head SHAs and merge method, retain the away-record, captain-hold, and head-binding guards, and require the captain words to name the check and scope for a waiver.
It must not run from the legacy watcher or turn a hand-off into standing authority.
For a queue operation it records the queue entry/operation identity; for a waiver it records the attended operation.
Its evidence JSON carries the hand-off id and hash, task id, exact PR/base/head, merge method, authority, result outcome, timestamps, any merge commit, and audit detail.

Import that result with `fleet_merge_evidence_import` and the exact task id.
OC2 rejects evidence for another task, hand-off, PR, base, head, authority, or required check, and stores the accepted result under that task.
`fleet_merge_handoffs` and `fleet_status` show the hand-off and imported evidence after a restart.

Imported evidence is audit material only.
It does not create a decision, receipt, queue submission, waiver, or landing authority, and success for one head can never authorize another head.
After T09 completes, use `fleet_forge` to observe the actual GitHub state; normal `fleet_land` still needs that independent confirmation and its existing guards before cleanup.

For GitHub projects, dispatch and confirmed landing fast-forward the local base from `origin`; a diverged or dirty base refuses.
A fork direct-PR policy still reads and fast-forwards the base from upstream `origin`; only the worker branch goes to the fork.
Workers keep the base recorded when they started, so a sibling whose base has since moved needs retirement and a new task.

## Captain calls and completion attestation

A captain call is a durable task hold, never inferred from report prose, a review artifact, or an intake `fleet_hold`.
Hold with `fleet_captain_hold`; resolve only with `fleet_captain_answer`/`fleet_captain_release` (the captain's exact words), `fleet_captain_reconcile` against a recorded `fleet_captain_reconcile_request`, or a declared `fleet_captain_pr_policy` settled by `fleet_captain_settle_pr`.
Every report or visual review must end with `fleet_captain_complete` (a reviewed inventory or an explicit empty result); `fleet_captain_verify` checks that attestation, and promotion, report handoff, annotation import, scout teardown, and scout retirement all require it to pass, so a report cannot be marked done with an unattested captain-call inventory.
`fleet_status`, `fleet_captain_status`, and `fleet_ahoy` are the Bearings surface for active calls, outcomes, divergences, and attestations; `fleet_captain_diverged` reports a status-side resolve against a still-active hold without closing anything.
All of this is OC2-native and survives service restart with no main-firstmate bridge; existing legacy holds stay in legacy until answered there or explicitly re-registered with `fleet_captain_hold`.
See [the captain-hold lifecycle](captain-hold-lifecycle.md) for the full record model, resolution semantics, and divergence/PR-settlement rules.

## Supervise and recover

- **Bearings:** Ask for fleet status across projects and use its cursor to read older tasks.
  Request the recent decision view with GitHub enrichment explicitly enabled.
- **Ahoy:** Use `fleet_ahoy` for recent decisions, pending forms, and retained outcomes.
- **Stow:** Use `fleet_stow` to save a keyed operator or project note, list live notes, or read the cold archive with `archive: true`.
  Operator notes default to `pinned`; project notes default to `aging`; an explicit `tier` or an existing `<!--a:…-->`, `<!--p:…-->`, `<!--P-->` or `<!--g-->` marker selects the legacy clock.
  Aging entries go stale after 30 days, perishable entries after 7 days, and the optional pass horizon adds 10 and 3 unreinforced passes respectively.
  Set the fleet plugin's `fleet_memory_budget` (estimated tokens, default 7500) and `fleet_memory_pass_horizon` options in the same plugin configuration as the fleet identity.
  `fleet_stow_budget` reports the per-scope estimate, the total, and the pinned or legacy-grace floor.
  Before a reset, `fleet_stow_sweep` returns up to 100 unswept liaison messages with open records, memory, and the budget.
  Complete the sweep with its `through` position, notes, records left open, and `reinforced` entries that name independent session evidence for each refreshed tier clock.
  The pass archives stale or unvalidated entries into the append-only cold tier with provenance, archives the oldest eligible aging entries when over budget, and never archives pinned or pending-grace entries automatically.
  A pass that cannot reach the budget reports the remaining shortfall and floor instead of claiming success.
  Repeat while messages remain.
  Compacted history appears only as OpenCode's compaction summary.
  A provider compaction hides that history from the sweep; the entry says so and the receipt lists it under `unreadable`.
  `fleet_memory_import` proposes the list entries of an existing Markdown memory file and reports how many other lines it skips.
  Operator notes are loaded into the liaison's context, and the cascade adds each registered project's notes to its own workers' prompts without crossing project boundaries.
  When the optional peer bridge is configured, `completeSweep` also sends only eligible project entries to matching peers and records per-peer transport/budget receipts; operator memory never leaves OC2.
  Without that bridge, remote secondmate and remote-lead cascades stay with the legacy Stow path.
- **Quiet:** Approve quiet posture to keep routine successful notices in status rather than in the conversation.
  Attended decisions stay available.
- **Away:** Approve away posture to keep routine notices in status and suspend attended publication, validation decisions and registry changes.
  An optional landing grant must name existing non-sensitive task heads and an expiry within 24 hours, expressed as Unix milliseconds.
  Expiry ends the grant without changing the saved posture.
  Return to attended mode with a new native decision.

Open the configured location again after a service restart to activate its plugin and reconcile its recorded transitions.
Use `fleet_reconcile` to rerun reconciliation after correcting an unavailable project or service.
Use `fleet_interrupt` for a verified running child.
Supervision runs every five minutes as an OpenCode automation in a dedicated `Firstmate supervision` session.
That session's agent can only call the observation tool, and no model turn runs in it.
Keep OpenCode automations enabled; if scheduling fails, the service log reports it and `fleet_reconcile` still reconciles and returns `supervisionError`.
A pull request that no longer matches its published head or base alerts the liaison once, because its checks and reviews can no longer be observed.
The liaison is alerted once for a missing or moved session, a worker idle without a settled turn, or one unsettled for 30 minutes.

### Native attention

`fleet_attention` reads durable attention records and the service/liaison heartbeat, and `fleet_status` and `fleet_ahoy` include their active records.
Records cover pending decisions, stuck, unsettled, stale and failed workers, failed checks, pull-request conditions, and service gaps.
Each record has a stable `attn_…` id, kind, subject, state, timestamps, and dedupe identity; repeating the same condition or replaying after restart does not create another notification.
Pending decisions use OpenCode's native push surface with the native form id, so a native form notification with the same id is replaced rather than duplicated.
Failed checks and worker conditions use the same plugin push path, and `experimental.push.clear` removes them when the condition resolves.
Native form and permission notifications are also observed into the same durable model.
`fleet_attention` accepts `state` (`active`, `resolved`, or `all`), `kind`, and `limit` filters.

The heartbeat is refreshed at startup, recovery, and each five-minute supervision run, with a default stale threshold of 15 minutes.
Set `fleet_attention_stale_after_ms` in the fleet plugin options to change that threshold; keep it above the five-minute supervision interval for normal operation.
`heartbeat.freshness` is `fresh`, `stale`, or `stopped`, and the record includes the last detected service gap.
A closed OpenCode client does not stop server-side native push; actual device delivery still requires the running OpenCode service and a registered phone.
A dead OpenCode service cannot report its own outage.
The last heartbeat remains durable, and the first successful restart records a `service-gap` with its outage interval; this is recovery evidence, not real-time service-down coverage.
The controlling scope is OC2-native only, so no ntfy, Herdr, OS-notification, webhook, or external-watchdog delivery is added.
See the [native attention acceptance matrix](parity.md#native-attention-acceptance-matrix-t05-replaces-p13-external-channel-wording) for the condition-by-condition boundary.

Use `fleet_validate_release` to approve release of validation custody once its run is terminal or was never created.
The status check must answer, so initialize or restart `no-mistakes` first if it is unavailable.
Use `fleet_retire` to approve retirement of a clean workspace that will not land.
It archives the session, keeps the head under `refs/firstmate/retired/`, frees capacity, and does not satisfy dependent tasks.
A dirty workspace is never removed.
For a missing unshipped session with no validation owner, use `fleet_recover_worker` to approve reuse of its existing worktree.
A mismatched archived, moved, dirty, or still-owned workspace stays in place for inspection.

## Migration and rollback

The supported trial is a fresh OpenCode fleet on a separate neutral session and separate OpenCode data directory.
The legacy Firstmate home, active workers, validation runs, worktrees, remote leads, approvals, and event history stay with their existing owners.
Complete or park work there before manually filing new work here.
Copy only explicitly approved project entries and intentional memory notes; there is no state importer or dual writer.
Never reuse a legacy worker branch or worktree as a new task.

Before upgrading the plugin, settle running workers, answer forms and let validation drives finish.
Approve `fleet_upgrade_drain`.
It records each retained task's status, worktree, head and pipeline run, refuses further liaison mutations, and removes the `firstmate-supervision` automation.
Status reads, forge refreshes and native session events can still record what they observe.
If the automation cannot be removed, the fleet stays open and the drain can be requested again.
Save the exact plugin revision and OpenCode configuration, and back up that service's data with the service stopped.
Validate the new revision against the [pinned integration suite](../README.md#verify) in isolation before using it with existing records.
Verify the source and target release manifests and the explicit compatibility direction with the [release adoption procedure](release.md).
Leave the same neutral path, liaison ID, data directory and plugin package identity in place.
After restarting, `fleet_upgrade_resume` lists every difference from the drained record; approving it reopens the fleet and schedules supervision again.
`tests/integration/upgrade.test.ts` rehearses this between two versioned release directories with a held validation gate, then drains again, restores the earlier release, and rereads the exact head, worktree, run, gate, decisions and supervision schedule before resuming.
Both resume operations require a mismatch list of `[]`.
To return to the previous revision, drain, restore its verified files, restart and resume the same way.

To roll back the trial, stop new dispatch and finish, recover, or explicitly hand off its active tasks through their current owners.
Approve `fleet_upgrade_drain`, then record each task ID, worktree path, head, pending decision and pipeline run before disabling the fleet plugin in the trial configuration.
Confirm that the `firstmate-supervision` automation is gone before disabling it.
If the plugin cannot load to drain, pause or delete that automation through OpenCode's automation API.
Keep the OpenCode data and Git worktrees for recovery.
Resume legacy intake for new work; do not recreate unfinished OpenCode workers in a legacy task from an inferred status.
Restoring an older code/data snapshot does not undo a Git ref update, a publication, or a pipeline action.
Re-read those systems before replaying any operation after restore.
