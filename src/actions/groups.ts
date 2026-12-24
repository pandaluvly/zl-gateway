// Quản lý nhóm (spec 2026-12-24 B4 §3 và §4). Mọi việc ở đây là việc nặng: chủ tài khoản đồng ý rồi mới chạy.
// Đọc nhóm từ Zalo lúc tạo nháp và ngay trước khi chạy; sau khi ghi thì đọc lại để so. Hình dạng lạ hay thiếu thì không ghi.
import { isCompleteMemberList, listedMemberUids } from "../listener/groupMembers.js";
import type { ZaloActionCall, ZaloReadCall } from "../zalo/client.js";
import type { GroupInfo } from "../zalo/zcaTypes.js";
import { oneLine } from "./text.js";

export const GROUP_ACTIONS = ["group.create", "group.rename", "group.settings", "group.add_members", "group.invite", "group.remove_members", "group.review_pending",
  "group.add_deputies", "group.remove_deputies", "group.block_members", "group.unblock_members", "group.enable_link", "group.disable_link",
  "group.transfer_owner", "group.leave", "group.disperse", "group.upgrade_community"] as const;
export type GroupActionName = (typeof GROUP_ACTIONS)[number];
/** Không tự lùi lại được: tin xác nhận ghi rõ. */
export const IRREVERSIBLE_GROUP_ACTIONS: ReadonlySet<GroupActionName> = new Set<GroupActionName>(["group.transfer_owner", "group.leave", "group.disperse", "group.upgrade_community"]);
export const isGroupAction = (action: string): action is GroupActionName => (GROUP_ACTIONS as readonly string[]).includes(action);
/** Chỉ key thấy tất cả: việc nhận mã người ngoài cuộc chat (key hẹp không được dò tên họ), và link mời (như route đọc link). */
export const ALL_SCOPE_ACTIONS: readonly GroupActionName[] = ["group.create", "group.add_members", "group.invite", "group.enable_link", "group.disable_link"];
export const needsAllScope = (action: string): boolean => (ALL_SCOPE_ACTIONS as readonly string[]).includes(action);

/** Tên ở API ↔ trường của Zalo. */
export const GROUP_SETTINGS = {
  lock_name: "blockName", highlight_admin: "signAdminMsg", history_for_new: "enableMsgHistory", approve_members: "joinAppr",
  lock_notes: "lockCreatePost", lock_polls: "lockCreatePoll", lock_messages: "lockSendMsg", hide_members: "lockViewMember",
} as const;
export type GroupSettingName = keyof typeof GROUP_SETTINGS;
export const GROUP_SETTING_NAMES = Object.keys(GROUP_SETTINGS) as GroupSettingName[];
/** Mọi trường updateGroupSettings ghi. setTopicOnly chưa rõ nghĩa: luôn gửi lại giá trị cũ. */
const WRITTEN = [...Object.values(GROUP_SETTINGS), "setTopicOnly"] as const;
export type GroupSettingField = (typeof WRITTEN)[number];
/** zca-js luôn gửi các trường này bằng 0. */
const RESET = ["bannFeature", "dirtyMedia", "banDuration"] as const;

type Role = "owner" | "deputy" | "member";
type Person = { id: string; name: string | null; role: Role | null };
/** Lưu ở `target`: nhóm và người như Zalo đang ghi. `changes` là giá trị cũ → mới của tên, cài đặt, link. */
export type GroupTarget = { kind: "group"; name: string | null; role: Role | null; member_count?: number | null; people: Person[]; changes: { field: string; before: string | boolean; after: string | boolean }[] };
export type GroupResult = { changed: boolean; verified?: boolean; group_id?: string; link_enabled?: boolean; different?: string[]; requested_ok?: boolean; done?: { id: string; name: string | null }[]; not_done?: { id: string; name: string | null }[] };
export type GroupCheck = Readonly<{ error: "partial" | "refused" | "group_mismatch" | "group_unverified" | null; result: GroupResult }>;
export type GroupPlan = Readonly<{ target: GroupTarget; call: ZaloActionCall | null; writeKey: string; check: (response: unknown) => Promise<GroupCheck> }>;
export type GroupRead = (call: ZaloReadCall) => Promise<unknown>;
/** Chỉ người gateway đã biết; người lạ không có trong kết quả. */
export type PeopleOf = (uids: readonly string[]) => Promise<ReadonlyMap<string, string | null>>;

/** Không làm được với nhóm hay người này; chưa gọi lệnh ghi nào. */
export class GroupPlanError extends Error {
  override readonly name = "GroupPlanError";
  constructor(readonly code: "invalid_params" | "not_allowed" | "not_supported" | "nothing_to_do", message: string) { super(message); }
}

type Group = Readonly<{ name: string; ownerId: string; deputies: ReadonlySet<string>; members: ReadonlySet<string>; complete: boolean; total: number | null; community: boolean; settings: Readonly<Record<string, unknown>> }>;

const record = (value: unknown): Record<string, unknown> => value !== null && typeof value === "object" ? value as Record<string, unknown> : {};

export function parseGroup(value: unknown, groupId: string): Group | null {
  const info = record(record(value).gridInfoMap)[groupId] as (GroupInfo & Record<string, unknown>) | undefined;
  if (!info || typeof info !== "object" || typeof info.name !== "string" || !info.creatorId || !Array.isArray(info.adminIds)) return null;
  return { name: info.name, ownerId: String(info.creatorId), deputies: new Set(info.adminIds.map(String).filter((id) => id !== String(info.creatorId))),
    members: listedMemberUids(info), complete: isCompleteMemberList(info), total: typeof info.totalMember === "number" ? info.totalMember : null, community: Number(info.type) === 2, settings: record(info.setting) };
}

const readGroup = async (read: GroupRead, groupId: string): Promise<Group | null> => parseGroup(await read({ name: "getGroupInfo", groupId }), groupId);

const BLOCKED_PAGES = 5;
/** Người bị chặn khỏi nhóm. null: hình dạng lạ, hoặc quá dài để đọc hết. */
async function readBlocked(read: GroupRead, groupId: string): Promise<Map<string, string | null> | null> {
  const blocked = new Map<string, string | null>();
  for (let page = 1; page <= BLOCKED_PAGES; page += 1) {
    const answer = record(await read({ name: "getGroupBlockedMember", groupId, page, count: 50 }));
    if (!Array.isArray(answer.blocked_members)) return null;
    for (const item of answer.blocked_members.map(record)) {
      if (typeof item.id !== "string" && typeof item.id !== "number") return null;
      blocked.set(String(item.id), typeof item.dName === "string" ? item.dName : null);
    }
    if (!answer.has_more) return blocked;
  }
  return null;
}

async function readPending(read: GroupRead, groupId: string): Promise<Map<string, string | null> | null> {
  const { users } = record(await read({ name: "getPendingGroupMembers", groupId }));
  // Không ai chờ thì Zalo trả null, không phải danh sách rỗng (thử thật 24/12/2026).
  if (users === null) return new Map();
  if (!Array.isArray(users)) return null;
  const pending = new Map<string, string | null>();
  for (const item of users.map(record)) {
    if (typeof item.uid !== "string" && typeof item.uid !== "number") return null;
    pending.set(String(item.uid), typeof item.dpn === "string" ? item.dpn : null);
  }
  return pending;
}

const readLink = async (read: GroupRead, groupId: string): Promise<boolean | null> => {
  const { enabled } = record(await read({ name: "getGroupLinkDetail", groupId }));
  return enabled === 1 ? true : enabled === 0 ? false : null;
};

/** Tài khoản còn nhóm này không, theo danh sách mọi nhóm. null: không đọc được. Danh sách rỗng cũng coi là không đọc được, để câu trả lời hỏng không thành "đã rời". */
const readStillIn = async (read: GroupRead, groupId: string): Promise<boolean | null> => {
  const { gridVerMap } = record(await read({ name: "getAllGroups" }));
  if (gridVerMap === null || typeof gridVerMap !== "object" || Array.isArray(gridVerMap) || Object.keys(gridVerMap).length === 0) return null;
  return Object.hasOwn(gridVerMap, groupId);
};

/** Người Zalo nói thẳng là không làm cho. Chỉ dùng để giải thích; đã làm hay chưa thì đọc lại mới biết. */
function refusedIn(response: unknown): Set<string> {
  const { errorMembers } = record(response);
  const refused = new Set(Array.isArray(errorMembers) ? errorMembers.map(String) : []);
  // Duyệt người vào: { uid: mã }, 0 là được.
  for (const [uid, status] of Object.entries(record(response))) if (/^\d+$/.test(uid) && typeof status === "number" && status !== 0) refused.add(uid);
  return refused;
}

const unreadable = () => new GroupPlanError("not_supported", "Zalo did not describe this group in a form the gateway understands");
const UNVERIFIED: GroupCheck = { error: "group_unverified", result: { changed: true } };

/**
 * `peopleOf` chỉ trả người gateway đã biết. `recheckMs`: Zalo có thể trả bản cũ ngay sau khi ghi, nên lệch thì chờ rồi đọc thêm đúng một lần.
 * `running`: đang chạy thật; mọi thứ đã đúng như muốn thì `call` là null thay vì báo lỗi.
 */
export async function planGroup(action: GroupActionName, params: Record<string, unknown>, groupId: string | null, deps: Readonly<{ read: GroupRead; peopleOf: PeopleOf; ownId: string; running?: boolean; recheckMs?: number }>): Promise<GroupPlan> {
  const { read, ownId, running = false, recheckMs = 5_000 } = deps;
  const uids = action === "group.invite" || action === "group.transfer_owner" ? [params.uid as string] : (params.uids as string[] | undefined) ?? [];
  if (uids.includes(ownId)) throw new GroupPlanError("invalid_params", "uids must not include the account owner");
  const known = uids.length > 0 ? await deps.peopleOf(uids) : new Map<string, string | null>();
  const nameOf = (uid: string, live?: ReadonlyMap<string, string | null>): string | null => {
    const name = known.get(uid) ?? live?.get(uid) ?? null;
    return name === null ? null : oneLine(name, 60) || null;
  };
  const requireKnown = (): void => {
    const unknown = uids.filter((uid) => !known.has(uid));
    if (unknown.length > 0) throw new GroupPlanError("invalid_params", `The gateway does not know: ${unknown.join(", ")}`);
  };
  /** Đọc lại tới khi khớp, tối đa hai lần. null: không đọc được. */
  const settle = async <T>(look: () => Promise<T | null>, good: (value: T) => boolean): Promise<T | null> => {
    let last: T | null = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, recheckMs));
      try { last = await look(); } catch { last = null; }
      if (last !== null && good(last)) return last;
    }
    return last;
  };
  /** So từng người. `isDone` null: danh sách không đủ để kết luận. */
  const checkPeople = async <T>(people: readonly Person[], response: unknown, look: () => Promise<T | null>, isDone: (state: T, uid: string) => boolean | null): Promise<GroupCheck> => {
    const refused = refusedIn(response);
    // Zalo đã nói không nhận ai thì khỏi chờ người đó.
    const state = await settle(look, (value) => people.every(({ id }) => isDone(value, id) === true || (refused.has(id) && isDone(value, id) === false)));
    if (state === null || people.some(({ id }) => isDone(state, id) === null)) return UNVERIFIED;
    const brief = (wanted: boolean) => people.filter(({ id }) => isDone(state, id) === wanted).map(({ id, name }) => ({ id, name }));
    const done = brief(true), notDone = brief(false);
    if (notDone.length === 0) return { error: null, result: { changed: true, done } };
    const result = { changed: done.length > 0, done, not_done: notDone };
    // Zalo không nói rõ mà đọc lại vẫn chưa thấy: chưa chắc là bị từ chối.
    if (!notDone.every(({ id }) => refused.has(id))) return { error: "group_mismatch", result };
    return { error: done.length > 0 ? "partial" : "refused", result };
  };

  if (action === "group.create") {
    requireKnown();
    const name = params.name as string;
    const people = uids.map((id): Person => ({ id, name: nameOf(id), role: null }));
    return {
      target: { kind: "group", name: null, role: null, people, changes: [{ field: "name", before: "", after: name }] },
      call: { name: "createGroup", groupName: name, members: uids }, writeKey: "group:new",
      check: async (response) => {
        const id = record(response).groupId;
        // Câu trả lời hỏng thì không biết mã nhóm mới, nên không có gì để đọc lại.
        if ((typeof id !== "string" && typeof id !== "number") || !/^\d+$/.test(String(id))) return UNVERIFIED;
        const created = String(id);
        let group: Group | null = null;
        const checked = await checkPeople(people, response, async () => { group = await readGroup(read, created); return group; },
          (state, uid) => state.members.has(uid) ? true : state.complete ? false : null);
        const seen = group as Group | null;
        const result: GroupResult = { ...checked.result, changed: true, group_id: created };
        if (!seen) return { error: "group_unverified", result };
        try { result.link_enabled = await readLink(read, created) ?? undefined; } catch { /* chỉ là thông tin thêm */ }
        if (result.link_enabled === undefined) delete result.link_enabled;
        if (seen.name !== name || seen.ownerId !== ownId) return { error: "group_mismatch", result };
        // Nhóm đã có rồi, nên thiếu người luôn là "làm được một phần".
        return { error: checked.error === "refused" ? "partial" : checked.error, result };
      },
    };
  }

  if (groupId === null) throw new GroupPlanError("invalid_params", "This action needs a group");
  // Đọc trước bản cài đặt: bản làm gốc để ghi đè phải là thứ đọc sau cùng.
  const blockedNow = action === "group.settings" ? await readBlocked(read, groupId) : null;
  const group = await readGroup(read, groupId);
  if (!group) throw unreadable();
  const roleOf = (uid: string): Role | null => uid === group.ownerId ? "owner" : group.deputies.has(uid) ? "deputy" : group.members.has(uid) ? "member" : null;
  const role = roleOf(ownId);
  // Nhóm lớn Zalo có thể không trả đủ thành viên; rời nhóm thì có danh sách nhóm để kiểm thay.
  if (role === null && !(action === "group.leave" && !group.complete)) throw new GroupPlanError("not_allowed", "The account is not in this group");
  const requireManager = (): void => { if (role === "member") throw new GroupPlanError("not_allowed", "Only the owner or a deputy of this group can do this"); };
  const look = () => readGroup(read, groupId);
  const writeKey = `group:${groupId}`;
  const person = (live?: ReadonlyMap<string, string | null>) => (id: string): Person => ({ id, name: nameOf(id, live), role: roleOf(id) });
  const targetOf = (people: Person[], changes: GroupTarget["changes"] = []): GroupTarget => ({ kind: "group", name: group.name, role, people, changes });
  /** Ai đã sẵn như muốn thì không gửi lại. Tạo nháp mà không còn gì để làm thì báo ngay. */
  const planPeople = <T>(people: Person[], already: (uid: string) => boolean, what: string, call: ZaloActionCall, see: () => Promise<T | null>, isDone: (state: T, uid: string) => boolean | null): GroupPlan => {
    const settled = people.filter(({ id }) => already(id));
    if (!running && settled.length > 0) throw new GroupPlanError("nothing_to_do", `${settled.map(({ id }) => id).join(", ")}: ${what}`);
    return { target: targetOf(people), call: settled.length === people.length ? null : call, writeKey, check: (response) => checkPeople(people, response, see, isDone) };
  };
  const requireMembers = (): void => {
    const outside = uids.filter((uid) => roleOf(uid) === null);
    if (outside.length > 0) throw new GroupPlanError("invalid_params", `Not in this group: ${outside.join(", ")}`);
  };
  const refuseOwner = (): void => { if (uids.includes(group.ownerId)) throw new GroupPlanError("not_allowed", "The group owner cannot be removed, blocked or made a deputy"); };
  const refuseUnsure = (): void => { if (!group.complete) throw new GroupPlanError("not_supported", "Zalo did not return the full member list of this group"); };

  const requireOwner = (): void => { if (role !== "owner") throw new GroupPlanError("not_allowed", "Only the group owner can do this"); };
  /** Rời và giải tán: xong là khi nhóm không còn trong danh sách nhóm của tài khoản. */
  const goneCheck = async (): Promise<GroupCheck> => {
    const still = await settle(() => readStillIn(read, groupId), (state) => !state);
    return still === null ? UNVERIFIED : { error: still ? "group_mismatch" : null, result: { changed: true } };
  };
  /** Phải thấy nhóm trong danh sách trước khi ghi, không thì "không còn trong danh sách" sau đó chẳng nói lên gì. */
  const requireListed = async (): Promise<void> => { if (await readStillIn(read, groupId) !== true) throw new GroupPlanError("not_supported", "Zalo does not list this group for the account"); };
  const wholeTarget = (people: Person[] = []): GroupTarget => ({ ...targetOf(people), member_count: group.total });

  switch (action) {
    case "group.rename": {
      const name = params.name as string;
      if (role === "member" && group.settings.blockName !== 0) throw new GroupPlanError("not_allowed", "Members cannot rename this group");
      if (!running && name === group.name) throw new GroupPlanError("nothing_to_do", "The group already has this name");
      return { target: targetOf([], [{ field: "name", before: group.name, after: name }]), call: name === group.name ? null : { name: "changeGroupName", groupId, groupName: name }, writeKey,
        check: async () => {
          const now = await settle(look, (state) => state.name === name);
          return now === null ? UNVERIFIED : { error: now.name === name ? null : "group_mismatch", result: { changed: true } };
        } };
    }
    case "group.settings": {
      requireManager();
      const before = group.settings;
      if (WRITTEN.some((field) => before[field] !== 0 && before[field] !== 1)) throw unreadable();
      // zca-js gửi các mục này bằng 0 và danh sách chặn rỗng: không chắc Zalo có xoá thật không, nên không đụng tới nhóm đang dùng.
      if (RESET.some((field) => before[field] !== undefined && before[field] !== 0)) throw new GroupPlanError("not_supported", "This group uses a setting that a change here would reset");
      if (blockedNow === null || blockedNow.size > 0) throw new GroupPlanError("not_supported", "This group blocks some people, and a settings change could clear that list");
      const wanted = GROUP_SETTING_NAMES.filter((name) => params[name] !== undefined);
      if (params.hide_members === true && !group.community) throw new GroupPlanError("not_supported", "hide_members is only for communities");
      const changes = wanted.map((name) => ({ field: name, before: before[GROUP_SETTINGS[name]] === 1, after: params[name] === true }));
      const same = changes.filter((change) => change.before === change.after);
      if (!running && same.length > 0) throw new GroupPlanError("nothing_to_do", `Already set: ${same.map(({ field }) => field).join(", ")}`);
      const settings = Object.fromEntries(WRITTEN.map((field) => [field, before[field] === 1])) as Record<GroupSettingField, boolean>;
      for (const name of wanted) settings[GROUP_SETTINGS[name]] = params[name] === true;
      // So mọi mục Zalo trả, kể cả mục không gửi: đổi nhầm mục khác cũng phải thấy.
      const expected: Record<string, unknown> = { ...before, ...Object.fromEntries(Object.entries(settings).map(([field, on]) => [field, on ? 1 : 0])) };
      // Zalo tự đổi addMemberOnly theo mục duyệt người vào (thử thật 24/12/2026: đổi mục khác thì nó đứng yên).
      if (params.approve_members !== undefined) delete expected.addMemberOnly;
      const differentIn = (state: Group): string[] => Object.keys(expected).filter((field) => state.settings[field] !== expected[field]);
      const matches = (state: Group): boolean => differentIn(state).length === 0;
      return { target: targetOf([], changes), call: same.length === changes.length ? null : { name: "updateGroupSettings", groupId, settings }, writeKey,
        check: async () => {
          const now = await settle(look, matches);
          if (now === null) return UNVERIFIED;
          const different = differentIn(now);
          if (different.length === 0) return { error: null, result: { changed: true } };
          return { error: "group_mismatch", result: { changed: true, different, requested_ok: wanted.every((name) => !different.includes(GROUP_SETTINGS[name])) } };
        } };
    }
    case "group.add_members":
      requireKnown();
      refuseUnsure();
      return planPeople(uids.map(person()), (uid) => group.members.has(uid), "already in this group", { name: "addUserToGroup", groupId, members: uids }, look,
        (state, uid) => state.members.has(uid) ? true : state.complete ? false : null);
    case "group.invite": {
      requireKnown();
      refuseUnsure();
      const people = uids.map(person());
      if (!running && group.members.has(uids[0]!)) throw new GroupPlanError("nothing_to_do", "Already in this group");
      return { target: targetOf(people), call: group.members.has(uids[0]!) ? null : { name: "inviteUserToGroup", groupId, userId: uids[0]! }, writeKey,
        check: async (response) => {
          const code = record(record(record(response).grid_message_map)[groupId]).error_code;
          if (typeof code !== "number") return UNVERIFIED;
          // Zalo không cho đọc lại lời mời đã gửi: nói rõ là chưa kiểm được.
          return code === 0 ? { error: null, result: { changed: true, verified: false } } : { error: "refused", result: { changed: false, not_done: people.map(({ id, name }) => ({ id, name })) } };
        } };
    }
    case "group.remove_members":
      requireManager();
      refuseOwner();
      refuseUnsure();
      if (!running) requireMembers();
      return planPeople(uids.map(person()), (uid) => !group.members.has(uid), "not in this group", { name: "removeUserFromGroup", groupId, members: uids }, look,
        (state, uid) => state.members.has(uid) ? false : state.complete ? true : null);
    case "group.review_pending": {
      requireManager();
      const pending = await readPending(read, groupId);
      if (!pending) throw unreadable();
      const approve = params.approve === true;
      const gone = uids.filter((uid) => !pending.has(uid));
      // Không còn chờ thì không biết ai đã duyệt hay từ chối: không coi là xong.
      if (gone.length > 0) throw new GroupPlanError("invalid_params", `Not waiting to join: ${gone.join(", ")}`);
      const people = uids.map(person(pending));
      return { target: targetOf(people), call: { name: "reviewPendingMembers", groupId, members: uids, approve }, writeKey,
        check: (response) => checkPeople(people, response, async () => {
          const waiting = await readPending(read, groupId);
          const now = waiting ? await look() : null;
          return waiting && now ? { waiting, now } : null;
        }, ({ waiting, now }, uid) => {
          if (waiting.has(uid)) return false;
          if (now.members.has(uid)) return approve;
          if (!now.complete) return null;
          // Từ chối mà Zalo báo lỗi cho người này: có thể người khác vừa xử lý, không nhận là mình đã làm.
          return approve ? false : refusedIn(response).has(uid) ? null : true;
        }) };
    }
    case "group.add_deputies":
    case "group.remove_deputies": {
      if (role !== "owner") throw new GroupPlanError("not_allowed", "Only the group owner can change deputies");
      refuseOwner();
      requireMembers();
      const add = action === "group.add_deputies";
      return planPeople(uids.map(person()), (uid) => group.deputies.has(uid) === add, add ? "already a deputy" : "not a deputy",
        { name: add ? "addGroupDeputy" : "removeGroupDeputy", groupId, members: uids }, look, (state, uid) => state.deputies.has(uid) === add);
    }
    case "group.block_members":
    case "group.unblock_members": {
      requireManager();
      refuseOwner();
      const block = action === "group.block_members";
      const blocked = await readBlocked(read, groupId);
      if (!blocked) throw unreadable();
      if (block && uids.some((uid) => !blocked.has(uid))) {
        const outside = uids.filter((uid) => roleOf(uid) === null && !blocked.has(uid));
        if (outside.length > 0) throw new GroupPlanError("invalid_params", `Not in this group: ${outside.join(", ")}`);
      }
      return planPeople(uids.map(person(blocked)), (uid) => blocked.has(uid) === block, block ? "already blocked" : "not blocked",
        { name: block ? "addGroupBlockedMember" : "removeGroupBlockedMember", groupId, members: uids }, () => readBlocked(read, groupId), (state, uid) => state.has(uid) === block);
    }
    case "group.enable_link":
    case "group.disable_link": {
      requireManager();
      const enable = action === "group.enable_link";
      const now = await readLink(read, groupId);
      if (now === null) throw unreadable();
      if (!running && now === enable) throw new GroupPlanError("nothing_to_do", enable ? "The link is already on" : "The link is already off");
      return { target: targetOf([], [{ field: "link", before: now, after: enable }]), call: now === enable ? null : { name: enable ? "enableGroupLink" : "disableGroupLink", groupId }, writeKey,
        check: async () => {
          const after = await settle(() => readLink(read, groupId), (state) => state === enable);
          return after === null ? UNVERIFIED : { error: after === enable ? null : "group_mismatch", result: { changed: true } };
        } };
    }
    case "group.transfer_owner": {
      const [uid] = uids as [string];
      // Đang chạy mà người này đã là chủ: không còn gì để làm.
      const already = running && group.ownerId === uid;
      if (!already) {
        requireOwner();
        requireMembers();
        requireKnown();
        if (nameOf(uid) === null) throw new GroupPlanError("not_supported", "The gateway does not know this person's name, so the owner could not tell who it is");
      }
      return { target: wholeTarget([person()(uid)]), call: already ? null : { name: "changeGroupOwner", groupId, userId: uid }, writeKey,
        check: async () => {
          const now = await settle(look, (state) => state.ownerId === uid);
          return now === null ? UNVERIFIED : { error: now.ownerId === uid ? null : "group_mismatch", result: { changed: true } };
        } };
    }
    case "group.leave":
      if (role === "owner") throw new GroupPlanError("not_allowed", "The owner must hand the group to someone else before leaving");
      await requireListed();
      return { target: wholeTarget(), call: { name: "leaveGroup", groupId, silent: params.silent === true }, writeKey, check: goneCheck };
    case "group.disperse":
      requireOwner();
      await requireListed();
      return { target: wholeTarget(), call: { name: "disperseGroup", groupId }, writeKey, check: goneCheck };
    case "group.upgrade_community":
      requireOwner();
      if (!running && group.community) throw new GroupPlanError("nothing_to_do", "This group is already a community");
      return { target: wholeTarget(), call: group.community ? null : { name: "upgradeGroupToCommunity", groupId }, writeKey,
        check: async () => {
          const now = await settle(look, (state) => state.community);
          return now === null ? UNVERIFIED : { error: now.community ? null : "group_mismatch", result: { changed: true } };
        } };
  }
}

/** Nhóm và người còn đúng như lúc xin không. Tên người không so: gateway tự tra, mã mới là thứ được ghi. */
export function sameGroupTarget(stored: unknown, current: GroupTarget): boolean {
  const key = (value: unknown): string => {
    const target = value as GroupTarget;
    return JSON.stringify([target.name, target.role, target.people.map(({ id, role }) => [id, role]), target.changes.map(({ field, before, after }) => [field, before, after])]);
  };
  return record(stored).kind === "group" && key(stored) === key(current);
}

const SETTING_TEXT: Readonly<Record<GroupSettingName, string>> = {
  lock_name: "Khoá đổi tên và ảnh nhóm", highlight_admin: "Làm nổi tin của quản trị", history_for_new: "Người mới đọc được tin gần đây", approve_members: "Duyệt người vào nhóm",
  lock_notes: "Cấm thành viên tạo ghi chú, nhắc hẹn", lock_polls: "Cấm thành viên tạo bình chọn", lock_messages: "Cấm thành viên nhắn tin", hide_members: "Ẩn danh sách thành viên",
};
const ROLE_TEXT = { owner: ", chủ nhóm", deputy: ", phó nhóm", member: "" } as const;

/** Các dòng cho tin xác nhận. */
export function describeGroup(action: GroupActionName, params: Record<string, unknown>, target: GroupTarget): string[] {
  const people = target.people.map(({ id, name, role }) => `- ${name ?? "không rõ tên"} (mã …${id.slice(-6)}${role ? ROLE_TEXT[role] : ""})`);
  const [change] = target.changes;
  const size = typeof target.member_count === "number" ? `${target.member_count} thành viên` : "không rõ số thành viên";
  const kept = "Tin đã lưu ở gateway vẫn còn.";
  switch (action) {
    case "group.create": return [`Tạo nhóm mới tên “${String(change?.after)}”, thêm ${people.length} người:`, ...people];
    case "group.rename": return ["Đổi tên nhóm, cả nhóm đều thấy.", `Tên cũ: ${String(change?.before)}`, `Tên mới: ${String(change?.after)}`];
    case "group.settings": return ["Đổi cài đặt nhóm:", ...target.changes.map(({ field, before, after }) => `- ${SETTING_TEXT[field as GroupSettingName]}: ${before ? "bật" : "tắt"} → ${after ? "BẬT" : "TẮT"}`)];
    case "group.add_members": return [`Thêm ${people.length} người vào nhóm:`, ...people];
    case "group.invite": return ["Mời vào nhóm, gateway không rút lại lời mời được:", ...people];
    case "group.remove_members": return [`XOÁ ${people.length} người khỏi nhóm:`, ...people];
    case "group.review_pending": return params.approve === true
      ? [`Cho ${people.length} người đang xin vào nhóm:`, ...people] : [`TỪ CHỐI ${people.length} người đang xin vào nhóm, họ phải xin lại:`, ...people];
    case "group.add_deputies": return ["Cho làm phó nhóm:", ...people];
    case "group.remove_deputies": return ["Thôi cho làm phó nhóm:", ...people];
    case "group.block_members": return ["CHẶN khỏi nhóm, có thể bị xoá khỏi nhóm luôn:", ...people];
    case "group.unblock_members": return ["Bỏ chặn, họ vào lại nhóm được:", ...people];
    case "group.enable_link": return ["BẬT link mời của nhóm. Ai có link đều xin vào được."];
    case "group.transfer_owner": return ["GIAO CHỦ NHÓM. Tài khoản này không còn là chủ nhóm.", "Chủ mới:", ...people, `Nhóm có ${size}. Chỉ chủ mới trả lại được.`];
    case "group.leave": return ["RỜI NHÓM.", `Nhóm có ${size}. Muốn vào lại thì phải có người thêm hay có link.`, params.silent === true ? "Rời im lặng, không báo cả nhóm." : "Cả nhóm sẽ thấy thông báo rời nhóm.", kept];
    case "group.disperse": return ["GIẢI TÁN NHÓM. Mọi người đều mất nhóm này.", `Nhóm có ${size}.`, kept];
    case "group.upgrade_community": return ["NÂNG NHÓM THÀNH CỘNG ĐỒNG. Không đổi lại thành nhóm thường được.", `Nhóm có ${size}.`];
    case "group.disable_link": return ["Tắt link mời của nhóm. Link đang có ngừng dùng được."];
  }
}
