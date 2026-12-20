import { describe, expect, it } from "vitest";
import type { GroupInfo } from "../zalo/zcaTypes.js";
import { isCompleteMemberList, knownGroupMembers } from "./groupMembers.js";

const group = (extra: Record<string, unknown>): GroupInfo => ({ memberIds: [], currentMems: [], adminIds: [], ...extra }) as unknown as GroupInfo;

describe("knownGroupMembers", () => {
  it("đọc memVerList khi memberIds và currentMems trống", () => {
    const roles = knownGroupMembers(group({ memVerList: ["111_0", "222_3", "333"], creatorId: "111", adminIds: ["222"] }));
    expect([...roles]).toEqual([["111", "creator"], ["222", "admin"], ["333", "member"]]);
  });

  it("bỏ phần tử memVerList không phải uid số", () => {
    const roles = knownGroupMembers(group({ memVerList: ["abc_0", 42, "", "444_1"] }));
    expect([...roles.keys()]).toEqual(["444"]);
  });

  it("không có memVerList vẫn dùng memberIds, currentMems", () => {
    const roles = knownGroupMembers(group({ memberIds: ["1"], currentMems: [{ id: "2" }] }));
    expect([...roles.keys()].sort()).toEqual(["1", "2"]);
  });
});

describe("isCompleteMemberList", () => {
  const listed = (totalMember: unknown, ...uids: string[]) => group({ totalMember, memVerList: uids.map((uid) => `${uid}_0`) });

  it("đủ khi totalMember > 0 và danh sách liệt kê ít nhất bấy nhiêu uid", () => {
    expect(isCompleteMemberList(listed(3, "1", "2", "3"))).toBe(true);
    expect(isCompleteMemberList(listed(2, "1", "2", "3"))).toBe(true);
    expect(isCompleteMemberList(group({ totalMember: 2, memberIds: ["1"], currentMems: [{ id: "2" }] }))).toBe(true);
  });

  it("thiếu khi danh sách liệt kê ít uid hơn totalMember", () => {
    expect(isCompleteMemberList(listed(3, "1", "2"))).toBe(false);
  });

  it("không đếm creatorId/adminIds: creator đã rời không làm danh sách thiếu thành đủ", () => {
    expect(isCompleteMemberList(group({ totalMember: 3, memVerList: ["1_0", "2_0"], creatorId: "9", adminIds: ["8"] }))).toBe(false);
  });

  it("không đủ khi totalMember thiếu, bằng 0, âm hoặc không phải số", () => {
    for (const totalMember of [undefined, 0, -1, Number.NaN, "3", null]) {
      expect(isCompleteMemberList(listed(totalMember, "1", "2", "3"))).toBe(false);
    }
  });

  it("totalMember > 0 mà không liệt kê uid nào thì không đủ", () => {
    expect(isCompleteMemberList(listed(1))).toBe(false);
  });
});
