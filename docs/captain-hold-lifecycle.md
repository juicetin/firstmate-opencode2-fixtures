# Captain-hold lifecycle in OpenCode 2

This is the OC2-native implementation of the captain-hold lifecycle policy.
The policy reference is the main Firstmate `captain-hold-lifecycle` skill; the mechanism here uses OC2 records and has no main-firstmate bridge.

## Records

A captain call is a field on the ordinary task record, not a separate decision type and never an inference from prose.
It carries the reason, originating review, hold-set timestamp, optional deferral, lifecycle number, active flag, exact-answer resolutions, reconcile notes and requests, and any declared PR settlement policy.
A separate keyed status-decision record models the status-log side of the same call.
The origin task carries the completion attestation.
All of these records survive service restart.

## Commands

| Tool | Effect |
| --- | --- |
| `fleet_captain_hold` | Hold a task with a question and options, optionally naming the origin and a deferral. Repeating an active hold preserves its timestamp. |
| `fleet_captain_answer` | Record exact captain words and close, or release with `release: true`. |
| `fleet_captain_release` | Record exact captain words and lift the hold without completing the work. Attended-only. |
| `fleet_captain_reconcile_request` | Record the captain's selection that a call needs re-checking. |
| `fleet_captain_reconcile_list` | List pending reconcile requests. |
| `fleet_captain_reconcile` | `close` with evidence, or `note` while leaving the call held. Requires the pending request. |
| `fleet_captain_complete` | Attest a reviewed inventory or an explicit empty inventory on the origin. |
| `fleet_captain_verify` | Read-only durability and completeness check used before teardown and promotion. |
| `fleet_captain_diverged` | Read-only report of a status-side resolve that contradicts an active hold. |
| `fleet_captain_status` | Active calls, outcomes, divergences, and attestations for Bearings. |
| `fleet_captain_status_resolve` / `fleet_captain_status_reopen` | Model the keyed status-side record without changing the hold. |
| `fleet_captain_pr_policy` | Declare the exact PR, terminal event, and close/release action that answers the whole held question. |
| `fleet_captain_settle_pr` | Apply a declared policy from recorded forge evidence for that PR. |

`fleet_status` includes the same `captain` board, and `fleet_ahoy` carries it beside decisions.
Active calls stay visible after worker retirement.
Calls are bucketed `live`, `dated`, `aged`, or `resolved`; only a live call is actionable by default.

## Completion gate

`fleet_captain_complete` is required before a report or visual review is treated as complete.
An empty inventory is explicit and is refused while a captain-held item remains for the origin, including an unowned hold.
A non-empty inventory must cover every active hold for the origin, must not name the origin itself, and must contain only durable entries.
Each entry is checked by lifecycle and question fingerprint, so re-holding or editing a question invalidates the earlier attestation.
A new hold or a status decision opened after the attestation also fails verification.

The gate is enforced on promotion, report-handoff acceptance, annotation import, scout report teardown, and scout retirement.
A completed report, visual review, teardown, or generic task close never clears a captain hold, and a held task never satisfies dependencies.

## Divergence

A hold opens the keyed status decision.
A non-empty attestation closes a still-open status decision as `captain-held`, which is a verified transfer rather than a divergence.
A status-side `resolved` close while the hold remains active is reported by `fleet_captain_diverged` and changes nothing.
Only the captain's exact answer, evidence-backed reconciliation, or declared PR settlement resolves the durable hold.

## PR settlement

A policy is per-task configuration, not an inferred link.
It records the canonical PR URL, the declared event, the close/release action, and a fingerprint of the question, hold lifecycle, and resolution count.
Settlement requires the task's recorded publication to be that PR and uses the forge adapter's terminal observation.
`merged` and `closed` are distinct; `terminal` accepts either.
A different terminal event drops the policy and leaves the hold open.
A changed question or a re-hold invalidates the policy.
Settlement records forge evidence with mode `forge-closed` or `forge-released`, never captain answer text.
Release settlement waits for attended posture.

## Legacy boundary

No main-firstmate bridge is used.
OC2's own task and records storage satisfies the lifecycle, restart, and exact-answer requirements.
Existing legacy holds are not imported or inferred from legacy files, status, or an OC2 intake hold.
They remain in legacy until answered there or explicitly re-registered with `fleet_captain_hold`.
Cross-home and secondmate captain-call routing remains outside this contract.

## Regression evidence

`tests/unit/fleet.test.ts` covers:

- durable hold, idempotent re-hold, dispatch refusal, and status/Bearings presentation;
- exact answer, idempotent replay, changed-answer refusal, reserved `reconcile`, release, and away refusal;
- reconcile request requirement, note versus evidence-close, and request retirement by answer;
- empty and non-empty completion attestation, incomplete inventory refusal, stale/changed questions, new holds, and durable answered entries;
- divergence detection without closure;
- PR policy declaration, exact-event settlement, mismatched terminal events, question changes, unrelated PRs, and release semantics;
- no inferred import of an intake hold;
- report promotion, visual-review import, and teardown gating.

`tests/integration/t13-rehearsal.test.ts` drives the public tools on a real OpenCode service and proves that an active hold, an exact answer, and empty/non-empty completion attestations survive service restarts and remain visible in `fleet_status`, `fleet_captain_status`, and `fleet_ahoy`.
