// Phát sự kiện từ job sau khi tin Telegram đã gửi (spec 2026-12-17 §3). Lỗi phát KHÔNG làm hỏng job: chỉ đếm.
// - thành công ⇒ event_ok; 403 (key chưa có quyền phát) ⇒ event_off, cảnh báo một lần mỗi lượt và không gọi lại trong lượt;
// - lỗi khác (mạng, 4xx/5xx, thân sai dạng) ⇒ event_fail, log tên lỗi và thông báo của lib (không nội dung, không key).
// `summary` là chữ đã gửi Telegram (đã qua Claude), cắt 4.000 ký tự; không bao giờ thêm nguyên văn tin Zalo.
import { logger } from "../../src/logger.js";
import { EVENT_SUMMARY_MAX, EVENT_TITLE_MAX, GatewayError, type EmitEventInput, type GatewayClient } from "./gateway.js";
import { clampChars } from "./reply.js";

export type EventCounts = Readonly<{ ok: number; fail: number; off: number }>;

/** Một sự kiện chưa gắn `source` (sink gắn tên job). */
export type JobEvent = Omit<EmitEventInput, "source">;

/** Cắt chữ cho vừa trường của sự kiện (theo code point, không tách cặp surrogate). */
export const eventSummary = (text: string): string => clampChars(text, EVENT_SUMMARY_MAX);
export const eventTitle = (text: string): string => clampChars(text.replace(/\s+/g, " ").trim(), EVENT_TITLE_MAX).trim();

export type EventSink = Readonly<{
  /** Không bao giờ ném lỗi. */
  emit: (event: JobEvent) => Promise<void>;
  counts: () => EventCounts;
  /** `event_ok=N event_fail=N event_off=N` cho dòng Kuma cuối. */
  summary: () => string;
}>;

export function createEventSink(gateway: Pick<GatewayClient, "emitEvent">, source: string): EventSink {
  let ok = 0;
  let fail = 0;
  let off = 0;
  return {
    emit: async (event) => {
      // Key không có quyền: lượt này không gọi thêm, chỉ đếm.
      if (off > 0) {
        off += 1;
        return;
      }
      try {
        await gateway.emitEvent({
          ...event,
          source,
          title: eventTitle(event.title),
          ...(event.summary === undefined ? {} : { summary: eventSummary(event.summary) }),
        });
        ok += 1;
      } catch (error) {
        if (error instanceof GatewayError && error.status === 403) {
          off += 1;
          logger.warn(`${source} events off: key has no emit permission`, { type: event.type });
          return;
        }
        fail += 1;
        logger.warn(`${source} event emit failed`, {
          type: event.type,
          error: error instanceof Error ? error.name : "Error",
          detail: error instanceof Error ? error.message : "unknown error",
        });
      }
    },
    counts: () => ({ ok, fail, off }),
    summary: () => `event_ok=${ok} event_fail=${fail} event_off=${off}`,
  };
}

/** Sink rỗng khi job dừng trước lúc có gateway (env sai…). */
export const NO_EVENTS = "event_ok=0 event_fail=0 event_off=0";
