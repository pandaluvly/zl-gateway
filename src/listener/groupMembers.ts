import type { GroupInfo } from "../zalo/zcaTypes.js";

export type GroupMemberRole = "creator" | "admin" | "member";

/** getGroupInfo trả thêm `memVerList` ("<uid>_<phiên bản>") ngoài kiểu GroupInfo; đây thường là danh sách đủ nhất. */
type GroupInfoWithVersions = GroupInfo & { memVerList?: unknown };

const uidFromMemVer = (entry: unknown): string | null => {
  if (typeof entry !== "string") return null;
  const uid = entry.replace(/_\d+$/, "");
  return /^\d+$/.test(uid) ? uid : null;
};

/** uid Zalo liệt kê trong các danh sách thành viên (memVerList, memberIds, currentMems); không gồm adminIds/creatorId. */
export function listedMemberUids(group: GroupInfo): Set<string> {
  const uids = new Set<string>();
  const memVerList = (group as GroupInfoWithVersions).memVerList;
  if (Array.isArray(memVerList)) {
    for (const entry of memVerList) {
      const uid = uidFromMemVer(entry);
      if (uid) uids.add(uid);
    }
  }
  for (const uid of group.memberIds ?? []) uids.add(String(uid));
  for (const member of group.currentMems ?? []) uids.add(String(member.id));
  return uids;
}

export function knownGroupMembers(group: GroupInfo): Map<string, GroupMemberRole> {
  const roles = new Map<string, GroupMemberRole>();
  for (const uid of listedMemberUids(group)) roles.set(uid, "member");
  for (const uid of group.adminIds ?? []) roles.set(String(uid), "admin");
  if (group.creatorId) roles.set(String(group.creatorId), "creator");
  return roles;
}

export function groupMemberCount(group: GroupInfo, members: Map<string, GroupMemberRole>): number {
  return typeof group.totalMember === "number" ? group.totalMember : members.size;
}

/**
 * Danh sách thành viên biết được có ĐỦ để kết luận "ai không có trong đó đã rời" không.
 * Chỉ đủ khi Zalo báo totalMember (số > 0) và các danh sách thành viên Zalo trả về liệt kê ít nhất bấy nhiêu uid.
 * Không đếm adminIds/creatorId: creator đã rời vẫn nằm ở creatorId, đếm vào sẽ "đủ" giả và đánh dấu nhầm người thật.
 */
export function isCompleteMemberList(group: GroupInfo): boolean {
  const total = group.totalMember;
  return typeof total === "number" && Number.isFinite(total) && total > 0 && listedMemberUids(group).size >= total;
}
