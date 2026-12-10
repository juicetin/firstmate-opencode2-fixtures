import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { OpenCodeClient } from "@opencode/client";
import type { TestContext } from "node:test";
import { modelFixture } from "./model.ts";
import { copyPlugin, eventually, fixture } from "./server.ts";

export const model = { providerID: "codex", id: "fixture" };

export async function action(client: OpenCodeClient, sessionID: string, name: string, args: Record<string, unknown> = {},
  timeout = 25_000) {
  const prompt = await client.session.prompt({
    sessionID, text: `FIRSTMATE_FIXTURE_ACTION ${JSON.stringify([{ name, args }])}`, delivery: "queue",
  });
  return eventually(async () => {
    const messages = await client.session.context({ sessionID });
    const start = messages.findIndex(({ id }) => id === prompt.id);
    assert.ok(start >= 0);
    for (const message of messages.slice(start + 1)) {
      if (message.type === "user") break;
      if (message.type !== "assistant") continue;
      for (const part of message.content) {
        if (part.type !== "tool" || part.name !== name) continue;
        if (part.state.status === "error") return { failure: JSON.stringify(part.state.error) };
        if (part.state.status === "completed" && part.state.content[0]?.type === "text") {
          return JSON.parse(part.state.content[0].text) as Record<string, unknown>;
        }
      }
    }
    throw new Error(`${name} not completed: ${JSON.stringify(messages.slice(-5)).slice(-3600)}`);
  }, timeout);
}

export async function makeRepo(
  lab: Awaited<ReturnType<typeof fixture>>, path: string,
  options: { branches?: string[]; remotes?: Record<string, string>; files?: Record<string, string> } = {},
) {
  await mkdir(path, { recursive: true });
  lab.gitAt(path, "init", "-b", "main");
  for (const [name, content] of Object.entries(options.files ?? {})) await writeFile(join(path, name), content);
  await writeFile(join(path, "README.md"), "fixture\n");
  lab.gitAt(path, "add", ".");
  lab.gitAt(path, "commit", "-m", "Fixture base");
  for (const branch of options.branches ?? []) {
    if (branch !== "main") lab.gitAt(path, "branch", branch);
  }
  for (const [name, url] of Object.entries(options.remotes ?? {})) lab.gitAt(path, "remote", "add", name, url);
  return path;
}

export async function fleetHarness(t: TestContext, options: {
  lab?: Awaited<ReturnType<typeof fixture>>;
  parentID?: string;
  pluginOptions?: Record<string, unknown>;
  environment?: Record<string, string>;
  toolTimeout?: number;
} = {}) {
  const lab = options.lab ?? await fixture();
  const provider = await modelFixture();
  let server: Awaited<ReturnType<typeof lab.start>> | undefined;
  t.after(async () => { await server?.stop(); await provider.stop(); await lab.dispose(); });
  const parentID = options.parentID ?? `ses_${randomUUID().replaceAll("-", "")}`;
  const neutral = join(lab.root, "neutral");
  const configDir = join(lab.env.XDG_CONFIG_HOME, "opencode");
  const plugin = await copyPlugin(lab.root);
  await Promise.all([mkdir(neutral), mkdir(configDir, { recursive: true })]);
  const configFile = join(configDir, "opencode.json");
  await writeFile(configFile, JSON.stringify({
    plugins: [{
      package: plugin,
      options: { ...options.pluginOptions, fleet_directory: neutral, fleet_liaison_id: parentID },
    }],
    model: "codex/fixture",
    providers: {
      codex: {
        name: "Local scripted fixture", env: ["FIRSTMATE_TEST_MODEL_KEY"],
        package: "@opencode/ai/providers/openai-compatible", settings: { baseURL: provider.baseURL },
        models: { fixture: { name: "Scripted fixture", capabilities: { tools: true }, limit: { context: 32768, output: 4096 } } },
      },
    },
  }));
  const environment = { ...options.environment, FIRSTMATE_TEST_MODEL_KEY: "fixture-only", OPENCODE_CONFIG: configFile };
  server = await lab.start(environment, neutral);
  let client = server.client;
  await client.session.create({ id: parentID, location: { directory: neutral }, agent: "liaison", model });
  const call = (name: string, args?: Record<string, unknown>) => action(client, parentID, name, args, options.toolTimeout);
  const approve = async (proposal: Record<string, unknown>, expected = "applied") => {
    if (proposal.state !== "pending") throw new Error(`Expected a pending decision: ${JSON.stringify(proposal)}`);
    const formID = String(proposal.id);
    const form = await client.session.form.get({ sessionID: parentID, formID });
    if (form.sessionID !== parentID) throw new Error("The decision form belongs to another session.");
    await client.session.form.reply({ sessionID: parentID, formID, answer: { approve: true } });
    const decision = await call("fleet_decision", { id: formID });
    if (decision.state !== expected) throw new Error(`Decision ${String(decision.state)}: ${JSON.stringify(decision)}`);
    return decision;
  };
  return {
    lab, provider, parentID, neutral, plugin, environment, configFile,
    client: () => client,
    owner: () => server!.owner,
    call,
    approve,
    async stop() { await server?.stop(); },
    async restart() {
      await server?.stop();
      server = await lab.start(environment, neutral);
      client = server.client;
      return client;
    },
  };
}
