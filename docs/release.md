# Release adoption

OC2 release adoption uses the same guarded `fleet_upgrade_drain` and `fleet_upgrade_resume` operations as the fleet maintenance path.
It does not introduce a second updater.
This procedure is for isolated release directories and test OpenCode data only.
Live adoption belongs to the later cutover tasks.

## Release manifests

`release/v0.1.0.json`, `release/v0.2.0.json`, and `release/v0.3.0.json` are deterministic schema-versioned manifests for the existing tags.
A manifest records the package name, release version, tag, full commit, full tree, commit-level changelog, and SHA-256 hashes and byte lengths of the source and runtime archives.
It has no timestamp, so the same tag and artifacts produce the same bytes.
The `v0.1.0` and `v0.2.0` manifests are historical acceptance evidence and must not be re-tagged, overwritten, or regenerated in place.
The `0.3.1` successor is prepared in package metadata and compatibility policy only: there is no `release/v0.3.1.json`, `v0.3.1` tag, or final artifact set yet.

Build the artifacts into an empty directory, create the manifest, and verify both before any swap:

```sh
npm run release:pack -- --tag v0.2.0 --out-dir /isolated/artifacts/v0.2.0
npm run release:manifest -- --tag v0.2.0 \
  --artifact-dir /isolated/artifacts/v0.2.0 \
  --out release/v0.2.0.json
npm run release:verify -- --manifest release/v0.2.0.json \
  --artifact-dir /isolated/artifacts/v0.2.0
```

`release:verify` recomputes both archives from the tag and checks the manifest revision, package metadata, changelog entries, artifact set, byte lengths, and hashes.
Verification fails closed when the directory's file set differs from the manifest or when any byte length or hash differs.

This is the `v0.2.0` manifest example:

```json
{
  "schemaVersion": 1,
  "package": "firstmate-opencode2",
  "version": "0.2.0",
  "tag": "v0.2.0",
  "commit": "479df16fb11278b25caa2d82a1b435b2ea2de1ae",
  "tree": "65dba39ffcf1f6aa166baef5e6aecc4c68f61075",
  "changelog": [
    {
      "commit": "829c3c2af8567a7232ef814b5300975483d00c54",
      "subject": "feat(fleet): complete operator parity evidence and stow tiers"
    },
    {
      "commit": "c44296d0a1c9d32bf6fcafe1385300029bbd6b39",
      "subject": "no-mistakes(review): test: make live integration test SSH key and NM_HOME paths portable"
    },
    {
      "commit": "479df16fb11278b25caa2d82a1b435b2ea2de1ae",
      "subject": "no-mistakes(document): docs: document portable SSH/NM_HOME env overrides for live tests"
    }
  ],
  "artifacts": [
    {
      "name": "firstmate-opencode2-0.2.0-runtime.tar",
      "bytes": 419840,
      "sha256": "67e8c4e1f71f86218414efc9a18272a785b7c50037de143362f715d10cef49b3"
    },
    {
      "name": "firstmate-opencode2-0.2.0-source.tar",
      "bytes": 624640,
      "sha256": "4af598c6db76054e23b4b77f01fe82bad1a214aecc9be167eab29597363996ae"
    }
  ]
}
```

## Version 0.3.0

`0.3.0` is a new minor release, not a re-tag of `0.2.0`.
The merged candidate adds the B01 peer-signature fix and the Wave 1/Wave 2 feature set on top of the `0.2.0` package baseline, so the version advances the minor component while the `v0.2.0` tag, manifest, and acceptance evidence remain historical.
The `v0.3.0` tag points at the commit that carries the `0.3.0` package version and the candidate code; the manifest is generated from that exact tag and committed separately.

The candidate artifacts are built into an isolated directory outside the repository, then hashed and verified:

```sh
npm run release:pack -- --tag v0.3.0 --out-dir /isolated/artifacts/v0.3.0
npm run release:manifest -- --tag v0.3.0 \
  --artifact-dir /isolated/artifacts/v0.3.0 \
  --out release/v0.3.0.json
npm run release:verify -- --manifest release/v0.3.0.json \
  --artifact-dir /isolated/artifacts/v0.3.0
```

## Version 0.3.1 (prepared, not released)

`0.3.1` is a patch successor to `0.3.0`, not a new feature line.
It carries the merged B08-B10 peer identity/grant/cascade boundary hardening, which fixes the peer descriptor, grant, and cascade checks without adding a feature line, so the patch component advances while the `v0.3.0` tag, manifest, and acceptance evidence remain historical.

This preparation updates package metadata, compatibility policy, documentation, and tests only.
It deliberately does not create a `v0.3.1` tag, `release/v0.3.1.json`, or final release artifacts, and it does not publish or claim exact-candidate acceptance.
`v0.3.0` remains the current release until the main-firstmate descriptor fix lands and the real-client joint P15 test passes.
After that gate, firstmate will coordinate the tag, manifest, artifacts, and exact-candidate custody run.
Until then, the `0.3.0` to `0.3.1` compatibility entries are prepared policy only, not evidence that a tagged or manifested `v0.3.1` candidate has been accepted.
The unit and integration tests use disposable synthetic fixtures only; they do not create a repository `v0.3.1` tag, `release/v0.3.1.json`, final artifacts, or exact-candidate acceptance evidence.

## Compatibility policy

`src/domain/release.ts` owns the executable compatibility policy.
The current matrix is deliberately explicit:

| Direction | Source | Target | OpenCode | Node | Result |
| --- | --- | --- | --- | --- | --- |
| Upgrade | `0.1.0` | `0.2.0` | `2.4.5` or a later compatible `2.x` | `24.0.0` or later | Allowed only after both manifests and artifact sets verify. |
| Rollback | `0.2.0` | `0.1.0` | `2.4.5` or a later compatible `2.x` | `24.0.0` or later | Allowed only after both manifests and artifact sets verify. |
| Upgrade | `0.2.0` | `0.3.0` | `2.4.5` or a later compatible `2.x` | `24.0.0` or later | Allowed only after both manifests and artifact sets verify. |
| Rollback | `0.3.0` | `0.2.0` | `2.4.5` or a later compatible `2.x` | `24.0.0` or later | Allowed only after both manifests and artifact sets verify. |
| Upgrade | `0.3.0` | `0.3.1` | `2.4.5` or a later compatible `2.x` | `24.0.0` or later | Allowed only after both manifests and artifact sets verify; prepared, not yet accepted. |
| Rollback | `0.3.1` | `0.3.0` | `2.4.5` or a later compatible `2.x` | `24.0.0` or later | Allowed only after both manifests and artifact sets verify; prepared, not yet accepted. |
| Any other pair | Any | Any | Any | Any | Refused. |
| Same version | Any | Same | Any | Any | Refused because there is no adoption to perform. |
| Unverified source or target | Any | Any | Any | Any | Refused. |

The policy refuses unsupported future releases rather than assuming that a higher version is compatible.
The `0.2.0` to `0.3.0` entry is deliberate because the candidate is a new minor release with an exact tagged manifest and artifact set.
An upgrade from `0.3.0` to a future release needs a new explicit policy entry and evidence.
The `0.3.0` to `0.3.1` entry is equally explicit and covers only the prepared patch boundary.
Any upgrade from `0.3.1` to a future release needs its own explicit policy entry and evidence, and the entry never substitutes for the missing manifest, artifact verification, or joint gate.

Check both directions before the rehearsal:

```sh
npm run release:check -- \
  --source-manifest release/v0.1.0.json \
  --source-artifacts /isolated/artifacts/v0.1.0 \
  --target-manifest release/v0.2.0.json \
  --target-artifacts /isolated/artifacts/v0.2.0 \
  --direction upgrade --opencode 2.4.5 --node 24.15.0
npm run release:check -- \
  --source-manifest release/v0.2.0.json \
  --source-artifacts /isolated/artifacts/v0.2.0 \
  --target-manifest release/v0.1.0.json \
  --target-artifacts /isolated/artifacts/v0.1.0 \
  --direction rollback --opencode 2.4.5 --node 24.15.0
npm run release:check -- \
  --source-manifest release/v0.2.0.json \
  --source-artifacts /isolated/artifacts/v0.2.0 \
  --target-manifest release/v0.3.0.json \
  --target-artifacts /isolated/artifacts/v0.3.0 \
  --direction upgrade --opencode 2.4.5 --node 24.15.0
npm run release:check -- \
  --source-manifest release/v0.3.0.json \
  --source-artifacts /isolated/artifacts/v0.3.0 \
  --target-manifest release/v0.2.0.json \
  --target-artifacts /isolated/artifacts/v0.2.0 \
  --direction rollback --opencode 2.4.5 --node 24.15.0
```

After the joint gate, once firstmate has created `release/v0.3.1.json` and the final artifact set, check the new pair in both directions:

```sh
npm run release:check -- \
  --source-manifest release/v0.3.0.json \
  --source-artifacts /isolated/artifacts/v0.3.0 \
  --target-manifest release/v0.3.1.json \
  --target-artifacts /isolated/artifacts/v0.3.1 \
  --direction upgrade --opencode 2.4.5 --node 24.15.0
npm run release:check -- \
  --source-manifest release/v0.3.1.json \
  --source-artifacts /isolated/artifacts/v0.3.1 \
  --target-manifest release/v0.3.0.json \
  --target-artifacts /isolated/artifacts/v0.3.0 \
  --direction rollback --opencode 2.4.5 --node 24.15.0
```

## Release-to-release acceptance

`tests/integration/upgrade.test.ts` starts release A, creates a held no-mistakes validation gate, drains, swaps to release B, restarts, resumes, drains again, restores release A, restarts, and resumes again.
It snapshots the exact head, branch, base, worktree, run, gate, decision records, and supervision definition at every step.
The upgrade and rollback mismatch lists must both be `[]`.

Run it with an external evidence path:

```sh
FIRSTMATE_RELEASE_EVIDENCE=/isolated/evidence/acceptance.json npm run test:release
```

To rehearse the actual tagged revisions rather than the portable synthetic fixture, run:

```sh
FIRSTMATE_UPGRADE_FROM=v0.2.0 FIRSTMATE_UPGRADE_TO=v0.3.0 \
  FIRSTMATE_RELEASE_EVIDENCE=/isolated/evidence/acceptance-candidate.json \
  npm run test:release
```

The evidence file includes both manifests, both compatibility receipts, every custody snapshot, and the upgrade and rollback mismatch lists.
The test also writes the source and target manifests beside the evidence file, using the evidence filename as their prefix.
The tagged `v0.1.0` to `v0.2.0` acceptance evidence is historical; it proves the prior release pair only and is not candidate proof for `v0.3.0`.

## Operator procedure

Use a disposable neutral directory, a separate OpenCode data directory, and release directories extracted from verified archives.
Do not point this procedure at a live home.

1. Verify both manifests and both compatibility directions with the commands above.
2. Settle running workers, answer pending forms, and let validation drives reach a state that `fleet_upgrade_drain` accepts.
3. Call `fleet_upgrade_drain` in the liaison and approve its native form.
4. Confirm the maintenance record exists, new mutations are refused, and the `firstmate-supervision` automation is gone.
5. Stop the isolated OpenCode service.
6. Preserve the neutral path, liaison session ID, data directory, plugin package name, and release directories.
7. Point the isolated OpenCode configuration at the verified release B directory and restart the service.
8. Call `fleet_upgrade_resume`, require `operation.mismatches` to be `[]`, and approve the native form.
9. Confirm the same head, worktree, run, gate, decisions, and supervision definition are present.
10. For rollback, drain again, stop the isolated service, point the configuration back at release A, restart, and resume with the same `mismatches: []` check.

If any mismatch appears, do not approve the resume.
Keep the OpenCode data and Git worktrees for inspection.
A restore does not undo a Git ref update, pull request, merge, or pipeline action, so reread those systems before any replay.