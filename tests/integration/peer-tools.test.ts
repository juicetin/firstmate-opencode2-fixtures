import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import type { OpenCodeClient } from "@opencode/client";
import { modelFixture } from "./model.ts";
import { copyPlugin, eventually, fixture } from "./server.ts";
import { peerBridgeLab, writeEvidence } from "../fixtures/peer-bridge-lab.ts";

const model = { providerID: "fixture", id: "fixture" };

async function action(client: OpenCodeClient, sessionID: string, name: string, args: Record<string, unknown> = {}) {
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
    assert.fail(`${name} not completed: ${JSON.stringify(messages.slice(-5)).slice(-3600)}`);
  }, 15_000);
}

test("liaison-only peer tools expose durable status/ahoy and supervise reconciles", { timeout: 150_000 }, async (t) => {
  const parentID = `ses_${randomUUID().replaceAll("-", "")}`;
  const lab = await peerBridgeLab({ liaisonID: parentID });
  const service = await fixture();
  const provider = await modelFixture();
  let server: Awaited<ReturnType<typeof service.start>> | undefined;
  t.after(async () => {
    await server?.stop();
    await provider.stop();
    await service.dispose();
    await lab.dispose();
  });

  const neutral = join(service.root, "neutral");
  const configDir = join(service.env.XDG_CONFIG_HOME, "opencode");
  const plugin = await copyPlugin(service.root);
  await Promise.all([mkdir(neutral), mkdir(configDir, { recursive: true })]);
  const configFile = join(configDir, "opencode.json");
  await writeFile(configFile, JSON.stringify({
    plugins: [{
      package: plugin,
      options: {
        fleet_directory: neutral,
        fleet_liaison_id: parentID,
        fleet_peer_bridge: lab.adapterPath,
        fleet_peer_bridge_sha256: lab.adapterSha256,
        fleet_peer_key_file: lab.keyPath,
        fleet_peer_timeout_ms: 3_000,
      },
    }],
    model: "fixture/fixture",
    providers: {
      fixture: {
        name: "Local scripted fixture",
        env: ["FIRSTMATE_TEST_MODEL_KEY"],
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: provider.baseURL },
        models: { fixture: { name: "Scripted fixture", capabilities: { tools: true }, limit: { context: 32768, output: 4096 } } },
      },
    },
  }));
  const environment = {
    FIRSTMATE_TEST_MODEL_KEY: "fixture-only",
    OPENCODE_CONFIG: configFile,
    FM_HOME: lab.mainHome,
  };
  server = await service.start(environment, neutral);
  const client = server.client;
  await client.session.create({ id: parentID, location: { directory: neutral }, agent: "liaison", model });
  const call = (name: string, args: Record<string, unknown> = {}) => action(client, parentID, name, args);

  const listed = await call("fleet_peer_list", { probe: false });
  assert.equal(listed.status, "ok", JSON.stringify(listed));
  assert.equal((listed.peers as unknown[]).length, 9);
  const routed = await call("fleet_peer_route", {
    peer: "oc2-native", project: "firstmate-opencode2", text: "tool route", key: "tool-route",
  }) as unknown as { status: string; request_id: string; delivery: { state: string; corr: string } };
  assert.equal(routed.status, "ok", JSON.stringify(routed));
  assert.equal(routed.delivery.state, "admitted");
  const corr = routed.delivery.corr;
  const requestID = routed.request_id;
  const config = await lab.readConfig();
  const home = config.peers["oc2-native"].home as string;
  await mkdir(join(home, "data", "oc2-native"), { recursive: true });
  await writeFile(join(home, "data", "oc2-native", "report.md"), "# Tool report\n");
  await writeFile(join(lab.mainHome, "state", "oc2-native.status"),
    `tool reply corr=${corr} report=data/oc2-native/report.md\n`);
  const status = await call("fleet_peer_status", { request_id: requestID, include_document: true }) as unknown as {
    reply: { state: string }; document_result: { status: string; content: string };
  };
  assert.equal(status.reply.state, "resolved", JSON.stringify(status));
  assert.equal(status.document_result.status, "ok", JSON.stringify(status.document_result));
  assert.equal(status.document_result.content, "# Tool report\n");

  const statusView = await call("fleet_status");
  assert.ok(Array.isArray(statusView.peerRequests));
  assert.ok((statusView.peerRequests as { id: string }[]).some(({ id }) => id === requestID));
  const injected = await call("fleet_peer_route", {
    peer: "oc2-native", project: "firstmate-opencode2", text: "bad", key: "bad",
    url: "http://127.0.0.1:1", session: "ses_evil",
  });
  assert.ok(injected.failure, "caller-supplied URL/session must be rejected");

  const second = await call("fleet_peer_route", {
    peer: "oc2-native", project: "firstmate-opencode2", text: "supervise me", key: "supervise-me",
  }) as unknown as { status: string; delivery: { corr: string } };
  assert.equal(second.status, "ok");
  await writeFile(join(home, "data", "oc2-native", "supervised.md"), "# Supervised report\n");
  await writeFile(join(lab.mainHome, "state", "oc2-native.status"),
    `supervised corr=${second.delivery.corr} report=data/oc2-native/supervised.md\n`);

  const stranger = await client.session.create({ location: { directory: neutral }, agent: "liaison", model });
  const strangerResult = await action(client, stranger.id, "fleet_peer_list");
  assert.match(String(strangerResult.failure), /not the configured fleet liaison/);

  const supervisor = await eventually(async () => {
    const sessions = await client.session.list({ directory: neutral });
    const found = sessions.data.find(({ title }) => title === "Firstmate supervision");
    assert.ok(found);
    return found;
  });
  const automation = await eventually(async () => {
    const [found, ...extra] = await client.experimental.automation.list({ sessionID: supervisor.id });
    assert.ok(found);
    assert.equal(extra.length, 0);
    return found;
  });
  assert.deepEqual(automation.trigger, { type: "every", every: "5 minutes" });
  await client.experimental.automation.run({ automationID: automation.id });
  await eventually(async () => {
    const current = await client.experimental.automation.get({ automationID: automation.id });
    assert.equal(current.lastOutcome, "fired", current.lastOutput);
  });
  const ahoy = await call("fleet_ahoy");
  const documents = ahoy.peerDocuments as { corr: string; pointer: string }[];
  assert.ok(documents.some(({ corr: found }) => found === second.delivery.corr));
  assert.ok(documents.some(({ pointer }) => pointer === "data/oc2-native/supervised.md"));
  const ahoyPeer = ahoy.peer as { documents: { corr: string; pointer: string }[] };
  assert.deepEqual(ahoyPeer.documents, documents);

  // The peer tools are registered globally but the build and supervision
  // agents must not receive them in their effective tool sets.
  const build = await client.session.create({ location: { directory: neutral }, agent: "build", model });
  await client.session.prompt({ sessionID: build.id, text: "FIRSTMATE_FIXTURE_ACTION []", delivery: "queue" });
  await client.session.prompt({ sessionID: supervisor.id, text: "FIRSTMATE_FIXTURE_ACTION []", delivery: "queue" });
  await eventually(async () => {
    const observed = provider.observations.filter(({ text }) => text.includes("FIRSTMATE_FIXTURE_ACTION []"));
    assert.ok(observed.length >= 2);
    for (const { tools } of observed) {
      assert.ok(!tools.includes("fleet_peer_list"));
      assert.ok(!tools.includes("fleet_peer_route"));
      assert.ok(!tools.includes("fleet_peer_status"));
      assert.ok(!tools.includes("fleet_peer_reconcile"));
    }
    const liaisonTools = provider.observations.find(({ tools }) => tools.includes("fleet_peer_list"))?.tools ?? [];
    assert.ok(liaisonTools.includes("fleet_peer_route"));
    assert.ok(liaisonTools.includes("fleet_peer_status"));
    assert.ok(liaisonTools.includes("fleet_peer_reconcile"));
  });

  await writeEvidence("P15-tools/list.json", listed);
  await writeEvidence("P15-tools/route.json", routed);
  await writeEvidence("P15-tools/status.json", status);
  await writeEvidence("P15-tools/ahoy.json", ahoy);
  await writeEvidence("P15-tools/supervisor.json", { supervisor: supervisor.id, automation });
  await writeEvidence("P15-tools/effective-tools.json", provider.observations.map(({ text, tools }) => ({
    marker: text.includes("FIRSTMATE_FIXTURE_ACTION []"),
    tools: tools.filter((name) => name.startsWith("fleet_peer_")),
  })));
  assert.ok(await readFile(join(home, "data", "oc2-native", "supervised.md"), "utf8"));
});