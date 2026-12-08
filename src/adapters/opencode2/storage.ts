import { createHash } from "node:crypto";
import type { Plugin } from "@opencode/plugin";
import type { WorkerRecord } from "../../domain/record.ts";
import type { Records } from "../../domain/fleet-records.ts";
import { Serial } from "../../domain/serial.ts";
import type { StateStore } from "../../ports/state-store.ts";

// A location reload can briefly overlap with operations from the old plugin module.
const server = globalThis as typeof globalThis & { [key: symbol]: Serial | undefined };
export const openCodeSerial = server[Symbol.for("firstmate.operation-serial.v1")] ??=
  new Serial();

export function openCodeScope(projectID: string, root: string) {
  return createHash("sha256").update(JSON.stringify([projectID, root])).digest("hex");
}

export class OpenCodeRecords implements Records {
  private readonly context: Plugin.Context;
  private readonly prefix: string;

  constructor(context: Plugin.Context, prefix: string) {
    this.context = context;
    this.prefix = prefix;
  }

  async get<T>(key: string) {
    return await this.context.storage.get(this.prefix + key) as T | undefined;
  }

  async set<T>(key: string, value: T) {
    const data = JSON.parse(JSON.stringify(value)) as Parameters<Plugin.Context["storage"]["set"]>[1];
    await this.context.storage.set(this.prefix + key, data);
  }

  async compareAndSet<T extends { revision: number }>(key: string, expected: number | undefined, value: T) {
    return openCodeSerial.run(`records:${this.prefix}${key}`, async () => {
      const current = await this.get<{ revision?: number }>(key);
      if (expected === undefined ? current !== undefined : current?.revision !== expected) return false;
      await this.set(key, value);
      return true;
    });
  }

  async remove(key: string) {
    await this.context.storage.remove(this.prefix + key);
  }

  async list<T>(prefix: string, limit = Infinity, cursor?: string) {
    const entries: T[] = [];
    let after = cursor === undefined ? undefined : this.prefix + prefix + cursor;
    do {
      const page = await this.context.storage.scan({ prefix: this.prefix + prefix, after, limit: Math.min(100, limit - entries.length) });
      entries.push(...page.entries.map(({ value }) => value as T));
      after = page.next;
    } while (after && entries.length < limit);
    return entries;
  }
}

export class OpenCode2Storage implements StateStore {
  private readonly prefix: string;
  private readonly context: Plugin.Context;

  constructor(context: Plugin.Context, projectID: string, root: string, fleet = false) {
    this.context = context;
    const scope = openCodeScope(projectID, root);
    this.prefix = fleet ? `fleet/v1/${scope}/worker/` : `registry/v1/${scope}/`;
  }

  async get(id: string): Promise<WorkerRecord | undefined> {
    if (!/^ses_[A-Za-z0-9]+$/.test(id)) return;
    return this.decode(id, await this.context.storage.get(this.prefix + id));
  }

  async list() {
    const records: WorkerRecord[] = [];
    let after: string | undefined;
    do {
      const page = await this.context.storage.scan({ prefix: this.prefix, after, limit: 100 });
      for (const { key, value } of page.entries) {
        const record = this.decode(key.slice(this.prefix.length), value);
        if (record) records.push(record);
      }
      after = page.next;
    } while (after);
    return records;
  }

  async compareAndSet(id: string, expected: number | undefined, record: WorkerRecord) {
    return openCodeSerial.run(`store:${this.prefix}${id}`, async () => {
      const current = await this.get(id);
      if (current?.revision !== expected) return false;
      const data = JSON.parse(JSON.stringify(record)) as Parameters<Plugin.Context["storage"]["set"]>[1];
      await this.context.storage.set(this.prefix + id, data);
      return true;
    });
  }

  private decode(id: string, value: unknown): WorkerRecord | undefined {
    if (value === undefined) return;
    if (typeof value !== "object" || value === null ||
      !("schemaVersion" in value) || value.schemaVersion !== 1 || !("id" in value) || value.id !== id ||
      !("revision" in value) || typeof value.revision !== "number") {
      throw new Error(`Unsupported Firstmate registry record: ${id}`);
    }
    return value as WorkerRecord;
  }
}
