import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { modelFixture } from "./model.ts";
import { eventually, fixture } from "./server.ts";

const plugin = fileURLToPath(new URL("../..", import.meta.url));

test("a service restart during a background shell resumes the worker and wakes the liaison without steering", { timeout: 60_000 }, async (t) => {
  const lab = await fixture();
  const provider = await modelFixture();
  let server: Awaited<ReturnType<typeof lab.start>> | undefined;
  t.after(async () => { await server?.stop(); await provider.stop(); await lab.dispose(); });
  const config = join(lab.env.XDG_CONFIG_HOME, "opencode");
  await mkdir(config, { recursive: true });
  const configFile = join(config, "opencode.json");
  await writeFile(configFile, JSON.stringify({
    plugins: [plugin],
    model: "fixture/fixture",
    providers: {
      fixture: {
        name: "Local scripted fixture", env: ["FIRSTMATE_TEST_MODEL_KEY"],
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: provider.baseURL },
        models: { fixture: { name: "Scripted fixture", capabilities: { tools: true }, limit: { context: 32768, output: 4096 } } },
      },
    },
  }));
  const environment = { FIRSTMATE_TEST_MODEL_KEY: "fixture-only", OPENCODE_CONFIG: configFile };
  server = await lab.start(environment);
  const location = { directory: lab.repo };
  const liaison = await server.client.session.create({ location, agent: "liaison", model: { providerID: "fixture", id: "fixture" } });
  const loaded = () => eventually(async () => {
    const plugins = await server!.client.plugin.list({ location });
    assert.ok(plugins.data.some(({ id }) => id === "firstmate"));
  });
  await loaded();
  await server.client.session.prompt({
    sessionID: liaison.id,
    text: `FIRSTMATE_FIXTURE_ACTION ${JSON.stringify([{ name: "worker_spawn", args: { task: "FIRSTMATE_BACKGROUND_SHELL", branch_slug: "restart" } }])}`,
  });
  const worker = await eventually(async () => {
    const [child] = (await server!.client.session.list({ parentID: liaison.id })).data;
    assert.ok(child);
    assert.ok((await server!.client.experimental.job.list({ sessionID: child.id, status: "running" })).length);
    assert.equal((await server!.client.session.get({ sessionID: child.id })).outcome, "succeeded");
    return child.id;
  });
  await server.stop();
  server = await lab.start(environment);
  await loaded();
  await eventually(async () => {
    const messages = JSON.stringify(await server!.client.session.context({ sessionID: liaison.id }));
    assert.equal(messages.split(`Firstmate worker completion: ${worker}`).length - 1, 1);
  }, 20_000);
  assert.deepEqual(await server.client.session.inbox.list({ sessionID: worker }), []);
});
