import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { PeerBridgeTransport } from "../../src/adapters/opencode2/peer-transport.ts";
import {
  canonicalJSON,
  PEER_SCHEMA,
  signPeerRequest,
} from "../../src/domain/peer-bridge-contract.ts";
import type { PeerRequest, PeerResponse } from "../../src/domain/peer-bridge-contract.ts";
import { writeEvidence } from "../fixtures/peer-bridge-lab.ts";

const timeout = { timeout: 30_000 };
const PRODUCTION_ADAPTER = "/data/repos/firstmate/bin/fm-peer-bridge.sh";
const PEER = "oc2-native";
const PROJECT = "firstmate-opencode2";
const PROFILE = "desktop";
const SESSION = "ses_peer";
const ENDPOINT_URL = "http://127.0.0.1:1";
const LIAISON_ID = "ses_oc2_b01_joint";
const KEY_ID = "k1";

type UnsignedRequest = Omit<PeerRequest, "auth">;

async function writeFixtureFile(path: string, content: string | Uint8Array, mode = 0o600) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content, { mode });
  await chmod(path, mode);
}

async function makeJointHome() {
  const root = await mkdtemp(join(tmpdir(), "oc2-b01-joint-"));
  const mainHome = join(root, "main");
  const peerHome = join(root, "home-oc2-native");
  const key = Buffer.from("oc2-b01-joint-key", "utf8");
  const keyPath = join(mainHome, "config", "peer-key");
  const passwordPath = join(mainHome, "config", "oc-password");

  for (const directory of [
    join(mainHome, "config"), join(mainHome, "state"), join(mainHome, "data"),
    join(peerHome, "bin"), join(peerHome, "data"), join(peerHome, "state"),
    join(peerHome, "config"), join(peerHome, "projects"),
  ]) {
    await mkdir(directory, { recursive: true });
  }

  await writeFixtureFile(keyPath, key);
  await writeFixtureFile(passwordPath, "fixture-only-password\n");
  await writeFixtureFile(join(mainHome, "config", "opencode-servers.json"), `${JSON.stringify({
    [PROFILE]: { url: ENDPOINT_URL, password_file: passwordPath },
  }, null, 2)}\n`);
  await writeFixtureFile(join(mainHome, "config", "peer-bridge.json"), `${JSON.stringify({
    schema: "fm.peer-bridge.v1",
    parent_home: mainHome,
    liaison: { liaison_id: LIAISON_ID, key_id: KEY_ID, key_file: keyPath },
    peers: {
      [PEER]: {
        enabled: true,
        owner: "oc2",
        allow_projectless: true,
        operations: ["peer.describe", "peer.admit", "peer.status", "peer.reconcile", "peer.memory.cascade", "peer.doc.get"],
      },
    },
  }, null, 2)}\n`);
  await writeFixtureFile(join(mainHome, "data", "secondmates.md"),
    `- ${PEER} - B01 fixture (home: ${peerHome}; scope: isolated signature regression; projects: ${PROJECT}; added 2026-12-09)\n`);
  await writeFixtureFile(join(mainHome, "state", `${PEER}.meta`), [
    "kind=secondmate",
    `home=${peerHome}`,
    `worktree=${peerHome}`,
    "backend=opencode-server",
    `opencode_server=${PROFILE}`,
    `opencode_server_url=${ENDPOINT_URL}`,
    `opencode_session=${SESSION}`,
    "",
  ].join("\n"));

  await writeFixtureFile(join(peerHome, "AGENTS.md"), "B01 isolated secondmate fixture\n");
  await writeFixtureFile(join(peerHome, ".fm-secondmate-home"), `${PEER}\n`);
  await writeFixtureFile(join(peerHome, ".fm-secondmate-parent"),
    `schema=fm-secondmate-parent.v1\nroute=local\nparent_home=${mainHome}\n`);

  return { root, mainHome, peerHome, key, keyPath };
}

function request(requestID: string, idempotencyKey: string, options: { peer?: string; project?: string } = {}): UnsignedRequest {
  return {
    schema: PEER_SCHEMA,
    request_id: requestID,
    idempotency_key: idempotencyKey,
    op: "peer.describe",
    peer: options.peer ?? "",
    ...(options.project === undefined ? {} : { project: options.project }),
    client: { kind: "oc2-liaison", liaison_id: LIAISON_ID },
    payload: {},
  };
}

// The old main adapter (B02) hashes jq's trailing newline. This test-only
// signature is used only to detect whether that separate blocker has landed;
// OC2's production signer always hashes canonical JSON without a newline.
function mainB02ProbeAuth(unsigned: UnsignedRequest, key: Buffer) {
  const payloadSha256 = createHash("sha256").update(`${canonicalJSON(unsigned.payload)}\n`, "utf8").digest("hex");
  const material = canonicalJSON({
    schema: unsigned.schema,
    request_id: unsigned.request_id,
    idempotency_key: unsigned.idempotency_key,
    op: unsigned.op,
    peer: unsigned.peer,
    project: unsigned.project ?? "",
    liaison_id: unsigned.client.liaison_id,
    payload_sha256: payloadSha256,
  });
  return {
    key_id: KEY_ID,
    signature: createHmac("sha256", key).update(material, "utf8").digest("base64"),
  };
}

function evidenceValue(result: Awaited<ReturnType<PeerBridgeTransport["call"]>>) {
  return result.ok
    ? { transport: "ok", raw: result.raw, response: result.response }
    : { transport: "failed", code: result.code, message: result.message };
}

test("B01 joint production-adapter signatures use the empty-string project representation", timeout, async (t) => {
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
  const lab = await makeJointHome();
  const previousFMHome = process.env.FM_HOME;
  const previousFMRoot = process.env.FM_ROOT_OVERRIDE;
  process.env.FM_HOME = lab.mainHome;
  process.env.FM_ROOT_OVERRIDE = fmRoot;

  try {
    const transport = new PeerBridgeTransport({
      adapterPath: adapter,
      adapterSha256,
      keyPath: lab.keyPath,
      keyID: KEY_ID,
      key: lab.key,
      timeoutMs: 10_000,
    });
    const invoke = async (unsigned: UnsignedRequest) => {
      const signed: PeerRequest = { ...unsigned, auth: signPeerRequest(unsigned, lab.key, KEY_ID) };
      return { request: signed, result: await transport.call(signed) };
    };

    // Determine B02 first. A newline-bearing payload signature is accepted only
    // while the separate main-side payload-newline bug is still present.
    const b02ProbeUnsigned = request("req_b02_probe", "e".repeat(32), { peer: PEER, project: PROJECT });
    const b02Probe = { ...b02ProbeUnsigned, auth: mainB02ProbeAuth(b02ProbeUnsigned, lab.key) };
    const b02Result = await transport.call(b02Probe);
    assert.equal(b02Result.ok, true, `B02 probe transport failed: ${JSON.stringify(b02Result)}`);
    const b02Response = (b02Result as { ok: true; response: PeerResponse }).response;

    const projectless = await invoke(request("req_b01_projectless", "1".repeat(32)));
    const projectScoped = await invoke(request("req_b01_project_scoped", "2".repeat(32),
      { peer: PEER, project: PROJECT }));
    assert.equal(projectScoped.result.ok, true, JSON.stringify(projectScoped.result));
    const scopedProbeResponse = (projectScoped.result as { ok: true; response: PeerResponse }).response;

    // The project-scoped request uses the ordinary OC2 canonical payload hash,
    // so it is independent of B01 and distinguishes B02 exactly: the old
    // adapter accepts only the newline-bearing signature, the fixed adapter
    // accepts only the canonical one.
    const newlineAccepted = b02Response.status === "ok";
    const canonicalAccepted = scopedProbeResponse.status === "ok";
    if (newlineAccepted === canonicalAccepted) {
      throw new Error(`B02 probe was inconclusive: newline=${JSON.stringify(b02Response)} ` +
        `canonical=${JSON.stringify(scopedProbeResponse)}`);
    }
    const b02Fixed = canonicalAccepted;

    await writeEvidence("B01-joint/adapter.json", {
      adapter,
      adapterSha256,
      productionAdapter: PRODUCTION_ADAPTER,
      fmRoot,
      b02Fixed,
      b02Status: b02Fixed ? "fixed" : "blocked-main-newline-hash",
    });
    await writeEvidence("B01-joint/b02-probe.json", {
      request: b02Probe,
      ...evidenceValue(b02Result),
    });
    await writeEvidence("B01-joint/project-less.json", {
      request: projectless.request,
      ...evidenceValue(projectless.result),
    });
    await writeEvidence("B01-joint/project-scoped.json", {
      request: projectScoped.request,
      ...evidenceValue(projectScoped.result),
    });

    if (!b02Fixed) {
      t.diagnostic(`BLOCKED by main-firstmate B02: ${adapter} (sha256 ${adapterSha256}) ` +
        "accepted a payload signature that includes jq's trailing newline. " +
        "B01's OC2 unit/signature assertions remain strict; the joint success assertions wait for B02.");
      t.skip("main adapter B02 payload-newline hashing is not fixed");
      return;
    }

    assert.equal(projectless.result.ok, true, JSON.stringify(projectless.result));
    const projectlessResponse = (projectless.result as { ok: true; response: Record<string, any> }).response;
    assert.equal(projectlessResponse.status, "ok", JSON.stringify(projectlessResponse));
    const descriptor = (projectlessResponse.peers as Record<string, any>[])
      .find((entry) => entry.peer === PEER);
    assert.ok(descriptor, JSON.stringify(projectlessResponse));
    assert.deepEqual(descriptor.projects, [PROJECT]);
    assert.equal(descriptor.home, lab.peerHome);
    assert.equal(descriptor.server.url, ENDPOINT_URL);

    assert.equal(projectScoped.result.ok, true, JSON.stringify(projectScoped.result));
    const scopedResponse = (projectScoped.result as { ok: true; response: Record<string, any> }).response;
    assert.equal(scopedResponse.status, "ok", JSON.stringify(scopedResponse));
    assert.equal(scopedResponse.identity.home, lab.peerHome);
    assert.deepEqual(scopedResponse.projects, [PROJECT]);
  } finally {
    if (previousFMHome === undefined) delete process.env.FM_HOME;
    else process.env.FM_HOME = previousFMHome;
    if (previousFMRoot === undefined) delete process.env.FM_ROOT_OVERRIDE;
    else process.env.FM_ROOT_OVERRIDE = previousFMRoot;
    await rm(lab.root, { recursive: true, force: true });
  }
});
