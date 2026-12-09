# v0.3.1 release runbook

This is the post-gate runbook for the prepared `0.3.1` patch successor to
`v0.3.0`. It uses the existing release CLI only. It does not add a second
release, update, tagging, or publication system.

Current state: **prepared, not released**. `package.json` and
`package-lock.json` are `0.3.1`, and `src/domain/release.ts` permits
`0.3.0 -> 0.3.1` and rollback. There is no `v0.3.1` tag,
`release/v0.3.1.json`, or final artifact set at preparation time. `v0.3.0`
remains the current released candidate until the gates below clear.

## Authority and hard gates

The only work authorized before the joint gate is inventory, documentation,
isolated tests, and the preparation in this branch. The following remain
prohibited until the joint P15 gate is green:

- creating or pushing a `v0.3.1` tag;
- generating the release-identity `release/v0.3.1.json`;
- treating locally built archives as final release artifacts;
- uploading a GitHub release, publishing a package, or announcing `0.3.1`;
- switching the live home, migrating a secondmate, or retiring upstream
  Firstmate.

Joint P15 is green only when all of these are true:

1. The main-firstmate B08/B09/B10 descriptor/cascade fix is merged in
   `/data/repos/firstmate`, and the adapter and library hashes are recorded.
2. The real OC2 `0.3.1` candidate client passes the complete real-client P15
   route against that merged production adapter. Component tests and the
   OC2 fixture adapter do not count.
3. No descriptor is seeded, no strict identity or grant check is relaxed, and
   the P15 evidence names the exact candidate commit and tree.
4. The separate main-firstmate T13 owner accepts the P15 evidence.

The tag may be created by the firstmate release coordinator only after that
gate. The tag is not authority to switch the live home. T14 still requires
the full T13 acceptance result and the captain's explicit switch instruction.

## Identity to pin

Do not tag a moving branch name. Select one merged `origin/main` commit after
the release-preparation changes and the main descriptor dependency are ready,
then record:

```sh
cd /isolated/firstmate-opencode2
git fetch origin --prune
C=$(git rev-parse origin/main)
T=$(git rev-parse "origin/main^{tree}")
printf 'candidate_commit=%s\ncandidate_tree=%s\n' "$C" "$T"
git show "$C:package.json" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const p=JSON.parse(s);if(p.version!=="0.3.1")process.exit(1);console.log(p.name,p.version)})'
git merge-base --is-ancestor 2b6cdd0 "$C"   # B08-B10 OC2 parser hardening
git merge-base --is-ancestor 70ad82a "$C"   # 0.3.1 package/compatibility prep
test -z "$(git status --porcelain)"
test -z "$(git tag -l v0.3.1)"
test -z "$(git ls-remote --tags origin v0.3.1)"
test ! -e release/v0.3.1.json
```

The two named commits must remain ancestors of the release commit. If they
are not, stop and reconcile the branch rather than tagging a different line.
Record the selected commit and tree in the T13 P01/P15 evidence before the
real-client P15 run. The later `v0.3.1` tag must resolve to exactly this commit
and tree. If any candidate byte changes after P15 starts, select a new commit
and rerun the gate.

Run the candidate checks from a clean checkout of that commit:

```sh
npm ci
npm run typecheck
npm test
npm run test:integration
npm run test:release
node --test tests/unit/release.test.ts
node --test tests/integration/release-compatibility.test.ts
```

The release compatibility test must show both `0.3.0 -> 0.3.1` and
`0.3.1 -> 0.3.0` allowed only after manifest and artifact verification, and
must still refuse same-version, unverified, and unlisted pairs. Keep the raw
logs and exit codes in the evidence directory.

## Prepared now: release-tooling rehearsal

Before the gate, rehearse only against the historical `v0.3.0` artifacts. Copy
the v0.3.0 manifest and artifact set from
`/home/justin/.treehouse/firstmate-b8697d/8/firstmate/data/oc2-b03-candidate-release/`
into an empty isolated directory, then run:

```sh
npm run release:verify -- \
  --manifest release/v0.3.0.json \
  --artifact-dir /isolated/artifacts/v0.3.0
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

Both checks must end with `"artifacts": "verified"`. This rehearsal is not a
`0.3.1` artifact, manifest, or acceptance claim.

## Post-gate: tag the exact candidate

Run these steps only after joint P15 clears and the recorded candidate commit
is still the intended `origin/main` release commit:

```sh
cd /isolated/firstmate-opencode2
git fetch origin --prune
test "$(git rev-parse origin/main)" = "$C"
git tag -a v0.3.1 "$C" -m "v0.3.1"
test "$(git rev-parse 'v0.3.1^{commit}')" = "$C"
test "$(git rev-parse 'v0.3.1^{tree}')" = "$T"
git show "v0.3.1:package.json" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const p=JSON.parse(s);if(p.version!=="0.3.1")process.exit(1)})'
git rev-parse v0.3.1                 # annotated tag object
git rev-parse 'v0.3.1^{commit}'      # must equal C
git rev-parse 'v0.3.1^{tree}'        # must equal T
git push origin refs/tags/v0.3.1
test -n "$(git ls-remote --tags origin v0.3.1)"
```

Push only `refs/tags/v0.3.1`. Do not use `git push --tags`, do not push
`main`, and do not push a branch that was not reviewed for the release. The
P15 evidence is valid for this tag only while the commit and tree match; the
annotated tag object itself is expected to differ from the T13 run-2 tag
object because it is a new tag.

## Post-gate: isolated artifacts and manifest

Use empty directories. The artifact directory must contain only the two
release archives when `release:manifest` and `release:verify` run.

```sh
cd /isolated/firstmate-opencode2
ART=/isolated/artifacts/v0.3.1
GEN=/isolated/generated/v0.3.1
test ! -e "$ART" && test ! -e "$GEN"
mkdir -p "$ART" "$GEN"

npm run release:pack -- --tag v0.3.1 --out-dir "$ART"
npm run release:manifest -- --tag v0.3.1 \
  --artifact-dir "$ART" --out "$GEN/v0.3.1.json"
npm run release:verify -- \
  --manifest "$GEN/v0.3.1.json" --artifact-dir "$ART"
sha256sum "$GEN/v0.3.1.json" "$ART"/*
```

Expected artifact names are:

- `firstmate-opencode2-0.3.1-runtime.tar`;
- `firstmate-opencode2-0.3.1-source.tar`.

Record their byte lengths and SHA-256 values from the generated manifest. Do
not copy artifacts from a different checkout or accept an existing archive
without `release:verify`.

Create the separate manifest commit on a release branch based on the current
`origin/main`, copy the generated bytes verbatim, and verify the committed
path:

```sh
git switch -c fm/release-v0.3.1-manifest origin/main
mkdir -p release
cp "$GEN/v0.3.1.json" release/v0.3.1.json
cmp "$GEN/v0.3.1.json" release/v0.3.1.json
npm run release:verify -- \
  --manifest release/v0.3.1.json --artifact-dir "$ART"
git add release/v0.3.1.json
git commit -m "release: add v0.3.1 manifest for tagged candidate"
git push origin refs/heads/fm/release-v0.3.1-manifest
```

The manifest is deliberately outside the tag, matching the v0.3.0 release
pattern. It must be byte-identical to the generated manifest. Publish only
the reviewed manifest branch and the `v0.3.1` tag. This runbook does not
upload archives or create a GitHub release.

## Post-gate: 0.3.0 -> 0.3.1 and rollback

Verify both manifests and both compatibility directions before any service
rehearsal:

```sh
npm run release:verify -- \
  --manifest release/v0.3.0.json --artifact-dir /isolated/artifacts/v0.3.0
npm run release:verify -- \
  --manifest release/v0.3.1.json --artifact-dir /isolated/artifacts/v0.3.1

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

Use the actual approved runtime versions if they differ, but they must satisfy
the existing OpenCode 2.x and Node 24 policy. Both receipts must show the
expected source/target versions and `"artifacts": "verified"`.

Then run the exact-candidate custody test from the tagged checkout:

```sh
FIRSTMATE_UPGRADE_FROM=v0.3.0 \
FIRSTMATE_UPGRADE_TO=v0.3.1 \
FIRSTMATE_RELEASE_EVIDENCE=/isolated/evidence/v0.3.1/release-acceptance-candidate.json \
npm run test:release
```

The acceptance evidence must contain all of the following:

- source `v0.3.0`, target `v0.3.1`, exact tag commits/trees, and both
  compatibility receipts;
- drain, release swap, restart, and resume with the target release;
- `fleet_upgrade_resume` returning `mismatches: []` for the upgrade;
- the same exact head, branch, base, worktree, validation run, gate,
  decisions, captain holds, and supervision definition after resume;
- a second drain, swap back to `v0.3.0`, restart, and resume;
- `mismatches: []` for the rollback, with the same custody;
- no duplicate dispatch, PR, run, alert, decision, or external effect.

The test writes its evidence and source/target manifests beside the requested
evidence file. Copy the T13-shaped custody summary to
`P18-candidate-custody.json` and retain the raw service log. A mismatch in
either direction is a release blocker, not a waived residual.

## Post-gate: T13 P01/P18 closeout

The T13 owner regenerates P01 identity and P18 custody on the tagged
candidate. P15 remains valid only if its recorded candidate commit and tree
are exactly the tag's commit and tree. The final T13 manifest must record:

- annotated tag object, commit, tree, `release/v0.3.1.json` SHA-256;
- runtime and source artifact SHA-256 values;
- plugin entry, `package.json`, and `package-lock.json` SHA-256 values;
- Node, npm, OpenCode, `gh-axi`, `no-mistakes`, and `quota-axi` versions;
- main adapter and adapter-library SHA-256 values and main revision;
- typecheck, unit, integration, release compatibility, release verification,
  and skill-supply results;
- P15 real-client evidence against the same main adapter hash;
- P18 upgrade and rollback mismatch lists, both `[]`.

Only after the complete T13 result is a go may the main-firstmate owner prepare
T14. No tag, manifest, test, or document in this repository is captain
authority for the live switch.

## Evidence layout

Preparation evidence lives under
`/home/justin/.treehouse/firstmate-b8697d/8/firstmate/data/oc2-cutover-completion-prep/`.
Post-gate T13 and release evidence must use the T13 run directory and keep
the same checksum discipline:

```text
<evidence-root>/
  README.md
  SHA256SUMS
  evidence/
    environment.txt
    pre-tag-checks.log
    typecheck.log
    unit-tests.log
    integration-suite.log
    release-compatibility.log
    release-verify-v0.3.1.log
    release-check-upgrade-0.3.0-to-0.3.1.log
    release-check-rollback-0.3.1-to-0.3.0.log
    release-acceptance-candidate.log
    release-acceptance-candidate.json
    P01-release-identity.json
    P15-joint/
    P18-candidate-custody.json
  artifacts/
    v0.3.0/
    v0.3.1/
  manifests/
    v0.3.1.json
```

Create the checksum inventory after all files are final:

```sh
find . -type f ! -name SHA256SUMS -print0 | sort -z | xargs -0 sha256sum > SHA256SUMS
sha256sum -c SHA256SUMS
```

Never regenerate a historical manifest or rewrite old evidence to make a new
result appear green.