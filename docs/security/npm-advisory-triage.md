# npm advisory triage: OC2 0.3.0 candidate

Date: 2026-12-08
Scope: `firstmate-opencode2` 0.3.0 candidate, lockfile pins `@opencode/client` and `@opencode/plugin` to `2.4.5`, Node `v24.15.0`, npm `11.12.1`.
Evidence: `data/oc2-b03-candidate-release/npm-audit.json`, `npm-audit.txt`, `npm-ls-audit-chain.txt`, and `runtime-import-trace.txt`.

## Decision

The audited chain is **not runtime-exploitable from OC2's Linux service or from the plugin entry that supported clients load**.
The reason is reachability, not severity: the OC2 plugin entry does not load `@opencode/util`, `cross-spawn`, or any of the npm/install tooling in the vulnerable tree.
The critical `@opencode/plugin` and `@opencode/util` audit entries are dependency-graph propagation (`range: "*"`), not a demonstrated vulnerable call in OC2.

This is an explicit accept-with-monitoring decision for the pinned `2.4.5` tree. It is not a claim that the packages are safe in every OpenCode process.
The OpenCode host's own bundled runtime is outside this repository and was not verified.

No dependency change and no `npm audit fix --force` was applied.

## Advisory chain and versions

`@opencode/plugin@2.4.5` depends on `@opencode/util@2.4.5`. The vulnerable installed nodes are:

| Package | Installed | Audit severity | Advisory range(s) | Role in the chain |
| --- | --- | --- | --- | --- |
| `@opencode/plugin` | 2.4.5 | critical | `*` | Direct OC2 dependency; flagged through `@opencode/util`. |
| `@opencode/util` | 2.4.5 | critical | `*` | Runtime utility package; flagged through its dependencies. |
| `cross-spawn` | 7.0.6 | critical | `>=7.0.0 <7.1.0`, `>=7.0.4 <7.1.0`, `>=7.0.0 <7.1.1` | Process spawning, loaded only by `@opencode/util/cross-spawn-spawner`. |
| `glob` | 13.0.5 | moderate | `>=9.0.0 <13.0.7`, `>=13.0.5 <=14.0.5`, `<=14.0.5` | npm/install and filesystem glob tooling. |
| `minimatch` | 10.2.5 | moderate | `>=7.0.0 <11.0.1`, `>=7.4.0 <=11.0.7` | Glob/npm tooling. |
| `tar` | 7.5.24 | high | `<8.0.0`, `<8.0.2`, `>=7.5.22 <8.0.0`, `>=7.5.5 <8.0.0`, `>=7.5.0 <8.0.0` | Archive extraction reached through `pacote`. |
| `pacote` | 21.5.1 | moderate | `17.0.2 - 21.5.3` | npm package fetching/extraction. |
| `npm-packlist` | 10.0.4 | moderate | `8.0.1 - 10.0.4` | npm pack/install tooling. |
| `ignore-walk` | 8.0.0 | moderate | `6.0.2 - 9.0.0` | npm pack/install tooling. |
| `@npmcli/arborist` | 9.4.0 | moderate | `>=6.2.6` | npm dependency-tree install tooling. |
| `@npmcli/config` | 10.8.1 | moderate | `9.0.0 - 11.0.0-pre.3` | npm configuration tooling. |
| `@npmcli/map-workspaces` | 5.0.3 | moderate | `3.0.3 - 6.0.0` | npm workspace tooling. |
| `@npmcli/metavuln-calculator` | 9.0.3 | moderate | `8.0.0 - 9.0.3` | npm audit/install tooling. |
| `sigstore` | 4.1.1 | moderate | `1.6.0 - 4.1.1` | Registry signature verification. |
| `@sigstore/tuf` | 4.0.2 | moderate | `<=4.0.2` | Sigstore trust tooling. |
| `tuf-js` | 4.1.0 | moderate | `1.1.2 - 6.0.2` | Sigstore trust tooling. |
| `@tufjs/models` | 4.1.0 | moderate | `1.0.1 - 5.0.2` | Sigstore trust tooling. |

Advisory IDs and titles:

- `cross-spawn`: GHSA-ghv9-86vm-4v8m (critical, Windows command injection when spawning batch files, `>=7.0.0 <7.1.0`); GHSA-m6qr-m48x-3xhh (high, Windows argument injection via backslashes before a double quote, `>=7.0.4 <7.1.0`); GHSA-w3gc-668g-rf8f (high, Windows command injection when the command is not a plain program name or path, CVSS 8.1, `>=7.0.0 <7.1.1`). All three require Windows process-spawning behavior.
- `glob`: GHSA-3g3m-2fjr-6pw4, GHSA-qxr8-q827-836c, GHSA-c6wh-w8c3-cv3g (moderate cancellation/ignore/brace handling findings).
- `minimatch`: GHSA-g3hv-75wg-m249 (moderate DoS via globparts amplification); GHSA-c859-jr93-m5j4 (moderate `escape()` mismatch, CVSS 5.4).
- `tar`: GHSA-25mm-r35j-6hgm and the other node-tar extraction/symlink/PAX/decompression advisories listed in `npm-audit.json`, including GHSA-mhqm-9wj8-w7r4, GHSA-jmj2-9c5q-vw73, GHSA-hqgx-p3r3-2cfg, GHSA-gvrf-jx37-rjv5, GHSA-4pf9-5fpx-xmr6, GHSA-3wwj-8j6r-q339, GHSA-wpwg-r92p-fjjh, GHSA-mpg7-vg3p-wc3m, GHSA-7c32-79xj-j3jp, GHSA-72fp-85cc-g945, GHSA-xm6h-2993-3ch9, GHSA-9hmx-4f52-v64x, GHSA-9239-v992-p74f, GHSA-5qxq-cgm8-6j7r, GHSA-343g-5v7x-x325, GHSA-98v3-7xjr-fg83, GHSA-rgjp-p5j7-w36x, GHSA-qv2w-fc3h-pm27, GHSA-p96f-8xj2-g85p, GHSA-ffhw-4r4q-5cwv. These matter when npm/package tooling extracts an attacker-controlled archive.

`npm audit` reports 13 moderate, one high, and three critical vulnerability entries (17 total).
The critical count is `cross-spawn`, `@opencode/util`, and `@opencode/plugin`; the high entry is `tar`.

## Runtime reachability

The OC2 entry `.opencode/plugins/firstmate.ts` imports `Plugin` from `@opencode/plugin` and local `src/adapters/opencode2/plugin.ts`.
The source tree's only external runtime imports are `effect`, `@opencode/client`, `@opencode/client/service`, `@opencode/plugin`, `@opencode/schema/session`, and `@toon-format/toon`.

An ESM loader trace of `.opencode/plugins/firstmate.ts` recorded the loaded `node_modules` packages as exactly:

```
effect
@opencode/client
@opencode/plugin
@opencode/schema
@toon-format/toon
```

`@opencode/util` is not loaded, so none of its vulnerable dependencies are loaded.
Static inspection explains the trace:

- `@opencode/plugin` root (`dist/promise/index.js`) exports `Plugin` from `dist/promise/plugin.js` and schema types. It does not import the host/source loader or `@opencode/util`.
- The only `@opencode/util` subpaths referenced anywhere in the `@opencode/plugin@2.4.5` distribution are `@opencode/util/hash` and `@opencode/util/runtime-import`, used by `dist/source.js` and `dist/host.js`; neither imports a vulnerable package.
- `cross-spawn` is imported only by `@opencode/util/dist/cross-spawn-spawner.js`, which is loaded by `@opencode/util/dist/process.js`. OC2 does not import `@opencode/util/process` or `@opencode/util`.
- `@npmcli/arborist`, `@npmcli/config`, and `pacote` are dynamically imported only by `@opencode/util/dist/npm.js` and `npm-config.js` for npm/package-install operations. The `glob`/`minimatch`/`tar`/`sigstore` chain hangs off that npm tooling. OC2 does not import those subpaths.

Classification:

| Class | Packages | OC2 status |
| --- | --- | --- |
| Runtime-reachable from the OC2 entry | None of the audit-listed packages | The actual Linux service and client plugin entry do not load them. |
| Runtime-capable upstream modules, unreachable from OC2 | `@opencode/util/process` (`cross-spawn`), `@opencode/util/npm`, `@opencode/util/npm-config` | Reachable only if OC2 later imports them or the OpenCode host loads them from its own runtime. |
| npm/package-install-time tooling in the OC2 context | `@npmcli/*`, `pacote`, `npm-packlist`, `tar`, `sigstore`, `@sigstore/tuf`, `tuf-js`, `@tufjs/models`, `ignore-walk`, `glob`, `minimatch` | Only exercised by upstream npm/package operations, not by OC2 plugin execution. |

The npm tooling is not merely a development dependency of this repository: it is shipped as part of `@opencode/util`.
It is unreachable from OC2's runtime, but it is not accurate to call it harmless for every consumer of `@opencode/util`.

## Platform assessment

- **OC2 Linux service:** no runtime-exploitable path in the audited chain was found. The vulnerable modules are absent from the executed import graph.
- **Client platforms, including Windows:** clients load the same `.opencode/plugins/firstmate.ts` entry. The three `cross-spawn` advisories require Windows process spawning, and OC2 does not load the `cross-spawn` spawner on any platform. No Windows-specific OC2 command-injection path was verified.
- **OpenCode host residual risk:** this repository ships a plugin, not the OpenCode host. Whether the host separately loads `@opencode/util/process` or `@opencode/util/npm` from its own bundled installation was not verified. If it does, Windows process-spawning exposure belongs to the host/runtime dependency surface and must be fixed by an upstream OpenCode update.

## What was and was not verified

Verified:

- The installed dependency tree and lockfile versions for every audit-listed package.
- The advisory IDs, severities, version ranges, and Windows-specific `cross-spawn` conditions from `npm audit --json`.
- The OC2 runtime import graph with an ESM loader trace of the real plugin entry.
- Static import sites for `cross-spawn`, `glob`, `minimatch`, `@npmcli/*`, and `pacote` in `@opencode/util@2.4.5`.

Not verified:

- OpenCode host/binary internals, including whether the host loads its own `@opencode/util/process` or npm modules.
- Actual Windows or macOS client execution; the reachability conclusion follows from the shared plugin entry, not from a Windows/macOS runtime test.
- Exploitability of the npm/install tooling against a malicious registry or archive in a live OC2 operation. OC2 does not invoke that tooling.
- Upstream fix availability for the pinned `@opencode/*` packages. `npm audit` reports `fixAvailable: false` for `@opencode/plugin`, `@opencode/util`, and `cross-spawn`.

## Mitigation and review trigger

- Keep the `2.4.5` pins unchanged; do not run `npm audit fix --force` or hand-edit the `@opencode` dependency tree without evidence.
- Do not import `@opencode/util/process`, `@opencode/util/npm`, or other unused utility subpaths from OC2 code.
- Re-run `npm audit --json` and this reachability review when the `@opencode/plugin`/`@opencode/util` pins change, when OC2 adds process-spawning or package-install behavior, when a new advisory lands, or when upstream publishes a fixed `@opencode` release.
- For the Windows `cross-spawn` findings, require an upstream tree containing `cross-spawn >=7.1.1` before treating the latent host/process path as remediated.
- Treat the `tar`/npm chain as requiring an upstream `@opencode/util` update; local `npm audit fix` must not be allowed to mutate the pinned SDK tree.