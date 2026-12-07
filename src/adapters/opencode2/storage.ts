import { createHash } from "node:crypto";
import type { Plugin } from "@opencode/plugin";
import type { WorkerRecord } from "../../domain/record.ts";
import { Serial } from "../../domain/serial.ts";
import type { StateStore } from "../../ports/state-store.ts";

// A location reload can briefly overlap with operations from the old plugin module.
const server = globalThis as typeof globalThis & { [key: symbol]: Serial | undefined };
export const openCodeSerial = server[Symbol.for("firstmate.operation-serial.v1")] ??=
  new Serial();

export class OpenCode2Storage implements StateStore {
  private readonly prefix: string;
  private readonly context: Plugin.Context;

  constructor(context: Plugin.Context, projectID: string, root: string) {
    this.context = context;
    const scope = createHash("sha256").update(JSON.stringify([projectID, root])).digest("hex");
    this.prefix = `registry/v1/${scope}/`;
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
