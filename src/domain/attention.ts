import { createHash } from "node:crypto";
import type { Records } from "./fleet-records.ts";
import type { Serial } from "./serial.ts";

export const ATTENTION_SCHEMA = 1;
export const DEFAULT_HEARTBEAT_STALE_MS = 15 * 60 * 1_000;

export type AttentionKind =
  | "pending-decision"
  | "worker-stuck"
  | "worker-unsettled"
  | "worker-stale"
  | "worker-failed"
  | "failed-check"
  | "pull-request"
  | "service-gap";

export type AttentionState = "active" | "resolved";
export type AttentionDelivery = "native" | "plugin";
export type NativeAttentionType = "form" | "permission" | "plugin" | "turn";

export interface AttentionRecord {
  schemaVersion: typeof ATTENTION_SCHEMA;
  id: string;
  kind: AttentionKind;
  subject: string;
  state: AttentionState;
  /** Stable identity of the condition; replaying it returns this same record and id. */
  dedupe: string;
  sessionID: string;
  title: string;
  body: string;
  attention: boolean;
  /** Which side emits the notification: OpenCode itself or this plugin. */
  delivery: AttentionDelivery;
  nativeID?: string;
  nativeType?: NativeAttentionType;
  nativeObservedAt?: number;
  pushedAt?: number;
  clearedAt?: number;
  deliveryError?: string;
  clearError?: string;
  createdAt: number;
  updatedAt: number;
  resolvedAt?: number;
}

export interface RaiseAttention {
  kind: AttentionKind;
  subject: string;
  key: string;
  sessionID: string;
  title: string;
  body: string;
  attention?: boolean;
  /** Native notification id to replace/clear, when it differs from the durable id. */
  nativeID?: string;
}

export interface NativePushNotification {
  id: string;
  sessionID: string;
  title: string;
  body: string;
  attention: boolean;
}

export interface NativeAttention {
  push(notification: NativePushNotification): Promise<void>;
  clear(ids: readonly string[]): Promise<void>;
}

export interface NativeAttentionEvent {
  id: string;
  type: NativeAttentionType;
  sessionID: string;
  title: string;
  body: string;
  attention: boolean;
}

export interface AttentionSink {
  raise(input: RaiseAttention): Promise<AttentionRecord>;
  resolveSubject(subject: string, kinds?: readonly AttentionKind[]): Promise<void>;
}

export interface ServiceGap {
  id: string;
  from: number;
  to: number;
  detectedAt: number;
}

export interface HeartbeatRecord {
  schemaVersion: typeof ATTENTION_SCHEMA;
  id: string;
  kind: "service-heartbeat";
  liaisonID: string;
  sessionID: string;
  state: "running" | "stopped";
  startedAt: number;
  lastBeatAt: number;
  updatedAt: number;
  stoppedAt?: number;
  service: { pid: number; version: string; directory: string };
  lastGap?: ServiceGap;
}

export interface HeartbeatStatus extends HeartbeatRecord {
  freshness: "fresh" | "stale" | "stopped";
  observedAt: number;
  staleAfterMs: number;
}

export interface HeartbeatOptions {
  liaisonID: string;
  sessionID: string;
  directory: string;
  version: string;
  pid: number;
  startedAt: number;
  staleAfterMs?: number;
}

export interface AttentionOptions {
  serial?: Serial;
  now?: () => number;
  heartbeat?: HeartbeatOptions;
}

export function attentionDedupe(kind: AttentionKind, subject: string, key: string) {
  return JSON.stringify([kind, subject, key]);
}

export function attentionID(kind: AttentionKind, subject: string, key: string) {
  return `attn_${createHash("sha256").update(attentionDedupe(kind, subject, key)).digest("hex").slice(0, 32)}`;
}

export function heartbeatID(liaisonID: string) {
  return `hb_${createHash("sha256").update(`service-heartbeat\0${liaisonID}`).digest("hex").slice(0, 32)}`;
}

function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Durable OC2-native attention. Native form/permission pushes are observed without
 * being duplicated; conditions OpenCode does not notify for use the plugin push
 * surface. There is deliberately no external delivery transport in this module.
 */
export class Attention implements AttentionSink {
  private readonly records: Records;
  private readonly native: NativeAttention;
  private readonly serial?: Serial;
  private readonly now: () => number;
  private readonly heartbeatOptions?: HeartbeatOptions;
  private heartbeatStarted = false;

  constructor(records: Records, native: NativeAttention, options: AttentionOptions = {}) {
    this.records = records;
    this.native = native;
    this.serial = options.serial;
    this.now = options.now ?? Date.now;
    this.heartbeatOptions = options.heartbeat;
  }

  private key(id: string) {
    return `attention/records/${id}`;
  }

  private async read(id: string) {
    return this.records.get<AttentionRecord>(this.key(id));
  }

  private async write(record: AttentionRecord) {
    await this.records.set(this.key(record.id), record);
    return record;
  }

  private async mutate(id: string, change: Partial<AttentionRecord>) {
    const current = await this.read(id);
    if (!current) return;
    return this.write({ ...current, ...change, updatedAt: this.now() });
  }

  private serialized<T>(key: string, work: () => Promise<T>) {
    return this.serial ? this.serial.run(`attention:${key}`, work) : work();
  }

  async raise(input: RaiseAttention): Promise<AttentionRecord> {
    const dedupe = attentionDedupe(input.kind, input.subject, input.key);
    const id = attentionID(input.kind, input.subject, input.key);
    const existing = await this.serialized(id, async () => {
      const prior = await this.read(id);
      if (prior) return prior;
      const now = this.now();
      return this.write({
        schemaVersion: ATTENTION_SCHEMA,
        id,
        kind: input.kind,
        subject: input.subject,
        state: "active",
        dedupe,
        sessionID: input.sessionID,
        title: input.title,
        body: input.body,
        attention: input.attention ?? true,
        delivery: "plugin",
        nativeID: input.nativeID ?? id,
        nativeType: "plugin",
        createdAt: now,
        updatedAt: now,
      });
    });
    if (existing.state === "resolved") return existing;
    if (existing.delivery === "native") {
      const upgraded = await this.serialized(id, async () => await this.mutate(id, {
        delivery: "plugin",
        nativeID: input.nativeID ?? existing.nativeID ?? id,
        nativeType: "plugin",
      }));
      if (upgraded?.pushedAt) return upgraded;
      return this.deliver(upgraded ?? existing);
    }
    if (existing.delivery !== "plugin" || existing.pushedAt) return existing;
    return this.deliver(existing);
  }

  private async deliver(record: AttentionRecord) {
    try {
      await this.native.push({
        id: record.nativeID ?? record.id,
        sessionID: record.sessionID,
        title: record.title,
        body: record.body,
        attention: record.attention,
      });
      return await this.serialized(record.id, async () =>
        await this.mutate(record.id, { pushedAt: this.now(), deliveryError: undefined }) ?? record);
    } catch (error) {
      return await this.serialized(record.id, async () =>
        await this.mutate(record.id, { deliveryError: errorText(error) }) ?? record);
    }
  }

  /** Record a decision whose native form/permission notification OpenCode already sends. */
  async observeDecision(input: {
    id: string;
    sessionID: string;
    title: string;
    body: string;
    attention?: boolean;
  }) {
    return this.observeNative({
      id: input.id,
      type: "form",
      sessionID: input.sessionID,
      title: input.title,
      body: input.body,
      attention: input.attention ?? true,
    });
  }

  /**
   * Observe OpenCode's native push surface. Form and permission notifications are
   * durable pending-decision records; our own plugin notifications only add
   * native-delivery evidence to the existing record. No push is emitted here.
   */
  async observeNative(event: NativeAttentionEvent): Promise<AttentionRecord | undefined> {
    if (event.type === "plugin") {
      const record = await this.read(event.id) ??
        (await this.all()).find((candidate) => candidate.nativeID === event.id);
      if (!record) return;
      return this.serialized(record.id, async () => await this.mutate(record.id, {
        nativeID: event.id,
        nativeType: "plugin",
        nativeObservedAt: this.now(),
      }));
    }
    if (event.type !== "form" && event.type !== "permission") return;
    const kind = "pending-decision" as const;
    const key = event.type;
    const dedupe = attentionDedupe(kind, event.id, key);
    const id = attentionID(kind, event.id, key);
    const now = this.now();
    return this.serialized(id, async () => {
      const prior = await this.read(id);
      if (prior) {
        return this.mutate(id, {
          nativeID: event.id,
          nativeType: event.type,
          nativeObservedAt: now,
          title: event.title,
          body: event.body,
          attention: event.attention,
        });
      }
      return this.write({
        schemaVersion: ATTENTION_SCHEMA,
        id,
        kind,
        subject: event.id,
        state: "active",
        dedupe,
        sessionID: event.sessionID,
        title: event.title,
        body: event.body,
        attention: event.attention,
        delivery: "native",
        nativeID: event.id,
        nativeType: event.type,
        nativeObservedAt: now,
        createdAt: now,
        updatedAt: now,
      });
    });
  }

  async resolve(id: string): Promise<AttentionRecord | undefined> {
    const existing = await this.read(id);
    if (!existing) return;
    if (existing.state === "resolved") return existing;
    const now = this.now();
    const resolved = await this.serialized(id, async () => {
      const current = await this.read(id);
      if (!current) return;
      if (current.state === "resolved") return current;
      return this.write({ ...current, state: "resolved", resolvedAt: now, updatedAt: now });
    });
    return resolved ? this.clear(resolved) : undefined;
  }

  private async clear(record: AttentionRecord) {
    try {
      if (record.nativeID) await this.native.clear([record.nativeID]);
      return await this.serialized(record.id, async () =>
        await this.mutate(record.id, { clearedAt: this.now(), clearError: undefined }) ?? record);
    } catch (error) {
      return await this.serialized(record.id, async () =>
        await this.mutate(record.id, { clearError: errorText(error) }) ?? record);
    }
  }

  async resolveSubject(subject: string, kinds?: readonly AttentionKind[]) {
    const records = await this.all();
    await Promise.all(records.filter((record) => record.subject === subject &&
      (!kinds || kinds.includes(record.kind))).map(({ id }) => this.resolve(id)));
  }

  async resolveNative(nativeID: string) {
    const records = await this.all();
    await Promise.all(records.filter((record) => record.nativeID === nativeID).map(({ id }) => this.resolve(id)));
  }

  private async all() {
    return this.records.list<AttentionRecord>("attention/records/", 1_000);
  }

  async list(options: {
    state?: AttentionState | "all";
    kind?: AttentionKind;
    subject?: string;
    limit?: number;
  } = {}) {
    const state = options.state ?? "active";
    const limit = Math.max(1, Math.min(500, options.limit ?? 50));
    return (await this.all())
      .filter((record) => (state === "all" || record.state === state) &&
        (!options.kind || record.kind === options.kind) && (!options.subject || record.subject === options.subject))
      .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
      .slice(0, limit);
  }

  /** Re-drive only records whose native side effect did not complete. */
  async replay() {
    let pushed = 0;
    let cleared = 0;
    for (const record of await this.all()) {
      if (record.state === "active" && record.delivery === "plugin" && !record.pushedAt) {
        await this.deliver(record);
        pushed++;
      } else if (record.state === "resolved" && !record.clearedAt) {
        await this.clear(record);
        cleared++;
      }
    }
    return { pushed, cleared };
  }

  private heartbeatKey() {
    return "attention/heartbeat";
  }

  async beat() {
    const options = this.heartbeatOptions;
    if (!options) return;
    const now = this.now();
    const previous = await this.records.get<HeartbeatRecord>(this.heartbeatKey());
    const staleAfterMs = options.staleAfterMs ?? DEFAULT_HEARTBEAT_STALE_MS;
    const firstBeat = !this.heartbeatStarted;
    this.heartbeatStarted = true;
    const newGap: ServiceGap | undefined = firstBeat && previous?.state === "running" &&
        now - previous.lastBeatAt > staleAfterMs
      ? {
        id: `hbg_${createHash("sha256").update(`${options.liaisonID}\0${previous.startedAt}\0${previous.lastBeatAt}`) // stable per outage
          .digest("hex").slice(0, 32)}`,
        from: previous.lastBeatAt,
        to: now,
        detectedAt: now,
      }
      : undefined;
    const record: HeartbeatRecord = {
      schemaVersion: ATTENTION_SCHEMA,
      id: heartbeatID(options.liaisonID),
      kind: "service-heartbeat",
      liaisonID: options.liaisonID,
      sessionID: options.sessionID,
      state: "running",
      startedAt: options.startedAt,
      lastBeatAt: now,
      updatedAt: now,
      service: { pid: options.pid, version: options.version, directory: options.directory },
      lastGap: newGap ?? previous?.lastGap,
    };
    await this.serialized("heartbeat", async () => this.records.set(this.heartbeatKey(), record));
    if (newGap) {
      await this.raise({
        kind: "service-gap",
        subject: options.liaisonID,
        key: `${newGap.from}:${newGap.to}`,
        sessionID: options.sessionID,
        title: "Firstmate: OC2 attention gap",
        body: `The OpenCode service/liaison heartbeat was stale from ${new Date(newGap.from).toISOString()} ` +
          `until ${new Date(newGap.to).toISOString()}. Native attention could not be delivered while the service was down.`,
        attention: true,
      });
    }
    return { record, gap: newGap };
  }

  async heartbeatStatus(): Promise<HeartbeatStatus | undefined> {
    const options = this.heartbeatOptions;
    if (!options) return;
    const record = await this.records.get<HeartbeatRecord>(this.heartbeatKey());
    if (!record) return;
    const now = this.now();
    const staleAfterMs = options.staleAfterMs ?? DEFAULT_HEARTBEAT_STALE_MS;
    return {
      ...record,
      freshness: record.state === "stopped" ? "stopped" : now - record.lastBeatAt <= staleAfterMs ? "fresh" : "stale",
      observedAt: now,
      staleAfterMs,
    };
  }

  async stop() {
    const options = this.heartbeatOptions;
    if (!options) return;
    const record = await this.records.get<HeartbeatRecord>(this.heartbeatKey());
    if (!record) return;
    const now = this.now();
    await this.serialized("heartbeat", async () => this.records.set(this.heartbeatKey(), {
      ...record, state: "stopped", stoppedAt: now, updatedAt: now,
    } satisfies HeartbeatRecord));
  }
}
