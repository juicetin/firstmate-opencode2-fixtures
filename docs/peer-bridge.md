# Peer-home bridge client boundary

This document describes the OC2-native half of the `fm.peer-home.v1` bridge.
It is a client/adapter boundary, not a second fleet manager and not a remote
shell. The main-firstmate adapter, its registry/owner policy, the legacy
watcher, and all live owner records are separate deliverables. Live owner
transfer is **not** enabled by this code.

## Configuration

The fleet plugin accepts these options together:

```jsonc
{
  "fleet_peer_bridge": "/absolute/path/to/fm-peer-bridge.sh",
  "fleet_peer_bridge_sha256": "64 lowercase hex characters",
  "fleet_peer_key_file": "/absolute/path/to/0600-or-0400-key",
  "fleet_peer_key_id": "k1",
  "fleet_peer_timeout_ms": 3000
}
```

`fleet_peer_timeout_ms` is optional and can only shorten the per-operation
ceiling. The adapter path must be a normalized absolute, non-symlinked
executable whose SHA-256 matches the configured digest. The digest is checked
at setup and again before each call. The key must be a regular,
non-symlinked, operator-owned file of mode `0400` or `0600`, from 1 byte to
64 KiB. The key stays in the plugin process; it is never placed in argv, the
child environment, audit records, or tool output.

By default the key ID is `k_` followed by the first 16 lowercase hex
characters of SHA-256 over the key bytes. Set optional `fleet_peer_key_id`
when the adapter's configured key ID is an operator-chosen label instead.
This lets the independently configured adapter name the same key without
putting it on the command line.

Without all three required options the peer tools are not registered and
startup/scheduled supervision does not attempt peer work.

## Transport

`src/adapters/opencode2/json-command.ts` runs exactly one local process with
one JSON request on stdin and one JSON response on stdout. It uses no shell
and an empty environment except `PATH`, `HOME`, `TMPDIR`, `FM_HOME`, and
`FM_ROOT_OVERRIDE`. Requests are capped at 64 KiB, responses at 8 MiB, and
stderr at 64 KiB. The per-operation ceilings are 20 seconds for
describe/admit/status/doc, 60 seconds for reconcile, and 90 seconds for a
memory cascade.

A non-zero exit, an invalid response, an oversized response, or a deadline is
`unknown`; it is never inferred success. The same request ID and idempotency
key are reused when the caller retries an admission.

### Signature basis

The HMAC-SHA256 signature is base64 over this canonical JSON object:

```json
{
  "schema": "fm.peer-home.v1",
  "request_id": "req_...",
  "idempotency_key": "32 lowercase hex",
  "op": "peer.admit",
  "peer": "oc2-native",
  "project": "firstmate-opencode2",
  "liaison_id": "ses_...",
  "payload_sha256": "hex sha256"
}
```

`project` is the empty string when absent, and an explicitly empty project has
the same signed representation. `payload_sha256` is SHA-256 over the canonical
payload JSON. Canonical JSON is UTF-8, recursively key-sorted, with no
insignificant whitespace and array order preserved. The fixture adapter under
`tests/fixtures/` uses this same published basis; the production adapter must
agree before joint rehearsal.

## Liaison-only surface

The only peer tool names are `fleet_peer_list`, `fleet_peer_route`,
`fleet_peer_status`, and `fleet_peer_reconcile`. They are registered only when
the bridge is configured, call `requireLiaison`, and are denied to the native
build and supervision agents. `fleet_supervise` invokes the same internal
`peer.reconcile` path; it is not a separate implementation.

Callers supply a peer, optional project, work kind, text, and an optional
stable key (or exact request ID). They cannot supply a URL, session, home
path, command, or profile. Extra tool properties are rejected by strict
decoding. A stable key derives one request ID and idempotency key; a retry
with the same key and payload returns the durable result, while changed
payload returns `idempotency_conflict`.

## Durable records

`src/domain/peer-bridge.ts` owns the peer record namespace under
`fleet/v1/<liaison>/control/`:

- `peer/requests/<request_id>` — admission state, payload hash, idempotency
  key, correlation token, delivery/ack/reply facts, and retry state;
- `peer/replies/<corr>` — the first correlated reply and its document
  evidence;
- `peer/events/<peer>/<event-hash>` — replay-safe status, reply, and
  escalation events;
- `peer/cursors/<peer>` — committed cursor, candidate cursor, and pending ack
  tokens;
- `peer/cascades/<cascade_id>` — per-peer project-memory receipts;
- `peer/audit/<request_id>` — redacted operation status, never message text,
  keys, passwords, or tokens.

Writes use revision-checked records. The native `OpenCodeRecords` supplies a
service-process compare-and-set; in-memory implementations use the serializer
with the same revision rule. Events are durable before an ack token becomes
eligible for the next reconcile request.

## Operation behavior

- **Describe:** refreshes exact peer identity, project scope, owner, allowed
  operations, and optional endpoint metadata. Empty peer means all peers for
  this read-only operation. A changed identity is quarantined until an
  operator re-describes/re-authorizes it.
- **Admit:** records `prepared` before transport, then records admitted,
  acknowledged, and resolved as independent facts. `admitted` is never
  inferred from a process exit. A retry with the same key does not re-admit.
- **Status:** reads one exact request/corr. With `include_document`, it first
  records the exact structured `report=data/...md` offer, then calls
  `peer.doc.get` with that same pointer. A second fetch must match the first
  bytes/SHA-256 or return `doc_changed`.
- **Reconcile:** owned (`owner=oc2`) peers only. Startup uses `replay=true`;
  scheduled supervision uses the existing five-minute automation.
  OC2 validates the production response row against the requested peer and its exact recorded identity before consuming it.
  The production adapter's correlated lines identify replies to check through the separately granted `peer.status` operation.
  Events, verified replies, and inbox escalations are persisted before the next request returns their acknowledgement tokens.
  Event identity is `(peer, SHA-256(line), occurrence)`; reply identity is `(corr, SHA-256(line))`.
- **Memory cascade:** only curated project entries are sent, one deterministic
  operation per eligible peer, in parallel under one 90-second wall-clock
  bound. Operator memory is never included. Per-home `agent`, `direct`,
  `deferred`, `unavailable`, budget, unknown, and duplicate results are kept
  separate; budgets are never summed. A successful transport result is not
  success when the response identity cannot be verified: the peer records
  `identity_mismatch`, and the aggregate status becomes `unknown` rather than
  hiding the failure behind `ok`.
- **Documents:** the client also checks the `data/*.md` grammar and the
  response hash/size. The adapter must enforce physical path/symlink
  confinement. Bare prose paths are not offers.

`remote_deferred`, `identity_mismatch`, `project_forbidden`, `op_forbidden`,
`unsupported_contract`, `auth_failed`, `timeout`, `home_unavailable`,
`server_unreachable`, `doc_refused`, `doc_changed`, and the other contract
codes are preserved. Unknown contracts, peers, projects, identities, and
paths fail closed. There is no generic command, arbitrary file,
transcript/context/message, lifecycle, registry, profile, SSH, or peer-write
operation.

## Descriptor and cascade regression boundary (B08-B10)

The T13 run 2 blockers are pinned by regressions; none of them relaxes the
strict parser:

- A local descriptor without `identity` is rejected with `identity_mismatch`
  and is not persisted as a usable identity record. A descriptor that carries
  `identity_error` remains visible as an unavailable peer, but its identity
  record carries that error and cannot authorize `peer.admit` or any other
  operation.
- `allowed_ops` is the only operation grant. A missing or empty list means no
  `peer.admit`; the route fails with `op_forbidden` before a request or
  admission record is written. The joint test changes the main adapter policy
  and re-describes, so the positive case proves the grant came from policy.
- A `peer.memory.cascade` response with missing or wrong identity records
  `identity_mismatch` on that peer even when the transport result is `queued`
  and the adapter's top-level status is `ok`. Aggregate and replayed cascade
  status are derived from peer errors as well as result values, so `ok` cannot
  hide the identity failure. Exact identity returns the normal result.

`tests/integration/peer-bridge-production-contract.test.ts` is the joint gate.
It resolves `FIRSTMATE_PEER_BRIDGE_ADAPTER`, defaulting to
`/data/repos/firstmate/bin/fm-peer-bridge.sh`, records the adapter SHA-256 and
raw exchanges, and uses only an isolated fixture home, registry, key, and
recording fake OpenCode server. It never seeds descriptors. When the main
fix is absent it skips with the missing B08/B09/B10 fields named; after that
fix it exercises the real `fleet_peer_list` path, policy-driven admission,
and cascade identity. The test-only fixture adapter remains supporting
coverage, not a production pass.

### Release impact

The `v0.3.0` tag remains the current published release candidate, but this
branch adds OC2 behavior required by the B08-B10 boundary. The tagged v0.3.0
artifact must not be represented as passing that boundary on its own. A
`0.3.1` patch successor carrying this boundary is prepared in package
metadata, compatibility policy, and tests; see "Version 0.3.1 (prepared, not
released)" in `docs/release.md` for its status and acceptance gate. No
release is cut here.

## Deferred live integration

The fixture adapter is test-only and is not shipped. Live P15 requires the
separately built main adapter, real pending-reply/`fm-send` behavior, real
legacy watcher/owner-guard coordination, and an authorized rehearsal
configuration. No live 4096/4097/4098 endpoint, secondmate home, owner
record, or OpenCode session is changed by this implementation or its tests.
See [the P15 matrix](p15-peer-matrix.md).
