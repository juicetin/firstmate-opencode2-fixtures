# OpenCode 2.4.5 API verification

The lockfile pins `@opencode/plugin` and `@opencode/client` to 2.4.5.
`npm run typecheck` compiles against their installed declarations; `npm run test:integration` exercises the server binary separately.
OpenCode's [server plugin reference](https://opencode.ai/docs/build/plugins/server) and the published package are the API sources.

| Surface | OpenCode 2.4.5 contract and adaptation |
|---|---|
| Child identity | `SessionCreateInput` accepts `id`, `parentID`, `location.directory`, `title`, `agent`, and `model`. With `parentID`, 2.4.5 inherits the parent location. Firstmate uses `session.move`, waits, and checks the location and parent before prompting. |
| Prompt and archive | `session.prompt` admits a durable item with a caller-provided `id` and `steer` or `queue` delivery. `session.update({ archived: true })` preserves history. |
| Worktree | `worktree.create` accepts `projectID`, `name`, `from`, and `branch`. The bundled Git strategy treats `branch` as the starting ref and creates a detached checkout. Git attaches a unique branch at the pinned SHA. `worktree.remove` receives `force: false`. |
| VCS | `ctx.vcs.get` and `ctx.vcs.status` accept `location.directory`, but embedded reads can return the caller's location. The plugin checks the location and uses the same server's SDK for worker VCS status when needed. Git supplies exact SHAs, commit counts, ancestry, compare-and-set ref updates, and landings that VCS does not expose. |
| Background | `ctx.session.hook("experimental.idle", …)` carries `background` entries for shell, subagent, Code Mode, image and video. Its declared kind union is typechecked. The hook precedes actual idle, and does not run on all interruption or recovery paths. The current service's SDK exposes `session.active`, `session.inbox.list`, and `experimental.job.list` including descendants; the plugin context does not expose them. |
| Compaction | The `compaction` hook receives the mutable model `system` array and exact `sessionID` and `agent`. The plugin appends one system text part for the owning liaison. |
| Durable storage | `ctx.storage` exposes `get`, `set`, `remove` and paged `scan`. Registry writes compare revisions inside one service process. |
| Pipeline status | `no-mistakes axi status` omits `current_branch` while a run is active; the adapter validates the run's own branch instead. A run with no `current_branch` key is still exact-branch evidence because the run record carries the branch. |
| Subprocess working directory | The adapter sets `PWD` to the requested `cwd` for child commands. Go and some Node CLIs trust `PWD` over the kernel working directory; without this a pipeline or Git command can inspect the service's checkout instead of the worker's. |

The OpenCode SDK is the official implementation for native API reads.
Effect Schema is the published plugin's schema dependency and defines the tool inputs.
Git and `gh-axi` provide only the operations missing from OpenCode's VCS API.
`gh-axi api` emits TOON for GitHub pull-request objects and lists; the adapter decodes it with `@toon-format/toon` and validates the receipt fields with Effect Schema.
For explicit plugin configuration, point at the package root with the exported server entry.
The isolated 2.4.5 server read the configuration for a bare `.ts` entry path without registering the plugin.
