# Firstmate for OpenCode 2

Firstmate gives an OpenCode liaison four tools for delegating work to ordinary child sessions in isolated Git worktrees.
The liaison receives a completion notice when OpenCode and Git agree that a worker turn has settled.

## Set up

1. Install OpenCode 2.4.5, Node.js 24 or later, and Git.
   The plugin accepts later stable OpenCode 2 releases; the checked-in acceptance suite pins 2.4.5.
2. Run `npm ci` in this repository.
3. Open the canonical checkout in an ordinary OpenCode session backed by the local service and choose the `liaison` agent.
   Select a model with tool support.

The local entry point is `.opencode/plugins/firstmate.ts`.
For a separate project, put the absolute path to this package's root directory in the OpenCode `plugins` configuration available at the canonical checkout and its worker locations.
OpenCode worktrees can live outside the repository directory, so an absolute package path also makes the worker hooks available when the worker base lacks the plugin or its dependencies.

The plugin discovers the current local OpenCode background service to read active sessions, inboxes, and jobs.

## Operate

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
```

The integration command starts its own OpenCode 2.4.5 server on loopback with isolated XDG directories and a local scripted model.
Set `FIRSTMATE_TEST_OPENCODE` to use a specific 2.4.5 binary.
The [CI workflow](.github/workflows/ci.yml) runs typechecking and both suites on pull requests, with OpenCode installed from the pinned CLI package.
See [architecture](docs/architecture.md) and [API verification](docs/api-verification.md).
