# Firstmate for OpenCode 2

Firstmate coordinates Git work through an OpenCode 2.4.5 liaison and native child sessions.
The [fleet operator surface](docs/operator.md) gives one liaison in a neutral directory a project registry, backlog, worker controls, native decisions, tiered memory, and review artifacts.
The [parity inventory](docs/parity.md) records the exercised workflows and the boundaries that still keep an existing installation on its legacy path.
The [release adoption guide](docs/release.md) defines versioned manifests, upgrade compatibility, and isolated drain/resume/rollback rehearsals.

## Fleet operation

Follow the [operator setup](docs/operator.md#configure-one-fleet-liaison) to bind one neutral session and register projects.
Read the [migration and rollback boundary](docs/operator.md#migration-and-rollback) before giving the fleet responsibility for real work.

## Single-project setup

1. Install OpenCode 2.4.5, Node.js 24 or later, and Git.
   The plugin accepts later stable OpenCode 2 releases; the checked-in acceptance suite pins 2.4.5.
2. Run `npm ci` in this repository.
3. Open the canonical checkout in an ordinary OpenCode session backed by the local service and choose the `liaison` agent.
   Select a model with tool support.

The local entry point is `.opencode/plugins/firstmate.ts`.
For a separate project, put the absolute path to this package's root directory in the OpenCode `plugins` configuration available at the canonical checkout and its worker locations.
OpenCode worktrees can live outside the repository directory, so an absolute package path also makes the worker hooks available when the worker base lacks the plugin or its dependencies.

The plugin discovers the current local OpenCode background service to read active sessions, inboxes, and jobs.

## Operate in single-project mode

- **Spawn:** Give the liaison a task, a lowercase `branch_slug`, and optionally `base_branch` and `model` (`provider/model`).
  It returns the worker's session ID and absolute worktree path after native prompt admission.
- **Inspect:** Ask for `worker_status` with a session ID, or omit it to list this liaison's active workers.
  Use OpenCode's session explorer to open the full child transcript.
- **Steer:** Give `worker_steer` the exact child session ID and a follow-up.
  It uses native steering without issuing an interrupt.
- **Land:** Review the recorded HEAD, diff and validation evidence.
  Choose a strategy and approve the OpenCode permission request.
  `confirm: true` is required as well.

Use `pr` to push the worker branch and open a GitHub pull request for review.
It requires an authenticated `gh-axi`, Git push access, and a GitHub `origin` at the recorded base commit.
`ff` advances the local base to the worker commit.
`squash` lands the worker's final tree as one local commit.
Both local strategies require the base ref to remain at the recorded commit and leave remote refs alone.
Successful landing archives the child and removes its clean worktree through OpenCode.

Running shell, subagent, and other native jobs defer completion.
If you want workers to launch their own subagents, OpenCode 2.4.5 counts the worker as depth one; set `experimental.subagent_depth` to at least `2` in the worker location's OpenCode configuration.
The notice includes the Git snapshot and available validation tool receipts; an unknown exit code does not establish a pass.
Use [recovery](docs/recovery.md) for paused, stale, or partially landed workers.

## Verify

```sh
npm ci
npm run typecheck
npm test
npm run test:integration
npm run test:release
```

The release command rehearses drain, swap, restart, resume, and rollback between two isolated release directories.
Set `FIRSTMATE_RELEASE_EVIDENCE` to save its manifest, compatibility, custody, decision, schedule, and mismatch evidence.

The integration command starts its own OpenCode 2.4.5 servers on loopback with isolated XDG directories and a local scripted model.
It drives both the original worker tools and a neutral liaison across two independent Git repositories through the published client.
It uses deterministic `quota-axi` 0.1.59 cache-format snapshots for fleet usage admission, so no live provider credential or quota read is involved.
The peer-bridge fixture suite uses only synthetic homes and recording fake OpenCode servers; set `FIRSTMATE_PEER_EVIDENCE_DIR` to retain raw P15 requests, responses, record exports, restart timestamps, and fake-server logs.
Set `FIRSTMATE_TEST_OPENCODE` to use a specific 2.4.5 binary.
The [CI workflow](.github/workflows/ci.yml) runs typechecking and both suites on pull requests, with OpenCode installed from the pinned CLI package.

The live acceptance tests are opt-in because they create and delete real branches and pull requests in an explicitly authorized fixture repository.
Set `FIRSTMATE_LIVE_GITHUB=1` for direct-PR delivery, `FIRSTMATE_LIVE_PIPELINE=1` for the real no-mistakes cycle, and `FIRSTMATE_LIVE_POLICY=1` for GitHub policy boundaries.
They default to `juicetin/firstmate-opencode2-fixtures`; override with `FIRSTMATE_LIVE_GITHUB_REPO` and `FIRSTMATE_LIVE_GITHUB_ORIGIN` only for another authorized fixture.
They default to the runner's own `~/.ssh/id_rsa`, `~/.ssh/known_hosts`, and `~/.no-mistakes`; override with `FIRSTMATE_LIVE_SSH_KEY`, `FIRSTMATE_LIVE_SSH_KNOWN_HOSTS`, and `NM_HOME` on a runner that keeps those elsewhere.
See [architecture](docs/architecture.md) and [API verification](docs/api-verification.md).
