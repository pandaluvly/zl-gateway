import { GroupEventType, ThreadType } from "../zalo/zcaTypes.js";
import type { GetAllGroupsResponse, GroupEvent, GroupInfo, GroupInfoResponse, GroupMessage, TGroupEventBase, TGroupMessage, TMessage, TUndo, Undo, UserMessage } from "../zalo/zcaTypes.js";

export function messageFixture(data: Partial<TGroupMessage> = {}, threadId = "group-1"): GroupMessage {
  const messageData = {
    actionId: "action",
    msgId: "message",
    cliMsgId: "client-message",
    msgType: "text",
    uidFrom: "sender",
    idTo: threadId,
    dName: "Minh",
    ts: "1",
    status: 0,
    content: "hello",
    notify: "",
    ttl: 0,
    userId: "sender",
    uin: "sender",
    topOut: "0",
    topOutTimeOut: "0",
    topOutImprTimeOut: "0",
    propertyExt: undefined,
    paramsExt: { countUnread: 0, containType: 0, platformType: 0 },
    cmd: 0,
    st: 0,
    at: 0,
    realMsgId: "message",
    quote: undefined,
    mentions: undefined,
    ...data,
  } satisfies TGroupMessage;
  return { type: ThreadType.Group, data: messageData, threadId, isSelf: false } satisfies GroupMessage;
}

export function userMessageFixture(data: Partial<TMessage> = {}, threadId = "user-1"): UserMessage {
  const { mentions: _mentions, ...base } = messageFixture({}, threadId).data;
  void _mentions;
  return { type: ThreadType.User, data: { ...base, ...data } satisfies TMessage, threadId, isSelf: false } satisfies UserMessage;
}

export function undoFixture(data: Partial<TUndo> = {}, threadId = "group-1"): Undo {
  const undoData = {
    actionId: "undo-action",
    msgId: "undo-message",
    cliMsgId: "undo-client-message",
    msgType: "undo",
    uidFrom: "sender",
    idTo: threadId,
    dName: "Minh",
    ts: "1",
    status: 0,
    content: { globalMsgId: 1, cliMsgId: 1, deleteMsg: 1, srcId: 1, destId: 1 },
    notify: "",
    ttl: 0,
    userId: "sender",
    uin: "sender",
    cmd: 0,
    st: 0,
    at: 0,
    realMsgId: "undo-message",
    ...data,
  } satisfies TUndo;
  return { data: undoData, threadId, isSelf: false, isGroup: true } satisfies Undo;
}

type BaseGroupEventType = Extract<GroupEvent, { data: TGroupEventBase }>["type"];

export function groupEventFixture(type: BaseGroupEventType = GroupEventType.JOIN, threadId = "group-1"): GroupEvent {
  return {
    type,
    act: type,
    threadId,
    isSelf: false,
    data: {
      subType: 0,
      groupId: threadId,
      creatorId: "creator",
      groupName: "Nhóm mới",
      sourceId: "creator",
      updateMembers: [{ id: "member", dName: "Member", avatar: "", type: 0, avatar_25: "" }],
      groupSetting: null,
      groupTopic: null,
      info: null,
      extraData: null,
      time: "1",
      avt: null,
      fullAvt: null,
      isAdd: 1,
      hideGroupInfo: 0,
      version: "1",
      groupType: 1,
    },
  } satisfies GroupEvent;
}

export type GroupInfoEntry = GroupInfoResponse["gridInfoMap"][string];

export function groupInfoFixture(overrides: Partial<GroupInfoEntry> = {}): GroupInfoEntry {
  return {
    groupId: "group-1",
    name: "Nhóm",
    desc: "",
    type: 1,
    creatorId: "creator",
    version: "1",
    avt: "",
    fullAvt: "",
    memberIds: [],
    adminIds: [],
    currentMems: [],
    updateMems: [],
    admins: [],
    hasMoreMember: 0,
    subType: 0,
    totalMember: 0,
    maxMember: 1000,
    setting: {
      blockName: 0,
      signAdminMsg: 0,
      addMemberOnly: 0,
      setTopicOnly: 0,
      enableMsgHistory: 1,
      joinAppr: 0,
      lockCreatePost: 0,
      lockCreatePoll: 0,
      lockSendMsg: 0,
      lockViewMember: 0,
      bannFeature: 0,
      dirtyMedia: 0,
      banDuration: 0,
    },
    createdTime: 1,
    visibility: 0,
    globalId: "group-1",
    e2ee: 0,
    extraInfo: { enable_media_store: 0 },
    memVerList: [],
    pendingApprove: { time: 0, uids: null },
    ...overrides,
  } satisfies GroupInfoEntry;
}

/** Payload thật có thể thiếu field dù type khai bắt buộc. */
export function groupInfoMissing(keys: Array<keyof GroupInfo>, overrides: Partial<GroupInfoEntry> = {}): GroupInfoEntry {
  const group: Partial<GroupInfoEntry> = groupInfoFixture(overrides);
  for (const key of keys) delete group[key];
  return group as GroupInfoEntry;
}

export function allGroupsFixture(ids: string[] = []): GetAllGroupsResponse {
  return { version: "1", gridVerMap: Object.fromEntries(ids.map((id) => [id, "1"])) } satisfies GetAllGroupsResponse;
}

/** Group có đúng các thành viên `uids` (không creator/admin riêng); `totalMember` mặc định bằng số uid. */
export function groupWithMembers(groupId: string, uids: string[], totalMember: number = uids.length, overrides: Partial<GroupInfoEntry> = {}): GroupInfoEntry {
  return groupInfoFixture({ groupId, name: `Nhóm ${groupId}`, creatorId: "", adminIds: [], memberIds: uids, currentMems: [], memVerList: [], totalMember, ...overrides });
}
