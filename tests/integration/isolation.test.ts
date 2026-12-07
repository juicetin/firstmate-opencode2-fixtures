import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { connectLocalService } from "../../src/adapters/opencode2/service.ts";
import { fixture } from "./server.ts";

test("private service ownership is checked before any HTTP request", async (t) => {
  const lab = await fixture();
  t.after(() => lab.dispose());
  let requests = 0;
  const decoy = createServer((_request, reply) => {
    requests++;
    reply.writeHead(500).end();
  });
  await new Promise<void>((resolve, reject) => {
    decoy.once("error", reject);
    decoy.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => new Promise<void>((resolve) => decoy.close(() => resolve())));
  const address = decoy.address();
  assert.ok(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}`;
  const version = "2.4.5";
  const path = join(lab.root, "registration.json");
  await writeFile(path, JSON.stringify({ url, version, pid: process.pid + 1 }), { mode: 0o600 });
  await assert.rejects(connectLocalService({ pid: process.pid, version, url }, path), /expected process/);
  await writeFile(path, JSON.stringify({ url, version, pid: process.pid }), { mode: 0o600 });
  await assert.rejects(connectLocalService({ pid: process.pid, version, url: "http://127.0.0.1:4096" }, path), /expected process/);
  assert.equal(requests, 0);
});
