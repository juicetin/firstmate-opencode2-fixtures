import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { TestContext } from "node:test";
import { promisify } from "node:util";
import { PeerBridgeTransport } from "../../src/adapters/opencode2/peer-transport.ts";
import { PEER_OPERATIONS, PEER_SCHEMA, peerKeyID, sha256, signPeerRequest } from "../../src/domain/peer-bridge-contract.ts";
import type { PeerOperation, PeerRequest, PeerResponse } from "../../src/domain/peer-bridge-contract.ts";
import { startFakeOpenCode } from "../fixtures/fake-opencode-server.ts";
import type { FakeOpenCode } from "../fixtures/fake-opencode-server.ts";
import { writeEvidence } from "../fixtures/peer-bridge-lab.ts";
import { fleetHarness } from "./fleet-harness.ts";
import { fixture } from "./server.ts";

const exec = promisify(execFile);
export const project = "firstmate-opencode2";
export const primary = "oc2-native";
export const isolatedPeers = ["security", "lawy-uiux"] as const;
export const operations = [...PEER_OPERATIONS];
export const adapterSetting = process.env.FIRSTMATE_PEER_BRIDGE_ADAPTER?.trim();

export async function productionLab(t: TestContext, configuredAdapter: string) {
  const adapter = resolve(configuredAdapter);
  assert.ok((await lstat(adapter)).isFile(), "Adapter must be a regular file");
  const fmRoot = dirname(dirname(adapter));
  const lib = join(fmRoot, "bin", "fm-peer-bridge-lib.sh");
  const lab = await fixture();
  let serviceOwnsLab = false;
  t.after(async () => { if (!serviceOwnsLab) await lab.dispose(); });
  const main = join(lab.root, "main");
  const state = join(main, "state");
  const raw = join(lab.root, "raw");
  const bin = join(lab.root, "tripwires");
  const keyPath = join(main, "config", "peer-key");
  const policyPath = join(main, "config", "peer-bridge.json");
  const key = Buffer.from(randomBytes(32).toString("hex"));
  const keyID = peerKeyID(key);
  const parentID = `ses_${randomUUID().replaceAll("-", "")}`;
  const sshLog = join(lab.root, "ssh-invoked");
  const passwordFile = join(main, "config", "oc-password");
  const config = {
    schema: "fm.peer-bridge.v1", parent_home: main,
    liaison: { liaison_id: parentID, key_id: keyID, key_file: keyPath },
    peers: {} as Record<string, { enabled: boolean; owner: "legacy" | "oc2"; allow_projectless: boolean; operations: PeerOperation[] }>,
  };
  await Promise.all([state, join(main, "config"), join(main, "data"), raw, bin].map((path) => mkdir(path, { recursive: true })));
  await writeFile(keyPath, key, { mode: 0o600 });
  await writeFile(passwordFile, "fixture-only\n", { mode: 0o600 });
  await writeFile(join(bin, "ssh"), `#!/bin/sh\nprintf '%s\\n' invoked >> "$(dirname "$0")/../ssh-invoked"\nexit 1\n`, { mode: 0o700 });
  lab.env.PATH = `${bin}:${lab.env.PATH}`;
  const registry: string[] = [];
  const peers = new Map<string, {
    home: string; meta: string; session: string; profiles: FakeOpenCode;
  }>();
  const addPeer = async (id: string, scope: string, profile: string, budget: number, route = "local") => {
    const home = join(lab.root, `home-${id}`);
    const session = `ses_${id.replaceAll("-", "")}`;
    const meta = join(state, `${id}.meta`);
    const profiles = await startFakeOpenCode({ profile, sessions: [session], directories: { [session]: home } });
    t.after(() => profiles.stop());
    peers.set(id, { home, meta, session, profiles });
    config.peers[id] = { enabled: true, owner: "legacy", allow_projectless: id === primary, operations: [...operations] };
    const host = route === "host" ? `host: fixture.invalid; root: ${join(lab.root, "remote-root")}; ` : "";
    registry.push(`- ${id} - fixture (${host}home: ${home}; scope: fixture; projects: ${scope}; added 2026-12-08)`);
    if (route !== "local") return;
    await Promise.all(["config", "data", "state", "bin", "projects"].map((directory) => mkdir(join(home, directory), { recursive: true })));
    await Promise.all([
      writeFile(join(home, "AGENTS.md"), "# Isolated secondmate fixture\n"),
      writeFile(join(home, ".fm-secondmate-home"), `${id}\n`),
      writeFile(join(home, ".fm-secondmate-parent"), `schema=fm-secondmate-parent.v1\nroute=local\nparent_home=${main}\n`),
      writeFile(join(home, "config", "startup-memory-budget"), `${budget}\n`),
      writeFile(join(home, "data", "captain.md"), `# Private ${id} operator memory\n`),
      writeFile(join(home, "data", "captain-shared.md"), "# Shared memory\n"),
      writeFile(join(home, "data", "learnings.md"), ""),
      writeFile(meta, [
        `window=opencode:${session}`, `endpoint_task_id=${id}`, `worktree=${home}`, `project=${home}`,
        "harness=opencode", "kind=secondmate", "mode=secondmate", "yolo=off", `opencode_server=${profile}`,
        `opencode_server_url=${profiles.url}`, `opencode_session=${session}`, "backend=opencode-server",
        `home=${home}`, `projects=${scope}`, "",
      ].join("\n")),
    ]);
  };
  await addPeer(primary, project, "desktop", 100_000);
  await addPeer("security", project, "security-isolated", 2_000);
  await addPeer("lawy-uiux", project, "lawy-uiux-isolated", 30_000);
  await addPeer("slow", "other", "slow-fixture", 100_000);
  await addPeer("missing", project, "missing-fixture", 100_000, "missing");
  await addPeer("remote", "other", "remote-fixture", 100_000, "host");
  const persistPolicy = () => writeFile(policyPath, JSON.stringify(config));
  await persistPolicy();
  await writeFile(join(main, "data", "secondmates.md"), `${registry.join("\n")}\n`);
  await writeFile(join(main, "config", "opencode-servers.json"), JSON.stringify(
    Object.fromEntries([...peers.values()].map(({ profiles }) => [profiles.profile, { url: profiles.url, password_file: passwordFile }])),
  ));

  // Capture exact stdin/stdout without changing adapter arguments, status or protocol bytes.
  const wrapper = join(lab.root, "capture.mjs");
  await writeFile(wrapper, `#!/usr/bin/env node
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
const input = [];
for await (const chunk of process.stdin) input.push(chunk);
const bytes = Buffer.concat(input);
const dir = mkdtempSync(join(${JSON.stringify(raw)}, "exchange-"));
writeFileSync(join(dir, "request.json"), bytes);
const child = spawn(${JSON.stringify(adapter)}, process.argv.slice(2), { stdio: ["pipe", "pipe", "inherit"] });
const exit = new Promise((resolve, reject) => {
  child.on("error", reject);
  child.on("close", (code) => resolve(code ?? 1));
});
child.stdin.end(bytes);
const output = [];
await pipeline(child.stdout, async function* (stream) {
  for await (const chunk of stream) {
    output.push(chunk);
    yield chunk;
  }
}, process.stdout);
writeFileSync(join(dir, "response.json"), Buffer.concat(output));
process.exitCode = await exit;
`, { mode: 0o700 });
  const wrapperSha = sha256(await readFile(wrapper));
  const hashes = { adapter, adapterSha256: sha256(await readFile(adapter)), librarySha256: sha256(await readFile(lib)), wrapperSha256: wrapperSha };
  await writeEvidence("P15-production/adapter-pin.json", hashes);
  t.diagnostic(JSON.stringify(hashes));
  const environment = { FM_HOME: main, FM_ROOT_OVERRIDE: fmRoot, TMPDIR: lab.root };
  const bash = async (args: string[], home = main) => exec("bash", args, {
    cwd: home, env: { ...lab.env, ...environment, FM_HOME: home }, timeout: 30_000,
  });
  serviceOwnsLab = true;
  const service = await fleetHarness(t, {
    lab, parentID, environment, toolTimeout: 100_000, pluginOptions: {
      fleet_peer_bridge: wrapper, fleet_peer_bridge_sha256: wrapperSha, fleet_peer_key_file: keyPath, fleet_peer_key_id: keyID,
    },
  });
  async function exchanges() {
    const entries = await Promise.all((await readdir(raw)).map(async (name) => {
      const request = await readFile(join(raw, name, "request.json"), "utf8").catch(() => "");
      const response = await readFile(join(raw, name, "response.json"), "utf8").catch(() => "");
      return { name, request, response };
    }));
    return entries.filter(({ request, response }) => request && response).map(({ name, request, response }) => ({
      name, request, response, input: JSON.parse(request) as PeerRequest, output: JSON.parse(response) as PeerResponse,
    }));
  }
  // Capture before the service fixture removes the common lab root.
  const saveEvidence = async () => {
    assert.equal(sha256(await readFile(adapter)), hashes.adapterSha256, "production adapter changed during capture");
    assert.equal(sha256(await readFile(lib)), hashes.librarySha256, "production library changed during capture");
    assert.equal(sha256(await readFile(wrapper)), wrapperSha, "byte capture wrapper changed during capture");
    for (const { name, request, response } of await exchanges()) {
      await writeEvidence(`P15-production/raw/${name}/request.json`, request);
      await writeEvidence(`P15-production/raw/${name}/response.json`, response);
    }
    await writeEvidence("P15-production/endpoint-requests.json", [...peers.values()].flatMap(({ profiles }) => profiles.requests));
  };
  const rawTransport = new PeerBridgeTransport({
    adapterPath: adapter, adapterSha256: hashes.adapterSha256, keyPath, keyID, key,
  });
  // Raw probes use the same narrow allowlisted environment as the plugin transport.
  async function withTransport<T>(call: (transport: PeerBridgeTransport) => Promise<T>) {
    const env = { ...environment, HOME: lab.root, PATH: lab.env.PATH };
    const entries = Object.entries(env);
    const previous = entries.map(([name]) => [name, process.env[name]] as const);
    for (const [name, value] of entries) process.env[name] = value;
    try { return await call(rawTransport); }
    finally {
      for (const [name, value] of previous) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  }
  async function rawCall(op: PeerOperation, peer: string, payload: PeerRequest["payload"],
    scope?: string,
    signer: (request: Omit<PeerRequest, "auth">, key: Uint8Array, keyID: string) => PeerRequest["auth"] = signPeerRequest) {
    const unsigned = {
      schema: PEER_SCHEMA, request_id: `req_${randomBytes(12).toString("hex")}`,
      idempotency_key: randomBytes(16).toString("hex"), op, peer,
      ...(scope === undefined ? {} : { project: scope }), client: { kind: "oc2-liaison" as const, liaison_id: parentID }, payload,
    };
    const request = { ...unsigned, auth: signer(unsigned, key, keyID) };
    const result = await withTransport((transport) => transport.call(request));
    assert.ok(result.ok, JSON.stringify(result));
    await writeEvidence(`P15-production/raw/${unsigned.request_id}/request.json`, JSON.stringify(request));
    await writeEvidence(`P15-production/raw/${unsigned.request_id}/response.json`, result.raw);
    return result.response as PeerResponse;
  }
  const peer = (id: string) => {
    const found = peers.get(id);
    assert.ok(found, `Unknown fixture peer ${id}`);
    return found;
  };
  const inbox = (id: string) => join(state, `${id}.inbox`);
  const statusPath = (id: string) => join(state, `${id}.status`);
  const files = async (directory: string) => (await readdir(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  })).sort();
  const messages = async (id: string, handled = false) =>
    (await files(handled ? join(inbox(id), "handled") : inbox(id))).filter((name) => name.endsWith(".msg"));
  const ack = async (id: string, corr: string) => {
    const names = await messages(id);
    const matching = (await Promise.all(names.map(async (name) =>
      (await readFile(join(inbox(id), name), "utf8")).includes(`corr=${corr}`) ? name : undefined))).filter(Boolean);
    assert.equal(matching.length, 1, `Expected one pending inbox message for ${corr}`);
    await mkdir(join(inbox(id), "handled"), { recursive: true });
    await rename(join(inbox(id), matching[0]!), join(inbox(id), "handled", matching[0]!));
  };
  return {
    service, fmRoot, lib, main, state, config, persistPolicy, peer, peers, inbox, statusPath,
    messages, files, ack, rawCall, withTransport, key, keyID, sshLog, exchanges, saveEvidence, bash,
  };
}
