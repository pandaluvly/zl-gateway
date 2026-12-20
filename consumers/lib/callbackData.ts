// callback_data của nút Telegram: một nguồn cho cả bên tạo nút (digest, alert, bot) và bên nhận (telegram-bot).
// Dạng `t:<id>:done|snooze` (việc), `e:<id>:create|dismiss` (hẹn), `o:<id>:send|ok|no|drop` (nháp trả lời, spec 2026-12-17 §5.4)
// và `r:<thread_id>` (chọn cuộc chat để soạn nháp khi /tl khớp nhiều). Telegram cho tối đa 64 byte:
// id ≤ 18 chữ số ⇒ ≤ 27 byte; thread_id chỉ nhận chữ số, ≤ 40 ⇒ ≤ 42 byte. Thread id không phải số thì không có nút (người gọi kiểm isThreadPickId).

import type { InlineKeyboard } from "./telegram.js";

export const TASK_ID = /^\d{1,18}$/;
/** Id thread Zalo đưa được vào nút chọn: chỉ chữ số (uid/groupId của Zalo là số), tối đa 40. */
export const THREAD_PICK_ID = /^\d{1,40}$/;

export type DraftAction = "send" | "ok" | "no" | "drop";

export type CallbackAction =
  | Readonly<{ scope: "t"; id: string; action: "done" | "snooze" }>
  | Readonly<{ scope: "e"; id: string; action: "create" | "dismiss" }>
  | Readonly<{ scope: "o"; id: string; action: DraftAction }>
  | Readonly<{ scope: "r"; id: string; action: "pick" }>;

const CALLBACK_DATA = /^(t|e|o):(\d{1,18}):(done|snooze|create|dismiss|send|ok|no|drop)$/;
const PICK_DATA = /^r:(\d{1,40})$/;
const MAX_BYTES = 64;

export const isTaskId = (value: string): boolean => TASK_ID.test(value);
export const isThreadPickId = (value: string): boolean => THREAD_PICK_ID.test(value);

/** Parse chặt: sai dạng hoặc sai cặp (`t:…:create`, `e:…:done`, `o:…:done`) ⇒ null. */
export function parseCallbackData(data: string | null | undefined): CallbackAction | null {
  if (typeof data !== "string" || Buffer.byteLength(data) > MAX_BYTES) return null;
  const pick = PICK_DATA.exec(data);
  if (pick?.[1] !== undefined) return { scope: "r", id: pick[1], action: "pick" };
  const match = CALLBACK_DATA.exec(data);
  if (!match) return null;
  const [, scope, id, action] = match as unknown as [string, "t" | "e" | "o", string, string];
  if (scope === "t" && (action === "done" || action === "snooze")) return { scope, id, action };
  if (scope === "e" && (action === "create" || action === "dismiss")) return { scope, id, action };
  if (scope === "o" && (action === "send" || action === "ok" || action === "no" || action === "drop")) return { scope, id, action };
  return null;
}

export function buildCallbackData(scope: "t", id: string, action: "done" | "snooze"): string;
export function buildCallbackData(scope: "e", id: string, action: "create" | "dismiss"): string;
export function buildCallbackData(scope: "o", id: string, action: DraftAction): string;
export function buildCallbackData(scope: "t" | "e" | "o", id: string, action: string): string {
  const data = `${scope}:${id}:${action}`;
  if (!isTaskId(id) || parseCallbackData(data) === null || Buffer.byteLength(data) > MAX_BYTES) throw new RangeError("invalid callback data");
  return data;
}

/** `r:<thread_id>`; thread id không phải số hoặc dài quá ⇒ RangeError (người gọi đã lọc bằng isThreadPickId). */
export function buildPickData(threadId: string): string {
  const data = `r:${threadId}`;
  if (!isThreadPickId(threadId) || Buffer.byteLength(data) > MAX_BYTES) throw new RangeError("invalid callback data");
  return data;
}

/** Một việc, một hàng nút [Xong] [Mai]; callback_data cùng dạng với digest (`t:<id>:done|snooze`). Dùng chung cho bot, digest và alert. */
export function buildTaskKeyboard(id: string): InlineKeyboard {
  return [[
    { text: "Xong", callback_data: buildCallbackData("t", id, "done") },
    { text: "Mai", callback_data: buildCallbackData("t", id, "snooze") },
  ]];
}
