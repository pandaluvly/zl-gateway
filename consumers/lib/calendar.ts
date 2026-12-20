// Tạo sự kiện Google Calendar (events.insert) bằng fetch. Lỗi chỉ có "HTTP <status>", "network" hoặc "timeout":
// không đưa access token, nội dung sự kiện hay thân phản hồi vào thông báo.
//
// Idempotent: id sự kiện do ta đặt, suy ra từ id việc (Calendar cho client đặt `id`, base32hex [a-v0-9], 5–1024 ký tự).
// Bấm "Tạo lịch" hai lần (hoặc hai lượt bot chạy chồng) cùng gửi một id; lần sau Calendar trả 409 ⇒ coi như đã có.
import type { FetchFn } from "./gateway.js";
import { toVnIso } from "./vnTime.js";

export const CALENDAR_TIME_ZONE = "Asia/Ho_Chi_Minh";
const CALENDAR_API = "https://www.googleapis.com/calendar/v3/calendars";
const BASE32HEX = "0123456789abcdefghijklmnopqrstuv";

export class CalendarError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = "CalendarError";
  }
}

/** base32hex không đệm (chữ thường) của chuỗi UTF-8. */
function base32hex(value: string): string {
  let bits = 0;
  let acc = 0;
  let out = "";
  for (const byte of Buffer.from(value, "utf8")) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32HEX[(acc >>> (bits - 5)) & 31];
      bits -= 5;
    }
    acc &= (1 << bits) - 1;
  }
  if (bits > 0) out += BASE32HEX[(acc << (5 - bits)) & 31];
  return out;
}

/**
 * Id sự kiện cố định cho một việc: `gt` + base32hex("task-<id>"). Luôn hợp lệ (≥ 5 ký tự, chỉ [a-v0-9]).
 * Tiền tố không dùng `z`: bảng base32hex chỉ có a–v, Calendar từ chối id có chữ ngoài bảng (400).
 */
export function calendarEventId(taskId: string): string {
  return `gt${base32hex(`task-${taskId}`)}`;
}

export type CalendarEventInput = Readonly<{
  accessToken: string;
  calendarId: string;
  /** Id việc ở gateway: quyết định id sự kiện (chống tạo trùng). */
  taskId: string;
  summary: string;
  description: string;
  start: Date;
  end: Date;
  fetch?: FetchFn;
  timeoutMs?: number;
}>;

/** Tạo sự kiện; trả id sự kiện (id cố định của ta). 409 (đã tạo trước đó) cũng là thành công. */
export async function createCalendarEvent(input: CalendarEventInput): Promise<string> {
  const eventId = calendarEventId(input.taskId);
  const body = {
    id: eventId,
    summary: input.summary,
    description: input.description,
    start: { dateTime: toVnIso(input.start), timeZone: CALENDAR_TIME_ZONE },
    end: { dateTime: toVnIso(input.end), timeZone: CALENDAR_TIME_ZONE },
    reminders: { useDefault: true },
  };
  let response: Response;
  try {
    response = await (input.fetch ?? fetch)(`${CALENDAR_API}/${encodeURIComponent(input.calendarId)}/events`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${input.accessToken}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(input.timeoutMs ?? 20_000),
    });
  } catch (error) {
    const reason = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError") ? "timeout" : "network";
    throw new CalendarError(`Calendar events.insert failed: ${reason}`);
  }
  // Không đọc thân lỗi hay thân thành công: chỉ cần mã HTTP.
  await response.body?.cancel().catch(() => undefined);
  if (response.status === 409) return eventId;
  if (!response.ok) throw new CalendarError(`Calendar events.insert failed: HTTP ${response.status}`, response.status);
  return eventId;
}
