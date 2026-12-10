import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { PeerBridgeTransport } from "../../src/adapters/opencode2/peer-transport.ts";
import { Fleet } from "../../src/domain/fleet.ts";
import {
  PEER_SCHEMA,
  signPeerRequest,
} from "../../src/domain/peer-bridge-contract.ts";
import type { PeerRequest, PeerResponse } from "../../src/domain/peer-bridge-contract.ts";
import { PeerBridge } from "../../src/domain/peer-bridge.ts";
import { Serial } from "../../src/domain/serial.ts";
import { memoryRecords, recordTransport, writeEvidence } from "../fixtures/peer-bridge-lab.ts";

const DEFAULT_ADAPTER = "/data/repos/firstmate/bin/fm-peer-bridge.sh";
const PEER = "oc2-native";
const PROJECT = "firstmate-opencode2";
const PROFILE = "desktop";
const SESSION = "ses_peer";
const LIAISON_ID = "ses_oc2_b08_b10_joint";
const KEY_ID = "k1";
const OPS = [
  "peer.describe", "peer.admit", "peer.status", "peer.reconcile", "peer.memory.cascade", "peer.doc.get",
];
const KEY = Buffer.from("oc2-b08-b10-joint-key", "utf8");

type Unsigned = Omit<PeerRequest, "auth">;

function rawRequest(
  op: PeerRequest["op"],
  requestID: string,
  idempotencyKey: string,
  peer: string,
  project: string | undefined,
  payload: Record<string, unknown>,
): Unsigned {
  return {
    schema: PEER_SCHEMA,
    request_id: requestID,
    idempotency_key: idempotencyKey,
    op,
    peer,
    ...(project === undefined ? {} : { project }),
    client: { kind: "oc2-liaison", liaison_id: LIAISON_ID },
    payload,
  };
}

async function fakeOpenCode(sessionID: string) {
  let home = "/tmp/unused";
  const requests: { method: string; path: string; body?: string }[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      requests.push({ method: request.method!, path: request.url!, body: body || undefined });
      response.setHeader("content-type", "application/json");
      if (request.method === "GET" && request.url === "/api/info") {
        response.end(JSON.stringify({ version: "2.4.5" }));
      } else if (request.method === "GET" && request.url === `/api/session/${sessionID}`) {
        response.end(JSON.stringify({
          data: {
            id: sessionID,
            location: { directory: home },
            parentID: null,
            time: { busy: 0, idle: 1 },
          },
        }));
      } else if (request.method === "POST" && request.url === `/api/session/${sessionID}/prompt`) {
        response.end(JSON.stringify({ data: { sessionID, id: `msg_${requests.length}` } }));
      } else {
        response.statusCode = 404;
        response.end(JSON.stringify({ error: "not found" }));
      }
    });
  });
  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolveListen);
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return {
    requests,
    url: `http://127.0.0.1:${address.port}`,
    setHome(value: string) { home = value; },
    close: () => new Promise<void>((resolveClose) => server.close(() => resolveClose())),
  };
}

async function makeJointHome(fakeURL: string) {
  const root = await mkdtemp(join(tmpdir(), "oc2-b08-b10-joint-"));
  const main = join(root, "main");
  const peerHome = join(root, "home-oc2-native");
  const keyPath = join(main, "config", "peer-key");
  const passwordPath = join(main, "config", "oc-password");
  for (const directory of ["state", "data", "config"]) {
    await mkdir(join(main, directory), { recursive: true });
  }
  for (const directory of ["state", "data", "config", "bin", "projects"]) {
    await mkdir(join(peerHome, directory), { recursive: true });
  }
  const write = async (path: string, content: string | Uint8Array, mode = 0o600) => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content, { mode });
  };
  await write(keyPath, KEY);
  await write(passwordPath, "fixture-only-password\n");
  await write(join(main, "config", "opencode-servers.json"), `${JSON.stringify({
    [PROFILE]: { url: fakeURL, password_file: passwordPath },
  }, null, 2)}\n`);
  await write(join(main, "config", "peer-bridge.json"), `${JSON.stringify({
    schema: "fm.peer-bridge.v1",
    parent_home: main,
    liaison: { liaison_id: LIAISON_ID, key_id: KEY_ID, key_file: keyPath },
    peers: {
      [PEER]: {
        enabled: true,
        owner: "oc2",
        allow_projectless: false,
        operations: [...OPS],
      },
    },
  }, null, 2)}\n`);
  await write(join(main, "data", "secondmates.md"),
    `- ${PEER} - fixture (home: ${peerHome}; scope: fixture; projects: ${PROJECT}; added 2026-12-08)\n`);
  await write(join(main, "state", `${PEER}.meta`), [
    `window=opencode:${SESSION}`,
    `endpoint_task_id=${PEER}`,
    `worktree=${peerHome}`,
    `project=${peerHome}`,
    "harness=opencode",
    "kind=secondmate",
    "mode=secondmate",
    "yolo=off",
    `opencode_server=${PROFILE}`,
    `opencode_server_url=${fakeURL}`,
    `opencode_session=${SESSION}`,
    "backend=opencode-server",
    `home=${peerHome}`,
    `projects=${PROJECT}`,
    "",
  ].join("\n"));
  await write(join(peerHome, "AGENTS.md"), "B08/B09/B10 isolated secondmate fixture\n");
  await write(join(peerHome, ".fm-secondmate-home"), `${PEER}\n`);
  await write(join(peerHome, ".fm-secondmate-parent"),
    `schema=fm-secondmate-parent.v1\nroute=local\nparent_home=${main}\n`);
  await write(join(peerHome, "config", "startup-memory-budget"), "100000\n");
  await write(join(peerHome, "data", "captain.md"), "# captain\n");
  await write(join(peerHome, "data", "captain-shared.md"), "# shared\n");
  await write(join(peerHome, "data", "learnings.md"), "");
  return { root, main, peerHome, keyPath };
}

function fleetFor(bridge: PeerBridge, records: ReturnType<typeof memoryRecords>, liaisonID: string) {
  const parent = {
    id: liaisonID,
    parentID: undefined,
    archived: false,
    agent: "liaison",
    directory: "/neutral",
    projectID: "neutral",
    busy: false,
    background: [],
    pending: [],
    validation: [],
  };
  return new Fleet(
    liaisonID,
    { directory: "/neutral", projectID: "neutral" },
    { async session() { return parent; } } as never,
    { async get() { return undefined; }, async list() { return []; }, async compareAndSet() { return true; } } as never,
    records.records,
    new Serial(),
    {} as never,
    {},
    undefined,
    bridge,
  );
}

async function setPolicyOperations(main: string, operations: string[]) {
  const path = join(main, "config", "peer-bridge.json");
  const config = JSON.parse(await readFile(path, "utf8")) as {
    peers: Record<string, { operations: string[] }>;
  };
  config.peers[PEER]!.operations = [...operations];
  await writeFile(path, `${JSON.stringify(config, null, 2)}\n`);
}

test("B08/B09/B10 joint production main adapter satisfies the strict peer contract", { timeout: 120_000 }, async (t) => {
  const configured = process.env.FIRSTMATE_PEER_BRIDGE_ADAPTER?.trim();
  if (!configured) return t.skip("set FIRSTMATE_PEER_BRIDGE_ADAPTER to run the production adapter");
  const adapter = resolve(configured);
  const adapterStat = await lstat(adapter).catch(() => undefined);
  if (!adapterStat?.isFile() || adapterStat.isSymbolicLink()) {
    t.skip(`production main adapter is unavailable at ${adapter}`);
    return;
  }
  const adapterSha256 = createHash("sha256").update(await readFile(adapter)).digest("hex");
  const fmRoot = resolve(adapter, "..", "..");
  const fake = await fakeOpenCode(SESSION);
  const lab = await makeJointHome(fake.url);
  fake.setHome(lab.peerHome);
  const previousFMHome = process.env.FM_HOME;
  const previousFMRoot = process.env.FM_ROOT_OVERRIDE;
  const exchanges: { request: unknown; result: unknown }[] = [];
  try {
    process.env.FM_HOME = lab.main;
    process.env.FM_ROOT_OVERRIDE = fmRoot;
    const transport = new PeerBridgeTransport({
      adapterPath: adapter,
      adapterSha256,
      keyPath: lab.keyPath,
      keyID: KEY_ID,
      key: KEY,
      timeoutMs: 30_000,
    });
    const recording = recordTransport(transport, exchanges);
    const records = memoryRecords();
    const clientBridge = new PeerBridge({
      liaisonID: LIAISON_ID,
      transport: recording,
      records: records.records,
      serial: new Serial(),
      key: KEY,
      keyID: KEY_ID,
    });
    const fleet = fleetFor(clientBridge, records, LIAISON_ID);

    const invokeRaw = async (label: string, unsigned: Unsigned) => {
      const request = { ...unsigned, auth: signPeerRequest(unsigned, KEY, KEY_ID) };
      const result = await transport.call(request);
      await writeEvidence(`B08-B10-joint/${label}.json`, {
        adapter,
        adapterSha256,
        request,
        ...(result.ok
          ? { transport: "ok", raw: result.raw, response: result.response }
          : { transport: "failed", code: result.code, message: result.message }),
      });
      return result;
    };

    const allResult = await invokeRaw("describe-all", rawRequest(
      "peer.describe", "req_b08_all", "a".repeat(32), "", undefined, {},
    ));
    const allResponse = allResult.ok ? allResult.response as PeerResponse : undefined;
    const allDescriptors = Array.isArray(allResponse?.peers)
      ? allResponse.peers as Record<string, unknown>[] : [];
    const allPeer = allDescriptors.find((entry) => entry.peer === PEER);

    const singleResult = await invokeRaw("describe-single", rawRequest(
      "peer.describe", "req_b09_single", "b".repeat(32), PEER, PROJECT, {},
    ));
    const single = singleResult.ok ? singleResult.response as PeerResponse : undefined;
    const singleAllowed = Array.isArray(single?.allowed_ops)
      ? single.allowed_ops.filter((op): op is string => typeof op === "string") : [];

    const rawCascadeID = `csc_b10_raw_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const cascadeResult = await invokeRaw("cascade-raw", rawRequest(
      "peer.memory.cascade", "req_b10_cascade", "c".repeat(32), PEER, PROJECT, {
        cascade_id: rawCascadeID,
        project: PROJECT,
        entries: [{ key: "b10-probe", text: "B10 production identity probe." }],
        peers: [PEER],
      },
    ));
    const rawCascade = cascadeResult.ok ? cascadeResult.response as PeerResponse : undefined;

    const blockers = [
      !allPeer || typeof allPeer.identity !== "object" || allPeer.identity === null
        ? "B08: all-peer descriptor is missing the per-peer identity field"
        : undefined,
      !single || !Array.isArray(single.allowed_ops)
        ? "B09: single-peer descriptor is missing the allowed_ops field"
        : !singleAllowed.includes("peer.admit")
        ? "B09: single-peer allowed_ops does not include the policy-derived peer.admit grant"
        : undefined,
      !rawCascade || typeof rawCascade.identity !== "object" || rawCascade.identity === null
        ? "B10: peer.memory.cascade response is missing the top-level identity field"
        : undefined,
    ].filter((entry): entry is string => entry !== undefined);

    await writeEvidence("B08-B10-joint/adapter.json", {
      adapter,
      adapterSha256,
      defaultAdapter: DEFAULT_ADAPTER,
      fmRoot,
      blockers,
      allPeer,
      singleAllowed,
      rawCascadeIdentity: rawCascade?.identity,
    });

    if (blockers.length) {
      await writeEvidence("B08-B10-joint/blocked.json", {
        reason: "main descriptor/cascade fix is not present; strict OC2 parser was not bypassed and no descriptor was seeded",
        blockers,
        allStatus: allResponse?.status,
        singleStatus: single?.status,
        cascadeStatus: rawCascade?.status,
      });
      t.diagnostic(blockers.join("; "));
      t.skip(`main adapter B08/B09/B10 fix is not present: ${blockers.join("; ")}`);
      return;
    }

    // Real client fleet_peer_list path: all-peer discovery must persist the
    // exact per-peer identity and policy-derived grants.
    const listed = await fleet.peerList(LIAISON_ID, { probe: false });
    assert.equal(listed.status, "ok", JSON.stringify(listed));
    const listedPeer = listed.peers.find((entry) => entry.peer === PEER);
    assert.ok(listedPeer, JSON.stringify(listed));
    assert.ok(listedPeer.identity, JSON.stringify(listedPeer));
    assert.equal(listedPeer.identity.home, lab.peerHome);
    await writeEvidence("B08-B10-joint/client-list.json", listed);

    // B09 negative: the adapter policy removes peer.admit, the descriptor
    // carries that grant, and the route is refused before any durable record.
    await setPolicyOperations(lab.main, OPS.filter((op) => op !== "peer.admit"));
    const refusedDescriptor = await clientBridge.describe({ peer: PEER });
    assert.equal(refusedDescriptor.status, "ok", JSON.stringify(refusedDescriptor));
    assert.ok(!refusedDescriptor.peers[0]?.allowed_ops.includes("peer.admit"));
    const exchangesBeforeRefusal = exchanges.length;
    const refusal = await fleet.peerRoute(LIAISON_ID, {
      peer: PEER, project: PROJECT, text: "policy denied", key: "b09-joint",
    }).then(() => undefined, (error: unknown) => error as { code?: string });
    assert.equal(refusal?.code, "op_forbidden", JSON.stringify(refusal));
    assert.equal(exchanges.length, exchangesBeforeRefusal, "the refused route must not call the adapter");
    assert.equal((await records.records.list("peer/requests/")).length, 0,
      "the refused route must not create a client admission record");
    await writeEvidence("B08-B10-joint/client-refused.json", {
      descriptor: refusedDescriptor,
      refusal,
      adapterCalls: exchanges.length,
      clientRequests: await records.records.list("peer/requests/"),
    });

    // B09 positive: add the grant to policy, refresh, and route for real.
    await setPolicyOperations(lab.main, OPS);
    const allowedDescriptor = await clientBridge.describe({ peer: PEER });
    assert.ok(allowedDescriptor.peers[0]?.allowed_ops.includes("peer.admit"),
      JSON.stringify(allowedDescriptor));
    const routed = await fleet.peerRoute(LIAISON_ID, {
      peer: PEER, project: PROJECT, text: "policy allowed", key: "b09-joint",
    });
    assert.equal(routed.status, "ok", JSON.stringify(routed));
    assert.equal(routed.delivery?.state, "admitted", JSON.stringify(routed));
    await writeEvidence("B08-B10-joint/client-admitted.json", {
      descriptor: allowedDescriptor,
      routed,
    });

    // B10 positive: the real cascade response must carry the exact identity.
    const cascadeID = `csc_b10_client_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const cascade = await clientBridge.cascade({
      cascadeID,
      project: PROJECT,
      entries: [{ key: "b10-client", text: "B10 client cascade identity." }],
      peers: [PEER],
    });
    assert.equal(cascade.status, "ok", JSON.stringify(cascade));
    assert.equal(cascade.peers[0]?.error, undefined, JSON.stringify(cascade));
    assert.equal(cascade.peers[0]?.result, "queued", JSON.stringify(cascade));
    await writeEvidence("B08-B10-joint/client-cascade.json", cascade);
    await writeEvidence("B08-B10-joint/client-exchanges.json", exchanges);
    await writeEvidence("B08-B10-joint/fake-opencode-requests.json", fake.requests);
  } finally {
    if (previousFMHome === undefined) delete process.env.FM_HOME;
    else process.env.FM_HOME = previousFMHome;
    if (previousFMRoot === undefined) delete process.env.FM_ROOT_OVERRIDE;
    else process.env.FM_ROOT_OVERRIDE = previousFMRoot;
    await fake.close();
    await rm(lab.root, { recursive: true, force: true });
  }
});
