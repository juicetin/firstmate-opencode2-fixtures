import { OpenCode } from "@opencode/client";
import { Service, fallback } from "@opencode/client/service";
import { Schema } from "effect";
import { readFile } from "node:fs/promises";

const registration = Schema.Struct({
  url: Schema.String,
  pid: Schema.Int,
  version: Schema.optionalKey(Schema.String),
  password: Schema.optionalKey(Schema.String),
});

export async function connectLocalService(expected: { pid: number; version: string; url?: string }, file = fallback()) {
  const raw = await readFile(file, "utf8").catch(() => undefined);
  if (!raw) throw new Error("Cannot locate this OpenCode service registration.");
  let endpoint: typeof registration.Type;
  let url: URL;
  try {
    endpoint = Schema.decodeUnknownSync(registration)(JSON.parse(raw));
    url = new URL(endpoint.url);
  } catch {
    throw new Error("Cannot read this OpenCode service registration.");
  }
  if (endpoint.pid !== expected.pid || (endpoint.version !== undefined && endpoint.version !== expected.version) ||
    (expected.url !== undefined && url.origin !== expected.url)) {
    throw new Error("OpenCode service registration does not belong to the expected process.");
  }
  if (url.protocol !== "http:" || !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname) ||
    url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("Background inspection requires a local OpenCode service URL.");
  }
  const headers = Service.headers({
    url: url.origin,
    auth: endpoint.password === undefined ? undefined : { type: "basic", username: "opencode", password: endpoint.password },
  });
  const client = OpenCode.make({
    baseUrl: url.origin, headers,
    fetch: (request, init) => fetch(request, { ...init, redirect: "error" }),
  });
  const info = await client.server.info({ signal: AbortSignal.timeout(5_000) });
  if (info.version !== expected.version || info.pid !== expected.pid) {
    throw new Error("Background inspection endpoint is not this OpenCode server.");
  }
  return client;
}
