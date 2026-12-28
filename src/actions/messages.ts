// Thu hồi và xoá tin đã có trong cuộc chat (spec 2026-12-28). Đều là việc nặng: chủ tài khoản đọc từng tin rồi mới đồng ý.
import type { ZaloActionCall, ZaloThreadKind } from "../zalo/client.js";
import { parseGroup } from "./groups.js";
import { PlanError, record, settle, type CallOutcome, type CheckedPlan, type PlanRead } from "./plan.js";
import { oneLine, vietnamTime } from "./text.js";

/** recall: tin của mình, mọi người không còn thấy. delete_for_me: tin của ai cũng được, chỉ mất ở phía mình. delete_for_all: tin người khác trong nhóm mình quản lý. */
export const MESSAGE_ACTIONS = ["message.recall", "message.delete_for_me", "message.delete_for_all"] as const;
export type MessageActionName = (typeof MESSAGE_ACTIONS)[number];
export const isMessageAction = (action: string): action is MessageActionName => (MESSAGE_ACTIONS as readonly string[]).includes(action);
export const MAX_MESSAGES = 20;

export type StoredMessage = Readonly<{ msg_id: string; cli_msg_id: string | null; sender_uid: string | null; sender_name: string | null; ts: Date; type: string | null; text: string | null; recalled_at: Date | null }>;
/** Tin trong đúng cuộc chat này; tin không có thì không có trong kết quả. */
export type MessagesOf = (threadId: string, msgIds: readonly string[]) => Promise<readonly StoredMessage[]>;

/** Như chủ tài khoản đọc trong tin xác nhận. `text`: phần đầu, null khi tin không có chữ. */
export type MessageItem = { msg_id: string; ts: string; mine: boolean; sender_name: string | null; type: string | null; text: string | null };
export type MessagesTarget = { kind: "messages"; items: MessageItem[] };
/** `no`: số thứ tự trong tin xác nhận. */
type Numbered = { no: number; msg_id: string; error?: string };
export type MessagesResult = { changed: boolean; verified: boolean; total: number; ok: Numbered[]; refused: Numbered[]; unknown: Numbered[]; skipped: Numbered[] };

/** Tin xác nhận phải hiện hết mọi tin, nên càng nhiều tin thì mỗi tin hiện càng ngắn. */
const excerptOf = (count: number): number => count === 1 ? 300 : count <= 5 ? 150 : 60;
const WORDLESS: ReadonlyMap<string | null, string> = new Map([["chat.photo", "ảnh"], ["share.file", "file"], ["chat.video.msg", "video"], ["chat.voice", "tin thoại"], ["chat.sticker", "sticker"], ["chat.gif", "ảnh động"], ["group.poll", "bình chọn"]]);

export async function planMessages(action: MessageActionName, params: Record<string, unknown>, chat: Readonly<{ id: string; type: ZaloThreadKind }> | null,
  deps: Readonly<{ read: PlanRead; messagesOf: MessagesOf; writeKey: string; ownId: string; recheckMs?: number }>): Promise<CheckedPlan<MessagesTarget, MessagesResult>> {
  if (!chat) throw new PlanError("invalid_params", "This action needs a chat");
  const { ownId, recheckMs = 5_000 } = deps;
  const ids = params.msg_ids;
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_MESSAGES || new Set(ids).size !== ids.length || ids.some((id) => typeof id !== "string")) throw new PlanError("invalid_params", "msg_ids is not valid");
  const found = [...await deps.messagesOf(chat.id, ids as string[])].sort((left, right) => left.ts.getTime() - right.ts.getTime() || (left.msg_id < right.msg_id ? -1 : 1));
  const list = (items: readonly { msg_id: string }[]) => items.map(({ msg_id: id }) => id).join(", ");
  const missing = (ids as string[]).filter((id) => !found.some((item) => item.msg_id === id));
  if (missing.length > 0) throw new PlanError("invalid_params", `Not a message of this chat: ${missing.join(", ")}`);
  const recalled = found.filter((item) => item.recalled_at);
  if (recalled.length > 0) throw new PlanError("invalid_params", `Already recalled: ${list(recalled)}`);
  const bare = found.filter((item) => !item.cli_msg_id || !item.sender_uid);
  if (bare.length > 0) throw new PlanError("not_supported", `The gateway does not have the ids Zalo needs for: ${list(bare)}`);
  const wrong = action === "message.recall" ? found.filter((item) => item.sender_uid !== ownId) : action === "message.delete_for_all" ? found.filter((item) => item.sender_uid === ownId) : [];
  if (wrong.length > 0) throw new PlanError("not_allowed", action === "message.recall" ? `Not sent by this account: ${list(wrong)}` : `Sent by this account, use message.recall: ${list(wrong)}`);

  if (action === "message.delete_for_all") {
    if (chat.type !== "group") throw new PlanError("invalid_params", "This action is only for groups");
    const group = parseGroup(await deps.read({ name: "getGroupInfo", groupId: chat.id }), chat.id);
    if (!group) throw new PlanError("not_supported", "Zalo did not describe this group in a form the gateway understands");
    if (group.ownerId !== ownId && !group.deputies.has(ownId)) throw new PlanError("not_allowed", "Only the owner or a deputy of this group can do this");
    if (found.some((item) => item.sender_uid === group.ownerId)) throw new PlanError("not_allowed", "A deputy cannot delete messages of the group owner");
  }

  const callOf = (item: StoredMessage): ZaloActionCall => {
    const base = { threadId: chat.id, kind: chat.type, msgId: item.msg_id, cliMsgId: item.cli_msg_id! };
    return action === "message.recall" ? { name: "undo", ...base }
      : action === "message.delete_for_me" ? { name: "deleteMessageForMe", ...base, uidFrom: item.sender_uid! }
        : { name: "deleteMessageForAll", threadId: chat.id, msgId: item.msg_id, cliMsgId: item.cli_msg_id!, uidFrom: item.sender_uid! };
  };
  const excerpt = excerptOf(found.length);
  return {
    target: { kind: "messages", items: found.map((item) => ({ msg_id: item.msg_id, ts: item.ts.toISOString(), mine: item.sender_uid === ownId,
      sender_name: item.sender_uid === ownId ? null : oneLine(item.sender_name ?? "", 30) || null, type: item.type, text: oneLine(item.text ?? "", excerpt) || null })) },
    call: null, batch: found.map(callOf), writeKey: deps.writeKey,
    check: async (answers) => {
      const outcomes = answers as readonly CallOutcome[];
      // Zalo báo lại việc thu hồi qua listener. Xoá ở phía mình thì không có gì để đọc lại.
      const tried = found.filter((_, index) => outcomes[index] && outcomes[index].kind !== "refused").map((item) => item.msg_id);
      const now = action === "message.delete_for_me" || tried.length === 0 ? null
        : await settle(() => deps.messagesOf(chat.id, tried), (items) => items.length === tried.length && items.every((item) => item.recalled_at), recheckMs);
      const gone = new Set((now ?? []).filter((item) => item.recalled_at).map((item) => item.msg_id));
      const result: MessagesResult = { changed: false, verified: false, total: found.length, ok: [], refused: [], unknown: [], skipped: [] };
      for (const [index, { msg_id: id }] of found.entries()) {
        const item: Numbered = { no: index + 1, msg_id: id };
        const outcome = outcomes[index];
        if (!outcome) result.skipped.push(item);
        else if (gone.has(id)) result.ok.push(item);
        else if (outcome.kind === "refused") result.refused.push({ ...item, error: outcome.code });
        // zca-js không ném lỗi khi Zalo trả `status` khác 0; chưa rõ nghĩa nên không báo xong.
        else if (outcome.kind === "answered" && [undefined, 0].includes(record(outcome.response).status as number | undefined)) result.ok.push(item);
        else result.unknown.push(item);
      }
      result.changed = result.ok.length + result.unknown.length > 0;
      result.verified = result.ok.length === found.length && result.ok.every(({ msg_id: id }) => gone.has(id));
      const error = result.unknown.length + result.skipped.length > 0 ? "messages_unverified" : result.refused.length === 0 ? null : result.ok.length > 0 ? "partial" : "refused";
      return { error, result };
    },
  };
}

export function sameMessagesTarget(stored: unknown, current: MessagesTarget): boolean {
  const { items } = record(stored);
  return Array.isArray(items) && items.length === current.items.length && current.items.every((item, index) => {
    const old = record(items[index]);
    return old.msg_id === item.msg_id && old.mine === item.mine && old.type === item.type && old.text === item.text && old.ts === item.ts;
  });
}

/** Các dòng cho tin xác nhận. */
export function describeMessages(action: MessageActionName, target: MessagesTarget): string[] {
  const { items } = target;
  const head = action === "message.recall" ? [`THU HỒI ${items.length} TIN của mình.`, "Mọi người trong cuộc chat sẽ không còn thấy."]
    : action === "message.delete_for_me" ? [`XOÁ ${items.length} TIN, chỉ mất ở phía mình.`, "Người khác trong cuộc chat vẫn thấy."]
      : [`XOÁ ${items.length} TIN CỦA NGƯỜI KHÁC cho cả nhóm.`, "Mọi người trong nhóm sẽ không còn thấy."];
  return [...head, ...items.flatMap((item, index) => [
    `${index + 1}. ${item.mine ? "Của mình" : `Của “${item.sender_name ?? "không rõ tên"}”`}, ${vietnamTime(item.ts)}`,
    `> ${item.text ?? `(${WORDLESS.get(item.type) ?? "tin không có chữ"})`}`,
  ]), ...(items.some((item) => item.text?.endsWith("…")) ? ["Tin có dấu … có thể còn dài hơn, cả tin sẽ bị gỡ."] : []), "Bản lưu ở gateway vẫn còn."];
}
