// Việc có đọc lại (nhóm, bạn bè, hội thoại, hồ sơ): một chỗ chọn đúng module, để lúc tạo nháp, lúc xin và lúc chạy không lệch nhau.
import { isAccountAction, planAccount, type AccountActionName, type AccountTarget, type Chat, type MessageOf } from "./account.js";
import { isFriendAction, planFriend, type FriendActionName, type FriendTarget } from "./friends.js";
import { isGroupAction, planGroup, type GroupActionName, type GroupTarget } from "./groups.js";
import { isMessageAction, planMessages, type MessageActionName, type MessagesOf, type MessagesTarget } from "./messages.js";
import type { CheckedPlan, PeopleOf, PlanRead } from "./plan.js";

export type CheckedActionName = GroupActionName | FriendActionName | AccountActionName | MessageActionName;
export type CheckedTarget = GroupTarget | FriendTarget | AccountTarget | MessagesTarget;
export const isCheckedAction = (action: string): action is CheckedActionName => isGroupAction(action) || isFriendAction(action) || isAccountAction(action) || isMessageAction(action);

/** Thứ bị đổi: lần ghi treo chặn các lần sau trên cùng thứ đó. */
export const writeKeyOf = (action: CheckedActionName, params: Record<string, unknown>, threadId: string | null): string =>
  isMessageAction(action) ? `messages:${threadId}` : isFriendAction(action) ? `friend:${String(params.uid)}` : isAccountAction(action) ? (action.startsWith("profile.") ? "profile" : `conversation:${threadId}`)
    : action === "group.create" ? "group:new" : `group:${threadId}`;

/** `stored`: `target` chủ tài khoản đã đồng ý, chỉ có lúc chạy. */
export type CheckedDeps = Readonly<{ read: PlanRead; peopleOf: PeopleOf; messageOf: MessageOf; messagesOf: MessagesOf; ownId: string; stored?: unknown; running?: boolean; recheckMs?: number }>;

export const planChecked = (action: CheckedActionName, params: Record<string, unknown>, chat: Chat | null, deps: CheckedDeps): Promise<CheckedPlan<CheckedTarget>> =>
  isMessageAction(action) ? planMessages(action, params, chat, { ...deps, writeKey: writeKeyOf(action, params, chat?.id ?? null) })
    : isGroupAction(action) ? planGroup(action, params, chat?.id ?? null, deps)
    : isFriendAction(action) ? planFriend(action, params, deps)
      : planAccount(action, params, chat, { ...deps, writeKey: writeKeyOf(action, params, chat?.id ?? null) });
