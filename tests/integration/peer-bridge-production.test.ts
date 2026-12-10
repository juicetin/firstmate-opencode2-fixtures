import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { appendFile, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { canonicalJSON, payloadHash, sha256 } from "../../src/domain/peer-bridge-contract.ts";
import type { PeerRequest } from "../../src/domain/peer-bridge-contract.ts";
import { PeerBridge } from "../../src/domain/peer-bridge.ts";
import type { PeerDescribeResult, PeerReconcileResult, PeerRouteResult } from "../../src/domain/peer-bridge.ts";
import { Serial } from "../../src/domain/serial.ts";
import { memoryRecords, writeEvidence } from "../fixtures/peer-bridge-lab.ts";
import { adapterSetting, isolatedPeers, operations, primary, productionLab, project } from "./peer-bridge-production-lab.ts";
import { eventually } from "./server.ts";

type PeerStatus = Awaited<ReturnType<PeerBridge["status"]>>;

function wireIdentity(value: unknown) {
  const { home, home_key, parent, server } = value as NonNullable<PeerRouteResult["identity"]>;
  return { home, home_key, parent, server };
}

test("P15 production adapter through a private OC2 liaison", { timeout: 420_000 }, async (t) => {
  if (!adapterSetting) return t.skip("set FIRSTMATE_PEER_BRIDGE_ADAPTER to run the production adapter");
  const lab = await productionLab(t, adapterSetting);
  const { call, client, parentID } = lab.service;
  const list = (peer?: string) => call("fleet_peer_list", { peer, probe: false }) as unknown as Promise<PeerDescribeResult>;
  const route = (key: string, extra: Record<string, unknown> = {}) => call("fleet_peer_route", {
    peer: primary, project, key, text: `Fixture work: ${key}`, ...extra,
  }) as unknown as Promise<PeerRouteResult>;
  const status = (requestID: string, document = false) => call("fleet_peer_status", {
    request_id: requestID, include_document: document,
  }) as unknown as Promise<PeerStatus>;
  const reconcile = (peer = primary, replay = false) => call("fleet_peer_reconcile", {
    peer, replay,
  }) as unknown as Promise<PeerReconcileResult>;
  const report = async (corr: string, note: string, doc?: string) => lab.bash([
    join(lab.fmRoot, "bin", "fm-secondmate-report.sh"), ...(doc ? ["--doc"] : []),
    "done", corr, ...(doc ? [doc] : []), note,
  ], lab.peer(primary).home);
  const prompts = (peer = primary) => lab.peer(peer).profiles.requests.filter(({ method }) => method === "POST");
  const requestIDs = async () => ((await call("fleet_status")).peerRequests as { id: string }[]).map(({ id }) => id).sort();
  const lines = async () => (await readFile(lab.statusPath(primary), "utf8")).trimEnd().split("\n");
  const checkAdmit = (admitted: PeerRouteResult) => {
    assert.equal(admitted.status, "ok", JSON.stringify(admitted));
    assert.equal(admitted.delivery?.state, "admitted");
    const corr = admitted.delivery?.corr;
    assert.match(corr ?? "", /^[0-9a-f]{16}$/);
    return corr!;
  };
  const evidence = (stage: string, value: unknown) => writeEvidence(`P15-production/${stage}.json`, value);

  try {
    const all = await list();
    const scoped = await lab.rawCall("peer.describe", primary, {}, project);
    const single = await list(primary);
    await evidence("discovery", { all, scoped, single });

    await t.test("all-peer discovery exposes only exact identities and denies unavailable local homes", async () => {
      assert.equal(all.status, "unknown", JSON.stringify(all));
      assert.deepEqual(all.peers.map(({ peer }) => peer).sort(), [...lab.peers.keys()].sort());
      const missing = all.peers.find(({ peer }) => peer === "missing");
      assert.equal(missing?.identity, undefined);
      assert.equal(missing?.identityError, "home_unavailable");
      const rawList = (await lab.exchanges()).find(({ input }) => input.op === "peer.describe" && !input.peer)?.output;
      assert.ok(Array.isArray(rawList?.peers));
      assert.ok(rawList.peers.some((peer) => peer.peer === "missing" && peer.identity_error === "home_unavailable"));
      for (const id of [primary, ...isolatedPeers, "slow"]) {
        const descriptor = all.peers.find(({ peer }) => peer === id);
        const expected = lab.peer(id);
        assert.ok(descriptor?.identity);
        assert.equal(descriptor.identity.home, expected.home);
        assert.equal(descriptor.identity.parent, `local:${lab.main}`);
        assert.deepEqual(descriptor.identity.server, {
          profile: expected.profiles.profile, url: expected.profiles.url, session: expected.session,
        });
        assert.equal(descriptor.owner, "legacy");
        assert.deepEqual([...descriptor.allowed_ops].sort(), [...operations].sort());
      }
    });

    // Keep this independent so the current production adapter's parity failure
    // does not prevent the project-scoped stages from exercising real delivery.
    await t.test("project-scoped and all-peer discovery preserve allow_projectless parity", () => {
      const descriptor = all.peers.find(({ peer }) => peer === primary);
      assert.equal(scoped.status, "ok", JSON.stringify(scoped));
      assert.ok(descriptor);
      assert.deepEqual(descriptor.identity, wireIdentity(scoped.identity));
      assert.equal(descriptor.owner, scoped.owner);
      assert.deepEqual(descriptor.projects, scoped.projects);
      assert.deepEqual(descriptor.allowed_ops, scoped.allowed_ops);
      assert.deepEqual(single.peers[0]?.identity, descriptor.identity);
      assert.equal(single.peers[0]?.allow_projectless, true);
      assert.equal(scoped.allow_projectless, true);
      assert.equal(descriptor.allow_projectless, true, "allow_projectless parity with project-scoped describe");
    });

    await t.test("B01/B02 transport hash matrix", async () => {
      const payloads = [
        { payload: {}, hash: "44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a" },
        { payload: { nested: { z: 1, a: [true, null] } },
          hash: "390b2d0f10a412ae9298685858c47eeb564477948807006ca383d80272f41dfd" },
      ];
      const material = (request: Omit<PeerRequest, "auth">, hash: string) => canonicalJSON({
        schema: request.schema, request_id: request.request_id, idempotency_key: request.idempotency_key,
        op: request.op, peer: request.peer, project: request.project ?? "",
        liaison_id: request.client.liaison_id, payload_sha256: hash,
      });
      const routes = [{ peer: "", scope: undefined }, { peer: primary, scope: project }];
      const matrix = routes.flatMap((route) => payloads.map((vector) => ({ ...route, ...vector })));
      for (const { scope, peer, payload, hash } of matrix) {
        assert.equal(payloadHash(payload), hash);
        const oc2 = await lab.rawCall("peer.describe", peer, payload, scope);
        const newline = await lab.rawCall("peer.describe", peer, payload, scope, (request, key, key_id) => ({
          key_id,
          signature: createHmac("sha256", key).update(material(request, sha256(`${canonicalJSON(payload)}\n`))).digest("base64"),
        }));
        const main = await lab.rawCall("peer.describe", peer, payload, scope ?? "", (request, _, key_id) => {
          const hashByMain = execFileSync("bash", [
            "-c", '. "$1"; pb_payload_hash', "bash", lab.lib,
          ], { env: lab.service.lab.env, input: JSON.stringify(request), encoding: "utf8" }).trim();
          assert.equal(hashByMain, hash);
          const signature = execFileSync("bash", [
            "-c", `
set -o pipefail
canonical=$(jq -cS --arg payload_sha256 "$2" '{
  schema, request_id, idempotency_key, op, peer,
  project: (.project // ""), liaison_id: .client.liaison_id, $payload_sha256
}') || exit 1
printf '%s' "$canonical" | openssl dgst -sha256 -hmac "$(cat "$1")" -binary | base64 | tr -d '\\r\\n'
`, "bash", lab.config.liaison.key_file, hashByMain,
          ], { env: lab.service.lab.env, input: JSON.stringify(request), encoding: "utf8" });
          return { key_id, signature };
        });
        assert.equal(oc2.status, "ok", JSON.stringify(oc2));
        assert.equal(main.status, "ok", JSON.stringify(main));
        assert.equal(newline.error?.code, "auth_failed");
        await evidence(`hash-${scope ? "scoped" : "projectless"}-${hash.slice(0, 8)}`, { hash, oc2, main, newline });
      }
    });

    await t.test("admission grants, exact-once replay, ack and document refusals", async () => {
      const policy = lab.config.peers[primary]!;
      policy.operations = operations.filter((op) => op !== "peer.admit");
      await lab.persistPolicy();
      assert.ok(!(await list(primary)).peers[0]?.allowed_ops.includes("peer.admit"));
      const before = await requestIDs();
      const denied = await route("denied");
      assert.equal(denied.error?.code, "op_forbidden", JSON.stringify(denied));
      assert.deepEqual(await requestIDs(), before);
      assert.ok(!(await lab.exchanges()).some(({ input }) => input.op === "peer.admit"));
      assert.deepEqual(await lab.messages(primary), []);
      policy.operations = [...operations];
      await lab.persistPolicy();
      assert.ok((await list(primary)).peers[0]?.allowed_ops.includes("peer.admit"));

      const admitted = await route("admission");
      const corr = checkAdmit(admitted);
      const duplicate = await route("admission");
      const conflict = await route("admission", { text: "different payload" });
      assert.equal(duplicate.status, "duplicate");
      assert.equal(duplicate.request_id, admitted.request_id);
      assert.equal(duplicate.delivery?.corr, corr);
      assert.equal(conflict.error?.code, "idempotency_conflict");
      assert.equal((await lab.messages(primary)).length, 1);
      assert.equal(prompts().length, 1);
      await evidence("admission", { denied, admitted, duplicate, conflict });

      assert.equal((await status(admitted.request_id)).delivery?.worker_ack, "pending");
      await lab.ack(primary, corr);
      const acknowledged = await status(admitted.request_id);
      assert.equal(acknowledged.delivery?.worker_ack, "acknowledged");
      assert.equal(acknowledged.reply?.state, "pending");
      const document = "data/report.md";
      const path = join(lab.peer(primary).home, document);
      const content = "# P15 isolated report\n\nOne correlated result.\n";
      await writeFile(path, content);
      await report(corr, "see report", document);
      const resolved = await status(admitted.request_id, true);
      const repeated = await status(admitted.request_id, true);
      assert.equal(resolved.status, "ok", JSON.stringify(resolved));
      assert.equal(resolved.reply?.state, "resolved");
      assert.equal(resolved.reply?.corr, corr);
      for (const result of [resolved, repeated]) {
        assert.equal(result.document_result?.content, content, JSON.stringify(result));
        assert.equal(result.document_result?.sha256, sha256(content));
      }
      assert.equal(repeated.document_result?.replay, true);
      const refusals: Record<string, unknown> = {};
      for (const variant of ["bare-prose", "traversal", "symlink"]) {
        const work = await route(variant);
        const workCorr = checkAdmit(work);
        await lab.ack(primary, workCorr);
        if (variant === "bare-prose") await report(workCorr, `see ${document} for context`);
        if (variant === "traversal") await report(workCorr, "see report", "data/../AGENTS.md");
        if (variant === "symlink") {
          await symlink(path, join(lab.peer(primary).home, "data/link.md"));
          await report(workCorr, "see report", "data/link.md");
        }
        const result = await status(work.request_id, true);
        assert.equal(result.status, "ok", JSON.stringify(result));
        assert.equal(result.reply?.state, "resolved");
        assert.equal(result.document_result?.error?.code, "doc_refused", JSON.stringify(result));
        refusals[variant] = result.document_result;
      }
      assert.deepEqual([...lab.peers.values()].flatMap(({ profiles }) => profiles.violations), []);
      await evidence("ack-reply-document", { acknowledged, resolved, repeated, refusals });
    });

    await t.test("owner transfers exclude legacy watcher and reconcile needs its own grant", async () => {
      const policy = lab.config.peers[primary]!;
      const scan = () => lab.bash(["-c", '. "$1"; scan_open_decisions "$2"', "bash",
        join(lab.fmRoot, "bin", "fm-classify-lib.sh"), lab.state]);
      const uncorrelated = "needs-decision [key=fixture-owner]: uncorrelated legacy decision";
      await appendFile(lab.statusPath(primary), `${uncorrelated}\n`);
      assert.match((await scan()).stdout, /uncorrelated legacy decision/);
      assert.equal((await reconcile()).status, "rejected");
      policy.owner = "oc2";
      policy.operations = operations.filter((op) => op !== "peer.reconcile");
      await lab.persistPolicy();
      assert.doesNotMatch((await scan()).stdout, /uncorrelated legacy decision/);
      const reconcileCalls = async () => (await lab.exchanges()).filter(({ input }) => input.op === "peer.reconcile" && input.peer === primary).length;
      const before = await reconcileCalls();
      const missing = await reconcile();
      assert.equal(missing.errors[0]?.code, "op_forbidden", JSON.stringify(missing));
      assert.equal(await reconcileCalls(), before, "a missing grant must refuse before calling peer.reconcile");
      policy.operations = [...operations];
      await lab.persistPolicy();
      const owned = await reconcile();
      assert.equal(owned.status, "ok", JSON.stringify(owned));
      assert.deepEqual(owned.errors, []);
      const priorLines = await lines();
      assert.ok(priorLines.includes(uncorrelated));
      const legacySendBefore = await lab.messages(primary);
      await assert.rejects(lab.bash([join(lab.fmRoot, "bin", "fm-send.sh"), primary, "legacy duplicate"]), /OC2|oc2/);
      assert.deepEqual(await lab.messages(primary), legacySendBefore);
      policy.owner = "legacy";
      await lab.persistPolicy();
      assert.match((await scan()).stdout, /uncorrelated legacy decision/);
      assert.equal((await reconcile()).status, "rejected");
      policy.owner = "oc2";
      await lab.persistPolicy();
      assert.doesNotMatch((await scan()).stdout, /uncorrelated legacy decision/);
      const again = await reconcile(primary, true);
      assert.deepEqual(again.events, []);
      assert.deepEqual(again.replies, []);
      assert.deepEqual(await lines(), priorLines);
      await evidence("reconcile-and-owner-transfer", { missing, owned, again, status: priorLines });
      assert.equal(owned.events.filter(({ line }) => line === uncorrelated).length, 1,
        "OC2 must consume the transferred status line before replay can prove dedupe");
    });

    await t.test("slow, missing and host routes never fail over", async () => {
      const healthyBefore = lab.peer(primary).profiles.requests.length;
      const childrenBefore = (await client().session.list({ parentID })).data.map(({ id }) => id);
      const hung = lab.peer("slow").profiles;
      hung.delayFailure(1_000);
      const started = performance.now();
      const slow = await route("slow", { peer: "slow", project: "other" });
      const elapsedMs = performance.now() - started;
      hung.delayFailure(0);
      assert.ok(hung.requests.length, "the slow peer endpoint was contacted");
      assert.equal(slow.status, "unknown", JSON.stringify(slow));
      assert.ok(["timeout", "server_unreachable"].includes(slow.error?.code ?? ""), JSON.stringify(slow));
      assert.ok(elapsedMs >= 1_000 && elapsedMs < 25_000, `slow route took ${elapsedMs}ms`);
      const missing = await route("missing", { peer: "missing" });
      assert.equal(missing.error?.code, "home_unavailable");
      const remote = await route("remote", { peer: "remote", project: "other" });
      assert.equal(remote.error?.code, "remote_deferred");
      assert.equal(lab.peer(primary).profiles.requests.length, healthyBefore);
      assert.equal(lab.peer("remote").profiles.requests.length, 0);
      await assert.rejects(readFile(lab.sshLog), { code: "ENOENT" });
      assert.deepEqual((await client().session.list({ parentID })).data.map(({ id }) => id), childrenBefore);
      await evidence("slow-missing-host", { slow, elapsedMs, missing, remote, healthyBefore, childrenBefore });
    });

    await t.test("security and lawy-uiux preserve their exact isolated profile on failure and restore", async () => {
      const desktop = lab.peer(primary).profiles;
      for (const id of isolatedPeers) {
        const { profiles, session, meta } = lab.peer(id);
        const before = sha256(await readFile(meta));
        const desktopBefore = desktop.requests.length;
        profiles.setAvailable(false);
        const unavailable = await route(id, { peer: id });
        assert.equal(unavailable.status, "unknown", JSON.stringify(unavailable));
        assert.equal(unavailable.error?.code, "server_unreachable");
        assert.deepEqual(unavailable.identity?.server, { profile: profiles.profile, url: profiles.url, session });
        profiles.setAvailable(true);
        lab.config.peers[id]!.owner = "oc2";
        await lab.persistPolicy();
        const restored = await reconcile(id, true);
        assert.equal(restored.status, "ok", JSON.stringify(restored));
        const recovered = await status(unavailable.request_id);
        assert.equal(recovered.delivery?.endpoint?.server, "reachable", JSON.stringify(recovered));
        assert.deepEqual(recovered.identity, unavailable.identity);
        assert.equal(desktop.requests.length, desktopBefore);
        assert.ok(profiles.requests.some((request) => request.session === session));
        const after = sha256(await readFile(meta));
        assert.equal(after, before);
        await evidence(`profile-${id}`, { before, after, unavailable, restored, recovered });
        lab.config.peers[id]!.owner = "legacy";
        await lab.persistPolicy();
      }
    });

    await t.test("project cascade excludes operator memory, observes per-home budgets and replays errors", async () => {
      const setup = await call("fleet_project", {
        key: project, root: lab.service.lab.repo, base: "main", capacity: 1, mode: "local-only", forge: "none", yolo: false,
      });
      await lab.service.approve(setup);
      const { home, profiles } = lab.peer("security");
      const captain = join(home, "data", "captain.md");
      const captainBytes = `# Private security memory\n${"private ".repeat(5_000)}`;
      await writeFile(captain, captainBytes);
      profiles.setAvailable(false); // Real cascade falls back to direct stow for this local home.
      const sweep = await call("fleet_stow_sweep");
      assert.equal(typeof sweep.through, "string", JSON.stringify(sweep));
      const entries = [{ key: "project-fact", text: "Project-only P15 fact." }];
      const receipt = await call("fleet_stow_sweep", { complete: { through: sweep.through, notes: [
        { ...entries[0], project }, { key: "operator-fact", text: "OPERATOR_ONLY_P15" },
      ] } });
      profiles.setAvailable(true);
      const rows = receipt.peers as { peer: string; project: string; transport: string; result: string; reason?: string; corr?: string }[];
      assert.ok(Array.isArray(rows), JSON.stringify(receipt));
      assert.deepEqual(rows.map(({ peer }) => peer).sort(), ["lawy-uiux", primary, "security"].sort());
      assert.ok(rows.every((row) => row.project === project));
      assert.equal(rows.find(({ peer }) => peer === primary)?.result, "queued");
      assert.equal(rows.find(({ peer }) => peer === "security")?.reason, "budget_exceeded");
      assert.equal(await readFile(captain, "utf8"), captainBytes);
      assert.equal(await readFile(join(home, "data", "learnings.md"), "utf8"), "");
      for (const id of [primary, "lawy-uiux"]) {
        const matching = await Promise.all((await lab.messages(id)).map((file) => readFile(join(lab.inbox(id), file), "utf8")));
        const stow = matching.find((text) => text.includes("Project-only P15 fact."));
        assert.ok(stow, `Expected a stow receipt for ${id}`);
        assert.doesNotMatch(stow, /OPERATOR_ONLY_P15|operator-fact|Private security memory/);
        assert.match(stow, id === primary ? /100000|100,000/ : /30000|30,000/);
      }
      const wire = (await lab.exchanges()).filter(({ input }) => input.op === "peer.memory.cascade");
      const stow = wire.find(({ input }) => input.peer === primary);
      assert.ok(stow);
      const onWire = stow.input.payload.entries as typeof entries;
      assert.deepEqual(onWire.map(({ key }) => key), ["project-fact"]);
      assert.match(onWire[0]!.text, /Project-only P15 fact\./);
      assert.deepEqual(wireIdentity(stow.output.identity), (await list(primary)).peers[0]?.identity);
      assert.equal(stow.output.error, undefined);
      for (const id of [primary, "lawy-uiux"]) {
        const row = rows.find(({ peer }) => peer === id);
        const corr = row?.corr;
        assert.ok(corr, `Expected a correlated stow receipt for ${id}`);
        await lab.ack(id, corr);
        await lab.bash([join(lab.fmRoot, "bin", "fm-secondmate-report.sh"), "done", corr, "fixture stow recorded"], lab.peer(id).home);
      }

      // The sweep receipt exposes per-peer results; exercise the bridge's
      // aggregate and its durable replay through a separate unseeded client.
      const aggregate = await lab.withTransport(async (transport) => {
        const bridge = new PeerBridge({
          liaisonID: parentID, transport, records: memoryRecords().records, serial: new Serial(), key: lab.key, keyID: lab.keyID,
        });
        const input = {
          cascadeID: String(stow.input.payload.cascade_id), project, entries: onWire, peers: [primary, "missing"],
        };
        const first = await bridge.cascade(input);
        const replay = await bridge.cascade(input);
        assert.equal(first.status, "unknown", JSON.stringify(first));
        assert.equal(first.peers.find(({ peer }) => peer === "missing")?.error?.code, "home_unavailable");
        assert.equal(replay.replay, true);
        assert.deepEqual(replay, { ...first, replay: true });
        // Keep the legitimately discovered client identity cached, then rebind
        // the fixture home. Main returns a successful receipt with its new
        // identity; OC2 must retain the error even though the row is duplicate.
        const { home, meta } = lab.peer(primary);
        const registryPath = join(lab.main, "data", "secondmates.md");
        const originalMeta = await readFile(meta, "utf8");
        const registry = await readFile(registryPath, "utf8");
        const relocated = `${home}-relocated`;
        const errorClient = new PeerBridge({
          liaisonID: parentID, transport, records: memoryRecords().records, serial: new Serial(), key: lab.key, keyID: lab.keyID,
        });
        assert.equal((await errorClient.describe({ peer: primary })).status, "ok");
        await rename(home, relocated);
        try {
          await writeFile(meta, originalMeta.replaceAll(home, relocated));
          await writeFile(registryPath, registry.replaceAll(home, relocated));
          const scopedReplay = { ...input, peers: [primary] };
          const changed = await errorClient.cascade(scopedReplay);
          const changedReplay = await errorClient.cascade(scopedReplay);
          assert.equal(changed.peers[0]?.result, "duplicate", JSON.stringify(changed));
          assert.equal(changed.peers[0]?.error?.code, "identity_mismatch", JSON.stringify(changed));
          assert.equal(changed.status, "unknown");
          assert.deepEqual(changedReplay, { ...changed, replay: true });
          return { first, replay, changed, changedReplay };
        } finally {
          await rename(relocated, home);
          await writeFile(meta, originalMeta);
          await writeFile(registryPath, registry);
        }
      });
      await evidence("cascade", { receipt, aggregate });
    });

    await t.test("service restart preserves prepared, delivered, acknowledged and replied work", async () => {
      lab.config.peers[primary]!.owner = "oc2";
      await lab.persistPolicy();
      await list(primary);
      const delivered = await route("restart-delivered");
      const deliveredCorr = checkAdmit(delivered);
      const acknowledged = await route("restart-acknowledged");
      const ackCorr = checkAdmit(acknowledged);
      await lab.ack(primary, ackCorr);
      const replied = await route("restart-replied");
      const replyCorr = checkAdmit(replied);
      await lab.ack(primary, replyCorr);
      await report(replyCorr, "reply before restart");
      assert.equal((await status(replied.request_id)).reply?.state, "resolved");
      await reconcile();

      // A regular file at the pending-replies directory prevents the real
      // adapter from creating the expectation after it writes its prepared ledger.
      const pending = join(lab.state, "pending-replies");
      const saved = `${pending}.saved`;
      await rename(pending, saved);
      await writeFile(pending, "");
      const prepared = await route("restart-prepared").finally(async () => {
        await rm(pending);
        await rename(saved, pending);
      });
      assert.equal(prepared.status, "unknown", JSON.stringify(prepared));
      assert.ok(prepared.request_id);
      const ledgerDir = join(lab.state, "peer-bridge", "ledger", primary);
      const ledger = async () => Promise.all((await lab.files(ledgerDir)).map(async (name) =>
        JSON.parse(await readFile(join(ledgerDir, name), "utf8")) as { request_id: string; state: string; corr: string }));
      assert.equal((await ledger()).find(({ request_id }) => request_id === prepared.request_id)?.state, "prepared");
      const snapshot = async () => ({
        requests: await requestIDs(), ledger: (await ledger()).map(({ request_id }) => request_id),
        prompts: prompts().length, status: await lines(),
        pending: await lab.messages(primary), handled: await lab.messages(primary, true),
        attention: (await call("fleet_attention", { state: "all" })).entries,
        documents: (await call("fleet_ahoy")).peerDocuments,
      });
      const before = await snapshot();
      const oldOwner = lab.service.owner();
      await lab.service.restart();
      assert.notEqual(lab.service.owner().pid, oldOwner.pid);
      // Reopen the liaison to load its project plugin after the service starts.
      assert.equal((await call("fleet_status")).liaison, parentID);
      // Plugin startup owns recovery. Wait for its adapter exchange before
      // issuing a manual replay so this test isolates a restart from a race
      // between two concurrent reconcile requests.
      const preparedCorr = await eventually(async () => {
        const row = (await ledger()).find(({ request_id }) => request_id === prepared.request_id);
        assert.equal(row?.state, "admitted", "startup recovery must finish the prepared admission");
        assert.match(row!.corr, /^[0-9a-f]{16}$/);
        return row!.corr;
      }, 50_000);
      const adopted = await route("restart-prepared");
      assert.equal(adopted.request_id, prepared.request_id);
      assert.equal(adopted.delivery?.corr, preparedCorr, JSON.stringify(adopted));
      const replayed = await route("restart-prepared");
      assert.equal(replayed.status, "duplicate", JSON.stringify(replayed));
      assert.equal(replayed.request_id, prepared.request_id);
      assert.equal(replayed.delivery?.corr, preparedCorr);
      const after = await snapshot();
      await evidence("restart", { oldOwner, newOwner: lab.service.owner(), before, after, prepared, adopted, replayed });
      assert.deepEqual(after.requests, before.requests);
      assert.deepEqual(after.ledger, before.ledger);
      assert.equal(after.prompts, before.prompts + 1, "only the prepared request can deliver after restart");
      assert.equal(after.pending.length, before.pending.length + 1);
      assert.deepEqual(after.handled, before.handled);
      assert.deepEqual(after.status, before.status);
      assert.deepEqual(after.attention, before.attention);
      assert.deepEqual(after.documents, before.documents);
      for (const [request, corr, workerAck, reply] of [
        [delivered, deliveredCorr, "pending", "pending"],
        [acknowledged, ackCorr, "acknowledged", "pending"],
        [replied, replyCorr, "acknowledged", "resolved"],
      ] as const) {
        const current = await status(request.request_id);
        assert.equal(current.delivery?.corr, corr);
        assert.equal(current.delivery?.worker_ack, workerAck);
        assert.equal(current.reply?.state, reply);
      }
      assert.deepEqual((await reconcile(primary, true)).replies, []);
      for (const [corr, acknowledged] of [[deliveredCorr, false], [ackCorr, true], [preparedCorr, false]] as const) {
        if (!acknowledged) await lab.ack(primary, corr);
        await report(corr, "restart fixture work settled");
      }
    });

    await t.test("one recovery repost, one keyed escalation, late reply and five-minute replay dedupe", async () => {
      lab.config.peers[primary]!.owner = "oc2";
      await lab.persistPolicy();
      await list(primary);
      const work = await route("recovery");
      const corr = checkAdmit(work);
      await lab.ack(primary, corr);
      const expire = (turn: "request" | "recovery") => lab.bash([
        "-c", '. "$1"; rec=$(fm_pending_reply_path "$2" "$3"); fm_pending_reply_mark_turn_completed "$2" "$3" "$4" && fm_pending_reply_set "$rec" grace_secs 0',
        "bash", join(lab.fmRoot, "bin", "fm-pending-reply-lib.sh"), lab.state, corr, turn,
      ]);
      const before = await lab.messages(primary);
      await expire("request");
      await reconcile();
      const afterRepost = await lab.messages(primary);
      assert.equal(afterRepost.length, before.length + 1);
      const repost = afterRepost.find((file) => !before.includes(file));
      assert.ok(repost);
      assert.ok((await readFile(join(lab.inbox(primary), repost), "utf8")).includes(`corr=${corr}`));
      await lab.ack(primary, corr);
      await expire("recovery");
      const escalated = await reconcile();
      const key = `blocked [key=pending-reply-${corr}]`;
      assert.equal((await lines()).filter((line) => line.startsWith(key)).length, 1);
      const activeEscalations = async () => ((await call("fleet_ahoy")).peer as {
        escalations: { corr?: string }[];
      }).escalations.filter((event) => event.corr === corr);
      assert.equal((await activeEscalations()).length, 1);
      assert.deepEqual((await reconcile()).escalations, []);
      await report(corr, "late reply resolves the escalation");
      const recovered = await reconcile(primary, true);
      const late = await status(work.request_id);
      assert.equal(late.status, "ok", JSON.stringify(late));
      assert.equal(late.reply?.state, "resolved");
      assert.deepEqual(await activeEscalations(), []);
      const automation = async () => eventually(async () => {
        const sessions = (await client().session.list({ directory: lab.service.neutral })).data;
        const supervisors = sessions.filter(({ title }) => title === "Firstmate supervision");
        assert.equal(supervisors.length, 1);
        const [scheduled, ...other] = await client().experimental.automation.list({ sessionID: supervisors[0]!.id });
        assert.ok(scheduled);
        assert.deepEqual(other, []);
        assert.deepEqual(scheduled.trigger, { type: "every", every: "5 minutes" });
        return scheduled;
      });
      const previous = await automation();
      const readback = await lines();
      await lab.service.restart();
      const scheduled = await automation();
      assert.equal(scheduled.id, previous.id);
      await client().experimental.automation.run({ automationID: scheduled.id });
      await eventually(async () => {
        const current = await client().experimental.automation.get({ automationID: scheduled.id });
        assert.ok(current.runCount > scheduled.runCount);
        assert.equal(current.lastOutcome, "fired", current.lastOutput);
      }, 30_000);
      const replay = await reconcile(primary, true);
      assert.deepEqual(replay.replies, []);
      assert.deepEqual(replay.escalations, []);
      assert.deepEqual(replay.events, []);
      assert.deepEqual(await lab.messages(primary), before);
      assert.deepEqual(await lines(), readback);
      const cursorExchanges = (await lab.exchanges()).filter(({ input }) =>
        input.op === "peer.reconcile" && input.peer === primary);
      await evidence("recovery-and-cadence", { escalated, recovered, scheduled, replay, cursorExchanges });
      assert.equal(escalated.escalations.filter((event) => event.corr === corr).length, 1, JSON.stringify(escalated));
      assert.equal(recovered.replies.find((reply) => reply.corr === corr)?.state, "resolved");
      assert.ok(cursorExchanges.some(({ input }) => Array.isArray(input.payload.ack) && input.payload.ack.length > 0),
        "the client must acknowledge a consumed cursor batch");
    });
  } finally {
    await lab.service.stop();
    await lab.saveEvidence();
  }
  assert.deepEqual([...lab.peers.values()].flatMap(({ profiles }) => profiles.violations), []);
});
