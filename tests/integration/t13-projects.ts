import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { fleetHarness, makeRepo } from "./fleet-harness.ts";

const upstream = "git@github.com:BlackBeltTechnology/pi-agent-dashboard.git";
const fork = "git@github.com:juicetin/pi-agent-dashboard.git";

test("T13 P04: project registry policy and refusals on isolated repositories", { timeout: 120_000 }, async (t) => {
  const harness = await fleetHarness(t);
  const { lab, call, approve } = harness;
  const roots = {
    opencode: join(lab.root, "firstmate-opencode2"),
    sysconfig: join(lab.root, "system-config"),
    lawy: join(lab.root, "lawy-agent-tool-gateway"),
    corto: join(lab.root, "corto-design-tokens"),
    cortoContext: join(lab.root, "corto-context"),
    subagents: join(lab.root, "pi-subagents"),
    dashboard: join(lab.root, "pi-agent-dashboard"),
    firstmate: join(lab.root, "firstmate"),
  };
  await makeRepo(lab, roots.opencode, { remotes: { origin: "git@github.com:juicetin/firstmate-opencode2.git" } });
  await makeRepo(lab, roots.sysconfig, { remotes: { origin: "git@github.com:juicetin/system-config.git" } });
  await makeRepo(lab, roots.lawy, {
    remotes: { origin: "git@github.com:corto-agent-gateway/lawy-agent-tool-gateway.git" },
  });
  await makeRepo(lab, roots.corto, { remotes: { origin: "git@bitbucket.org:docorto/corto-design-tokens.git" } });
  await makeRepo(lab, roots.cortoContext, { remotes: { origin: "git@bitbucket.org:docorto/corto-context.git" } });
  await makeRepo(lab, roots.subagents, {
    remotes: {
      origin: "git@github.com:nicobailon/pi-subagents.git",
      fork: "git@github.com:juicetin/pi-subagents.git",
    },
  });
  await makeRepo(lab, roots.dashboard, {
    branches: ["develop"],
    remotes: { origin: upstream, fork },
  });
  await makeRepo(lab, roots.firstmate, {
    remotes: {
      origin: "git@github.com:kunchenguid/firstmate.git",
      private: "git@github.com:juicetin/firstmate.git",
      "no-mistakes": join(lab.root, "firstmate-no-mistakes.git"),
      "fm-approved-adoption": join(lab.root, "firstmate-adoption.git"),
    },
  });

  const base = { base: "main", capacity: 1, yolo: false };
  const policies = {
    "firstmate-opencode2": {
      ...base, key: "firstmate-opencode2", root: roots.opencode, mode: "no-mistakes-prod-only",
      forge: "github", origin: "git@github.com:juicetin/firstmate-opencode2.git",
    },
    "system-config": {
      ...base, key: "system-config", root: roots.sysconfig, mode: "no-mistakes-prod-only",
      forge: "github", origin: "git@github.com:juicetin/system-config.git",
    },
    "lawy-agent-tool-gateway": {
      ...base, key: "lawy-agent-tool-gateway", root: roots.lawy, mode: "direct-PR",
      forge: "github", origin: "git@github.com:corto-agent-gateway/lawy-agent-tool-gateway.git",
      worktreeRoot: ".worktrees",
    },
    "corto-design-tokens": {
      ...base, key: "corto-design-tokens", root: roots.corto, mode: "local-only", forge: "none",
      origin: "git@bitbucket.org:docorto/corto-design-tokens.git",
    },
    "corto-context": {
      ...base, key: "corto-context", root: roots.cortoContext, mode: "local-only", forge: "none",
      remotes: [{ name: "origin", url: "git@bitbucket.org:docorto/corto-context.git" }],
    },
    "pi-subagents": {
      ...base, key: "pi-subagents", root: roots.subagents, mode: "local-only", forge: "none",
      origin: "git@github.com:nicobailon/pi-subagents.git",
      remotes: [{ name: "fork", url: "git@github.com:juicetin/pi-subagents.git" }],
    },
    "pi-agent-dashboard": {
      ...base, key: "pi-agent-dashboard", root: roots.dashboard, base: "develop", mode: "direct-PR",
      forge: "github", origin: upstream, pushRemote: { name: "fork", url: fork },
    },
    firstmate: {
      ...base, key: "firstmate", root: roots.firstmate, mode: "local-only", forge: "none",
      origin: "git@github.com:kunchenguid/firstmate.git",
      remotes: [
        { name: "private", url: "git@github.com:juicetin/firstmate.git" },
        { name: "no-mistakes", url: join(lab.root, "firstmate-no-mistakes.git") },
        { name: "fm-approved-adoption", url: join(lab.root, "firstmate-adoption.git") },
      ],
    },
  };
  for (const policy of Object.values(policies)) {
    const request = await call("fleet_project", policy);
    assert.equal(request.state, "pending", JSON.stringify(request));
    await approve(request);
  }
  const registered = (await call("fleet_status")).projects as Record<string, unknown>[];
  const byKey = new Map(registered.map((project) => [project.key, project]));
  assert.deepEqual([...byKey.keys()].sort(), Object.keys(policies).sort());
  for (const { key, root, base, mode, forge, capacity } of Object.values(policies)) {
    const recorded = byKey.get(key)!;
    assert.deepEqual(
      { root: recorded.root, base: recorded.base, mode: recorded.mode, forge: recorded.forge, capacity: recorded.capacity },
      { root, base, mode, forge, capacity },
      key,
    );
  }
  assert.equal(byKey.get("lawy-agent-tool-gateway")!.worktreeRoot, ".worktrees");
  assert.deepEqual(byKey.get("pi-agent-dashboard")!.pushRemote, { name: "fork", url: fork });
  assert.equal(byKey.get("pi-agent-dashboard")!.origin, upstream);
  assert.deepEqual(byKey.get("pi-subagents")!.remotes, [{ name: "fork", url: "git@github.com:juicetin/pi-subagents.git" }]);
  assert.equal(byKey.get("corto-design-tokens")!.origin, "git@bitbucket.org:docorto/corto-design-tokens.git");
  assert.deepEqual(byKey.get("corto-context")!.remotes, [{ name: "origin", url: "git@bitbucket.org:docorto/corto-context.git" }]);
  assert.equal(byKey.get("corto-context")!.origin, undefined);
  assert.equal(byKey.get("firstmate")!.mode, "local-only");
  assert.equal(byKey.get("firstmate")!.forge, "none");

  const pending = (await call("fleet_ahoy")).open;
  // Unsupported bindings and malformed policies must not open a decision.
  const badForge = await call("fleet_project", {
    ...base, key: "bad-forge", root: roots.corto, mode: "direct-PR", forge: "github",
    origin: "git@bitbucket.org:docorto/corto-design-tokens.git",
  });
  assert.match(String(badForge.failure), /github\.com/);
  const badLocal = await call("fleet_project", {
    ...base, key: "bad-local", root: roots.corto, mode: "local-only", forge: "none",
    origin: "git@bitbucket.org:docorto/corto-design-tokens.git",
    pushRemote: { name: "fork", url: "git@github.com:juicetin/corto-design-tokens.git" },
  });
  assert.match(String(badLocal.failure), /no publication/);
  const badRoot = await call("fleet_project", {
    ...base, key: "bad-root", root: roots.lawy, mode: "direct-PR", forge: "github",
    origin: "git@github.com:corto-agent-gateway/lawy-agent-tool-gateway.git", worktreeRoot: "../escape",
  });
  assert.match(String(badRoot.failure), /subdirectory/);
  const badRootRepo = join(lab.root, "bad-existing-root");
  await makeRepo(lab, badRootRepo, { files: { ".worktrees": "not a directory\n" } });
  const badExistingRoot = await call("fleet_project", {
    ...base, key: "bad-existing-root", root: badRootRepo, mode: "local-only", forge: "none", worktreeRoot: ".worktrees",
  });
  assert.match(String(badExistingRoot.failure), /physical directory/);
  assert.deepEqual((await call("fleet_ahoy")).open, pending);
  assert.deepEqual((await call("fleet_status")).projects, registered);
  t.diagnostic(JSON.stringify({ registered, refusals: [badForge, badLocal, badRoot, badExistingRoot] }));
});
