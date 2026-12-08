# P15 OC2 fixture acceptance matrix

This matrix records the **OC2 side only** of the T07/P15 gate. The fixture
adapter under `tests/fixtures/peer-bridge-fixture.mjs` is a test double, not a
production adapter. Every row below is exercised by deterministic tests and
raw evidence; every row also has a joint-rehearsal remainder. **Live P15 is
not claimed.**

Run the OC2 fixture set with:

```sh
FIRSTMATE_PEER_EVIDENCE_DIR=/path/to/evidence \
  node --test tests/integration/peer-bridge.test.ts tests/integration/peer-tools.test.ts
```

Run the B08-B10 unit and joint production-adapter regressions with:

```sh
node --test tests/unit/peer-bridge.test.ts
FIRSTMATE_PEER_EVIDENCE_DIR=/path/to/evidence \
  node --test tests/integration/peer-bridge-production-contract.test.ts
```

Set `FIRSTMATE_PEER_BRIDGE_ADAPTER` when the main worker publishes a
non-default adapter path. The operator run for this branch saved raw requests/responses, fake-server
logs, record exports, restart timestamps, test output, and `SHA256SUMS` under
`/home/justin/.treehouse/firstmate-b8697d/8/firstmate/data/oc2-peer-bridge-client/`.

| ID | OC2 fixture proves | Deterministic test / evidence | Deferred to main adapter + joint rehearsal |
|---|---|---|---|
| P15.01 | Nine fixture peers expose exact project scope, profile name, and session IDs; `security` and `lawy-uiux` stay on their isolated profiles; registry/config/meta/home hashes are unchanged; fake servers see only the matching session. | `P15.01` in `tests/integration/peer-bridge.test.ts`; `P15.01/describe.json`, exchanges, before/after snapshots, fake logs. | Real registry/marker/meta/parent parse, all nine live identities, real profile URLs, `ss`/process evidence, and no-live-write proof. |
| P15.02 | Bad signature, wrong liaison, unknown peer/op/project, host route, traversal, and symlink document all fail closed; no SSH tripwire fires; negative calls leave inbox/status/home state unchanged. | `P15.02`; `P15.02/negative-responses.json`, `ssh-tripwire.json`, identity diff. | Main adapter's auth/registry/owner policy, real `host:` route, real SSH/command tripwire, and no-live-write proof. |
| P15.03 | Three admissions with one stable key produce one request/corr/inbox; adapter restart returns `duplicate`; changed payload returns `idempotency_conflict`; one pending-reply record remains. | `P15.03`; raw exchange, restart timestamp, adapter retry, inbox/conflict/records. | Crash windows between pending-reply creation, ledger write, and real `fm-send --idempotent-delivery`; real ledger/inbox listings. |
| P15.04 | `admitted`, `worker_ack=acknowledged`, and `reply.state=resolved` are separate; repeated status polls keep one reply record. | `P15.04`; admission, ack, resolved and repeat JSON, reply records. | Actual worker `handled/` move, real `fm_pending_reply_try_resolve`, and repeated live status polls. |
| P15.05 | Only the structured offered `report=data/*.md` pointer is fetched; content/SHA match; second fetch is idempotent; bare prose is refused; no context/message endpoint is called. | `P15.05`; document/repeat/prose evidence and recording fake-server logs. | Real `fm-secondmate-report.sh --doc`, real peer data path, symlink/size/hash checks, and live fake-server transcript tripwire. |
| P15.06 | `completeSweep` sends only project entries, never operator notes; fixture `agent`/`direct`/`deferred`/`unavailable` results and per-home budgets are preserved; over-budget/direct retry writes nothing. | `P15.06`; cascade/retry, direct learnings, captain-file hashes, cascade record; unit `completeSweep sends only eligible project memory...`. | Real `fm-stow-cascade.sh`, real idle/live home transports, per-home budget reports, and real stow receipts. |
| P15.07 | Prepared/delivered/acknowledged/replied work survives client and adapter restart; replay dedupes events/replies; replacement re-reads only the genuinely new line. | `P15.07`; restart timestamps, replay/ack/replaced JSON and record exports. | Real adapter prepared-adoption, real pending-reply/outbox crash recovery, real OC2 service restart, and actual truncated/replaced status files. |
| P15.08 | A slow peer times out as `unknown`, a missing home remains `unavailable`, a host route is `deferred`, and another peer completes; registry/homes are unchanged. | `P15.08`; cascade/timing evidence. | Real slow/missing homes, real remote `host:` registry entry, process/SSH tripwire, and no-local-relaunch proof. |
| P15.09 | With only the security fixture unavailable, admission is durable but top-level `unknown`; the request names `security-isolated`, never desktop; restore resumes the same session and meta hash is unchanged. | `P15.09`; unreachable/restored/status/meta hashes and fake logs. | Real `security-isolated` 4097 failure/restore in an authorized rehearsal; real process/profile inventory and no-cross-profile/no-local-worker proof. |
| P15.10 | A missed reply causes one recovery inbox record and at most one keyed escalation; a late correlated reply resolves it; no repeated injection or transcript call occurs. | `P15.10`; first reconcile, escalation, late reply, inbox evidence. | Real pending-reply grace/one-recovery/one-escalation ladder, busy/idle metadata timing, and live late-reply resolution. |
| P15.11 | OC2 consumes only `owner=oc2`; `legacy -> oc2 -> legacy -> oc2` replays each line once, preserves uncorrelated lines, and does not re-alert history. | `P15.11`; owner history, legacy/transfer/retransfer JSON and records. | Real owner flag transaction, legacy watcher exclusion, post-transfer legacy-send guard, crash between owner flag and watcher skip, and exactly-one-attention proof. |
| P15.12 | Local reconcile/replay latency is measured; the scheduled automation is exactly five minutes; restart replay of an acked cursor emits no duplicate. | `P15.12`; cadence/reconcile/replay evidence; unit `fleet supervision and startup recovery invoke...`; `P15-tools/supervisor.json`. | Real wall-clock reply visibility within one automation interval, missed-reply grace plus one interval, and a genuinely down OC2 service. |
| P15.13 | The fixture policy's `allowed_ops` drives `peer.admit`: removing the grant yields `op_forbidden` with no client request, adapter request, ledger entry, or inbox delivery; restoring it and re-describing admits normally. | `P15.13` in `tests/integration/peer-bridge.test.ts`; descriptor without/with grant, adapter state and admission evidence. | The production policy's operation grant on the real adapter, proven by the B08-B10 joint test rather than a hard-coded client expectation. |
| B08-B10 joint | An identity-less local descriptor is rejected and unpersisted; `identity_error` stays unusable; missing/empty `allowed_ops` cannot authorize; cascade identity errors survive aggregate `ok` and replay. | Unit regressions in `tests/unit/peer-bridge.test.ts`; `tests/integration/peer-bridge-production-contract.test.ts` records adapter path/SHA-256 and raw exchanges under `B08-B10-joint/`. | Run once the main adapter returns per-peer identity, policy-derived `allowed_ops`, and cascade identity. Until then the joint test skips with the missing B08/B09/B10 fields; no descriptor seed is allowed. |

## Gate conclusion

The OC2 fixture suite demonstrates the client, record, replay, tool-scope,
identity, document, and project-memory behavior owned by T07. It does not
demonstrate the main adapter, live owner transfer, live legacy-watcher
exclusion, or a real 4096/4097/4098 canary. Those remain mandatory joint
rehearsal work, and the bridge must stay disabled/legacy-owned until they pass.

The B08-B10 regression boundary is now explicit on the OC2 side. The current
`v0.3.0` tag is not sufficient evidence for that boundary because this branch
adds the identity-error quarantine and cascade aggregate-status hardening.
A `0.3.1` patch successor carrying this boundary is prepared but not yet
accepted; see "Version 0.3.1 (prepared, not released)" in `docs/release.md`.
No release, live-home switch, or secondmate migration is performed by this
work.