// Hội thoại và hồ sơ (spec 2026-12-24 B4 §6), thu hồi tin gõ tay (spec 2026-12-28): thu hồi tin, xoá cuộc chat, tự xoá tin, tên, ngày sinh, giới tính, tiểu sử, hiện đang online. Đều là việc nặng.
import type { ZaloThreadKind } from "../zalo/client.js";
import { PlanError, record, settle, type Checked, type CheckedPlan, type PlanRead } from "./plan.js";
import { oneLine } from "./text.js";

export const ACCOUNT_ACTIONS = ["message.recall", "conversation.delete", "conversation.auto_delete", "profile.update", "profile.bio", "profile.show_online"] as const;
export type AccountActionName = (typeof ACCOUNT_ACTIONS)[number];
export const isAccountAction = (action: string): action is AccountActionName => (ACCOUNT_ACTIONS as readonly string[]).includes(action);

const DAY_MS = 86_400_000;
/** Đủ để nhận ra tin nào; tin dài vẫn phải thu hồi được. */
const EXCERPT = 300;
const WORDLESS: ReadonlyMap<string | null, string> = new Map([["chat.photo", "ảnh"], ["share.file", "file"], ["chat.video.msg", "video"], ["chat.voice", "tin thoại"], ["chat.sticker", "sticker"], ["chat.gif", "ảnh động"]]);
export const AUTO_DELETE = { off: 0, "1d": DAY_MS, "7d": 7 * DAY_MS, "14d": 14 * DAY_MS } as const;
export const GENDERS = { male: 0, female: 1 } as const;
type Gender = keyof typeof GENDERS;
/** Chỉ nhận khoá có thật trong bảng: `constructor`, `__proto__` không ra được giá trị lạ. */
const autoDeleteMs = (after: unknown): number | undefined => typeof after === "string" && Object.hasOwn(AUTO_DELETE, after) ? AUTO_DELETE[after as keyof typeof AUTO_DELETE] : undefined;

export type ConversationTarget = { kind: "conversation"; last_message?: { msg_id: string; ts: string }; auto_delete_ms?: number };
/** Tin sẽ thu hồi, như chủ tài khoản đọc trong tin xác nhận. `text`: phần đầu, null khi tin không có chữ. */
export type OwnMessageTarget = { kind: "own_message"; msg_id: string; ts: string; type: string | null; text: string | null };
/** Chỉ những mục thao tác này dựa vào. `updateProfile` ghi đè cả ba mục đầu nên luôn đi cùng nhau. */
export type ProfileState = { name?: string; birthday?: string; gender?: Gender; bio?: string; show_online?: boolean };
export type ProfileTarget = { kind: "profile"; before: ProfileState; after: ProfileState };
export type AccountTarget = ConversationTarget | OwnMessageTarget | ProfileTarget;
export type AccountResult = { changed: boolean; verified?: boolean };

/** Tin cuối của cuộc chat (`msgId` null) hay đúng một tin; null: không có, hoặc thiếu mã để xoá. */
export type LastMessage = Readonly<{ msg_id: string; cli_msg_id: string; sender_uid: string; ts: Date; type: string | null; text: string | null; recalled_at: Date | null }>;
export type MessageOf = (threadId: string, msgId: string | null) => Promise<LastMessage | null>;
export type Chat = Readonly<{ id: string; type: ZaloThreadKind }>;

type Plan = CheckedPlan<AccountTarget, AccountResult>;
const flag = (value: unknown): boolean | null => value === true || value === 1 ? true : value === false || value === 0 ? false : null;

/** 0: đang tắt (Zalo chỉ liệt kê cuộc chat đang bật). null: không đọc được. */
async function readAutoDelete(read: PlanRead, chat: Chat): Promise<number | null> {
  const { convers } = record(await read({ name: "getAutoDeleteChat" }));
  if (!Array.isArray(convers)) return null;
  const found = convers.map(record).find((item) => String(item.destId) === chat.id && flag(item.isGroup) === (chat.type === "group"));
  if (!found) return 0;
  return typeof found.ttl === "number" && Number.isSafeInteger(found.ttl) && found.ttl >= 0 ? found.ttl : null;
}

type Identity = { name: string; birthday: string; gender: Gender };
const readAccount = async (read: PlanRead): Promise<Record<string, unknown>> => record(record(await read({ name: "fetchAccountInfo" })).profile);

/** Đủ ba mục mới sửa được: thiếu mục nào thì lần ghi sẽ xoá mất mục đó. */
function parseIdentity(profile: Record<string, unknown>): Identity | null {
  const born = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(String(profile.sdob));
  const gender = (Object.keys(GENDERS) as Gender[]).find((key) => GENDERS[key] === profile.gender);
  if (typeof profile.zaloName !== "string" || profile.zaloName === "" || !born || !gender) return null;
  return { name: profile.zaloName, birthday: `${born[3]}-${born[2]}-${born[1]}`, gender };
}

const parseBio = (profile: Record<string, unknown>): string | null => typeof profile.status === "string" ? profile.status : null;
const readShowOnline = async (read: PlanRead): Promise<boolean | null> => flag(record(await read({ name: "getSettings" })).show_online_status);

const same = (left: ProfileState, right: ProfileState): boolean => {
  const key = ({ name, birthday, gender, bio, show_online: online }: ProfileState) => JSON.stringify([name?.normalize("NFC") ?? null, birthday ?? null, gender ?? null, bio?.normalize("NFC").trim() ?? null, online ?? null]);
  return key(left) === key(right);
};

export async function planAccount(action: AccountActionName, params: Record<string, unknown>, chat: Chat | null,
  deps: Readonly<{ read: PlanRead; messageOf: MessageOf; writeKey: string; ownId: string; stored?: unknown; running?: boolean; recheckMs?: number }>): Promise<Plan> {
  const { read, writeKey, running = false, recheckMs = 5_000 } = deps;
  const need = <T>(value: T | null, what = "Zalo did not answer in a form the gateway understands"): T => {
    if (value === null) throw new PlanError("not_supported", what);
    return value;
  };
  const needChat = (): Chat => { if (!chat) throw new PlanError("invalid_params", "This action needs a chat"); return chat; };
  const profile = (before: ProfileState, after: ProfileState, call: Plan["call"], look: () => Promise<ProfileState | null>): Plan => {
    const done = same(before, after);
    if (done && !running) throw new PlanError("nothing_to_do", "The profile already has these values");
    return { target: { kind: "profile", before, after }, call: done ? null : call, writeKey, check: checkWith("profile", look, (now) => same(now, after)) };
  };
  const checkWith = <T>(what: "profile" | "conversation", look: () => Promise<T | null>, good: (value: T) => boolean) => async (): Promise<Checked<AccountResult>> => {
    const now = await settle(look, good, recheckMs);
    return { error: now === null ? `${what}_unverified` : good(now) ? null : `${what}_mismatch`, result: { changed: true } };
  };

  switch (action) {
    case "message.recall": {
      const { id, type } = needChat();
      const msgId = params.msg_id as string;
      const found = await deps.messageOf(id, msgId);
      if (!found) throw new PlanError("not_supported", "The gateway does not have this message with the ids Zalo needs");
      if (found.sender_uid !== deps.ownId) throw new PlanError("not_allowed", "Only a message sent by this account can be recalled");
      if (found.recalled_at) throw new PlanError("nothing_to_do", "This message is already recalled");
      // Gộp khoảng trắng rồi mới cắt: tin bị cắt luôn có dấu “…” để chủ tài khoản biết còn phần sau.
      const text = oneLine(found.text ?? "", EXCERPT) || null;
      return { target: { kind: "own_message", msg_id: found.msg_id, ts: found.ts.toISOString(), type: found.type, text }, writeKey,
        call: { name: "undo", threadId: id, kind: type, msgId: found.msg_id, cliMsgId: found.cli_msg_id },
        // Zalo báo lại việc thu hồi qua listener. Chưa thấy báo thì không nói chắc là đã xong.
        check: async (response, accepted) => {
          const now = await settle(() => deps.messageOf(id, msgId), (message) => message.recalled_at !== null, recheckMs);
          if (now?.recalled_at) return { error: null, result: { changed: true, verified: true } };
          const taken = accepted && [undefined, 0].includes(record(response).status as number | undefined);
          return taken ? { error: null, result: { changed: true, verified: false } } : { error: "conversation_unverified", result: { changed: true } };
        } };
    }
    case "conversation.delete": {
      const { id, type } = needChat();
      // Lúc chạy dùng đúng tin chủ tài khoản đã đồng ý: tin tới sau không bị xoá theo.
      const agreed = running ? record(record(deps.stored).last_message).msg_id : null;
      if (running && typeof agreed !== "string") throw new PlanError("invalid_params", "The stored message is not valid");
      const last = await deps.messageOf(id, running ? agreed as string : null);
      if (!last) throw new PlanError("not_supported", "The gateway has no message of this chat to delete up to");
      return { target: { kind: "conversation", last_message: { msg_id: last.msg_id, ts: last.ts.toISOString() } }, writeKey,
        call: { name: "deleteChat", threadId: id, kind: type, msgId: last.msg_id, cliMsgId: last.cli_msg_id, ownerId: last.sender_uid },
        // zca-js không ném lỗi khi Zalo trả `status` khác 0; chưa rõ nghĩa nên không báo xong.
        check: async (response, accepted) => accepted && [undefined, 0].includes(record(response).status as number | undefined) ? { error: null, result: { changed: true, verified: false } } : { error: "conversation_unverified", result: { changed: true } } };
    }
    case "conversation.auto_delete": {
      const { id, type } = needChat();
      const wanted = autoDeleteMs(params.after);
      if (wanted === undefined) throw new PlanError("invalid_params", "after is not valid");
      const now = need(await readAutoDelete(read, { id, type }));
      if (now === wanted && !running) throw new PlanError("nothing_to_do", "Auto-delete is already set this way");
      return { target: { kind: "conversation", auto_delete_ms: now }, writeKey,
        call: now === wanted ? null : { name: "updateAutoDeleteChat", threadId: id, kind: type, ttlMs: wanted },
        check: checkWith("conversation", () => readAutoDelete(read, { id, type }), (value) => value === wanted) };
    }
    case "profile.update": {
      const account = await readAccount(read);
      // Lần ghi cũng gửi phần kinh doanh, mà gateway không đọc được phần đó: tài khoản kinh doanh sẽ bị xoá trắng.
      if (record(account.bizPkg).pkgId !== 0) throw new PlanError("not_supported", "Only for accounts that are clearly not business accounts");
      const before = need(parseIdentity(account), "Zalo did not return the name, birthday and gender in full, so changing one could wipe another");
      const after: Identity = { name: params.name as string | undefined ?? before.name, birthday: params.birthday as string | undefined ?? before.birthday, gender: params.gender as Gender | undefined ?? before.gender };
      return profile(before, after, { name: "updateProfile", profileName: after.name, birthday: after.birthday, gender: GENDERS[after.gender] }, async () => parseIdentity(await readAccount(read)));
    }
    case "profile.bio": {
      const bio = need(parseBio(await readAccount(read)));
      return profile({ bio }, { bio: params.text as string }, { name: "updateProfileBio", text: params.text as string },
        async () => { const now = parseBio(await readAccount(read)); return now === null ? null : { bio: now }; });
    }
    case "profile.show_online": {
      const online = need(await readShowOnline(read));
      const show = params.show as boolean;
      return profile({ show_online: online }, { show_online: show }, { name: "updateShowOnline", show },
        async () => { const now = await readShowOnline(read); return now === null ? null : { show_online: now }; });
    }
  }
}

export function sameAccountTarget(stored: unknown, current: AccountTarget): boolean {
  const old = record(stored);
  if (old.kind !== current.kind) return false;
  if (current.kind === "profile") return same(record(old.before), current.before) && same(record(old.after), current.after);
  if (current.kind === "own_message") return old.msg_id === current.msg_id && old.type === current.type && old.text === current.text;
  return record(old.last_message).msg_id === current.last_message?.msg_id && old.auto_delete_ms === current.auto_delete_ms;
}

const two = (value: number): string => String(value).padStart(2, "0");
/** Giờ Việt Nam: 14:05, 24/12/2026. */
const vietnamTime = (iso: string): string => {
  const at = new Date(Date.parse(iso) + 7 * 3_600_000);
  return `${two(at.getUTCHours())}:${two(at.getUTCMinutes())}, ${two(at.getUTCDate())}/${two(at.getUTCMonth() + 1)}/${at.getUTCFullYear()}`;
};
const duration = (value: number): string => value === 0 ? "tắt" : value % DAY_MS === 0 ? `sau ${value / DAY_MS} ngày` : `sau ${Math.round(value / 60_000)} phút`;
const KEPT = "Bản lưu ở gateway vẫn còn.";

/** Các dòng cho tin xác nhận. */
export function describeAccount(action: AccountActionName, params: Record<string, unknown>, target: AccountTarget): string[] {
  if (target.kind === "own_message") {
    return [`THU HỒI TIN mình đã gửi lúc ${vietnamTime(target.ts)}.`,
      ...(target.text === null ? [`Loại tin: ${WORDLESS.get(target.type) ?? "tin không có chữ"}.`] : ["Nội dung:", `> ${target.text}`, ...(target.text.endsWith("…") ? ["(Tin có thể còn dài hơn, cả tin sẽ bị gỡ.)"] : [])]),
      "Mọi người trong cuộc chat sẽ không còn thấy tin này.", KEPT];
  }
  if (target.kind === "conversation") {
    if (action === "conversation.delete") return ["XOÁ CUỘC CHAT ở phía mình.", `Xoá tới tin lúc ${vietnamTime(target.last_message!.ts)}.`, "Người khác trong cuộc chat vẫn còn tin.", KEPT];
    const wanted = autoDeleteMs(params.after)!;
    return [wanted === 0 ? "TẮT tự xoá tin." : `TỰ XOÁ TIN ${duration(wanted)}, ở phía mọi người trong cuộc chat.`, `Đang là: ${duration(target.auto_delete_ms!)}.`,
      ...(wanted === 0 ? ["Tin đã bị xoá thì không lấy lại được."] : ["Có thể gồm cả tin cũ. Tin đã xoá thì không lấy lại được."]), KEPT];
  }
  const { before, after } = target;
  if (action === "profile.show_online") {
    return [after.show_online ? "HIỆN trạng thái đang online cho bạn bè." : "ẨN trạng thái đang online với bạn bè.", ...(after.show_online ? [] : ["Có thể mình cũng không thấy người khác đang online."])];
  }
  if (action === "profile.bio") {
    const quote = (text: string) => text.trim() === "" ? ["> (trống)"] : text.split("\n").map((line) => `> ${line}`);
    return ["Đổi tiểu sử, ai xem hồ sơ cũng thấy.", "Đang là:", ...quote(before.bio!), "Đổi thành:", ...quote(after.bio!)];
  }
  const date = (value: string) => value.split("-").reverse().join("/");
  const gender = (value: Gender) => value === "male" ? "nam" : "nữ";
  const lines = [
    // Hai dòng riêng: tên mới có dấu nháy hay mũi tên cũng không làm đọc nhầm đâu là tên cũ.
    ...(before.name === after.name ? [] : [`Tên đang là: “${oneLine(before.name!, 200)}”`, `Đổi tên thành: “${oneLine(after.name!, 200)}”`]),
    ...(before.birthday === after.birthday ? [] : [`Ngày sinh: ${date(before.birthday!)} → ${date(after.birthday!)}`]),
    ...(before.gender === after.gender ? [] : [`Giới tính: ${gender(before.gender!)} → ${gender(after.gender!)}`]),
  ];
  return ["Đổi hồ sơ Zalo, ai xem hồ sơ cũng thấy.", ...lines];
}
