// Danh sách đóng các thao tác thường (spec 2026-12-22 Phần B, B3) và luật tham số của từng loại.
// Thêm loại ở đây là mở thêm quyền ghi trên tài khoản Zalo thật: phải có trong spec.
import { z } from "zod";

const text = (max: number) => z.string().trim().min(1).max(max);
const msgId = z.string().min(1).max(200);
const zaloId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const futureLimitMs = 400 * 24 * 60 * 60_000;
const time = z.iso.datetime({ offset: true });
const none = z.strictObject({});

/** Tên cảm xúc ở API ↔ mã của Zalo (Reactions của zca-js 2.4.0). `none` gỡ cảm xúc của mình. */
export const REACTION_ICONS = {
  heart: "/-heart", like: "/-strong", haha: ":>", wow: ":o", cry: ":-((", angry: ":-h", none: "",
} as const;
export const MUTE_DURATIONS = { "1h": 3600, "4h": 14_400, until_8am: "until8AM", forever: -1 } as const;
export const REMINDER_REPEAT = { none: 0, daily: 1, weekly: 2, monthly: 3 } as const;

type Scope = "thread" | "group" | "account";
type Definition = Readonly<{ scope: Scope; params: z.ZodType }>;

const pollRef = z.strictObject({ poll_msg_id: msgId });
const reminder = { title: text(200), start_at: time, repeat: z.enum(Object.keys(REMINDER_REPEAT) as [keyof typeof REMINDER_REPEAT]).default("none"),
  emoji: z.string().min(1).max(8).optional() };
const quick = { keyword: z.string().regex(/^[\p{L}\p{N}_-]{1,30}$/u), text: text(1000) };

export const ACTIONS = {
  "poll.create": { scope: "group", params: z.strictObject({
    question: text(200),
    options: z.array(text(100)).min(2).max(30).refine((items) => new Set(items).size === items.length, "options must be different"),
    expires_at: time.optional(),
    multiple: z.boolean().default(false),
    allow_add_option: z.boolean().default(false),
    hide_results_until_vote: z.boolean().default(false),
    anonymous: z.boolean().default(false),
  }) },
  "poll.vote": { scope: "group", params: z.strictObject({ poll_msg_id: msgId, option_ids: z.array(z.int().min(0).max(2 ** 40)).min(1).max(30) }) },
  "poll.lock": { scope: "group", params: pollRef },
  "poll.add_options": { scope: "group", params: z.strictObject({ poll_msg_id: msgId, options: z.array(text(100)).min(1).max(10) }) },
  "poll.share": { scope: "group", params: pollRef },
  "reminder.create": { scope: "thread", params: z.strictObject(reminder) },
  "reminder.edit": { scope: "thread", params: z.strictObject({ reminder_id: zaloId, ...reminder }) },
  "reminder.remove": { scope: "thread", params: z.strictObject({ reminder_id: zaloId }) },
  "note.create": { scope: "group", params: z.strictObject({ text: text(2000), pin: z.boolean().default(false) }) },
  "note.edit": { scope: "group", params: z.strictObject({ note_id: zaloId, text: text(2000), pin: z.boolean().default(false) }) },
  "reaction.add": { scope: "thread", params: z.strictObject({ msg_id: msgId, icon: z.enum(Object.keys(REACTION_ICONS) as [keyof typeof REACTION_ICONS]) }) },
  "message.undo": { scope: "thread", params: z.strictObject({ outbox_id: z.string().regex(/^[1-9]\d{0,17}$/) }) },
  "message.delete_for_me": { scope: "thread", params: z.strictObject({ msg_id: msgId }) },
  "conversation.pin": { scope: "thread", params: none },
  "conversation.unpin": { scope: "thread", params: none },
  "conversation.mute": { scope: "thread", params: z.strictObject({ duration: z.enum(Object.keys(MUTE_DURATIONS) as [keyof typeof MUTE_DURATIONS]) }) },
  "conversation.unmute": { scope: "thread", params: none },
  "conversation.archive": { scope: "thread", params: none },
  "conversation.unarchive": { scope: "thread", params: none },
  "conversation.mark_unread": { scope: "thread", params: none },
  "conversation.mark_read": { scope: "thread", params: none },
  // Nhãn: bộ nhãn chứa mã của mọi cuộc chat, nên chỉ key phạm vi tất cả.
  "label.add": { scope: "group", params: z.strictObject({ label_id: z.int().min(0).max(2 ** 40), replace: z.boolean().default(false) }) },
  "label.remove": { scope: "group", params: z.strictObject({ label_id: z.int().min(0).max(2 ** 40) }) },
  "quick_message.add": { scope: "account", params: z.strictObject(quick) },
  "quick_message.update": { scope: "account", params: z.strictObject({ item_id: z.int().min(1).max(2 ** 40), ...quick }) },
  "quick_message.remove": { scope: "account", params: z.strictObject({ item_id: z.int().min(1).max(2 ** 40) }) },
  // Việc nặng (src/actions/heavy.ts). `confirm.test` không đổi gì trên Zalo: để người cài thử kênh xác nhận.
  "confirm.test": { scope: "account", params: none },
} as const satisfies Record<string, Definition>;

export type ActionName = keyof typeof ACTIONS;
export const ACTION_NAMES = Object.keys(ACTIONS) as ActionName[];
export const isActionName = (name: string): name is ActionName => Object.hasOwn(ACTIONS, name);

/** Kiểm tham số; trả tham số sạch (đã cắt khoảng trắng, đủ mặc định) hoặc lý do sai. */
export function parseParams(action: ActionName, params: unknown, now = Date.now()): { ok: true; params: Record<string, unknown> } | { ok: false; reason: string } {
  const parsed = ACTIONS[action].params.safeParse(params ?? {});
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return { ok: false, reason: `${issue?.path.join(".") || "params"}: ${issue?.message ?? "invalid"}` };
  }
  const clean = parsed.data as Record<string, unknown>;
  for (const field of ["expires_at", "start_at"]) {
    if (typeof clean[field] !== "string") continue;
    const at = Date.parse(clean[field]);
    if (field === "expires_at" && at <= now) return { ok: false, reason: "expires_at must be in the future" };
    if (at > now + futureLimitMs) return { ok: false, reason: `${field} is too far ahead` };
  }
  return { ok: true, params: clean };
}

/** Thao tác người khác trong cuộc chat thấy được: cần có người nhắn trong 30 ngày, như gửi tin. Khoá poll, xoá nhắc hẹn, thu hồi thì không cần: đó là dọn dẹp. */
const OUTWARD: ReadonlySet<ActionName> = new Set<ActionName>(["poll.create", "poll.vote", "poll.add_options", "poll.share",
  "reminder.create", "reminder.edit", "note.create", "note.edit", "reaction.add"]);
export const isOutward = (action: ActionName): boolean => OUTWARD.has(action);

export const isLabelAction = (action: ActionName): action is "label.add" | "label.remove" => action === "label.add" || action === "label.remove";

export const scopeOf = (action: ActionName): Scope => ACTIONS[action].scope;
