import { createHash, createHmac, randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PeerBridge } from "../../src/domain/peer-bridge.ts";
import { peerKeyID } from "../../src/domain/peer-bridge-contract.ts";
import type { PeerTransport } from "../../src/domain/peer-bridge-contract.ts";
import type { Records } from "../../src/domain/fleet-records.ts";
import { Serial } from "../../src/domain/serial.ts";
import { PeerBridgeTransport } from "../../src/adapters/opencode2/peer-transport.ts";
import { startFakeOpenCode } from "./fake-opencode-server.ts";
import type { FakeOpenCode } from "./fake-opencode-server.ts";

const source = fileURLToPath(new URL("../..", import.meta.url));
const adapterPath = join(source, "tests", "fixtures", "peer-bridge-fixture.mjs");

export const FIXTURE_PEERS = {
  "fm-upstream": { projects: [], profile: "desktop", session: "ses_83956a2ff9269dacf318213b09225418" },
  "lawy-oauth": { projects: ["lawy-agent-tool-gateway"], profile: "desktop", session: "ses_d8fa8e4b95ef7eaacce883ca6a40db74" },
  "lawy-privacy": { projects: ["lawy-agent-tool-gateway"], profile: "desktop", session: "ses_e5e2fb58f293a5614fa203b76ef0e3d1" },
  "lawy-statecharts": { projects: ["lawy-agent-tool-gateway"], profile: "desktop", session: "ses_f86fff4e7f5e675486ff2360a1f18c54" },
  "lawy-uiux": { projects: ["lawy-agent-tool-gateway"], profile: "lawy-uiux-isolated", session: "ses_90dc1b69029fa3f2b498b90c3acccd04" },
  "oc2-native": { projects: ["firstmate-opencode2"], profile: "desktop", session: "ses_e3df6ac21dd1408f620dc28af47a06f8" },
  outlook: { projects: [], profile: "desktop", session: "ses_5df46958f20cb1403f00e0345a2e3d7f" },
  security: { projects: ["lawy-agent-tool-gateway"], profile: "security-isolated", session: "ses_3e8e1b941d29993899aa1a66ac596f03" },
  sysops: { projects: ["system-config"], profile: "desktop", session: "ses_6e3419a9f001e3d74c185f6c276577dd" },
} as const;

const ALL_OPS = ["peer.describe", "peer.admit", "peer.status", "peer.reconcile", "peer.memory.cascade", "peer.doc.get"];

export interface MemoryRecords {
  records: Records;
  data: Map<string, unknown>;
  export(prefix?: string): Record<string, unknown>;
}

export function memoryRecords(): MemoryRecords {
  const data = new Map<string, unknown>();
  const records: Records = {
    async get<T>(key: string) { return structuredClone(data.get(key)) as T | undefined; },
    async set<T>(key: string, value: T) { data.set(key, JSON.parse(JSON.stringify(value))); },
    async remove(key: string) { data.delete(key); },
    async list<T>(prefix: string, limit = Infinity) {
      return [...data].filter(([key]) => key.startsWith(prefix)).sort(([a], [b]) => a.localeCompare(b))
        .slice(0, limit).map(([, value]) => structuredClone(value) as T);
    },
    async compareAndSet<T extends { revision: number }>(key: string, expected: number | undefined, value: T) {
      const current = data.get(key) as { revision?: number } | undefined;
      if (expected === undefined ? current !== undefined : current?.revision !== expected) return false;
      data.set(key, JSON.parse(JSON.stringify(value)));
      return true;
    },
  };
  return {
    records,
    data,
    export(prefix = "") {
      return Object.fromEntries([...data].filter(([key]) => key.startsWith(prefix)).sort(([a], [b]) => a.localeCompare(b))
        .map(([key, value]) => [key, structuredClone(value)]));
    },
  };
}

async function writeJSON(path: string, value: unknown, mode = 0o600) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(value, null, 2) + "\n", { encoding: "utf8", mode });
}

async function treeSnapshot(root: string) {
  const result: Record<string, string> = {};
  async function visit(directory: string) {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(directory, entry.name);
      const info = await stat(path);
      const key = relative(root, path);
      if (entry.isDirectory()) {
        result[`${key}/`] = `dir:${info.mode & 0o777}`;
        await visit(path);
      } else if (entry.isFile()) {
        const bytes = await readFile(path);
        result[key] = `file:${info.mode & 0o777}:${bytes.length}:${createHash("sha256").update(bytes).digest("hex")}`;
      }
    }
  }
  await visit(root);
  return result;
}

export async function peerBridgeLab(options: { liaisonID?: string; owners?: Record<string, string>; timeoutMs?: number } = {}) {
  const root = await mkdtemp(join(process.env.FIRSTMATE_TEST_TMP ?? tmpdir(), "oc2-peer-"));
  const liaisonID = options.liaisonID ?? "ses_liaison";
  const mainHome = join(root, "main");
  const peersRoot = join(root, "peers");
  const keyPath = join(mainHome, "config", "peer-key");
  const key = randomBytes(32);
  const keyID = peerKeyID(key);
  const parent = `local:${mainHome}`;
  await mkdir(join(mainHome, "config"), { recursive: true });
  await writeFile(keyPath, key, { mode: 0o600 });
  await chmod(keyPath, 0o600);

  const desktopSessions = Object.values(FIXTURE_PEERS).filter(({ profile }) => profile === "desktop").map(({ session }) => session);
  const desktop = await startFakeOpenCode({ profile: "desktop", sessions: desktopSessions });
  const security = await startFakeOpenCode({ profile: "security-isolated", sessions: [FIXTURE_PEERS.security.session] });
  const lawy = await startFakeOpenCode({ profile: "lawy-uiux-isolated", sessions: [FIXTURE_PEERS["lawy-uiux"].session] });
  const servers = { desktop, "security-isolated": security, "lawy-uiux-isolated": lawy };

  const peers: Record<string, Record<string, unknown>> = {};
  for (const [peer, spec] of Object.entries(FIXTURE_PEERS)) {
    const home = join(peersRoot, peer);
    await mkdir(join(home, "data", peer), { recursive: true });
    await writeJSON(join(home, ".fm-secondmate-home"), { id: peer });
    await writeJSON(join(home, ".fm-secondmate-parent"), { route: "local", parent });
    await writeFile(join(home, "data", "learnings.md"), "");
    await writeFile(join(home, "data", "captain.md"), `captain:${peer}\n`);
    await writeFile(join(home, "data", "captain-shared.md"), `shared:${peer}\n`);
    await mkdir(join(mainHome, "state"), { recursive: true });
    await writeFile(join(mainHome, "state", `${peer}.meta`), [
      "kind=secondmate",
      `home=${home}`,
      "backend=opencode-server",
      `opencode_server=${spec.profile}`,
      `opencode_server_url=${servers[spec.profile as keyof typeof servers].url}`,
      `opencode_session=${spec.session}`,
      "",
    ].join("\n"));
    peers[peer] = {
      home,
      projects: [...spec.projects],
      owner: options.owners?.[peer] ?? (peer === "oc2-native" ? "oc2" : "legacy"),
      enabled: peer !== "fm-upstream",
      allow_projectless: peer === "outlook",
      allowed_ops: [...ALL_OPS],
      profile: spec.profile,
      session: spec.session,
      transport: "agent",
      budget: 1_000,
      used: 100,
    };
  }
  await writeJSON(join(mainHome, "config", "peer-bridge-fixture.json"), {
    liaison_id: liaisonID,
    key_id: keyID,
    key_file: keyPath,
    parent,
    servers: Object.fromEntries(Object.entries(servers).map(([profile, server]) => [profile, { url: server.url }])),
    peers,
    grace_ms: 300_000,
  });
  await writeJSON(join(mainHome, "config", "opencode-servers.json"),
    Object.fromEntries(Object.entries(servers).map(([profile, server]) => [profile, { url: server.url }])));
  await mkdir(join(mainHome, "data"), { recursive: true });
  await writeFile(join(mainHome, "data", "secondmates.md"), Object.entries(peers).map(([peer, value]) =>
    `- ${peer} home=${value.home} projects=${(value.projects as string[]).join(",") || "-"}\n`).join(""));

  const previousFMHome = process.env.FM_HOME;
  process.env.FM_HOME = mainHome;
  const adapterSha256 = createHash("sha256").update(await readFile(adapterPath)).digest("hex");

  const configPath = join(mainHome, "config", "peer-bridge-fixture.json");
  const readConfig = async () => JSON.parse(await readFile(configPath, "utf8"));
  const writeConfig = async (mutate: (config: Record<string, any>) => void) => {
    const config = await readConfig();
    mutate(config);
    await writeJSON(configPath, config);
  };
  const transport = (timeoutMs = options.timeoutMs ?? 3_000) => new PeerBridgeTransport({
    adapterPath, adapterSha256, keyPath, keyID, key, timeoutMs,
  });
  const bridge = (store = memoryRecords(), timeoutMs?: number, wrap?: (inner: PeerTransport) => PeerTransport) => {
    const inner = transport(timeoutMs);
    return new PeerBridge({
      liaisonID,
      transport: wrap ? wrap(inner) : inner,
      records: store.records,
      serial: new Serial(),
      key,
      keyID,
    });
  };

  return {
    root,
    mainHome,
    peersRoot,
    liaisonID,
    key,
    keyID,
    keyPath,
    adapterPath,
    adapterSha256,
    servers,
    desktop,
    security,
    lawy,
    transport,
    bridge,
    memoryRecords,
    readConfig,
    writeConfig,
    snapshot: () => treeSnapshot(root),
    async dispose() {
      if (previousFMHome === undefined) delete process.env.FM_HOME;
      else process.env.FM_HOME = previousFMHome;
      await Promise.all([desktop.stop(), security.stop(), lawy.stop()]);
      await rm(root, { recursive: true, force: true });
    },
  };
}

export type PeerBridgeLab = Awaited<ReturnType<typeof peerBridgeLab>>;

export async function evidencePath(name: string) {
  const root = process.env.FIRSTMATE_PEER_EVIDENCE_DIR;
  if (!root) return undefined;
  const path = join(root, name);
  await mkdir(dirname(path), { recursive: true });
  return path;
}

export async function writeEvidence(name: string, value: unknown) {
  const path = await evidencePath(name);
  if (!path) return;
  await writeFile(path, typeof value === "string" ? value : JSON.stringify(value, null, 2) + "\n", "utf8");
}

export function fixtureRequest(lab: PeerBridgeLab, op: string, peer: string, payload: Record<string, unknown>, options: {
  key?: Buffer;
  keyID?: string;
  liaisonID?: string;
  requestID?: string;
  idempotencyKey?: string;
  project?: string;
  sign?: boolean;
} = {}) {
  const unsigned = {
    schema: "fm.peer-home.v1",
    request_id: options.requestID ?? `req_${randomBytes(16).toString("hex")}`,
    idempotency_key: options.idempotencyKey ?? randomBytes(16).toString("hex"),
    op,
    peer,
    ...(options.project === undefined ? {} : { project: options.project }),
    client: { kind: "oc2-liaison", liaison_id: options.liaisonID ?? lab.liaisonID },
    payload,
  };
  const key = options.key ?? lab.key;
  return {
    ...unsigned,
    auth: options.sign === false ? { key_id: "bad", signature: "bad" } : signFixture(unsigned, key, options.keyID ?? lab.keyID),
  };
}

function signFixture(unsigned: Record<string, unknown>, key: Buffer, keyID: string) {
  const material = canonicalFixture({
    schema: unsigned.schema,
    request_id: unsigned.request_id,
    idempotency_key: unsigned.idempotency_key,
    op: unsigned.op,
    peer: unsigned.peer,
    project: (unsigned.project as string | undefined) ?? null,
    liaison_id: (unsigned.client as { liaison_id: string }).liaison_id,
    payload_sha256: createHash("sha256").update(canonicalFixture(unsigned.payload), "utf8").digest("hex"),
  });
  return {
    key_id: keyID,
    signature: createHmac("sha256", key).update(material, "utf8").digest("base64"),
  };
}

function canonicalFixture(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return `[${value.map(canonicalFixture).join(",")}]`;
  if (typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>).filter(([, entry]) => entry !== undefined)
      .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalFixture(entry)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export async function rawFixtureCall(lab: PeerBridgeLab, request: unknown, timeoutMs = 3_000) {
  const { jsonCommand } = await import("../../src/adapters/opencode2/json-command.ts");
  const { peerEnvironment } = await import("../../src/adapters/opencode2/peer-transport.ts");
  return jsonCommand(lab.adapterPath, [], request, {
    cwd: dirname(lab.adapterPath),
    env: peerEnvironment(),
    timeoutMs,
    requestLimit: 64 * 1024,
    responseLimit: 8 * 1024 * 1024,
  });
}

export function requestWithBadSignature(lab: PeerBridgeLab, request: Record<string, unknown>) {
  return { ...request, auth: { key_id: lab.keyID, signature: Buffer.alloc(32, 7).toString("base64") } };
}

export function requestWithLiaison(lab: PeerBridgeLab, request: Record<string, unknown>, liaisonID: string) {
  const unsigned = { ...request, client: { kind: "oc2-liaison", liaison_id: liaisonID } } as Record<string, unknown>;
  delete unsigned.auth;
  return { ...unsigned, auth: signFixture(unsigned, lab.key, lab.keyID) };
}

export function recordTransport(inner: PeerTransport, exchanges: { request: unknown; result: unknown }[]): PeerTransport {
  return {
    async call(request) {
      const result = await inner.call(request);
      exchanges.push({ request, result });
      return result;
    },
  };
}

export { resolve };