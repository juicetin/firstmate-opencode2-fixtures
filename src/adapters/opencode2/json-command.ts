import { spawn } from "node:child_process";
import { PEER_REQUEST_LIMIT, PEER_RESPONSE_LIMIT } from "../../domain/peer-bridge-contract.ts";

export interface JsonCommandOptions {
  cwd?: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  requestLimit?: number;
  responseLimit?: number;
  stderrLimit?: number;
}

export type JsonCommandResult =
  | { ok: true; value: unknown; raw: string; durationMs: number }
  | { ok: false; kind: "timeout" | "exit" | "oversize" | "invalid"; message: string; durationMs: number };

/**
 * Run one local program with one bounded JSON request on stdin and one bounded
 * JSON response on stdout. The caller controls the environment; this helper
 * never merges ambient variables and never invokes a shell.
 */
export async function jsonCommand(
  program: string,
  args: readonly string[],
  request: unknown,
  options: JsonCommandOptions,
): Promise<JsonCommandResult> {
  const started = Date.now();
  const body = JSON.stringify(request) ?? "null";
  const requestLimit = options.requestLimit ?? PEER_REQUEST_LIMIT;
  if (Buffer.byteLength(body, "utf8") > requestLimit) {
    return { ok: false, kind: "oversize", message: "The peer request exceeds 64 KiB.", durationMs: 0 };
  }
  const input = `${body}\n`;

  return await new Promise<JsonCommandResult>((resolve) => {
    const child = spawn(program, [...args], {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let timedOut = false;
    let oversized = false;
    const responseLimit = options.responseLimit ?? PEER_RESPONSE_LIMIT;
    // The JSON object is capped independently of a trailing newline or a
    // small amount of framing whitespace.
    const stdoutCap = responseLimit + 64 * 1024;
    const stderrCap = options.stderrLimit ?? 64 * 1024;

    const finish = (result: JsonCommandResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const fail = (kind: "timeout" | "exit" | "oversize" | "invalid", message: string) => {
      finish({ ok: false, kind, message, durationMs: Date.now() - started });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, Math.max(1, options.timeoutMs));

    child.stdout.on("data", (chunk: Buffer) => {
      if (settled || oversized) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes > stdoutCap) {
        oversized = true;
        child.kill("SIGKILL");
        return;
      }
      stdout.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (settled || stderrBytes >= stderrCap) return;
      const remaining = stderrCap - stderrBytes;
      const bounded = chunk.subarray(0, remaining);
      stderr.push(bounded);
      stderrBytes += bounded.length;
    });
    child.once("error", (error) => {
      fail("exit", `Could not start peer adapter: ${error.message}`);
    });
    child.once("close", (code, signal) => {
      if (settled) return;
      if (timedOut) return fail("timeout", `Peer adapter exceeded ${options.timeoutMs} ms.`);
      if (oversized) return fail("oversize", "Peer adapter response exceeds the bounded transport frame.");
      if (code !== 0) {
        const diagnostic = Buffer.concat(stderr).toString("utf8").trim();
        return fail("exit", `Peer adapter exited ${code ?? signal ?? "unknown"}${diagnostic ? `: ${diagnostic}` : "."}`);
      }
      const raw = Buffer.concat(stdout).toString("utf8");
      const trimmed = raw.trim();
      if (Buffer.byteLength(trimmed, "utf8") > responseLimit) {
        return fail("oversize", "Peer adapter response exceeds 8 MiB.");
      }
      try {
        const value = JSON.parse(trimmed) as unknown;
        if (typeof value !== "object" || value === null || Array.isArray(value)) {
          return fail("invalid", "Peer adapter returned a non-object JSON response.");
        }
        finish({ ok: true, value, raw, durationMs: Date.now() - started });
      } catch {
        fail("invalid", "Peer adapter returned malformed JSON.");
      }
    });
    child.stdin.on("error", () => {
      // The close handler reports the trustworthy process outcome. An EPIPE
      // can still accompany a valid protocol response, so do not pre-empt it.
    });
    child.stdin.end(input, "utf8");
  });
}