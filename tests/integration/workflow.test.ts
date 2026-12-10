import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import type { OpenCodeClient, SessionMessageInfo } from "@opencode/client";
import { modelFixture } from "./model.ts";
import { copyPlugin, eventually, fixture } from "./server.ts";
const model = { providerID: "codex", id: "fixture" };

function texts(messages: SessionMessageInfo[]) {
  return messages.flatMap((message) => message.type === "assistant"
    ? message.content.flatMap((part) => part.type === "text" ? [part.text] : [])
    : []);
}

function notices(messages: SessionMessageInfo[], id: string) {
  return JSON.stringify(messages).split(`Firstmate worker completion: ${id}`).length - 1;
}

async function action(client: OpenCodeClient, sessionID: string, name: string, args: Record<string, unknown>) {
  const before = await client.session.context({ sessionID });
  const previous = new Set(before.filter((message) => message.type === "assistant").map(({ id }) => id));
  await client.session.prompt({ sessionID, text: `FIRSTMATE_FIXTURE_ACTION ${JSON.stringify([{ name, args }])}` });
  return eventually(async () => {
    const messages = await client.session.context({ sessionID });
    for (const message of messages) {
      if (message.type !== "assistant" || previous.has(message.id)) continue;
      for (const part of message.content) {
        if (part.type !== "tool" || part.name !== name) continue;
        if (part.state.status === "error") return { failure: JSON.stringify(part.state.error) };
        if (part.state.status === "completed") {
          const output = part.state.content[0];
          assert.equal(output?.type, "text");
          if (output?.type === "text") return JSON.parse(output.text) as Record<string, unknown>;
        }
      }
    }
    const state = await client.session.get({ sessionID });
    assert.fail(`${name} not completed (${state.outcome}); ${JSON.stringify(messages.slice(-5)).slice(0, 3000)}`);
  }, 12_000);
}

test("isolated OpenCode liaison coordinates two workers across jobs, compaction and restart", { timeout: 90_000 }, async (t) => {
  const lab = await fixture();
  const release = join(lab.root, "release-background");
  const descendant = Promise.withResolvers<void>();
  const provider = await modelFixture({
    shell: 'for i in $(seq 1 240); do test ! -f "$HOME/release-background" || exit 0; sleep 0.25; done; exit 1',
    descendant: descendant.promise,
  });
  let server: Awaited<ReturnType<typeof lab.start>> | undefined;
  t.after(async () => {
    descendant.resolve();
    await writeFile(release, "");
    await server?.stop();
    await provider.stop();
    await lab.dispose();
  });
  const config = join(lab.env.XDG_CONFIG_HOME, "opencode");
  const plugin = await copyPlugin(lab.root);
  const probe = join(lab.root, "idle.ndjson");
  await mkdir(join(config, "plugins"), { recursive: true });
  await writeFile(join(config, "plugins", "fixture-idle.js"), `
import { appendFile } from "node:fs/promises";
export default {
  id: "fixture-idle",
  async setup(ctx) {
    await ctx.session.hook("experimental.idle", async (event) => {
      await appendFile(${JSON.stringify(probe)}, JSON.stringify(event) + "\\n");
    });
  },
};
`);
  const configFile = join(config, "opencode.json");
  await writeFile(configFile, JSON.stringify({
    plugins: [plugin],
    model: "codex/fixture",
    experimental: { subagent_depth: 2 },
    providers: {
      codex: {
        name: "Local scripted fixture", env: ["FIRSTMATE_TEST_MODEL_KEY"],
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: provider.baseURL },
        models: { fixture: { name: "Scripted fixture", capabilities: { tools: true }, limit: { context: 32768, output: 4096 } } },
      },
    },
  }));
  const environment = { FIRSTMATE_TEST_MODEL_KEY: "fixture-only", OPENCODE_CONFIG: configFile };
  server = await lab.start(environment);
  const client = server.client;
  try {
    const liaison = await client.session.create({ location: { directory: lab.repo }, agent: "liaison", model });
    const location = { directory: lab.repo };
    await eventually(async () => {
      const plugins = await client.plugin.list({ location });
      assert.ok(plugins.data.some(({ id }) => id === "firstmate"), JSON.stringify(plugins));
    }, 25_000);
    const { data: profile } = await client.agent.get({ agentID: "liaison", location });
    for (const denied of ["edit", "write", "task", "subagent", "shell", "execute"]) {
      const rule = profile.permissions.findLast(({ action }) => action === denied || action === "*");
      assert.equal(rule?.effect, "deny", denied);
    }
    const a = await action(client, liaison.id, "worker_spawn", {
      task: "FIRSTMATE_BACKGROUND_SHELL", branch_slug: "alpha", base_branch: "main", model: "codex/fixture",
    });
    assert.equal(a.status, "running", JSON.stringify(a));
    const liaisonTools = provider.observations.find(({ tools }) => tools.includes("worker_spawn"))?.tools;
    assert.deepEqual(new Set(liaisonTools), new Set([
      "glob", "grep", "question", "read", "worker_merge_and_clean", "worker_spawn", "worker_status", "worker_steer",
    ]));
    const b = await action(client, liaison.id, "worker_spawn", {
      task: "FIRSTMATE_BACKGROUND_SUBAGENT", branch_slug: "beta",
    });
    assert.equal(b.status, "running", JSON.stringify(b));
    const [alpha, beta] = [String(a.sessionID), String(b.sessionID)];
    assert.notEqual(a.worktree, b.worktree);
    const children = await client.session.list({ parentID: liaison.id });
    assert.deepEqual(new Set(children.data.map(({ id }) => id)), new Set([alpha, beta]));
    assert.equal((await client.session.get({ sessionID: alpha })).location.directory, a.worktree);
    assert.equal((await client.session.get({ sessionID: beta })).location.directory, b.worktree);
    t.diagnostic(`children ${alpha} and ${beta} open independently through the published client`);
    await eventually(async () => {
      const jobs = await client.experimental.job.list({ sessionID: alpha, status: "running" });
      const betaJobs = await client.experimental.job.list({ sessionID: beta, status: "running" });
      assert.ok(jobs.some(({ kind }) => kind === "shell") && betaJobs.some(({ kind }) => kind === "subagent"),
        JSON.stringify({
          jobs: jobs.map(({ kind }) => kind), betaJobs: betaJobs.map(({ kind }) => kind),
          beta: (await client.session.context({ sessionID: beta })).slice(-4),
        }).slice(0, 4500));
      const state = await client.session.get({ sessionID: alpha });
      assert.equal(state.outcome, "succeeded", "worker model turn can finish while its shell remains active");
      const idle = (await readFile(probe, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as {
        sessionID: string; background: { kind: string; sessionID: string; shellID?: string; childSessionID?: string }[];
      });
      assert.ok(idle.some(({ sessionID, background }) => sessionID === alpha &&
        background.some((entry) => entry.kind === "shell" && entry.sessionID === alpha && !!entry.shellID)));
      assert.ok(idle.some(({ sessionID, background }) => sessionID === beta &&
        background.some((entry) => entry.kind === "subagent" && entry.sessionID === beta && !!entry.childSessionID)));
    });
    assert.equal(notices(await client.session.context({ sessionID: liaison.id }), alpha), 0);
    assert.equal(notices(await client.session.context({ sessionID: liaison.id }), beta), 0);
    await client.session.prompt({ sessionID: liaison.id, text: "LIAISON_RESPONSIVE" });
    await eventually(async () => {
      assert.ok(texts(await client.session.context({ sessionID: liaison.id })).includes("Liaison responded while both workers existed."));
      assert.ok((await client.experimental.job.list({ sessionID: alpha, status: "running" })).length);
      assert.ok((await client.experimental.job.list({ sessionID: beta, status: "running" })).length);
    });
    const alphaStatus = await action(client, liaison.id, "worker_status", { session_id: alpha });
    assert.equal(alphaStatus.status, "running", JSON.stringify(alphaStatus));
    assert.equal(alphaStatus.sessionID, alpha);
    await client.session.compact({ sessionID: liaison.id });
    await eventually(async () => {
      assert.ok(provider.observations.some(({ text }) => text.includes("Firstmate active worker table") &&
        text.includes(alpha) && text.includes(beta)));
    });
    const steered = await action(client, liaison.id, "worker_steer", { session_id: beta, message: "ONLY_BETA_STEERING_FIXTURE" });
    assert.equal(steered.sessionID, beta, JSON.stringify(steered));
    await eventually(async () => {
      const bContext = JSON.stringify(await client.session.context({ sessionID: beta }));
      assert.ok(bContext.includes("ONLY_BETA_STEERING_FIXTURE"));
      assert.ok(!JSON.stringify(await client.session.context({ sessionID: alpha })).includes("ONLY_BETA_STEERING_FIXTURE"));
    });
    const alphaGit = (...args: string[]) => execFileSync("git", args, { cwd: String(a.worktree), env: lab.env, encoding: "utf8" }).trim();
    await writeFile(join(String(a.worktree), "alpha.txt"), "acceptance fixture\n");
    alphaGit("add", "alpha.txt");
    alphaGit("commit", "-m", "Alpha fixture changes");
    const alphaHead = alphaGit("rev-parse", "HEAD");
    await writeFile(release, "");
    descendant.resolve();
    await eventually(async () => {
      const messages = await client.session.context({ sessionID: liaison.id });
      assert.equal(notices(messages, alpha), 1);
      assert.equal(notices(messages, beta), 1);
      assert.ok(JSON.stringify(messages).includes(alphaHead));
      assert.ok(JSON.stringify(messages).includes("Summary: Scripted worker summary."));
    }, 18_000);
    t.diagnostic("no wake while native shell and subagent were running; exact steering and one wake per settled worker");
    const observationsBefore = provider.observations.length;
    await client.session.compact({ sessionID: beta });
    await eventually(async () => {
      const messages = await client.session.context({ sessionID: beta });
      assert.ok(messages.some(({ type }) => type === "compaction"));
    });
    assert.ok(provider.observations.slice(observationsBefore).length);
    assert.ok(provider.observations.slice(observationsBefore).every(({ text }) => !text.includes("Firstmate active worker table")));
    await client.location.reload();
    const reloaded = await action(client, liaison.id, "worker_status", { session_id: alpha });
    assert.equal(reloaded.status, "complete", JSON.stringify(reloaded));
    assert.equal(reloaded.head, alphaHead);
    assert.equal(notices(await client.session.context({ sessionID: liaison.id }), alpha), 1);
    await server.stop();
    server = await lab.start(environment);
    const recovered = await action(server.client, liaison.id, "worker_status", { session_id: alpha });
    assert.equal(recovered.status, "complete", JSON.stringify(recovered));
    assert.equal(recovered.head, alphaHead);
    assert.deepEqual(recovered.changedFiles, ["alpha.txt"]);
    assert.equal(recovered.commitCount, 1);
    assert.equal(notices(await server.client.session.context({ sessionID: liaison.id }), alpha), 1);
    t.diagnostic("registry survived service restart and replay did not duplicate the wake");

    const invalid = await action(server.client, liaison.id, "worker_merge_and_clean",
      { session_id: alpha, strategy: "ff", confirm: true, force: true });
    assert.ok(invalid.failure, JSON.stringify(invalid));
    const unconfirmed = await action(server.client, liaison.id, "worker_merge_and_clean",
      { session_id: alpha, strategy: "ff", confirm: false });
    assert.match(String(unconfirmed.failure), /landing confirmation/i);
    const landing = action(server.client, liaison.id, "worker_merge_and_clean",
      { session_id: alpha, strategy: "ff", confirm: true });
    const request = await eventually(async () => {
      const permissions = await server!.client.permission.list({ sessionID: liaison.id });
      assert.equal(permissions.length, 1);
      return permissions[0]!;
    });
    await server.client.permission.reply({ sessionID: liaison.id, requestID: request.id, decision: "once" });
    const landed = await landing;
    assert.equal(landed.status, "cleaned", JSON.stringify(landed));
    assert.equal(lab.git("rev-parse", "HEAD"), alphaHead);
    assert.ok((await server.client.session.get({ sessionID: alpha })).time.archived);
    assert.ok(!(await server.client.worktree.list({ projectID: liaison.projectID })).some(({ directory }) => directory === a.worktree));
    t.diagnostic("force and unconfirmed requests refused; one-time approval landed, archived and removed the exact worker");
  } catch (error) {
    const log = await server.logs();
    t.diagnostic(log.split("\n").filter((line) => /plugin|firstmate reconciliation|error/i.test(line)).slice(-30).join("\n").slice(-12_000));
    throw error;
  }
});
