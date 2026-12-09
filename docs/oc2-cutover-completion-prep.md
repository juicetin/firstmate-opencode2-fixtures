# OC2 cutover completion preparation

This package turns the T13 run-2 no-go into an executable completion path for
`v0.3.1`, the T13 rerun, T14, B05/B06, and T16/soak. It is a preparation
artifact only. It does not tag or publish a release, mutate a live home, move
a secondmate, or retire upstream Firstmate.

Primary inputs are:

- T13 run 2: `/data/repos/firstmate/data/oc2-cutover-acceptance-r2/report.md`;
- cutover plan: `/data/repos/firstmate/data/oc2-legacy-cutover-plan/report.md`;
- v0.3.0 release evidence:
  `/home/justin/.treehouse/firstmate-b8697d/8/firstmate/data/oc2-b03-candidate-release/`;
- merged preparation PR
  https://github.com/corto-agent-gateway/firstmate-opencode2/pull/7;
- the separate release runbook, `docs/release-v0.3.1-runbook.md`.

## Current blockers at a glance

1. The merged OC2 `0.3.1` candidate code contains the B08/B09/B10 parser
   hardening, but the current production main adapter does not yet contain the
   corresponding descriptor/cascade fix. At the preparation snapshot,
   `/data/repos/firstmate/bin/fm-peer-bridge.sh` still has SHA-256
   `7ed64d381691be07f4766d3ad03d34b84192135f6621e8f217b0a450a23244f5`,
   and `fm-peer-bridge-lib.sh` has
   `644b0cee469efde0958f2e00efcac66dded61f2b5ca21a521f4341d11b8d4187`,
   the same adapter hashes recorded before the T13 run-2 P15 failure.
2. A separate main-firstmate worktree has a passing fixed-adapter joint proof
   at `data/fm-peer-bridge-descriptor-contract/proof/joint-oc2-v0.3.0.log`.
   That proof is useful evidence of the intended contract, but it is not a
   production-adapter pass until the fix is merged and the exact merged
   adapter passes again.
3. `v0.3.1` is package/policy preparation only. There is no `v0.3.1` tag,
   `release/v0.3.1.json`, final artifact set, or exact-candidate `0.3.1`
   custody evidence.
4. The joint P15 route, full T13 go, T14 captain instruction, T16 decisions,
   and soak are still open. Nothing in this package waives them.

## 1. T13 rerun matrix

T13 run 2 remains valid historical evidence for an 18/19 no-go. It is not a
substitute for the fresh run. The T13 run-2 brief required all P01-P19 probes
to be executed again on the exact candidate, and the next run must do the same
on the `0.3.1` candidate. The table therefore separates reusable inputs from
evidence that must be regenerated and evidence that only the main-firstmate
joint harness can produce.

`JOINT` means the OC2 repository cannot produce the probe alone: it needs the
production main adapter, live-home read-only state, main-owned fixtures, or a
physical/operator action. `REGEN` means a fresh T13 run-3 artifact is
mandatory even when the run-2 result is retained as precedent.

| Probe | Existing valid evidence retained | Next-run requirement | Harness / entry point and owner |
|---|---|---|---|
| P01 revision/environment | `P01-environment.txt`, `P01-release-identity.json`, `P01-package.json`, release verify and suite logs | `REGEN` on exact `v0.3.1`: tag object, commit, tree, manifest/artifact hashes, plugin/package hashes, runtime/tool versions, all suites | `npm run typecheck`, `npm test`, `npm run test:integration`, `npm run test:release`, `release:verify`; OC2 plus T13 owner |
| P02 neutral liaison isolation | `P02-isolation.json`, `P02-server.log`, `T13-rehearsal/P02-*` | `REGEN` against the candidate plugin bytes and a fresh neutral/data directory | T13 `r2-t13-rehearsal.test.ts` entry named in `T13-rehearsal-test.log`; `JOINT` harness |
| P03 restart identity | `P03-restart-identity.json`, `P13-native-attention.json` | `REGEN` on candidate; same parent/project/path/storage and one stable attention ID | T13 rehearsal harness plus `tests/integration/fleet.test.ts`, `restart.test.ts`, `native.test.ts`; `JOINT` harness |
| P04 project matrix | Seven per-project JSON files, `P04-negative.json`, `P04-clones-current.txt` | `REGEN` with fresh clones and a current registry/policy/remote re-read; do not copy stale heads or dirty bytes | `tests/integration/project-registry.test.ts`, `fork-publication.test.ts`, `local-landing.test.ts` and T13 clones; `JOINT` for current live registry |
| P05 repo-managed worktree | `P05-worktree-policy-test.log` | `REGEN` across dispatch, restart, recovery, promotion and cleanup on the candidate | `tests/integration/worktree-policy.test.ts`, `worktree-adapter.test.ts`; OC2 harness |
| P06 intake/dependencies/holds | `P06-dependency-holds.json`, `P06-captain-release.json` | `REGEN`; unique IDs, enforced dependency, held dispatch refusal, exact-answer release and restart persistence | T13 rehearsal harness and `tests/integration/fleet.test.ts`; `JOINT` harness |
| P07 scout report/promotion | `P07-scout-test.log`, `P07-scout/` report hash and promotion/cleanup records | `REGEN`; report retained before cleanup and separately authorized ship receives it | T13 rehearsal harness; `JOINT` harness |
| P08 supervision/dedupe | `P08-supervision-restart-test.log` | `REGEN`; one alert for silent/missing/failed-check conditions, stable ID across restart, latency measured | `tests/integration/fleet.test.ts`, `workflow.test.ts`, T13 harness; `JOINT` harness |
| P09 away/quiet authority | `P09-posture-test.log` | `REGEN`; away expiry creates no landing and cannot land the expired head; quiet suppresses only routine notices | `tests/integration/posture.test.ts`; OC2 harness |
| P10 direct-PR canary | `P10-direct-pr-live.log`, PR https://github.com/juicetin/firstmate-opencode2-fixtures/pull/17, final head/merge JSON, archive | `REGEN` on candidate using fixture authority only; prior PR is historical, not a new canary | `tests/integration/live-delivery.test.ts` with existing live-test opt-in; `JOINT` fixture execution |
| P11 no-mistakes canary | `P11-no-mistakes-live.log`, run `01M9BT6Y5VGMDM0CNXZYQKGQ37`, PR https://github.com/juicetin/firstmate-opencode2-fixtures/pull/18 | `REGEN`; one run/gate/head through restart, publication, merge and cleanup | `tests/integration/live-pipeline.test.ts`; `JOINT` fixture execution |
| P12 local-only canary | `P12-local-landing-test.log` | `REGEN`; dirty/moved-base/wrong-head refusal and exact-head landing | `tests/integration/local-landing.test.ts`, `landing.test.ts`; OC2 harness |
| P13 native attention | `P13-native-attention.json`, `P13-device-test.log`, `P13-device/P13-registered-device-relay.json` | `REGEN` on candidate for native IDs/restart/service-gap recovery; B05 wording accepted separately; physical device hop is B06, not a hidden P13 pass | T13 native harness; B06 physical check is `JOINT` operator action |
| P14 usage admission | Five quota fixtures, `P14-usage-admission-test.log`, `P14-restart-readback.json` | `REGEN`; low/exhausted/unknown/unmeasurable outcomes and unchanged provider/model/variant | `tests/integration/usage-admission.test.ts`; OC2 harness |
| P15 secondmate bridge | `P15-joint-production/`, `P15-post-discovery/`, component suites; main fixed-adapter proof under `data/fm-peer-bridge-descriptor-contract/proof/` | `REGEN` as a complete real-client joint route on the exact candidate and merged main adapter; no seed/shim, no component-only substitution | `JOINT` only; commands below |
| P16 queue/waiver boundary | `P16-live-policy.log`, empty ruleset readback, `P16-breakglass-test.log`, `P16-T09-proof/` | `REGEN`; OC2 refusal plus main-owned attended break-glass refusals and fixture success | `tests/integration/live-policy.test.ts` and main `tests/fm-breakglass-merge-tests.sh`; `JOINT` main authority |
| P17 memory/review | `P17-memory.json`, `P17-maintenance-test.log`, `P17-review/` | `REGEN`; provenance/isolation/budget/decay and exact-worker feedback | `tests/integration/maintenance.test.ts`; OC2 harness |
| P18 exact-candidate custody | `release-acceptance-candidate.json`, `P18-candidate-custody.json`, `P18-release-compatibility.log` | `REGEN` after the tag: `0.3.0 -> 0.3.1` and rollback, both mismatch lists `[]` | `FIRSTMATE_UPGRADE_FROM=v0.3.0 FIRSTMATE_UPGRADE_TO=v0.3.1 npm run test:release`; OC2 release tooling, T13 owner acceptance |
| P19 single writer/drift | `P19-switch-test.log`, `P19-switch/`, `P19-current-baseline.json`, `P19-current-drift.json` | `REGEN` against a fresh read-only live baseline immediately before the real freeze; old counts are drift observations only | T13 `r2-t13-rehearsal.test.ts` freeze/activation entry; `JOINT` main live-state access |
| P20 upstream retirement | None; explicitly out of scope for T13 run 2 | `REGEN` only after soak and T16, during captain-authorized T15 | `JOINT` main-only; see section 5 |

### Known T13 harness entry points

Use the existing harnesses; do not build a parallel test system.

The OC2 repository owns these repeatable entry points:

```sh
# P15 deterministic fixture matrix (supporting evidence)
FIRSTMATE_PEER_EVIDENCE_DIR=/isolated/evidence/p15-fixture \
  node --test tests/integration/peer-bridge.test.ts tests/integration/peer-tools.test.ts

# B01 production-adapter signature compatibility
FIRSTMATE_PEER_EVIDENCE_DIR=/isolated/evidence/p15-b01 \
  FIRSTMATE_PEER_BRIDGE_ADAPTER=/data/repos/firstmate/bin/fm-peer-bridge.sh \
  node --test tests/integration/peer-bridge-joint.test.ts

# B08-B10 production-adapter joint contract, with no descriptor seeding
FIRSTMATE_PEER_EVIDENCE_DIR=/isolated/evidence/p15-joint-contract \
  FIRSTMATE_PEER_BRIDGE_ADAPTER=/data/repos/firstmate/bin/fm-peer-bridge.sh \
  node --test tests/integration/peer-bridge-production-contract.test.ts
```

The main-firstmate joint harness owns these run-2 entry names:

- `tests/integration/r2-t13-rehearsal.test.ts` for the P02/P03/P04/P06/P13/P17/P19
  isolated matrix, evidenced by `T13-rehearsal-test.log` and attempts 1-3;
- `tests/integration/r2-p15-production.test.ts` for the real-client production
  P15 path, evidenced by `P15-joint-production-test.log`;
- `evidence/P15-post-discovery/r2-p15-post-discovery.test.ts` for post-discovery
  component coverage only;
- main `tests/fm-peer-bridge.test.sh` and
  `data/fm-peer-bridge-descriptor-contract/proof/joint-oc2-v0.3.0.test.ts` for
  the merged-adapter contract proof.

The `r2-t13-rehearsal.test.ts` and `r2-p15-production.test.ts` names are
present in run-2 logs, but those two source files are not in the OC2 release
tree. The T13 run-3 main-firstmate owner must recover or retain the exact
harness sources before running the matrix, record their SHA-256 values, and
place them in the run-3 candidate test overlay. This is an explicit harness
custody task, not permission to invent replacement coverage. The
`r2-p15-post-discovery.test.ts` source is retained under the run-2 evidence
directory and can be checksum-verified directly.

### Required real-client P15 route

Run this against the real production adapter from the merged main-firstmate
checkout, with a real OC2 candidate `PeerBridge`/`PeerBridgeTransport` and an
isolated main home, isolated peer homes, isolated keys, and a recording fake
OpenCode endpoint for the peer worker. Never point it at the live OpenCode
service or a live secondmate endpoint.

The route must use the real `fleet_peer_list`, `fleet_peer_route`,
`fleet_peer_status`, `fleet_peer_reconcile`, and memory-cascade client paths.
The adapter may be wrapped only for byte capture; the wrapper must execute the
production adapter and record both wrapper and production SHA-256 values.

| Stage | Required action and pass condition | Evidence |
|---|---|---|
| Discovery, all peers | Call project-less `peer.describe`/`fleet_peer_list` with probe false. Every local descriptor must have exact `identity`; an unavailable peer must have explicit `identity_error` and remain unusable. No identity may be fabricated. | `P15-list-descriptors.json`, raw requests/responses, adapter/library hashes |
| Discovery, project scope | Call project-scoped single-peer describe. `identity`, `owner`, `allow_projectless`, `projects`, and policy-derived `allowed_ops` must match the all-peer descriptor and policy. | `P15-single-describe.json`, `P15-adapter-pin.json` |
| Transport signatures | Verify project-less and project-scoped payload hashes under B01/B02 semantics, including a production-to-production exchange. | `P15-transport-hash-matrix.json`, `P15-transport-hashes.log` |
| Admission and grant | `fleet_peer_route` must reach `delivery.state=admitted` using `allowed_ops`. Remove `peer.admit` from policy, re-describe, and prove `op_forbidden` occurs before an adapter call or durable client request. Restore the grant and re-describe for the positive route. | `P15-route-dedupe.json`, policy before/after, client record listing |
| Exact-once admission | Retry the same stable key and payload; the same request ID/corr and one inbox/prompt remain. Change the payload; require `idempotency_conflict` and no second prompt. | `P15-route-dedupe.json`, inbox listing, fake-server log |
| Worker acknowledgement | Move the real inbox message to `handled/`; `fleet_peer_status` must show `worker_ack=acknowledged` while the reply is still pending. | `P15-ack-reply-document.json`, inbox/handled and status records |
| Correlated reply | From the peer home, use real `bin/fm-secondmate-report.sh --doc done <corr> data/report.md "see report"`. Poll `fleet_peer_status`; `reply.state=resolved` must bind the same corr. | `P15-ack-reply-document.json`, status lines, pending-reply records |
| Document fetch | Fetch with `include_document=true`; content and SHA-256 must match the offered `data/*.md` pointer. Repeat must be identical. Bare prose, traversal, and symlink offers must be refused. No transcript/context/message endpoint may be called. | `P15-ack-reply-document.json`, `P15-document.json`, fake-server requests |
| Descriptor reconcile | `fleet_peer_reconcile` must refresh the descriptor and return `status=ok` with `errors=[]`; a missing grant must fail closed rather than being inferred. | `P15-reconcile.json` |
| Memory cascade | Run an explicitly project-scoped cascade. The response must carry exact top-level peer identity; peer error must be absent, transport/result must show real delivery, and aggregate `ok` must not hide an identity error. Verify only project memory is sent, operator memory is excluded, per-home budgets stay separate, and replay derives status from peer errors too. | `P15-memory-cascade.json`, `P15-memory-cascade-raw.json`, peer stow receipt/readback, cascade records |
| Restart replay | Restart the real adapter and use a fresh OC2 client/service instance. Prepared, delivered, acknowledged, and replied work must retain the same request/corr; no new admission, prompt, status line, reply, or attention may appear. | `P15-restart-replay.json`, restart timestamps, adapter ledger/inbox, fake-server log |
| Slow/unreachable | Route to a slow peer and to a missing/unreachable home. Results must stay non-ok (`unknown`, `timeout`, `home_unavailable`, or `server_unreachable` as appropriate); a host route stays `remote_deferred`. | `P15-slow-no-failover.json`, timing and adapter responses |
| Profile isolation | `security` and `lawy-uiux` must stay on their isolated profiles when unavailable and resume the same session after restore; meta hashes and profile URLs must not change, and desktop must never receive those sessions. | `P15-profile-isolation.json`, before/after meta hashes, fake-server logs |
| Owner transfer | Exercise `legacy -> oc2 -> legacy -> oc2` through the real owner flag and watcher exclusion. Each owned status line must be consumed once, uncorrelated lines preserved, historical alerts not re-emitted, and a post-transfer legacy send refused. | `P15-owner-transfer.json`, owner history, watcher exclusion and legacy-send guard records |
| No failover | While the slow/missing peer is exercised, prove the healthy peer receives nothing, no SSH is invoked, and no local worker is started as a substitute. | `P15-slow-no-failover.json`, `ssh-tripwire.json`, process listing |
| Recovery/cadence | A missed reply produces one recovery repost and at most one keyed escalation; a late correlated reply resolves it. The five-minute reconcile/replay cadence emits no duplicate after restart. | `P15-recovery.json`, `P15-cadence.json`, inbox and cursor records |

The existing main fixed-adapter proof already covers list, single describe,
route/dedupe, ack/reply/document, reconcile, restart, slow/no-failover, cascade,
`identity_error=home_unavailable`, and changed-identity `identity_mismatch`.
The T13 joint run must additionally retain the profile-isolation, owner-transfer,
project-scope, and real-service restart evidence above rather than assuming
the component matrix covers them. Any failure is blocking; do not convert it
to a descriptor seed or waiver.

## 2. T14 live-home switch checklist

**Do not execute this section in this task.** T14 is main-firstmate-owned,
local-only, and captain-gated. The OC2 repository owns release verification and
the `fleet_*` operation contracts, not the live migration. The exact legacy
freeze, backup, service-stop, config-restore, and timer commands are not in the
OC2 repository and must be named in the main-firstmate T14 execution brief
rather than replaced with a new OC2 switch tool.

### Required captain authority

The T14 go must be a current, explicit captain instruction binding all of
these values:

```text
T14 GO: switch live-home intake to OC2 v0.3.1 at commit <C>, using migration
manifest <path> with SHA-256 <M>, in window <W>, with the recorded rollback
path. I accept residual boundaries B05 <and B06, if still open> exactly as
written in the cutover completion package.
```

A prior no-go report, a green fixture run, this runbook, a PR approval, or a
generic "proceed" is not that instruction. T14 must record the captain's exact
words, time, candidate identity, manifest hash, and residual dispositions.
Separate captain instructions are required for T15 upstream retirement.

### Preconditions

- [ ] T13 run 3 is a go, including real-client P15 and exact-candidate P18.
- [ ] The main B08/B09/B10 fix is merged; current adapter/library hashes and
  main revision are recorded and match the P15 evidence.
- [ ] `v0.3.1` tag, `release/v0.3.1.json`, isolated artifacts, both
  compatibility receipts, and both P18 mismatch lists `[]` are verified.
- [ ] T11/T14 migration inventory was regenerated immediately before freeze;
  every task, hold, validation run, worktree, secondmate route, and owner has a
  `finish`, `park`, `handoff`, or `retire` disposition.
- [ ] Zero unowned active items, zero active validation runs without a
  custodian, zero unreconciled captain holds, and one named writer per system.
- [ ] LawY `.beads/interactions.jsonl` and system-config
  `home/dot_config/opencode/opencode.jsonc` dirty states were settled by their
  owners or explicitly dispositioned. Do not clean, stash, or commit them.
- [ ] T12 owned/pinned skill path is active and the legacy skill-path removal
  has a separate tested rollback. Do not remove the legacy path until T15.
- [ ] Relay and voice are verified disabled with no open commitments; remote
  route inventory is current.
- [ ] The P19 freeze/activation/config-restore rehearsal passed on this
  candidate shape with `manifestMismatch: []` and duplicate counts zero.
- [ ] Backups are restorable, checksums verify, rollback is on standby, and a
  low-activity window is selected.
- [ ] B05 residual acceptance is recorded. B06 is either physically verified
  or explicitly accepted as open with the away-reliance restriction.

### Owner-settled dirty checkout commands

Run read-only checks immediately before freeze and save the output:

```sh
git -C /data/repos/lawy-agent-tool-gateway status --porcelain=v1
git -C /home/justin/system-config status --porcelain=v1
git -C /data/repos/firstmate status --porcelain=v1
git -C /data/repos/firstmate rev-parse HEAD
```

Expected T13 run-2 dirt was LawY `.beads/interactions.jsonl` and
system-config `home/dot_config/opencode/opencode.jsonc`; the live state must be
re-read rather than assumed. The project owner must settle or sign the
disposition. These files are not cutover cleanup and must not be discarded.

### Fresh migration manifest

Main-firstmate must regenerate the T11 inventory under its T14 task directory
and record the path and SHA-256 in the switch log. Required fields are:

- home, task ID, state, owner, delivery mode, and disposition;
- exact branch/head/base/worktree/PR;
- validation run ID, gate ID/state, pending decisions and captain holds;
- secondmate route and parent/owner;
- handoff/park/retire authority and evidence;
- backup path and checksum;
- post-switch reconciliation result.

The T13 run-2 values of 107 open tasks, 58 holds, 41 runs, and 507 worktrees
are stale observations, not a manifest. Current `data/secondmates.md` also
has registry drift from the run-2 matrix. Regenerate everything, including
current LawY/system-config dirt and the nine current secondmate entries.
Do not import active legacy tasks into OC2 and do not carry legacy dependency
IDs as if OC2 could satisfy them.

### Freeze, drain, backup, and activation order

| Step | Owner | Action and evidence | Done condition |
|---|---|---|---|
| 1 | main-firstmate | Freeze new legacy intake with the main-owned guarded control. Save before/after state and a refused legacy write. | Legacy writer `frozen`, OC2 writer `closed`, no new legacy item accepted. |
| 2 | main-firstmate + OC2 | Settle or hand off active work. In the liaison call `fleet_upgrade_drain`, approve the native form, and verify the maintenance record and `firstmate-supervision` automation removal. | `fleet_upgrade_drain` accepted; mutations refused; validation runs terminal or explicitly custodied. |
| 3 | main-firstmate | Stop relevant services after drain. Back up `/data/repos/firstmate/data`, `state`, `config`; live OpenCode data and global config; OC2 neutral directory, release/manifest and plugin storage; migration manifest and legacy Git revision. | Backup archive plus per-file SHA-256, restorable test, exact legacy commit/tree recorded. File backup is not a rollback for Git refs, PRs, or no-mistakes state. |
| 4 | main-firstmate | Install the verified `v0.3.1` runtime archive, pinned plugin entry, neutral fleet config, and owned skill path. Preserve the previous config with its hash. | Installed plugin/package hashes match P01; previous config retained and readable. |
| 5 | main-firstmate | Start the OC2 liaison in the physical neutral directory outside Git. Call `fleet_status`; verify session ID, project ID, neutral path, plugin revision, one data-directory owner, and no supervision automation until activation. | P02/P03 live readback passes; no duplicate wake. |
| 6 | main-firstmate | Activate exactly one OC2 intake writer while legacy remains frozen. Record the transition timestamp. | One OC2 writer, zero legacy writers, zero imported legacy tasks, zero ID overlap. |
| 7 | main-firstmate + OC2 | Register projects in plan order: `firstmate-opencode2`, `system-config`, `lawy-agent-tool-gateway`, `corto-design-tokens`, `pi-subagents`, `pi-agent-dashboard`, then `firstmate` only if a concrete task needs it. Run a read-only policy readback after each. | P04 live matrix passes; origin/base/mode/worktreeRoot/fork/local-only values match the fresh registry. |
| 8 | OC2 | Run canaries in this order: scout/promotion, local-only, direct-PR, no-mistakes. Run the LawY canary only after P05 passes. | P05/P07/P10/P11/P12 live evidence passes; one PR/run/task per canary, exact heads retained. |
| 9 | main-firstmate + OC2 | Enable the peer bridge and verify every secondmate route with `fleet_peer_list`, `fleet_peer_route`, ack, correlated reply, document fetch, reconcile, cascade, restart replay, profile isolation, and no failover. Point `oc2-native` at the new parent only after its route passes. | Live P15 route passes against the recorded merged adapter hash; routed work has exactly one owner. |
| 10 | OC2 | Verify native attention with the client closed and the service-gap recovery record after restart. Start the manual dead-service monitoring expectation. | P13 native evidence plus B05 acceptance; no ntfy restoration and no external watchdog. |
| 11 | main-firstmate | Mark legacy backlog read-only, announce cutover and residuals, and begin soak timestamp only after all canaries reconcile. | Single-writer proof, clean post-switch reconciliation, and explicit soak start record. |

The minimum raw transition evidence is the T13 `P19-transitions.jsonl` shape:
`legacy-intake-freeze`, `legacy-intake-frozen`, `oc2-intake-activation`,
`canary-created`, `release-drain-requested`,
`release-drained-and-oc2-mutations-refused`, `oc2-service-stopped`,
`previous-config-restored`, `oc2-intake-deactivated`,
`legacy-intake-resume`, `restored-service-verified`, `manifest-reconciled`, and
`rollback-complete` when a rollback drill or trigger occurs.

### Rollback triggers

Roll back immediately on any of these:

- wrong-project, wrong-worktree, wrong-head, duplicate-dispatch, or
  duplicate-PR activity;
- lost/duplicated captain decision, hold, validation gate, or secondmate reply;
- missed native attention beyond the accepted B05 bound;
- unauthorized quota downgrade, publication, merge, or waiver;
- OC2 service instability that cannot be reconciled without guessing;
- secondmate bridge failure that leaves routed work without an owner;
- descriptor identity/grant/cascade failure, including B08/B09/B10 regression;
- any data corruption or custody mismatch.

Rollback order is: stop OC2 dispatch, drain, record custody, disable the OC2
plugin/restore previous config, close OC2 intake, resume legacy intake for new
work only, preserve OC2 data and Git worktrees, and reconcile every external
effect before replay. `fleet_upgrade_resume` must return `mismatches: []`;
the P19 manifest must show `duplicateWriters`, `duplicatePRs`,
`duplicatePipelineRuns`, `duplicateAlerts`, and `duplicateDecisions` all zero.
A file restore does not undo Git refs, PRs, merges, or pipeline actions.

### Post-switch evidence

- live P01-P19 results with raw logs and `SHA256SUMS`;
- transition log, previous config hash, installed plugin/manifest hashes;
- before/frozen/active/post-switch migration manifests and reconciliation;
- project policy readbacks and canary task/PR/run/merge/archive records;
- per-secondmate correlation, ack, reply, document, cascade, profile, restart,
  owner-transfer, and no-failover evidence;
- native attention IDs, closed-client result, service-gap recovery record, and
  B05/B06 disposition records;
- rollback-readiness snapshot and soak start timestamp.

## 3. B05/B06 residual dispositions

The captain's 2026-12-08 ruling in
`data/oc2-legacy-cutover-plan/captain-ruling-ntfy.md` supersedes the older plan
row that demanded an independent ntfy/OS watchdog. Do not restore ntfy, do not
create an external watchdog, and do not describe recovery evidence as a
real-time dead-service alarm.

### B05: recovery-only dead-service coverage

**Proposed residual acceptance wording**

> B05 is accepted as a recovery-only coverage boundary. OC2 native attention
> covers pending decisions, worker conditions, and failed checks while the
> OpenCode service is running, with stable IDs and restart dedupe. A dead
> OpenCode service cannot emit or deliver real-time attention. On recovery,
> OC2 records the service-gap interval and emits a recovery attention item.
> The operator must manually monitor service liveness, including before away
> periods, and must check the service after any suspected outage. This
> acceptance does not claim an external watchdog, ntfy delivery, or a
> real-time dead-service alarm.

- Owner: OC2 live-home operator.
- Verified evidence: T13 run-2 `P13-native-attention.json` contains
  `serviceGapAfterRestart` with a stable `attn_...` ID and an explicit interval
  during which native attention could not be delivered. `P13-device-test.log`
  also records a service-gap record after an isolated service restart.
- Still unverified: real-time notification while the OpenCode service is dead.
- Required review: at T14 acceptance, before relying on away attention, after
  any OpenCode/attention change, and at soak exit.
- Evidence to refresh: candidate `P13-native-attention.json`, restart
  timestamps, recovered service-gap record, and the operator's manual
  monitoring acknowledgement.

### B06: physical-device native-push hop

**Residual wording to use until the check passes**

> B06 remains open for physical-device delivery. A non-production registered
> fixture phone received closed-client and failed-check pushes at an isolated
> local HTTPS callback. That proves the register/send path only; it does not
> prove that a physical registered phone or desktop displays the notification.
> Away reliance is not authorized until a physical registered device displays
> both a pending-decision and a failed-check notification with stable IDs and
> restart dedupe. This boundary does not authorize ntfy restoration or an
> external watchdog.

- Owner: OC2 live-home operator.
- Existing evidence: `P13-device/P13-registered-device-relay.json` records an
  isolated Android fixture registration, closed-client form push, failed-check
  push, and 13 local callback requests. It explicitly says no physical phone
  or live OpenCode service was used.
- Still unverified: the final physical-device display hop.
- Physical check: in an authorized isolated/canary configuration, register a
  physical Android phone or desktop, close all clients, trigger one pending
  decision and one failed check, observe both displays, restart the service,
  and verify the same native/attention IDs do not duplicate.
- Evidence needed: device platform/model and registration ID, native
  notification IDs, timestamps, screenshots or screen recording, closed-client
  state, failed-check event, restart readback, and dedupe result. Redact push
  tokens and credentials.
- Done condition: both physical notifications are observed, IDs remain stable
  after restart, and evidence is checksummed. Until then B06 is open and the
  operator may not rely on away attention; failure keeps it open rather than
  restoring ntfy.

## 4. T16 runtime migration and soak checklist

T16 is main-firstmate-owned and starts only after T14. Do not migrate a
secondmate, alter a secondmate timer, or change an update source in this
preparation task.

### Current inventory and decisions

Read `/data/repos/firstmate/data/secondmates.md` again at T16 start. The
current registry has nine entries, not a reusable run-2 manifest. It includes
`lawy-platform`, added on 2026-12-09, and the older plan snapshot's
`lawy-oauth` is not a current entry. Every migration decision must bind to the
fresh registry.

| Home | Current registered home (re-read at T16) | Required runtime/update-source decision | T16 done condition |
|---|---|---|---|
| `lawy-uiux` | `/home/justin/.treehouse/firstmate-8bf1b0/2/firstmate` | Default: pin to a named main-firstmate-owned snapshot with no upstream tracking. OC2-native is an alternative only if its runtime/update path is proven. | Named source repo/path/revision, update owner/command, route and custody evidence below. |
| `sysops` | `/home/justin/.treehouse/firstmate-8bf1b0/3/firstmate` | Same decision; preserve chezmoi/live-config authority and do not treat a bridge as a runtime migration. | Same. |
| `lawy-privacy` | `/home/justin/.treehouse/firstmate-8bf1b0/5/firstmate` | Same decision; preserve project/document custody and privacy boundaries. | Same. |
| `security` | `/home/justin/.treehouse/firstmate-8bf1b0/6/firstmate` | Same decision; preserve security-isolated OpenCode profile. | Same plus isolated-profile proof. |
| `lawy-statecharts` | `/home/justin/.treehouse/firstmate-b8697d/2/firstmate` | Same decision; preserve TLA+/program state and open-work custody. | Same. |
| `outlook` | `/home/justin/.treehouse/firstmate-b8697d/9/firstmate` | Same decision; preserve authenticated-browser boundary and private mailbox rules. | Same plus no browser/session authority expansion. |
| `oc2-native` | `/home/justin/.treehouse/firstmate-b8697d/8/firstmate` | OC2-native runtime and OC2 release-manifest adoption are the default. Name its update owner, release pin, and rollback release. | Release pin/drain/resume evidence plus route and custody. |
| `lawy-platform` | `/home/justin/.treehouse/firstmate-360ce5/1/firstmate` | Same default as the other domain homes; bind the decision to the newly registered route, not the stale run-2 list. | Same plus route verification against the current registry. |
| `fm-upstream` | `/home/justin/.treehouse/firstmate-b8697d/7/firstmate` | Do not migrate to an OC2-native runtime. Retire/park only in T15 after soak, T16, and P20 preconditions; preserve archive/private mirror. | T15 retirement evidence, not a T16 migration. |

The safe default for a persistent domain home is a pinned, main-firstmate-owned
snapshot because the cutover plan permits it and it does not force a new runtime
on every domain at once. The T16 owner must name the actual owned repository,
path, revision, and update procedure. If that pin does not exist, it is a T16
blocker, not a detail to fill in during retirement. Choosing OC2-native for
one of these homes requires equivalent evidence and captain/main-firstmate
approval of the change.

### Evidence required per migrated home

- decision: `oc2-native` or `pinned-owned-snapshot`, owner and approval;
- old runtime/update source: checkout path, Git revision, remotes, tracking
  branch, timer/update command, and skill/config include paths;
- new runtime/update source: repository, path, exact revision, artifacts or
  snapshot checksum, update command, rollback revision;
- inherited material: backlog, captain holds, pending decisions, memory,
  reports, open PRs, worktrees, and task history with `finish`, `park`,
  `handoff`, or `retire` dispositions;
- route evidence: `fleet_peer_list` exact identity/projects/profiles,
  `fleet_peer_route` admission/ack/correlated reply/document, reconcile,
  project-scoped cascade, restart replay, and no failover;
- update evidence: one no-op check, one authorized update to the pinned source
  or OC2 release, and rollback to the previous pin;
- security evidence: no runtime config/process reference to
  `/data/repos/firstmate/.agents/skills` or an upstream-tracking checkout after
  T15, and no secret/token copied into evidence.

Read-only command shapes for the T16 evidence manifest are:

```sh
git -C <runtime-checkout> rev-parse HEAD
git -C <runtime-checkout> rev-parse 'HEAD^{tree}'
git -C <runtime-checkout> remote -v
git -C <runtime-checkout> status --porcelain=v1
readlink -f <runtime-checkout>
systemctl --user list-timers --all 'fm-upstream*'
ps -eo pid=,args= | grep -E 'firstmate|fm-upstream|opencode' | grep -v grep
grep -R -n '/data/repos/firstmate\|kunchenguid/firstmate' <owned-config-path>
```

These are evidence commands for the main-firstmate T16 worker, not actions to
run against live homes now. `remote -v` must not show a live upstream-tracking
update path after the migration. The retained `kunchenguid/firstmate` name may
appear only in archived evidence or an explicitly disabled historical remote,
not in a runtime update path.

### Soak entry and exit

Soak entry requires T14 post-switch probes green, single-writer reconciliation
clean, rollback on standby, B05 recorded, and a fixed start timestamp. T16 may
run during soak, but T15 may not start until both soak and T16 are complete.

The minimum soak is seven days and all of these drills:

- at least one task in each delivery mode: scout/promotion, local-only,
  direct-PR, and no-mistakes, including the LawY worktree-policy canary;
- one service restart with identity/session/attention/peer replay dedupe;
- one away/quiet expiry with no unauthorized landing;
- one closed-client native attention drill and one service-gap recovery drill,
  with B06 physical-device evidence before away reliance;
- one OC2 release adoption through the manifest-gated drain/resume path and
  one rollback drill, both with `mismatches: []`;
- daily review of alerts, quota decisions, task outcomes, secondmate replies,
  manual workarounds, and unresolved rollback triggers.

Soak exit requires all seven daily reviews, every drill, no open rollback
trigger, T16 complete for every non-retiring home, P20 evidence ready, named
owners/review dates for residuals, and a captain go/no-go review. A quiet day
is valid; missing evidence is not.

### P20 upstream-retirement evidence

Only the later captain-authorized T15 may execute these steps. P20 must retain:

- `systemctl --user disable --now fm-upstream-watch.timer`, then
  `is-enabled=disabled` and `is-active=inactive`;
- the guarded `fm-upstream` retire/park record, with no push to public
  upstream and an archive/private-mirror checksum;
- per-home T16 update-source manifest proving OC2-native or owned pinned
  snapshots for every remaining home;
- config and process grep showing no live runtime reference to an
  upstream-tracking Firstmate checkout or `/data/repos/firstmate/.agents/skills`;
- removal of the legacy skills path from live OpenCode config only after the
  T12 replacement path and rollback are proven;
- a successful OC2 release upgrade using `release/v0.3.1.json` (or the
  approved successor) and `fleet_upgrade_drain`/`fleet_upgrade_resume`, with
  `mismatches: []`;
- post-retirement route/cascade/attention checks and confirmation that update
  coverage was not lost for any home.

Rollback after T15 is not a file-copy reversal and must not silently re-enable
`kunchenguid/firstmate` tracking. Restore only from the retained archive or a
main-firstmate-owned pinned snapshot under a new captain-gated rollback
instruction. Reconcile Git refs, PRs, and no-mistakes state separately. Keep
the archive even after a successful retirement; deletion is a later reviewed
cleanup, not part of P20.

## 5. Blockers and ownership: ordered remaining actions

No row below authorizes its own execution. In particular, rows 7-11 wait for
joint P15, row 17 waits for the captain's T14 words, and rows 25-27 wait for
T15 authority.

| # | Owner | Dependency | Action, command/evidence | Done condition |
|---|---|---|---|---|
| 1 | OC2 | None | Merge this preparation branch through the normal PR path; retain `docs/release-v0.3.1-runbook.md`, this package, and the checksummed preparation evidence. | PR ready/non-draft, checks green; no tag, final artifact, live mutation, or parallel updater. |
| 2 | main-firstmate | None | Merge the B08/B09/B10 descriptor/cascade fix for `pb_describe_one`, `op_describe`, and `op_cascade`; run `bash tests/fm-peer-bridge.test.sh`, ShellCheck, doc checks, and T07 affected suites. | Production adapter/library hashes change from the run-2 pre-fix values; B08-B10 regressions pass without relaxing the OC2 parser. |
| 3 | main-firstmate | 2 | Re-run `data/fm-peer-bridge-descriptor-contract/proof/joint-oc2-v0.3.0.test.ts` against the exact merged adapter, not only the isolated fix worktree; retain adapter hashes and raw exchanges. | `joint-oc2-v0.3.0.log` equivalent passes on the merged adapter; list/route/cascade identities are exact. |
| 4 | main-firstmate | 2 | Recover/retain the T13 `r2-t13-rehearsal.test.ts` and `r2-p15-production.test.ts` sources named by run-2 logs; hash them and the retained `r2-p15-post-discovery.test.ts`. | Run-3 harness overlay exists before T13 starts; no coverage is silently reconstructed or omitted. |
| 5 | main-firstmate + OC2 | 1, 3, 4 | Select candidate commit `C`/tree `T` from merged `origin/main`; verify package `0.3.1`, ancestors `2b6cdd0` and `70ad82a`, clean tree, no existing tag/manifest. | Candidate identity record and pre-tag checks complete; joint P15 is still the blocker for tagging. |
| 6 | main-firstmate + OC2 | 5 | Run the complete real-client P15 route against the merged production adapter and candidate `C`; use `peer-bridge-production-contract.test.ts`, `peer-bridge-joint.test.ts`, and the T13 production harness. | Discovery, admission, ack, reply, document, cascade, restart, slow/unreachable, profile isolation, owner transfer, and no-failover all pass; no descriptor seed; T13 owner accepts. **This is the joint P15 gate.** |
| 7 | main-firstmate | 6 | Tag exactly `C` as annotated `v0.3.1`; verify tag commit/tree; push only `refs/tags/v0.3.1` as specified in the release runbook. | Tag exists at `C`, not at a moved branch; no other tag/branch was pushed; no live switch is implied. |
| 8 | main-firstmate | 7 | Build isolated `0.3.1` source/runtime archives, generate `release/v0.3.1.json`, verify it, and commit it on a separate reviewed manifest branch. | Manifest is byte-identical to generated output; both archives verify; manifest branch is ready/non-draft with checks green. |
| 9 | OC2 | 8 | Run both `release:check` directions and both `release:verify` commands for `0.3.0` and `0.3.1`. | Both receipts show expected versions and `artifacts: verified`; unsupported pairs remain refused. |
| 10 | OC2 + main-firstmate | 9 | Run exact-candidate P18: `FIRSTMATE_UPGRADE_FROM=v0.3.0 FIRSTMATE_UPGRADE_TO=v0.3.1 FIRSTMATE_RELEASE_EVIDENCE=<path> npm run test:release`; regenerate P01 identity. | Upgrade and rollback mismatch lists are `[]`; heads, worktrees, runs, gates, decisions, holds, and schedule are preserved; T13 accepts P01/P18. |
| 11 | main-firstmate | 10 | Execute the remaining T13 P02-P17 and P19 probes on the candidate, using fresh clones and current read-only live state; regenerate drift. | All P01-P19 pass or are explicitly accepted under an existing captain ruling; P15 has no shim; report and manifest record go/no-go. |
| 12 | main-firstmate | 11 | Produce the T13 run-3 report/manifest/`SHA256SUMS` and a go/no-go recommendation. | **GO for T14 preparation**, with residual B05/B06 wording and rollback triggers; not yet a live switch. |
| 13 | captain | 12 | Rule on B05 and B06 using section 3. | B05 is accepted recovery-only with manual monitoring; B06 is physically passed or explicitly open with away-reliance prohibited. No ntfy/watchdog is authorized. |
| 14 | main-firstmate | 12 | Regenerate the T14 migration manifest, including the current secondmate registry and current dirty checkouts; obtain owner dispositions. | Zero unowned active items, zero unreconciled holds, zero runs without a custodian; manifest checksum recorded; LawY/system-config dirt is owner-settled. |
| 15 | main-firstmate | 13, 14 | Complete T14 preflight: freeze legacy, drain OC2, stop relevant services, back up and verify restoration, install pinned release/config/skills, and stage rollback. | P19-shaped freeze/drain/backup/config-restore evidence passes; backups restorable; one writer per system; rollback on standby. |
| 16 | captain | 15 | Issue the exact T14 GO in section 2 for the recorded candidate, manifest, window, and residuals. | Current explicit words are recorded; generic approval or this package is not used as authority. |
| 17 | main-firstmate + OC2 | 16 | Execute T14 activation: single-writer switch, project registration order, scout/local/direct/no-mistakes/LawY canaries, bridge/route enablement, native attention, and post-switch reconciliation. | Live P01-P19 evidence passes; one OC2 writer, zero legacy writers, zero imports/overlaps/duplicates; soak start recorded. |
| 18 | OC2 | 17 | Run B06 physical-device check if still open; retain screenshots/recording and restart dedupe. | Both physical notifications observed; B06 closes. Until then away reliance remains prohibited. |
| 19 | main-firstmate | 17 | Record the T16 runtime/update-source decision for each current home using section 4; re-read registry and bind exact revisions/remotes/timers. | All non-retiring homes have `oc2-native` or `pinned-owned-snapshot`; `fm-upstream` is reserved for T15; no home remains undecided. |
| 20 | main-firstmate | 19 | Execute each T16 migration and capture inherited-material, route, cascade, restart, update, rollback, and no-upstream-reference evidence. | Every home passes its route and update checks; pinned sources have no upstream tracking; rollback revision works. |
| 21 | main-firstmate + OC2 | 17, 19 | Complete the seven-day soak and all drills, including one manifest-gated OC2 upgrade/rollback and daily reviews. | All section 4 exit criteria are met; no unresolved rollback trigger or missing daily evidence. |
| 22 | OC2 | 8, 17 | Adopt the tagged `v0.3.1` release (or approved successor) through the normal OC2 drain/resume path during soak. | Installed release identity and plugin hashes match the manifest; `mismatches: []` on resume and rollback. |
| 23 | main-firstmate | 20, 21 | Assemble P20 pre-retirement evidence: timer/unit state, per-home update sources, config/process references, skill path, archive plan, and OC2 upgrade proof. | Every P20 item has raw evidence; no live runtime path references an upstream-tracking checkout. |
| 24 | captain | 23 | Issue a separate explicit T15 upstream-retirement GO naming the archive and residual owners. | T15 authority exists; T14 GO is not reused. |
| 25 | main-firstmate | 24 | Stop/disable `fm-upstream-watch.timer`, retire/park `fm-upstream` through its guarded path, archive the legacy checkout/private mirror, and remove the legacy skill path only after replacement proof. | Timer disabled/inactive; no upstream pushes; archive checksum and guard records retained; no runtime legacy skill path. |
| 26 | main-firstmate + OC2 | 25 | Run P20 post-retirement route, cascade, attention, and OC2 release-adoption checks; reconcile all external effects. | P20 passes, every home retains an owned update path, and cutover closeout is accepted with residual owners/review dates. |
| 27 | OC2 | Ongoing | Keep B07 accepted-with-monitoring: rerun audit/reachability review when OpenCode pins or OC2 process/package behavior changes. | No runtime-exploitable path is claimed beyond the reviewed boundary; new advisory evidence is dispositioned. |

## Evidence checksum

The preparation evidence index is
`/home/justin/.treehouse/firstmate-b8697d/8/firstmate/data/oc2-cutover-completion-prep/README.md`.
It records the exact commands, logs, current main-adapter blocker proof, and
`SHA256SUMS`. Verify it with:

```sh
cd /home/justin/.treehouse/firstmate-b8697d/8/firstmate/data/oc2-cutover-completion-prep
sha256sum -c SHA256SUMS
```