// Bạn bè (spec 2026-12-24 B4 §5). Mọi việc là việc nặng, trừ biệt danh: chỉ chủ tài khoản thấy biệt danh và sửa lại được.
// Không dựa vào is_requested, is_requesting của Zalo vì chưa rõ bên nào mời: lời mời đọc từ hai danh sách đã gửi và đã nhận.
import { PlanError, record, settle, type Checked, type CheckedPlan, type PeopleOf, type PlanRead } from "./plan.js";
import { oneLine } from "./text.js";
import { parseReceived } from "../zalo/friendRequests.js";

export const HEAVY_FRIEND_ACTIONS = ["friend.request", "friend.cancel_request", "friend.accept", "friend.reject", "friend.remove", "friend.block", "friend.unblock", "friend.hide_feed", "friend.show_feed"] as const;
export type HeavyFriendActionName = (typeof HEAVY_FRIEND_ACTIONS)[number];
export type FriendActionName = HeavyFriendActionName | "friend.set_alias" | "friend.remove_alias";
export const isFriendAction = (action: string): action is FriendActionName => action === "friend.set_alias" || action === "friend.remove_alias" || (HEAVY_FRIEND_ACTIONS as readonly string[]).includes(action);
export const IRREVERSIBLE_FRIEND_ACTIONS: ReadonlySet<HeavyFriendActionName> = new Set<HeavyFriendActionName>(["friend.reject", "friend.remove"]);

/** `state`: những gì Zalo đang ghi mà thao tác này dựa vào; đổi trước khi chạy thì không chạy. */
export type FriendTarget = { kind: "friend"; person: { id: string; name: string | null; known: boolean }; state: { friend?: boolean; sent?: boolean; received?: boolean; blocked?: boolean | null; alias?: string | null } };
/** `friend`: hai bên đã thành bạn, dù chỉ xin gửi lời mời. */
export type FriendResult = { changed: boolean; verified?: boolean; friend?: boolean };
type Names = ReadonlyMap<string, string | null>;

const nameIn = (item: Record<string, unknown>): string | null => {
  const name = item.displayName || item.zaloName;
  return typeof name === "string" ? name : null;
};

async function readFriend(read: PlanRead, uid: string): Promise<boolean | null> {
  const { is_friend: friend } = record(await read({ name: "getFriendRequestStatus", uid }));
  return friend === 1 ? true : friend === 0 ? false : null;
}

async function readSent(read: PlanRead): Promise<Names | null> {
  const sent = await read({ name: "getSentFriendRequest" });
  if (sent === null || typeof sent !== "object" || Array.isArray(sent)) return null;
  return new Map(Object.entries(sent).map(([uid, item]) => [uid, nameIn(record(item))]));
}

async function readReceived(read: PlanRead): Promise<Names | null> {
  const requests = parseReceived(await read({ name: "getFriendRecommendations" }));
  return requests && new Map(requests.map((item) => [item.uid, item.display_name ?? item.zalo_name]));
}

/** null: Zalo không ghi. */
async function readBlocked(read: PlanRead, uid: string): Promise<boolean | null> {
  const answer = record(await read({ name: "getUserInfo", uid }));
  for (const list of [record(answer.changed_profiles), record(answer.unchanged_profiles)]) {
    const { isBlocked } = record(list[uid] ?? list[`${uid}_0`]);
    if (isBlocked === true || isBlocked === 1) return true;
    if (isBlocked === false || isBlocked === 0) return false;
  }
  return null;
}

const ALIAS_PAGES = 5, ALIAS_COUNT = 200;
/** Biệt danh hiện tại; "" là không có. null: không đọc hết được. */
async function readAlias(read: PlanRead, uid: string): Promise<string | null> {
  for (let page = 1; page <= ALIAS_PAGES; page += 1) {
    const { items } = record(await read({ name: "getAliasList", page, count: ALIAS_COUNT }));
    if (!Array.isArray(items)) return null;
    const found = items.map(record).find((item) => String(item.userId) === uid);
    if (found) return typeof found.alias === "string" ? found.alias : null;
    if (items.length < ALIAS_COUNT) return "";
  }
  return null;
}

const UNVERIFIED: Checked<FriendResult> = { error: "friend_unverified", result: { changed: true } };
const DONE: Checked<FriendResult> = { error: null, result: { changed: true } };
/** Việc không có cách đọc lại: xong khi Zalo đã nhận lệnh, và nói rõ là chưa kiểm. Lệnh lỗi thì chưa rõ. */
const onlyAccepted = async (_: unknown, accepted: boolean): Promise<Checked<FriendResult>> => accepted ? { error: null, result: { changed: true, verified: false } } : UNVERIFIED;

export async function planFriend(action: FriendActionName, params: Record<string, unknown>, deps: Readonly<{ read: PlanRead; peopleOf: PeopleOf; ownId: string; running?: boolean; recheckMs?: number }>): Promise<CheckedPlan<FriendTarget, FriendResult>> {
  const { read, ownId, running = false, recheckMs = 5_000 } = deps;
  const uid = params.uid as string;
  if (uid === ownId) throw new PlanError("invalid_params", "uid must not be the account owner");
  const known = await deps.peopleOf([uid]);
  const need = <T>(value: T | null): T => {
    if (value === null) throw new PlanError("not_supported", "Zalo did not answer in a form the gateway understands");
    return value;
  };
  const requireNamed = (): void => { if (!oneLine(known.get(uid) ?? "", 60)) throw new PlanError("not_supported", "The gateway does not know this person's name, so the owner could not tell who it is"); };
  const requireKnown = (): void => { if (!known.has(uid)) throw new PlanError("invalid_params", "The gateway does not know this person"); };
  const plan = (state: FriendTarget["state"], call: CheckedPlan<FriendTarget>["call"], check: CheckedPlan<FriendTarget, FriendResult>["check"], live?: Names): CheckedPlan<FriendTarget, FriendResult> => {
    const name = known.get(uid) ?? live?.get(uid) ?? null;
    return { target: { kind: "friend", person: { id: uid, name: name === null ? null : oneLine(name, 60) || null, known: known.has(uid) }, state }, call, writeKey: `friend:${uid}`, check };
  };
  /** Đã đúng như muốn: lúc chạy thì thôi, lúc tạo nháp thì báo. */
  const already = (done: boolean, message: string): boolean => {
    if (done && !running) throw new PlanError("nothing_to_do", message);
    return done;
  };
  const checkWith = <T>(look: () => Promise<T | null>, good: (value: T) => boolean) => async (): Promise<Checked<FriendResult>> => {
    const now = await settle(look, good, recheckMs);
    return now === null ? UNVERIFIED : good(now) ? DONE : { error: "friend_mismatch", result: { changed: true } };
  };
  const isFriend = () => readFriend(read, uid);

  switch (action) {
    case "friend.request": {
      requireKnown();
      const friend = need(await isFriend());
      const sent = need(await readSent(read));
      const received = need(await readReceived(read));
      // Họ đã mời trước: Zalo coi lời mời này là đồng ý. Phải để chủ tài khoản đồng ý đúng việc đó.
      if (!friend && received.has(uid)) throw new PlanError("not_allowed", "This person already sent a friend request; use friend.accept");
      const done = already(friend || sent.has(uid), friend ? "Already friends" : "A friend request is already waiting");
      return plan({ friend, sent: sent.has(uid) }, done ? null : { name: "sendFriendRequest", uid, text: params.text as string },
        async () => {
          const now = await settle(async () => { const waiting = await readSent(read), friends = await isFriend(); return waiting === null || friends === null ? null : { waiting: waiting.has(uid), friends }; }, (state) => state.waiting || state.friends, recheckMs);
          if (now === null) return UNVERIFIED;
          // Chủ tài khoản chỉ đồng ý gửi lời mời: đã thành bạn thì phải nói rõ.
          if (now.friends) return { error: "friend_mismatch", result: { changed: true, friend: true } };
          return now.waiting ? DONE : { error: "friend_mismatch", result: { changed: true } };
        });
    }
    case "friend.cancel_request": {
      const sent = need(await readSent(read));
      const friend = need(await isFriend());
      if (friend) throw new PlanError("not_allowed", "Already friends; there is no request to cancel");
      const done = already(!sent.has(uid), "There is no request to cancel");
      return plan({ friend, sent: sent.has(uid) }, done ? null : { name: "undoFriendRequest", uid },
        checkWith(async () => { const now = await readSent(read), friends = await isFriend(); return now === null || friends === null ? null : { waiting: now.has(uid), friends }; }, (now) => !now.waiting && !now.friends), sent);
    }
    case "friend.accept":
    case "friend.reject": {
      const accept = action === "friend.accept";
      const received = need(await readReceived(read));
      const friend = need(await isFriend());
      const done = accept && already(friend, "Already friends");
      if (!done && !received.has(uid)) throw new PlanError("invalid_params", "This person has no friend request waiting");
      return plan({ friend, received: received.has(uid) }, done ? null : { name: accept ? "acceptFriendRequest" : "rejectFriendRequest", uid },
        accept ? checkWith(isFriend, (now) => now)
          : checkWith(async () => { const now = await readReceived(read), friends = await isFriend(); return now === null || friends === null ? null : { waiting: now.has(uid), friends }; }, (now) => !now.waiting && !now.friends), received);
    }
    case "friend.remove": {
      requireKnown();
      requireNamed();
      const friend = need(await isFriend());
      const done = already(!friend, "Not friends");
      return plan({ friend }, done ? null : { name: "removeFriend", uid }, checkWith(isFriend, (now) => !now));
    }
    case "friend.block":
    case "friend.unblock": {
      requireKnown();
      const block = action === "friend.block";
      if (block) requireNamed();
      const blocked = await readBlocked(read, uid);
      // Chưa rõ isBlocked là mình chặn họ hay họ chặn mình (spec §9): không dựa vào nó để bỏ qua lệnh hay để báo đã kiểm.
      return plan({ blocked }, { name: block ? "blockUser" : "unblockUser", uid }, onlyAccepted);
    }
    case "friend.hide_feed":
    case "friend.show_feed": {
      requireKnown();
      const friend = need(await isFriend());
      if (!friend) throw new PlanError("not_allowed", "Only for friends");
      return plan({ friend }, { name: "blockViewFeed", uid, hide: action === "friend.hide_feed" }, onlyAccepted);
    }
    case "friend.set_alias":
    case "friend.remove_alias": {
      requireKnown();
      const wanted = action === "friend.set_alias" ? params.alias as string : "";
      const friend = need(await isFriend());
      if (!friend) throw new PlanError("not_allowed", "Only for friends");
      const alias = need(await readAlias(read, uid));
      const done = already(alias === wanted, wanted === "" ? "There is no alias" : "Already this alias");
      return plan({ friend, alias: alias || null }, done ? null : wanted === "" ? { name: "removeFriendAlias", uid } : { name: "changeFriendAlias", uid, alias: wanted },
        checkWith(() => readAlias(read, uid), (now) => now === wanted));
    }
  }
}

export function sameFriendTarget(stored: unknown, current: FriendTarget): boolean {
  const key = (value: unknown): string => {
    const { person, state } = value as FriendTarget;
    return JSON.stringify([person.id, state.friend ?? null, state.sent ?? null, state.received ?? null, state.blocked ?? null, state.alias ?? null]);
  };
  return record(stored).kind === "friend" && key(stored) === key(current);
}

/** Các dòng cho tin xác nhận. */
export function describeFriend(action: HeavyFriendActionName, params: Record<string, unknown>, target: FriendTarget): string[] {
  const { id, name, known } = target.person;
  const who = `- ${name ?? "không rõ tên"} (mã …${id.slice(-6)})`;
  const stranger = known ? [] : ["Gateway chưa biết người này, tên do họ tự đặt."];
  switch (action) {
    case "friend.request": return ["Gửi lời mời kết bạn tới:", who, "Lời nhắn:", ...String(params.text).split("\n").map((line) => `> ${line}`)];
    case "friend.cancel_request": return ["Huỷ lời mời kết bạn đã gửi cho:", who, ...stranger];
    case "friend.accept": return ["Nhận lời mời kết bạn của:", who, ...stranger];
    case "friend.reject": return ["TỪ CHỐI lời mời kết bạn của:", who, ...stranger, "Muốn kết bạn thì phải mời lại."];
    case "friend.remove": return ["XOÁ KHỎI BẠN BÈ:", who, "Muốn làm bạn lại thì phải mời lại."];
    case "friend.block": return ["CHẶN người này, họ không nhắn được cho tài khoản này:", who];
    case "friend.unblock": return ["Bỏ chặn, người này nhắn được trở lại:", who];
    case "friend.hide_feed": return ["Không cho người này xem nhật ký:", who];
    case "friend.show_feed": return ["Cho người này xem nhật ký trở lại:", who];
  }
}
