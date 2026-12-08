import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

export interface FakeOpenCodeOptions {
  profile: string;
  sessions: string[];
  busy?: boolean;
  missing?: boolean;
}

export interface FakeOpenCodeLog {
  at: number;
  profile: string;
  method: string;
  path: string;
  session?: string;
  violation?: string;
}

/**
 * Recording test-only OpenCode stand-in. It deliberately has no context or
 * message-history success path: any such request is a P15.05 failure.
 */
export async function startFakeOpenCode(options: FakeOpenCodeOptions) {
  const requests: FakeOpenCodeLog[] = [];
  const violations: FakeOpenCodeLog[] = [];
  let available = true;
  let busy = options.busy === true;
  let missing = options.missing === true;
  const server = createServer((req, res) => {
    const path = req.url ?? "/";
    const session = /^\/api\/session\/([^/]+)/.exec(path)?.[1];
    const entry: FakeOpenCodeLog = { at: Date.now(), profile: options.profile, method: req.method ?? "GET", path, session };
    if (/\/context(?:$|\?)|\/messages?(?:$|\?)/.test(path)) {
      entry.violation = "transcript/context/message endpoint";
      violations.push(entry);
      requests.push(entry);
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "P15.05 transcript access is forbidden" }));
      return;
    }
    requests.push(entry);
    if (!available) {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "fixture profile unavailable" }));
      return;
    }
    if (req.method === "GET" && session && /^\/api\/session\/[^/]+$/.test(path)) {
      if (missing || !options.sessions.includes(session)) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ name: "SessionNotFoundError", data: { sessionID: session } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id: session,
        time: { created: 1, updated: 2, ...(busy ? { busy: 2 } : { idle: 2 }) },
      }));
      return;
    }
    if (req.method === "POST" && session && /^\/api\/session\/[^/]+\/prompt$/.test(path)) {
      if (!options.sessions.includes(session) || missing) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ name: "SessionNotFoundError", data: { sessionID: session } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "unknown fixture endpoint" }));
  });
  let port = 0;
  for (;;) {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    port = (server.address() as AddressInfo).port;
    if (![4096, 4097, 4098].includes(port)) break;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  return {
    profile: options.profile,
    url: `http://127.0.0.1:${port}`,
    requests,
    violations,
    setAvailable(value: boolean) { available = value; },
    setBusy(value: boolean) { busy = value; },
    setMissing(value: boolean) { missing = value; },
    stop: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

export type FakeOpenCode = Awaited<ReturnType<typeof startFakeOpenCode>>;