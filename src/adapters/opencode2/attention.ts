import { Session } from "@opencode/schema/session";
import type { Plugin } from "@opencode/plugin";
import { Schema } from "effect";
import { Attention } from "../../domain/attention.ts";
import type { HeartbeatOptions } from "../../domain/attention.ts";
import type { Records } from "../../domain/fleet-records.ts";
import type { Serial } from "../../domain/serial.ts";

/** Bind durable attention to OpenCode's native push API; no other transport is used. */
export function createAttention(
  ctx: Plugin.Context,
  records: Records,
  serial: Serial,
  heartbeat?: HeartbeatOptions,
) {
  const sessionID = Schema.decodeUnknownSync(Session.ID);
  return new Attention(records, {
    async push(notification) {
      await ctx.experimental.push.send({ ...notification, sessionID: sessionID(notification.sessionID) });
    },
    async clear(ids) {
      await ctx.experimental.push.clear(ids);
    },
  }, { serial, heartbeat });
}

export function attentionHook(
  attention: Attention,
  report: (error: unknown) => void,
  accept?: (event: Parameters<Attention["observeNative"]>[0]) => boolean | Promise<boolean>,
) {
  return async (event: Parameters<Attention["observeNative"]>[0]) => {
    try {
      if (accept && !await accept(event)) return;
      await attention.observeNative(event);
    } catch (error) {
      report(error);
    }
  };
}
