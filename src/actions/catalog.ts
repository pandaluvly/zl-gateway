// Danh sách đóng các thao tác thường (spec 2026-12-22 Phần B, B3) và luật tham số của từng loại.
// Thêm loại ở đây là mở thêm quyền ghi trên tài khoản Zalo thật: phải có trong spec.
import { z } from "zod";
import { AUTO_DELETE, GENDERS } from "./account.js";
import { MAX_MESSAGES } from "./messages.js";
import { GROUP_SETTING_NAMES, type GroupSettingName } from "./groups.js";
import { AUDIENCES, AUTO_REPLY_ACTIONS, hasHiddenText, type Audience, type AutoReplyActionName } from "./autoReplies.js";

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

const messages = z.strictObject({ msg_ids: z.array(msgId).min(1).max(MAX_MESSAGES).refine((ids) => new Set(ids).size === ids.length, "must be different") });
const pollRef = z.strictObject({ poll_msg_id: msgId });
const reminder = { title: text(200), start_at: time, repeat: z.enum(Object.keys(REMINDER_REPEAT) as [keyof typeof REMINDER_REPEAT]).default("none"),
  emoji: z.string().min(1).max(8).optional() };
const quick = { keyword: z.string().regex(/^[\p{L}\p{N}_-]{1,30}$/u), text: text(1000) };

const clockTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "must be HH:mm");
// Ký tự ẩn hay đảo chiều chữ làm chủ tài khoản đọc một đằng, khách nhận một nẻo.
const visibleText = text(500).refine((value) => !hasHiddenText(value), "must not contain hidden characters");
const autoReply = { text: visibleText, from: clockTime, to: clockTime, audience: z.enum(Object.keys(AUDIENCES) as [Audience]),
  thread_ids: z.array(z.string().regex(/^\d{1,30}$/)).min(1).max(20).refine((ids) => new Set(ids).size === ids.length, "must be different").optional() };
const ruleId = { rule_id: z.int().min(1) };
type AutoReplyInput = { from?: string | undefined; to?: string | undefined; audience?: Audience | undefined; thread_ids?: string[] | undefined };
const checkAutoReplyInput = (value: AutoReplyInput, context: z.RefinementCtx): void => {
  const bad = (path: string, message: string) => context.addIssue({ code: "custom", path: [path], message });
  if ((value.from === undefined) !== (value.to === undefined)) bad("to", "from and to go together");
  else if (value.from !== undefined && value.to! <= value.from) bad("to", "must be later than from");
  const listed = value.audience === "only" || value.audience === "except";
  if (listed && !value.thread_ids) bad("thread_ids", "is required for this audience");
  if (!listed && value.thread_ids) bad("thread_ids", "is only for audience only or except");
};

// Quản lý nhóm (spec 2026-12-24 B4 §3).
const uid = z.string().regex(/^\d{1,30}$/);
const people = z.strictObject({ uids: z.array(uid).min(1).max(10).refine((ids) => new Set(ids).size === ids.length, "must be different") });
const lineOfText = text(100).refine((value) => !hasHiddenText(value) && !value.includes("\n"), "must be one line without hidden characters").transform((value) => value.normalize("NFC").replace(/\s+/gu, " "));
const groupSettings = z.strictObject(Object.fromEntries(GROUP_SETTING_NAMES.map((name) => [name, z.boolean().optional()])) as Record<GroupSettingName, z.ZodOptional<z.ZodBoolean>>)
  .refine((value) => Object.values(value).some((item) => item !== undefined), "nothing to change");

// Hồ sơ (spec B4 §6).
const lineUpTo = (max: number) => z.string().trim().max(max).refine((value) => !hasHiddenText(value) && !value.includes("\n"), "must be one line without hidden characters").transform((value) => value.normalize("NFC").replace(/\s+/gu, " "));
const birthday = z.iso.date().refine((value) => value >= "1900-01-01" && Date.parse(value) < Date.now(), "must be a past date");
const bankAccount = z.string().regex(/^[a-z0-9_-]{1,30}$/);
const bankAccountId = z.int().min(1);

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
  // Tin bất kỳ trong cuộc chat: việc nặng. `message.undo` ở trên chỉ gỡ tin do gateway gửi.
  "message.recall": { scope: "thread", params: messages },
  "message.delete_for_me": { scope: "thread", params: messages },
  "message.delete_for_all": { scope: "group", params: messages },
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
  // Trả lời tự động. create và update là việc nặng; tắt và xoá thì không, vì dừng nhắn phải luôn nhanh.
  "auto_reply.create": { scope: "account", params: z.strictObject(autoReply).superRefine(checkAutoReplyInput) },
  "auto_reply.update": { scope: "account", params: z.strictObject({ ...ruleId, enabled: z.boolean().optional(), text: autoReply.text.optional(), from: clockTime.optional(), to: clockTime.optional(),
    audience: autoReply.audience.optional(), thread_ids: autoReply.thread_ids }).superRefine(checkAutoReplyInput)
    .refine((value) => Object.keys(value).length > 1, "nothing to change") },
  "auto_reply.disable": { scope: "account", params: z.strictObject(ruleId) },
  "auto_reply.delete": { scope: "account", params: z.strictObject(ruleId) },
  // Mọi `group.*` là việc nặng.
  "group.create": { scope: "account", params: people.extend({ name: lineOfText }) },
  "group.rename": { scope: "group", params: z.strictObject({ name: lineOfText }) },
  "group.settings": { scope: "group", params: groupSettings },
  "group.add_members": { scope: "group", params: people },
  "group.invite": { scope: "group", params: z.strictObject({ uid }) },
  "group.remove_members": { scope: "group", params: people },
  "group.review_pending": { scope: "group", params: people.extend({ approve: z.boolean() }) },
  "group.add_deputies": { scope: "group", params: people },
  "group.remove_deputies": { scope: "group", params: people },
  "group.block_members": { scope: "group", params: people },
  "group.unblock_members": { scope: "group", params: people },
  "group.enable_link": { scope: "group", params: none },
  "group.disable_link": { scope: "group", params: none },
  // Không lùi lại được (spec B4 §4).
  "group.transfer_owner": { scope: "group", params: z.strictObject({ uid }) },
  "group.leave": { scope: "group", params: z.strictObject({ silent: z.boolean().default(false) }) },
  "group.disperse": { scope: "group", params: none },
  "group.upgrade_community": { scope: "group", params: none },
  // Bạn bè (spec B4 §5): việc nặng, trừ biệt danh.
  "friend.request": { scope: "account", params: z.strictObject({ uid, text: text(150).refine((value) => !hasHiddenText(value), "must not contain hidden characters") }) },
  "friend.cancel_request": { scope: "account", params: z.strictObject({ uid }) },
  "friend.accept": { scope: "account", params: z.strictObject({ uid }) },
  "friend.reject": { scope: "account", params: z.strictObject({ uid }) },
  "friend.remove": { scope: "account", params: z.strictObject({ uid }) },
  "friend.block": { scope: "account", params: z.strictObject({ uid }) },
  "friend.unblock": { scope: "account", params: z.strictObject({ uid }) },
  "friend.hide_feed": { scope: "account", params: z.strictObject({ uid }) },
  "friend.show_feed": { scope: "account", params: z.strictObject({ uid }) },
  "friend.set_alias": { scope: "account", params: z.strictObject({ uid, alias: lineOfText }) },
  "friend.remove_alias": { scope: "account", params: z.strictObject({ uid }) },
  // Hội thoại và hồ sơ (spec B4 §6): đều là việc nặng.
  "conversation.delete": { scope: "thread", params: none },
  "conversation.auto_delete": { scope: "thread", params: z.strictObject({ after: z.enum(Object.keys(AUTO_DELETE) as [keyof typeof AUTO_DELETE]) }) },
  "profile.update": { scope: "account", params: z.strictObject({ name: lineUpTo(40).refine((value) => value !== "", "must not be empty").optional(), birthday: birthday.optional(),
    gender: z.enum(Object.keys(GENDERS) as [keyof typeof GENDERS]).optional() }).refine((value) => Object.values(value).some((item) => item !== undefined), "nothing to change") },
  "profile.bio": { scope: "account", params: z.strictObject({ text: lineUpTo(200) }) },
  "profile.show_online": { scope: "account", params: z.strictObject({ show: z.boolean() }) },
  // Ảnh tải lên riêng: PUT /v1/actions/{id}/image.
  "profile.avatar": { scope: "account", params: none },
  "group.avatar": { scope: "group", params: none },
  // Ngân hàng: `account` là mã khai trong BANK_ACCOUNTS, không nhận số tài khoản.
  "bank_card.send": { scope: "thread", params: z.strictObject({ account: bankAccount }) },
  "bank_account.create": { scope: "account", params: z.strictObject({ account: bankAccount }) },
  "bank_account.update": { scope: "account", params: z.strictObject({ bank_account_id: bankAccountId, account: bankAccount }) },
  "bank_account.delete": { scope: "account", params: z.strictObject({ bank_account_id: bankAccountId }) },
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
  "reminder.create", "reminder.edit", "note.create", "note.edit", "reaction.add", "bank_card.send"]);
export const isOutward = (action: ActionName): boolean => OUTWARD.has(action);

export const isLabelAction = (action: ActionName): action is "label.add" | "label.remove" => action === "label.add" || action === "label.remove";

export const isAutoReplyAction = (action: ActionName): action is AutoReplyActionName => (AUTO_REPLY_ACTIONS as readonly string[]).includes(action);

export const scopeOf = (action: ActionName): Scope => ACTIONS[action].scope;
