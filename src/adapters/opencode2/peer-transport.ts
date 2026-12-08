import { createHash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import {
  PEER_OPERATIONS,
  PEER_REQUEST_LIMIT,
  PEER_RESPONSE_LIMIT,
  PeerBridgeError,
  peerKeyID,
} from "../../domain/peer-bridge-contract.ts";
import type {
  PeerOperation,
  PeerRequest,
  PeerTransport,
  PeerTransportResult,
} from "../../domain/peer-bridge-contract.ts";
import { jsonCommand } from "./json-command.ts";

const OPERATION_TIMEOUTS: Record<PeerOperation, number> = {
  "peer.describe": 20_000,
  "peer.admit": 20_000,
  "peer.status": 20_000,
  "peer.reconcile": 60_000,
  "peer.memory.cascade": 90_000,
  "peer.doc.get": 20_000,
};
const ENVIRONMENT_ALLOWLIST = ["PATH", "HOME", "TMPDIR", "FM_HOME", "FM_ROOT_OVERRIDE"] as const;

export interface PeerBridgeRuntimeConfig {
  adapterPath: string;
  adapterSha256: string;
  keyPath: string;
  keyID: string;
  key: Buffer;
  timeoutMs?: number;
}

export function peerEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of ENVIRONMENT_ALLOWLIST) {
    const value = source[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}

function normalizedAbsolute(path: string, label: string) {
  if (!isAbsolute(path) || resolve(path) !== path) throw new Error(`${label} must be a normalized absolute path.`);
}

async function digest(path: string) {
  return createHash("sha256").update(await readFile(path)).digest("hex");
}

/**
 * Validate the pinned adapter and key before any peer call can use them. The
 * key is read once into the plugin process and is never passed on argv or in
 * the child environment.
 */
export async function validatePeerBridgeConfig(options: Record<string, unknown>): Promise<PeerBridgeRuntimeConfig | undefined> {
  const adapter = options.fleet_peer_bridge;
  const adapterSha256 = options.fleet_peer_bridge_sha256;
  const keyPath = options.fleet_peer_key_file;
  const configuredKeyID = options.fleet_peer_key_id;
  const configuredTimeout = options.fleet_peer_timeout_ms;
  const present = [adapter, adapterSha256, keyPath].filter((value) => value !== undefined);
  if (!present.length && configuredTimeout === undefined && configuredKeyID === undefined) return undefined;
  if (present.length !== 3 || typeof adapter !== "string" || typeof adapterSha256 !== "string" || typeof keyPath !== "string") {
    throw new Error("Peer bridge configuration requires fleet_peer_bridge, fleet_peer_bridge_sha256 and fleet_peer_key_file together.");
  }
  if (configuredKeyID !== undefined &&
    (typeof configuredKeyID !== "string" || !/^[A-Za-z0-9_.-]{1,64}$/.test(configuredKeyID))) {
    throw new Error("fleet_peer_key_id must be a nonempty key identifier of at most 64 safe characters.");
  }
  if (configuredTimeout !== undefined &&
    (typeof configuredTimeout !== "number" || !Number.isInteger(configuredTimeout) || configuredTimeout < 1 || configuredTimeout > 90_000)) {
    throw new Error("fleet_peer_timeout_ms must be an integer from 1 to 90000.");
  }
  normalizedAbsolute(adapter, "fleet_peer_bridge");
  normalizedAbsolute(keyPath, "fleet_peer_key_file");
  if (!/^[a-f0-9]{64}$/.test(adapterSha256)) throw new Error("fleet_peer_bridge_sha256 must be 64 lowercase hex characters.");

  const adapterStat = await lstat(adapter);
  if (!adapterStat.isFile() || adapterStat.isSymbolicLink()) throw new Error("fleet_peer_bridge must name a regular non-symlinked file.");
  if (await realpath(adapter) !== adapter) throw new Error("fleet_peer_bridge must not traverse a symbolic link.");
  if ((adapterStat.mode & 0o111) === 0) throw new Error("fleet_peer_bridge must be executable.");
  if (await digest(adapter) !== adapterSha256) throw new Error("fleet_peer_bridge_sha256 does not match the configured adapter.");

  const keyStat = await lstat(keyPath);
  const mode = keyStat.mode & 0o777;
  if (!keyStat.isFile() || keyStat.isSymbolicLink()) throw new Error("fleet_peer_key_file must be a regular non-symlinked file.");
  if (mode !== 0o400 && mode !== 0o600) throw new Error("fleet_peer_key_file mode must be 0400 or 0600.");
  if (typeof process.getuid === "function" && keyStat.uid !== process.getuid()) {
    throw new Error("fleet_peer_key_file must be owned by the OpenCode service user.");
  }
  if (keyStat.size < 1 || keyStat.size > 64 * 1024) throw new Error("fleet_peer_key_file must contain from 1 byte to 64 KiB.");
  const key = await readFile(keyPath);
  return {
    adapterPath: adapter,
    adapterSha256,
    keyPath,
    keyID: configuredKeyID ?? peerKeyID(key),
    key,
    timeoutMs: configuredTimeout as number | undefined,
  };
}

export class PeerBridgeTransport implements PeerTransport {
  private readonly config: PeerBridgeRuntimeConfig;

  constructor(config: PeerBridgeRuntimeConfig) {
    this.config = config;
  }

  private async verifyAdapter() {
    const current = await lstat(this.config.adapterPath);
    if (!current.isFile() || current.isSymbolicLink() || await digest(this.config.adapterPath) !== this.config.adapterSha256) {
      throw new PeerBridgeError("internal", "The pinned peer adapter changed after configuration.", { retryable: false });
    }
  }

  private containsKey(raw: string) {
    const response = Buffer.from(raw, "utf8");
    const base64 = Buffer.from(this.config.key.toString("base64"), "utf8");
    const hex = Buffer.from(this.config.key.toString("hex"), "utf8");
    return response.includes(this.config.key) || response.includes(base64) || response.includes(hex) ||
      (this.config.key.length >= 8 && raw.includes(this.config.key.toString("utf8")));
  }

  private redact(message: string) {
    let result = message;
    for (const secret of [
      this.config.key.toString("utf8"),
      this.config.key.toString("base64"),
      this.config.key.toString("hex"),
    ]) {
      if (secret.length >= 4) result = result.replaceAll(secret, "[redacted]");
    }
    return result.slice(0, 1_024);
  }

  async call(request: PeerRequest, maxTimeoutMs?: number): Promise<PeerTransportResult> {
    const started = Date.now();
    try {
      await this.verifyAdapter();
      const operationTimeout = OPERATION_TIMEOUTS[request.op];
      const configured = this.config.timeoutMs === undefined
        ? operationTimeout : Math.min(this.config.timeoutMs, operationTimeout);
      const timeout = maxTimeoutMs === undefined ? configured : Math.max(1, Math.min(configured, maxTimeoutMs));
      const result = await jsonCommand(this.config.adapterPath, [], request, {
        cwd: resolve(this.config.adapterPath, ".."),
        env: peerEnvironment(),
        timeoutMs: timeout,
        requestLimit: PEER_REQUEST_LIMIT,
        responseLimit: PEER_RESPONSE_LIMIT,
      });
      if (!result.ok) {
        const code = result.kind === "timeout" ? "timeout" : result.kind === "exit" ? "home_unavailable" : "internal";
        return { ok: false, code, message: this.redact(result.message), durationMs: result.durationMs };
      }
      if (this.containsKey(result.raw)) {
        return { ok: false, code: "internal", message: "Peer adapter response contained key material.", durationMs: Date.now() - started };
      }
      return {
        ok: true,
        response: result.value,
        raw: result.raw,
        durationMs: result.durationMs,
      };
    } catch (error) {
      return {
        ok: false,
        code: "internal",
        message: this.redact(error instanceof Error ? error.message : String(error)),
        durationMs: Date.now() - started,
      };
    }
  }
}

export { OPERATION_TIMEOUTS as PEER_OPERATION_TIMEOUTS };