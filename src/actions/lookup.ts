// Thứ thao tác trỏ tới mà gateway không lưu trong DB (nhắc hẹn, ghi chú, lựa chọn của poll): đọc từ Zalo lúc tạo nháp để
// người bấm thấy sẽ đụng vào gì, và đọc lại lúc chạy. Zalo dùng chung một lệnh xoá cho nhắc hẹn và ghi chú của nhóm
// (`board/topic/remove`), nên mã phải nằm đúng danh sách của đúng cuộc chat thì mới được chạy.
import type { ZaloReadCall, ZaloThreadKind } from "../zalo/client.js";
import { sameRule, type AutoReplyPlan, type AutoReplyTarget } from "./autoReplies.js";
import { sameAccountTarget } from "./account.js";
import type { CheckedTarget } from "./checked.js";
import { sameBankTarget } from "./bank.js";
import { sameFriendTarget } from "./friends.js";
import { sameGroupTarget } from "./groups.js";
import { sameMessagesTarget } from "./messages.js";
import type { CheckedPlan } from "./plan.js";
import { isLabelAction, type ActionName } from "./catalog.js";
import { parseLabels, planLabels, type LabelPlan, type LabelTarget } from "./labels.js";

/** Đọc Zalo qua hàng đợi chậm và các trần của B1. */
export type ZaloLookup = (call: ZaloReadCall) => Promise<unknown>;
/** Lưu ở cột `target` lúc tạo nháp; lúc chạy phải còn khớp. */
export type StoredTarget =
  | { kind: "reminder"; title: string | null; start_at: string | null }
  | { kind: "note"; title: string | null }
  | { kind: "poll_options"; options: { id: number; text: string }[] }
  | AutoReplyTarget
  | CheckedTarget
  | LabelTarget;
export type LookupResult = Readonly<{ target: StoredTarget; votedOptionIds?: readonly number[]; labels?: LabelPlan; autoReply?: AutoReplyPlan; checked?: CheckedPlan<CheckedTarget> }>;

/** Chỉ xét 50 mục đầu, như route đọc nhắc hẹn. */
const LOOKUP_COUNT = 50;
const NOTE = 1;

const record = (value: unknown): Record<string, unknown> => value !== null && typeof value === "object" ? value as Record<string, unknown> : {};
const title = (item: Record<string, unknown>): string | null => {
  let params = item.params;
  if (typeof params === "string") { try { params = JSON.parse(params); } catch { return null; } }
  const value = record(params).title;
  return typeof value === "string" ? value.slice(0, 2000) : null;
};

export const needsLookup = (action: ActionName): boolean =>
  action === "reminder.edit" || action === "reminder.remove" || action === "note.edit" || action === "poll.vote" || action === "poll.add_options" || isLabelAction(action);

/** null: không thấy trong cuộc chat này. Lỗi đọc Zalo thì ném tiếp, không coi là "không có". */
export async function lookUpTarget(
  action: ActionName, params: Record<string, unknown>, thread: Readonly<{ id: string; type: ZaloThreadKind }>, pollId: number | null, read: ZaloLookup,
): Promise<LookupResult | null> {
  switch (action) {
    case "reminder.edit":
    case "reminder.remove": {
      const list = await read({ name: "getListReminder", threadId: thread.id, kind: thread.type, page: 1, count: LOOKUP_COUNT });
      const found = (Array.isArray(list) ? list : []).map(record).find((item) => String(item.id ?? item.reminderId ?? "") === params.reminder_id);
      if (!found) return null;
      const start = Number(found.startTime);
      return { target: { kind: "reminder", title: title(found), start_at: Number.isFinite(start) && start > 0 && start < 8.64e15 ? new Date(start).toISOString() : null } };
    }
    case "note.edit": {
      const board = record(await read({ name: "getListBoard", groupId: thread.id, page: 1, count: LOOKUP_COUNT }));
      const found = (Array.isArray(board.items) ? board.items : []).map(record)
        .find((item) => item.boardType === NOTE && String(record(item.data).id ?? "") === params.note_id);
      return found ? { target: { kind: "note", title: title(record(found.data)) } } : null;
    }
    case "poll.vote":
    case "poll.add_options": {
      if (pollId === null) return null;
      const options = record(await read({ name: "getPollDetail", pollId })).options;
      if (!Array.isArray(options)) return null;
      const all = options.map(record).filter((item) => typeof item.option_id === "number" && typeof item.content === "string");
      const voted = all.filter((item) => item.voted === true).map((item) => item.option_id as number);
      const wanted = action === "poll.vote" ? params.option_ids as number[] : [];
      const chosen = wanted.map((id) => all.find((item) => item.option_id === id));
      if (chosen.some((item) => item === undefined)) return null;
      return { target: { kind: "poll_options", options: chosen.map((item) => ({ id: item!.option_id as number, text: item!.content as string })) }, votedOptionIds: voted };
    }
    case "label.add":
    case "label.remove": {
      const labels = parseLabels(await read({ name: "getLabels" }));
      const plan = labels ? planLabels(labels, action, thread.id, params.label_id as number) : null;
      return plan ? { target: plan.target, labels: plan } : null;
    }
    default: return null;
  }
}

/** So từng trường (jsonb của Postgres không giữ thứ tự khoá). */
export function sameTarget(stored: unknown, current: StoredTarget): boolean {
  const old = record(stored);
  if (old.kind !== current.kind) return false;
  if (current.kind === "poll_options") {
    const options = Array.isArray(old.options) ? old.options.map(record) : [];
    return options.length === current.options.length && current.options.every((option, index) => options[index]?.id === option.id && options[index]?.text === option.text);
  }
  // So cả nội dung: chưa chắc Zalo đổi `modified` ở mọi lần sửa.
  if (current.kind === "auto_reply") return old.rule_id === current.rule_id && old.modified === current.modified && sameRule(old.before, current.before);
  if (current.kind === "friend") return sameFriendTarget(stored, current);
  if (current.kind === "group") return sameGroupTarget(stored, current);
  if (current.kind === "messages") return sameMessagesTarget(stored, current);
  if (current.kind === "bank") return sameBankTarget(stored, current);
  if (current.kind === "conversation" || current.kind === "profile") return sameAccountTarget(stored, current);
  if (current.kind === "label") return old.label === current.label && old.current_label === current.current_label;
  if (old.title !== current.title) return false;
  return current.kind !== "reminder" || old.start_at === current.start_at;
}
