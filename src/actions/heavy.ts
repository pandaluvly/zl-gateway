// Việc nặng: chỉ chạy sau khi chủ tài khoản đồng ý ở kênh riêng (spec 2026-12-23 xác nhận việc nặng).
// Thêm loại nặng là thêm một dòng ở đây; thiếu câu mô tả thì không biên dịch được.
import { ACCOUNT_ACTIONS, describeAccount, type AccountActionName, type AccountTarget } from "./account.js";
import { BANK_ACTIONS, describeBank, type BankActionName, type BankTarget } from "./bank.js";
import { describeFriend, HEAVY_FRIEND_ACTIONS, IRREVERSIBLE_FRIEND_ACTIONS, type FriendTarget, type HeavyFriendActionName } from "./friends.js";
import { describeGroup, GROUP_ACTIONS, IRREVERSIBLE_GROUP_ACTIONS, type GroupActionName, type GroupTarget } from "./groups.js";
import { describeMessages, MESSAGE_ACTIONS, type MessageActionName, type MessagesTarget } from "./messages.js";
import { oneLine } from "./text.js";
import { describeAutoReply, type AutoReplyTarget } from "./autoReplies.js";
import type { ActionName } from "./catalog.js";

export type HeavyActionName = Extract<ActionName, "confirm.test" | "auto_reply.create" | "auto_reply.update" | GroupActionName | HeavyFriendActionName | AccountActionName | MessageActionName | BankActionName>;
type Heavy = Readonly<{
  /** Việc sắp làm và ai bị ảnh hưởng, mỗi ý một dòng. */
  describe: (params: Record<string, unknown>, target: unknown) => string[];
  irreversible: boolean;
}>;

const autoReply: Heavy = { describe: (_params, target) => describeAutoReply(target as AutoReplyTarget), irreversible: false };

const group = (action: GroupActionName): Heavy => ({ describe: (params, target) => describeGroup(action, params, target as GroupTarget), irreversible: IRREVERSIBLE_GROUP_ACTIONS.has(action) });
const friend = (action: HeavyFriendActionName): Heavy => ({ describe: (params, target) => describeFriend(action, params, target as FriendTarget), irreversible: IRREVERSIBLE_FRIEND_ACTIONS.has(action) });
const account = (action: AccountActionName): Heavy => ({ describe: (params, target) => describeAccount(action, params, target as AccountTarget), irreversible: action === "conversation.delete" });
const message = (action: MessageActionName): Heavy => ({ describe: (_params, target) => describeMessages(action, target as MessagesTarget), irreversible: true });
const bank = (action: BankActionName): Heavy => ({ describe: (_params, target) => describeBank(action, target as BankTarget), irreversible: action === "bank_card.send" });

const HEAVY: Readonly<Record<HeavyActionName, Heavy>> = {
  "confirm.test": { describe: () => ["Thử nút xác nhận. Không đổi gì trên Zalo."], irreversible: false },
  "auto_reply.create": autoReply,
  "auto_reply.update": autoReply,
  ...Object.fromEntries(GROUP_ACTIONS.map((action) => [action, group(action)])) as Record<GroupActionName, Heavy>,
  ...Object.fromEntries(HEAVY_FRIEND_ACTIONS.map((action) => [action, friend(action)])) as Record<HeavyFriendActionName, Heavy>,
  ...Object.fromEntries(ACCOUNT_ACTIONS.map((action) => [action, account(action)])) as Record<AccountActionName, Heavy>,
  ...Object.fromEntries(MESSAGE_ACTIONS.map((action) => [action, message(action)])) as Record<MessageActionName, Heavy>,
  ...Object.fromEntries(BANK_ACTIONS.map((action) => [action, bank(action)])) as Record<BankActionName, Heavy>,
};

export const isHeavy = (action: ActionName): action is HeavyActionName => Object.hasOwn(HEAVY, action);

export { oneLine };

export function summarize(item: { id: string; action: HeavyActionName; params: Record<string, unknown>; target?: unknown; thread_id: string | null; thread_name: string | null; thread_type: string | null }, keyName: string, minutes: number): string {
  const { describe, irreversible } = HEAVY[item.action];
  // Tên nhóm vừa đọc từ Zalo, không phải bản lưu có thể đã cũ.
  const live = item.target as { kind?: unknown; name?: unknown } | null | undefined;
  const threadName = live?.kind === "group" && typeof live.name === "string" ? live.name : item.thread_name;
  return confirmText({ id: item.id, lines: describe(item.params, item.target ?? null), irreversible, thread: item.thread_id === null ? null : { id: item.thread_id, name: threadName, type: item.thread_type }, keyName, minutes });
}

const MAX_DESCRIPTION = 3000;

/** Chủ tài khoản phải đọc được hết thứ mình đồng ý: không hiện hết trong một tin thì không xin. */
export class ConfirmTooLongError extends Error {
  override readonly name = "ConfirmTooLongError";
  constructor() { super("This action is too long to show in full to the account owner"); }
}

/** Mỗi dòng mô tả đều được làm sạch ở đây; không bao giờ cắt. */
export function confirmText(input: Readonly<{ id: string; lines: readonly string[]; irreversible: boolean; thread: Readonly<{ id: string; name: string | null; type: string | null }> | null; keyName: string; minutes: number }>): string {
  const lines = input.lines.map((item) => oneLine(item, Number.POSITIVE_INFINITY));
  // `length` đếm như Telegram (UTF-16), nên emoji không lọt trần 4096 của một tin.
  if (lines.join("\n").length > MAX_DESCRIPTION) throw new ConfirmTooLongError();
  const { thread } = input;
  // Hai nhóm có thể trùng tên: kèm đuôi mã để phân biệt.
  const place = thread === null ? "cả tài khoản" : `${thread.type === "group" ? "nhóm" : "chat với"} “${oneLine(thread.name ?? "không tên")}” (mã …${oneLine(thread.id).slice(-6)})`;
  return [
    `Cần xác nhận việc số ${input.id}`,
    "",
    ...lines,
    "",
    `Nơi: ${place}`,
    `App xin: ${oneLine(input.keyName)}`,
    ...(input.irreversible ? ["Không hoàn tác được."] : []),
    `Hết hạn sau ${input.minutes} phút.`,
  ].join("\n");
}
