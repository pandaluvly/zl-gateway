/* eslint-disable @typescript-eslint/no-explicit-any */
import { readFile } from "node:fs/promises";
import * as zca from "zca-js";
import { readSendMode } from "../config.js";
import { logger } from "../logger.js";
import { isHttpsZaloUrl } from "./mediaUrl.js";
import { SessionStoreError, SessionUnavailableError } from "./loginError.js";
import { processLoginThrottle, type LoginThrottle } from "./loginThrottle.js";
import { ThreadType, type GroupInfo, type LoginQRCallback, type ProfileInfo, type Reactions as zcaReactions } from "./zcaTypes.js";

export type ListenerEvent = "connected" | "message" | "undo" | "group_event" | "reaction" | "closed" | "error"
  /** Đã có khoá giải mã: từ lúc này mới đọc được trả lời của Zalo. */
  | "cipher_key"
  /** Trả lời của requestOldMessages: (tin, ThreadType). */
  | "old_messages";
export type ListenerHandler = (...args: unknown[]) => void;
export type ZaloGroupInfo = GroupInfo;
export type ZaloThreadKind = "user" | "group";
/**
 * msgId Zalo trả về (null nếu Zalo không trả). Có file: msgId của tin chữ nếu có, không thì của tệp đầu.
 * `msgIds`: mọi msgId của lần gửi (chữ và từng tệp), để thu hồi sau này.
 */
export type ZaloSendResult = Readonly<{ msgId: string | null; msgIds?: readonly string[] }>;

/** Trích dẫn tin gốc: dữ liệu thô của tin đã lưu (zca-js cần đủ các trường này). */
export type ZaloQuote = Readonly<{ content: unknown; msgType: string; propertyExt: unknown; uidFrom: string; msgId: string; cliMsgId: string; ts: string; ttl: number }>;
/** Phần thêm của một tin chữ (spec 2026-12-22 B2): trả lời trích dẫn, nhắc tên @, định dạng chữ, mức khẩn. */
export type ZaloMessageExtras = Readonly<{
  quote?: ZaloQuote;
  mentions?: readonly Readonly<{ uid: string; pos: number; len: number }>[];
  styles?: readonly Readonly<{ start: number; len: number; st: string; indentSize?: number }>[];
  urgency?: 0 | 1 | 2;
}>;
/** Gửi dạng khác chữ (B2). Danh sách đóng; mỗi loại một API gửi của zca-js. */
export type ZaloSpecialSend =
  | Readonly<{ name: "sendSticker"; sticker: Readonly<{ id: number; cateId: number; type: number }> }>
  | Readonly<{ name: "sendCard"; userId: string }>
  | Readonly<{ name: "sendLink"; link: string; msg: string }>
  | Readonly<{ name: "forwardMessage"; message: string }>
  /** URL do `uploadMedia` trả (máy chủ file của Zalo), không bao giờ là link ngoài. `durationMs` theo mili giây. */
  | Readonly<{ name: "sendVoice"; voiceUrl: string }>
  | Readonly<{ name: "sendVideo"; videoUrl: string; thumbnailUrl: string; msg: string; width: number; height: number; durationMs?: number }>;
/**
 * Một tệp kèm để gửi. `filename` phải có đuôi đúng loại: zca-js chọn cách tải lên theo đuôi
 * (jpg/jpeg/png/webp là ảnh, gif là gif, còn lại là file). Ảnh và gif cần `width`, `height`.
 */
export type ZaloAttachment = Readonly<{ data: Buffer; filename: string; totalSize: number; width?: number; height?: number }>;

/** Ảnh JPEG để làm ảnh đại diện. */
export type ZaloImage = Readonly<{ data: Buffer; width: number; height: number }>;

/** Dạng tệp zca-js nhận khi byte nằm trong bộ nhớ. */
const attachmentSource = (file: ZaloAttachment) => ({
  data: file.data,
  filename: file.filename,
  metadata: { totalSize: file.totalSize, ...(file.width !== undefined && file.height !== undefined ? { width: file.width, height: file.height } : {}) },
});

/** Luật file Zalo áp cho tài khoản (cấu hình phiên đăng nhập, `settings.features.sharefile`). */
export type ZaloFileRules = Readonly<{ restrictedExts: readonly string[]; maxFileBytes: number | null }>;

/** Đọc luật file từ context của zca-js; thiếu hay sai dạng thì null / rỗng. */
export function fileRulesFromContext(context: unknown): ZaloFileRules | null {
  const sharefile = (context as { settings?: { features?: { sharefile?: Record<string, unknown> } } } | null)?.settings?.features?.sharefile;
  if (!sharefile || typeof sharefile !== "object") return null;
  const raw = sharefile.restricted_ext_file;
  const list = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(/[,;\s]+/) : [];
  const restrictedExts = list.filter((ext): ext is string => typeof ext === "string" && ext !== "").map((ext) => ext.toLowerCase().replace(/^\./, ""));
  const maxMb = Number(sharefile.max_size_share_file_v3);
  return { restrictedExts, maxFileBytes: Number.isFinite(maxMb) && maxMb > 0 ? maxMb * 1024 * 1024 : null };
}

/**
 * Một lần ĐỌC thêm từ Zalo (spec 2026-12-22 Phần B, B1). Danh sách đóng: mỗi loại một API zca-js chỉ đọc.
 * Kết quả trả nguyên dạng zca-js (Zalo có thể đổi), API gateway chỉ chuyển tiếp.
 */
export type ZaloReadCall =
  | Readonly<{ name: "getPollDetail"; pollId: number }>
  | Readonly<{ name: "getListReminder"; threadId: string; kind: ZaloThreadKind; page: number; count: number }>
  | Readonly<{ name: "getReminderResponses"; reminderId: string }>
  | Readonly<{ name: "getListBoard"; groupId: string; page: number; count: number }>
  | Readonly<{ name: "getPendingGroupMembers"; groupId: string }>
  | Readonly<{ name: "getGroupBlockedMember"; groupId: string; page: number; count: number }>
  | Readonly<{ name: "getGroupLinkDetail"; groupId: string }>
  | Readonly<{ name: "getGroupInfo"; groupId: string }>
  | Readonly<{ name: "getAllGroups" }>
  | Readonly<{ name: "getAllFriends"; page: number; count: number }>
  | Readonly<{ name: "getAliasList"; page: number; count: number }>
  | Readonly<{ name: "getSentFriendRequest" }>
  | Readonly<{ name: "getFriendRecommendations" }>
  | Readonly<{ name: "getFriendRequestStatus"; uid: string }>
  | Readonly<{ name: "getUserInfo"; uid: string }>
  | Readonly<{ name: "getAutoDeleteChat" }>
  | Readonly<{ name: "fetchAccountInfo" }>
  | Readonly<{ name: "getSettings" }>
  | Readonly<{ name: "getListBankAccount"; page: number; count: number }>
  | Readonly<{ name: "getLabels" }>
  | Readonly<{ name: "getAutoReplyList" }>
  | Readonly<{ name: "getPinConversations" }>
  | Readonly<{ name: "getMute" }>
  | Readonly<{ name: "getArchivedChatList" }>
  | Readonly<{ name: "getHiddenConversations" }>
  | Readonly<{ name: "searchSticker"; keyword: string; limit: number }>
  | Readonly<{ name: "getStickersDetail"; stickerIds: number[] }>;
export type ZaloReadName = ZaloReadCall["name"];

/**
 * Một thao tác THƯỜNG trên Zalo (spec 2026-12-22 Phần B, B3): có đổi gì đó, nhưng không đổi nhóm, bạn bè, hồ sơ hay tiền.
 * Danh sách đóng; chỉ hàng chờ thao tác (`src/actions/index.ts`) được gọi, sau khi người bấm duyệt, chỉ khi SEND_MODE=approve.
 */
export type ZaloActionCall =
  | Readonly<{ name: "createPoll"; groupId: string; question: string; options: readonly string[]; expiredTime?: number;
      allowMultiChoices: boolean; allowAddNewOption: boolean; hideVotePreview: boolean; isAnonymous: boolean }>
  | Readonly<{ name: "votePoll"; pollId: number; optionIds: readonly number[] }>
  | Readonly<{ name: "lockPoll"; pollId: number }>
  | Readonly<{ name: "addPollOptions"; pollId: number; options: readonly string[]; votedOptionIds: readonly number[] }>
  | Readonly<{ name: "sharePoll"; pollId: number }>
  | Readonly<{ name: "createReminder"; threadId: string; kind: ZaloThreadKind; title: string; startTime: number; repeat: number; emoji?: string }>
  | Readonly<{ name: "editReminder"; threadId: string; kind: ZaloThreadKind; topicId: string; title: string; startTime: number; repeat: number; emoji?: string }>
  | Readonly<{ name: "removeReminder"; threadId: string; kind: ZaloThreadKind; reminderId: string }>
  | Readonly<{ name: "createNote"; groupId: string; title: string; pinAct: boolean }>
  | Readonly<{ name: "editNote"; groupId: string; topicId: string; title: string; pinAct: boolean }>
  | Readonly<{ name: "addReaction"; threadId: string; kind: ZaloThreadKind; icon: string; msgId: string; cliMsgId: string }>
  | Readonly<{ name: "undo"; threadId: string; kind: ZaloThreadKind; msgId: string; cliMsgId: string }>
  | Readonly<{ name: "deleteMessageForMe"; threadId: string; kind: ZaloThreadKind; msgId: string; cliMsgId: string; uidFrom: string }>
  | Readonly<{ name: "deleteMessageForAll"; threadId: string; msgId: string; cliMsgId: string; uidFrom: string }>
  | Readonly<{ name: "setPinnedConversations"; threadId: string; kind: ZaloThreadKind; pinned: boolean }>
  | Readonly<{ name: "setMute"; threadId: string; kind: ZaloThreadKind; mute: boolean; duration: number | "until8AM" }>
  | Readonly<{ name: "updateArchivedChatList"; threadId: string; kind: ZaloThreadKind; archived: boolean }>
  | Readonly<{ name: "addUnreadMark"; threadId: string; kind: ZaloThreadKind }>
  | Readonly<{ name: "removeUnreadMark"; threadId: string; kind: ZaloThreadKind }>
  /** Ghi đè CẢ bộ nhãn: chỉ gọi với bản vừa đọc đã đổi đúng một chỗ (src/actions/labels.ts). */
  | Readonly<{ name: "updateLabels"; labelData: readonly Record<string, unknown>[]; version: number }>
  | Readonly<{ name: "addQuickMessage"; keyword: string; title: string }>
  | Readonly<{ name: "updateQuickMessage"; itemId: number; keyword: string; title: string }>
  | Readonly<{ name: "removeQuickMessage"; itemId: number }>
  /** Luật trả lời tự động: bật rồi thì Zalo tự nhắn. Chỉ gọi với bản dựng từ danh sách vừa đọc (src/actions/autoReplies.ts). */
  | Readonly<{ name: "createAutoReply"; content: string; enabled: boolean; startTime: number; endTime: number; scope: number; uids: readonly string[] }>
  | Readonly<{ name: "updateAutoReply"; ruleId: number; content: string; enabled: boolean; startTime: number; endTime: number; scope: number; uids: readonly string[] }>
  | Readonly<{ name: "deleteAutoReply"; ruleId: number }>
  /** Quản lý nhóm (spec 2026-12-24 B4): việc nặng, chỉ chạy sau khi chủ tài khoản đồng ý (src/actions/groups.ts). */
  | Readonly<{ name: "createGroup"; groupName: string; members: readonly string[] }>
  | Readonly<{ name: "changeGroupName"; groupId: string; groupName: string }>
  /** Ghi đè CẢ bộ cài đặt: luôn gửi đủ, dựng từ bản vừa đọc. */
  | Readonly<{ name: "updateGroupSettings"; groupId: string; settings: Readonly<Record<
      "blockName" | "signAdminMsg" | "setTopicOnly" | "enableMsgHistory" | "joinAppr" | "lockCreatePost" | "lockCreatePoll" | "lockSendMsg" | "lockViewMember", boolean>> }>
  | Readonly<{ name: "addUserToGroup" | "removeUserFromGroup" | "addGroupDeputy" | "removeGroupDeputy" | "addGroupBlockedMember" | "removeGroupBlockedMember"; groupId: string; members: readonly string[] }>
  | Readonly<{ name: "inviteUserToGroup"; groupId: string; userId: string }>
  | Readonly<{ name: "reviewPendingMembers"; groupId: string; members: readonly string[]; approve: boolean }>
  | Readonly<{ name: "enableGroupLink" | "disableGroupLink" | "disperseGroup" | "upgradeGroupToCommunity"; groupId: string }>
  | Readonly<{ name: "changeGroupOwner"; groupId: string; userId: string }>
  | Readonly<{ name: "leaveGroup"; groupId: string; silent: boolean }>
  /** Bạn bè (spec 2026-12-24 B4 §5, src/actions/friends.ts). */
  | Readonly<{ name: "sendFriendRequest"; uid: string; text: string }>
  | Readonly<{ name: "undoFriendRequest" | "acceptFriendRequest" | "rejectFriendRequest" | "removeFriend" | "blockUser" | "unblockUser" | "removeFriendAlias"; uid: string }>
  | Readonly<{ name: "blockViewFeed"; uid: string; hide: boolean }>
  | Readonly<{ name: "changeFriendAlias"; uid: string; alias: string }>
  /** Hội thoại và hồ sơ (spec 2026-12-24 B4 §6, src/actions/account.ts). */
  | Readonly<{ name: "deleteChat"; threadId: string; kind: ZaloThreadKind; msgId: string; cliMsgId: string; ownerId: string }>
  | Readonly<{ name: "updateAutoDeleteChat"; threadId: string; kind: ZaloThreadKind; ttlMs: number }>
  /** Ghi đè cả ba mục: dựng từ bản vừa đọc. */
  | Readonly<{ name: "updateProfile"; profileName: string; birthday: string; gender: number }>
  | Readonly<{ name: "updateProfileBio"; text: string }>
  | Readonly<{ name: "updateShowOnline"; show: boolean }>
  /** Ảnh JPEG chủ tài khoản đã thấy (src/actions/images.ts). */
  | Readonly<{ name: "changeAccountAvatar"; image: ZaloImage }>
  | Readonly<{ name: "changeGroupAvatar"; groupId: string; image: ZaloImage }>
  /** Ngân hàng (src/actions/bank.ts): số tài khoản luôn lấy từ BANK_ACCOUNTS, không từ app. */
  | Readonly<{ name: "sendBankCard"; threadId: string; kind: ZaloThreadKind; bin: number; number: string; holder: string }>
  | Readonly<{ name: "createBankAccount"; bin: number; number: string; holder: string }>
  | Readonly<{ name: "updateBankAccount"; accountId: number; bin: number; number: string; holder: string }>
  | Readonly<{ name: "deleteBankAccount"; accountId: number; isDefault: boolean }>;
export type ZaloActionName = ZaloActionCall["name"];

export interface ZaloClient {
  login(): Promise<void>;
  /** Đăng nhập bằng QR; xong thì client đã đăng nhập, gọi thẳng start() được. */
  loginQR(callback: LoginQRCallback): Promise<void>;
  getOwnId(): string;
  /** Luật file Zalo của phiên đang chạy; null khi chưa đăng nhập hay không đọc được. */
  fileRules(): ZaloFileRules | null;
  getAllGroups(): Promise<Record<string, unknown>>;
  /** Đọc thêm một thứ từ Zalo (danh sách đóng ZaloReadCall). Không đổi gì trên Zalo. */
  read(call: ZaloReadCall): Promise<unknown>;
  getGroupInfo(ids: string[]): Promise<{ gridInfoMap?: Record<string, ZaloGroupInfo> }>;
  getUserInfo(ids: string[]): Promise<{ changed_profiles?: Record<string, ProfileInfo> }>;
  /**
   * Gửi MỘT nháp: chữ, kèm tệp nếu có. Chỉ `src/outbox/index.ts` được gọi (test/read-only-source.test.ts chặn chỗ khác),
   * và chỉ khi SEND_MODE=approve. Không thử lại.
   */
  sendMessage(text: string, threadId: string, kind: ZaloThreadKind, attachments?: readonly ZaloAttachment[], extras?: ZaloMessageExtras): Promise<ZaloSendResult>;
  /** Gửi sticker, danh thiếp, link, chuyển tiếp (B2). Cùng luật như sendMessage: chỉ outbox gọi, chỉ khi SEND_MODE=approve. */
  sendSpecial(send: ZaloSpecialSend, threadId: string, kind: ZaloThreadKind): Promise<ZaloSendResult>;
  /**
   * Tải file lên máy chủ Zalo cho cuộc chat này, CHƯA gửi tin nào (spec 2026-12-29). Trả link theo đúng thứ tự file, null khi Zalo không trả link.
   * Cùng luật như sendMessage: chỉ outbox gọi, chỉ khi SEND_MODE=approve. Có thể chờ mãi: người gọi phải tự giới hạn thời gian.
   */
  uploadMedia(files: readonly ZaloAttachment[], threadId: string, kind: ZaloThreadKind): Promise<readonly (string | null)[]>;
  /** Thao tác thường (B3). Chỉ hàng chờ thao tác gọi (test nguồn chặn chỗ khác), chỉ khi SEND_MODE=approve. Không thử lại. */
  act(call: ZaloActionCall): Promise<unknown>;
  /** Xin một trang tin đứng SAU tin `after` qua websocket đang mở; trả lời tới ở sự kiện `old_messages`. Chỉ đọc. */
  requestOldMessages(kind: ZaloThreadKind, after: string): void;
  on(event: ListenerEvent, handler: ListenerHandler): void;
  start(): void;
  stop(): void;
}

export interface SessionProvider { getCredentials(): Promise<unknown>; }

export class EnvSessionProvider implements SessionProvider {
  constructor(private readonly filename = process.env.ZALO_CREDENTIALS_FILE) {}
  async getCredentials(): Promise<unknown> {
    if (!this.filename) throw new Error("ZALO_CREDENTIALS_FILE is required");
    return JSON.parse(await readFile(this.filename, "utf8")) as unknown;
  }
}

export class RealZaloClient implements ZaloClient {
  private api: any;
  private readonly handlers = new Map<ListenerEvent, ListenerHandler[]>();
  private attached = false;
  // EventEmitter ném lỗi nếu "error" không có ai nghe, kể cả trên listener đã bỏ.
  private readonly ignoreError = (): void => undefined;

  constructor(private readonly sessions: SessionProvider, private readonly throttle: LoginThrottle = processLoginThrottle) {}

  async login(): Promise<void> {
    let credentials: unknown;
    try {
      credentials = await this.sessions.getCredentials();
    } catch (error) {
      if (error instanceof SessionStoreError) throw error;
      throw new SessionUnavailableError();
    }
    await this.throttle.wait();
    const Zalo = (zca as any).Zalo;
    this.api = await new Zalo({ selfListen: true, logging: false }).login(credentials as any);
    this.attached = false;
    this.attachHandlers();
    this.logFileRules();
  }

  async loginQR(callback: LoginQRCallback): Promise<void> {
    await this.throttle.wait();
    const Zalo = (zca as any).Zalo;
    this.api = await new Zalo({ selfListen: true, logging: false }).loginQR({}, callback);
    this.attached = false;
    this.attachHandlers();
    this.logFileRules();
  }

  private attachHandlers(): void {
    if (this.attached) return;
    this.attached = true;
    this.api.listener.on("error", this.ignoreError);
    for (const [event, handlers] of this.handlers) {
      for (const handler of handlers) this.api.listener.on(event as any, handler as any);
    }
  }

  private detachHandlers(): void {
    if (!this.attached) return;
    this.attached = false;
    for (const [event, handlers] of this.handlers) {
      for (const handler of handlers) this.api.listener.off(event as any, handler as any);
    }
  }

  getOwnId(): string { return String(this.api.getOwnId()); }
  fileRules(): ZaloFileRules | null {
    if (!this.api) return null;
    try {
      return fileRulesFromContext(this.api.getContext());
    } catch {
      return null;
    }
  }

  /** Ghi luật file Zalo vào log sau khi đăng nhập (spec 2026-12-21 §2.1): biết trần thật thay vì đoán. */
  private logFileRules(): void {
    const rules = this.fileRules();
    logger.info("zalo file rules", rules
      ? { max_file_mb: rules.maxFileBytes === null ? null : Math.round(rules.maxFileBytes / 1024 / 1024), restricted_exts: rules.restrictedExts.join(",") }
      : { max_file_mb: null, restricted_exts: null });
  }
  getAllGroups(): Promise<Record<string, unknown>> { return this.api.getAllGroups(); }

  read(call: ZaloReadCall): Promise<unknown> {
    const type = (kind: ZaloThreadKind) => kind === "group" ? ThreadType.Group : ThreadType.User;
    switch (call.name) {
      case "getPollDetail": return this.api.getPollDetail(call.pollId);
      case "getListReminder": return this.api.getListReminder({ page: call.page, count: call.count }, call.threadId, type(call.kind));
      case "getReminderResponses": return this.api.getReminderResponses(call.reminderId);
      case "getListBoard": return this.api.getListBoard({ page: call.page, count: call.count }, call.groupId);
      case "getPendingGroupMembers": return this.api.getPendingGroupMembers(call.groupId);
      case "getGroupBlockedMember": return this.api.getGroupBlockedMember({ page: call.page, count: call.count }, call.groupId);
      case "getGroupLinkDetail": return this.api.getGroupLinkDetail(call.groupId);
      case "getAllGroups": return this.api.getAllGroups();
      case "getGroupInfo": return this.api.getGroupInfo(call.groupId);
      case "getAllFriends": return this.api.getAllFriends(call.count, call.page);
      case "getAliasList": return this.api.getAliasList(call.count, call.page);
      // Chưa gửi lời mời nào thì Zalo báo lỗi 112 thay vì trả danh sách rỗng (ghi chú của zca-js).
      case "getSentFriendRequest": return this.api.getSentFriendRequest().catch((error: unknown) => {
        if ((error as { code?: unknown } | null)?.code === 112) return {};
        throw error;
      });
      case "getFriendRecommendations": return this.api.getFriendRecommendations();
      case "getFriendRequestStatus": return this.api.getFriendRequestStatus(call.uid);
      case "getUserInfo": return this.api.getUserInfo([call.uid]);
      case "getAutoDeleteChat": return this.api.getAutoDeleteChat();
      case "fetchAccountInfo": return this.api.fetchAccountInfo();
      case "getSettings": return this.api.getSettings();
      case "getListBankAccount": return this.api.getListBankAccount(call.page, call.count);
      case "getLabels": return this.api.getLabels();
      case "getAutoReplyList": return this.api.getAutoReplyList();
      case "getPinConversations": return this.api.getPinConversations();
      case "getMute": return this.api.getMute();
      case "getArchivedChatList": return this.api.getArchivedChatList();
      case "getHiddenConversations": return this.api.getHiddenConversations();
      case "searchSticker": return this.api.searchSticker(call.keyword, call.limit);
      case "getStickersDetail": return this.api.getStickersDetail(call.stickerIds);
    }
  }
  getGroupInfo(ids: string[]): Promise<{ gridInfoMap?: Record<string, ZaloGroupInfo> }> { return this.api.getGroupInfo(ids); }
  getUserInfo(ids: string[]): Promise<{ changed_profiles?: Record<string, ProfileInfo> }> { return this.api.getUserInfo(ids); }

  // Chỗ DUY NHẤT gọi lệnh gửi của zca-js (ADR-001 mục 6). zca-js 2.4.0: sendMessage(message, threadId, type?),
  // `message` là chuỗi hoặc { msg, attachments: [{ data: Buffer, filename, metadata: { totalSize, width?, height? } }] }.
  //
  // Hành vi của zca-js 2.4.0 khi có tệp (đọc dist/apis/sendMessage.js, uploadAttachment.js):
  // - MỘT lần gọi sendMessage, nhưng lên Zalo thành NHIỀU tin: mỗi tệp một tin (nhiều ảnh thì gom thành một album).
  // - Đúng MỘT ảnh jpg/jpeg/png/webp: chữ thành chú thích của ảnh, tức một tin.
  // - Còn lại (file, gif, từ 2 tệp trở lên): zca-js gửi tin chữ TRƯỚC (nếu chữ không rỗng), rồi mới tải lên và gửi các tệp.
  //   Tệp hỏng giữa chừng thì tin chữ đã đi rồi: outbox ghi `failed`, không thử lại, người bấm tự xem trên Zalo.
  // - Tải lên: ảnh xong khi máy chủ trả; file thường (pdf, docx…) chờ listener báo tải xong qua websocket, nên listener
  //   phải đang chạy. Không có báo thì zca-js chờ mãi: outbox cắt ở 120 giây (`timeout_unknown`).
  // - zca-js tự kiểm số tệp tối đa, cỡ tối đa và đuôi bị cấm theo cấu hình tài khoản (settings.features.sharefile), ném lỗi trước khi gửi.
  // - `msg` phải là chuỗi (kể cả rỗng): zca-js đọc `msg.length`.
  async sendMessage(text: string, threadId: string, kind: ZaloThreadKind, attachments: readonly ZaloAttachment[] = [], extras: ZaloMessageExtras = {}): Promise<ZaloSendResult> {
    // Chốt thứ hai sau OutboxService: SEND_MODE khác approve thì không bao giờ tới Zalo.
    if (readSendMode() !== "approve") throw new Error("send disabled");
    const hasExtras = extras.quote !== undefined || (extras.mentions?.length ?? 0) > 0 || (extras.styles?.length ?? 0) > 0 || (extras.urgency ?? 0) !== 0;
    const message = attachments.length === 0 && !hasExtras ? text : {
      msg: text,
      ...(extras.quote ? { quote: extras.quote } : {}),
      ...(extras.mentions?.length ? { mentions: extras.mentions } : {}),
      ...(extras.styles?.length ? { styles: extras.styles } : {}),
      ...(extras.urgency ? { urgency: extras.urgency } : {}),
      ...(attachments.length ? {
        attachments: attachments.map((file) => attachmentSource(file)),
      } : {}),
    };
    const response = await this.api.sendMessage(message, threadId, kind === "group" ? ThreadType.Group : ThreadType.User) as
      { message?: { msgId?: unknown } | null; attachment?: { msgId?: unknown }[] } | undefined;
    const ids = [response?.message?.msgId, ...(response?.attachment ?? []).map((item) => item?.msgId)]
      .filter((id) => id !== undefined && id !== null && String(id) !== "").map(String);
    return { msgId: ids[0] ?? null, msgIds: ids };
  }

  // Chỗ DUY NHẤT gọi uploadAttachment của zca-js. Ảnh xong khi máy chủ trả lời; file khác chờ listener báo `file_done` qua websocket,
  // không có báo thì zca-js chờ mãi (đọc dist/apis/uploadAttachment.js 2.4.0). Kết quả thiếu chỗ khi Zalo trả fileId/photoId là -1.
  async uploadMedia(files: readonly ZaloAttachment[], threadId: string, kind: ZaloThreadKind): Promise<readonly (string | null)[]> {
    if (readSendMode() !== "approve") throw new Error("send disabled");
    const uploaded = await this.api.uploadAttachment(files.map((file) => attachmentSource(file)), threadId, kind === "group" ? ThreadType.Group : ThreadType.User) as
      ({ fileType?: string; fileUrl?: unknown; hdUrl?: unknown; normalUrl?: unknown } | undefined)[] | undefined;
    return files.map((_, index) => {
      const item = uploaded?.[index];
      const url = item?.fileType === "image" ? item.hdUrl || item.normalUrl : item?.fileUrl;
      return typeof url === "string" && url !== "" ? url : null;
    });
  }

  // Chỗ DUY NHẤT gọi các lệnh gửi dạng khác của zca-js (sendSticker, sendCard, sendLink, forwardMessage, sendVoice, sendVideo). Test nguồn chặn chỗ khác.
  async sendSpecial(send: ZaloSpecialSend, threadId: string, kind: ZaloThreadKind): Promise<ZaloSendResult> {
    if (readSendMode() !== "approve") throw new Error("send disabled");
    const type = kind === "group" ? ThreadType.Group : ThreadType.User;
    let response: unknown;
    switch (send.name) {
      case "sendSticker": response = await this.api.sendSticker(send.sticker, threadId, type); break;
      case "sendCard": response = await this.api.sendCard({ userId: send.userId }, threadId, type); break;
      case "sendLink": response = await this.api.sendLink({ link: send.link, ...(send.msg ? { msg: send.msg } : {}) }, threadId, type); break;
      case "forwardMessage": {
        const result = await this.api.forwardMessage({ message: send.message }, [threadId], type) as { success?: { msgId?: unknown }[]; fail?: unknown[] } | undefined;
        if ((result?.fail?.length ?? 0) > 0 || (result?.success?.length ?? 0) === 0) throw Object.assign(new Error("forward failed"), { code: "forward_failed" });
        response = { msgId: result?.success?.[0]?.msgId };
        break;
      }
      // zca-js gọi HEAD tới link này để lấy cỡ, nên chốt host lần nữa ngay trước khi gọi.
      case "sendVoice":
        if (!isHttpsZaloUrl(send.voiceUrl)) throw new Error("media url not allowed");
        response = await this.api.sendVoice({ voiceUrl: send.voiceUrl }, threadId, type);
        break;
      case "sendVideo":
        if (!isHttpsZaloUrl(send.videoUrl) || !isHttpsZaloUrl(send.thumbnailUrl)) throw new Error("media url not allowed");
        response = await this.api.sendVideo({
          videoUrl: send.videoUrl, thumbnailUrl: send.thumbnailUrl, msg: send.msg, width: send.width, height: send.height,
          ...(send.durationMs !== undefined ? { duration: send.durationMs } : {}),
        }, threadId, type);
        break;
    }
    const msgId = (response as { msgId?: unknown } | undefined)?.msgId;
    const id = msgId === undefined || msgId === null || String(msgId) === "" ? null : String(msgId);
    return { msgId: id, msgIds: id ? [id] : [] };
  }

  // Chỗ DUY NHẤT gọi các lệnh thao tác thường của zca-js (B3). Test nguồn chặn chỗ khác.
  async act(call: ZaloActionCall): Promise<unknown> {
    if (readSendMode() !== "approve") throw new Error("send disabled");
    const type = (kind: ZaloThreadKind) => kind === "group" ? ThreadType.Group : ThreadType.User;
    const jpeg = ({ data, width, height }: ZaloImage) => ({ data, filename: "avatar.jpg" as const, metadata: { totalSize: data.length, width, height } });
    switch (call.name) {
      case "createPoll": return this.api.createPoll({
        question: call.question, options: [...call.options], allowMultiChoices: call.allowMultiChoices, allowAddNewOption: call.allowAddNewOption,
        hideVotePreview: call.hideVotePreview, isAnonymous: call.isAnonymous, ...(call.expiredTime !== undefined ? { expiredTime: call.expiredTime } : {}),
      }, call.groupId);
      case "votePoll": return this.api.votePoll(call.pollId, [...call.optionIds]);
      case "lockPoll": return this.api.lockPoll(call.pollId);
      // votedOptionIds là phiếu đang có của mình: gửi rỗng có thể làm mất phiếu.
      case "addPollOptions": return this.api.addPollOptions({ pollId: call.pollId, options: call.options.map((content) => ({ voted: false, content })), votedOptionIds: [...call.votedOptionIds] });
      case "sharePoll": return this.api.sharePoll(call.pollId);
      case "createReminder": return this.api.createReminder({
        title: call.title, startTime: call.startTime, repeat: call.repeat, ...(call.emoji ? { emoji: call.emoji } : {}),
      }, call.threadId, type(call.kind));
      case "editReminder": return this.api.editReminder({
        title: call.title, topicId: call.topicId, startTime: call.startTime, repeat: call.repeat, ...(call.emoji ? { emoji: call.emoji } : {}),
      }, call.threadId, type(call.kind));
      case "removeReminder": return this.api.removeReminder(call.reminderId, call.threadId, type(call.kind));
      case "createNote": return this.api.createNote({ title: call.title, pinAct: call.pinAct }, call.groupId);
      case "editNote": return this.api.editNote({ title: call.title, topicId: call.topicId, pinAct: call.pinAct }, call.groupId);
      case "addReaction": return this.api.addReaction(call.icon as zcaReactions, {
        data: { msgId: call.msgId, cliMsgId: call.cliMsgId }, threadId: call.threadId, type: type(call.kind),
      });
      case "undo": return this.api.undo({ msgId: call.msgId, cliMsgId: call.cliMsgId }, call.threadId, type(call.kind));
      // Chỉ xoá ở phía mình: onlyMe luôn true.
      case "deleteMessageForMe": return this.api.deleteMessage({
        data: { msgId: call.msgId, cliMsgId: call.cliMsgId, uidFrom: call.uidFrom }, threadId: call.threadId, type: type(call.kind),
      }, true);
      // Tin của người khác, cho cả nhóm: chỉ nhóm mới có.
      case "deleteMessageForAll": return this.api.deleteMessage({
        data: { msgId: call.msgId, cliMsgId: call.cliMsgId, uidFrom: call.uidFrom }, threadId: call.threadId, type: type("group"),
      }, false);
      case "setPinnedConversations": return this.api.setPinnedConversations(call.pinned, call.threadId, type(call.kind));
      case "setMute": return this.api.setMute(
        call.mute ? { action: 1, duration: call.duration as never } : { action: 3 }, call.threadId, type(call.kind));
      case "updateArchivedChatList": return this.api.updateArchivedChatList(call.archived, { id: call.threadId, type: type(call.kind) });
      case "addUnreadMark": return this.api.addUnreadMark(call.threadId, type(call.kind));
      case "removeUnreadMark": return this.api.removeUnreadMark(call.threadId, type(call.kind));
      case "updateLabels": return this.api.updateLabels({ labelData: call.labelData as never, version: call.version });
      case "addQuickMessage": return this.api.addQuickMessage({ keyword: call.keyword, title: call.title });
      case "updateQuickMessage": return this.api.updateQuickMessage({ keyword: call.keyword, title: call.title }, call.itemId);
      case "removeQuickMessage": return this.api.removeQuickMessage(call.itemId);
      case "createAutoReply": return this.api.createAutoReply({
        content: call.content, isEnable: call.enabled, startTime: call.startTime, endTime: call.endTime, scope: call.scope, uids: [...call.uids] });
      case "updateAutoReply": return this.api.updateAutoReply({
        id: call.ruleId, content: call.content, isEnable: call.enabled, startTime: call.startTime, endTime: call.endTime, scope: call.scope, uids: [...call.uids] });
      case "deleteAutoReply": return this.api.deleteAutoReply(call.ruleId);
      case "createGroup": return this.api.createGroup({ name: call.groupName, members: [...call.members] });
      case "changeGroupName": return this.api.changeGroupName(call.groupName, call.groupId);
      case "updateGroupSettings": return this.api.updateGroupSettings({ ...call.settings }, call.groupId);
      case "addUserToGroup": return this.api.addUserToGroup([...call.members], call.groupId);
      case "removeUserFromGroup": return this.api.removeUserFromGroup([...call.members], call.groupId);
      case "addGroupDeputy": return this.api.addGroupDeputy([...call.members], call.groupId);
      case "removeGroupDeputy": return this.api.removeGroupDeputy([...call.members], call.groupId);
      case "addGroupBlockedMember": return this.api.addGroupBlockedMember([...call.members], call.groupId);
      case "removeGroupBlockedMember": return this.api.removeGroupBlockedMember([...call.members], call.groupId);
      case "inviteUserToGroup": return this.api.inviteUserToGroups(call.userId, [call.groupId]);
      case "reviewPendingMembers": return this.api.reviewPendingMemberRequest({ members: [...call.members], isApprove: call.approve }, call.groupId);
      case "enableGroupLink": return this.api.enableGroupLink(call.groupId);
      case "disableGroupLink": return this.api.disableGroupLink(call.groupId);
      case "changeGroupOwner": return this.api.changeGroupOwner(call.userId, call.groupId);
      case "leaveGroup": return this.api.leaveGroup(call.groupId, call.silent);
      case "sendFriendRequest": return this.api.sendFriendRequest(call.text, call.uid);
      case "undoFriendRequest": return this.api.undoFriendRequest(call.uid);
      case "acceptFriendRequest": return this.api.acceptFriendRequest(call.uid);
      case "rejectFriendRequest": return this.api.rejectFriendRequest(call.uid);
      case "removeFriend": return this.api.removeFriend(call.uid);
      case "blockUser": return this.api.blockUser(call.uid);
      case "unblockUser": return this.api.unblockUser(call.uid);
      case "blockViewFeed": return this.api.blockViewFeed(call.hide, call.uid);
      case "changeFriendAlias": return this.api.changeFriendAlias(call.alias, call.uid);
      case "removeFriendAlias": return this.api.removeFriendAlias(call.uid);
      // Chỉ xoá ở phía mình: zca-js luôn gửi onlyMe.
      case "deleteChat": return this.api.deleteChat({ ownerId: call.ownerId, cliMsgId: call.cliMsgId, globalMsgId: call.msgId }, call.threadId, type(call.kind));
      case "updateAutoDeleteChat": return this.api.updateAutoDeleteChat(call.ttlMs, call.threadId, type(call.kind));
      case "updateProfile": return this.api.updateProfile({ profile: { name: call.profileName, dob: call.birthday as `${string}-${string}-${string}`, gender: call.gender } });
      case "updateProfileBio": return this.api.updateProfileBio(call.text);
      // Chỉ mục này của cài đặt; các mục riêng tư khác không có đường ghi.
      case "updateShowOnline": return this.api.updateSettings("show_online_status" as never, call.show ? 1 : 0);
      case "changeAccountAvatar": return this.api.changeAccountAvatar(jpeg(call.image));
      case "changeGroupAvatar": return this.api.changeGroupAvatar(jpeg(call.image), call.groupId);
      case "sendBankCard": return this.api.sendBankCard({ binBank: call.bin, numAccBank: call.number, nameAccBank: call.holder }, call.threadId, type(call.kind));
      case "createBankAccount": return this.api.createBankAccount({ binBank: call.bin, numAccBank: call.number, nameAccBank: call.holder });
      case "updateBankAccount": return this.api.updateBankAccount({ accountId: call.accountId, binBank: call.bin, numAccBank: call.number, nameAccBank: call.holder });
      case "deleteBankAccount": return this.api.deleteBankAccount({ accountId: call.accountId, isDefault: call.isDefault });
      case "disperseGroup": return this.api.disperseGroup(call.groupId);
      case "upgradeGroupToCommunity": return this.api.upgradeGroupToCommunity(call.groupId);
    }
  }

  on(event: ListenerEvent, handler: ListenerHandler): void {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler]);
    if (this.attached) this.api.listener.on(event as any, handler as any);
  }

  requestOldMessages(kind: ZaloThreadKind, after: string): void {
    // Không dùng listener.requestOldMessages: hàm đó luôn gửi first:true, tức đọc từ đầu hàng đợi của Zalo.
    this.api.listener.sendWs({ version: 1, cmd: kind === "group" ? 511 : 510, subCmd: 1, data: { first: false, lastId: after, preIds: [] } });
  }

  start(): void {
    this.attachHandlers();
    this.api.listener.start({ retryOnClose: false });
  }

  stop(): void {
    if (!this.api) return;
    // Gỡ trước khi đóng: "closed" của listener cũ không được tính là một lần rớt mới.
    this.detachHandlers();
    this.api.listener.stop();
  }
}

export class FakeZaloClient implements ZaloClient {
  readonly handlers = new Map<ListenerEvent, ListenerHandler[]>();
  readonly calls: string[] = [];
  groups: Record<string, unknown> = { version: "0", gridVerMap: {} };
  groupInfo: Record<string, ZaloGroupInfo> = {};
  userInfo: Record<string, ProfileInfo> = {};
  ownId = "fake-owner";
  rules: ZaloFileRules | null = null;
  fileRules(): ZaloFileRules | null { return this.rules; }
  /** Kịch bản cho loginQR: gọi callback như zca-js, ném lỗi để giả đăng nhập hỏng. */
  qrScript: (callback: LoginQRCallback) => Promise<void> = async () => undefined;
  async login(): Promise<void> { this.calls.push("login"); }
  async loginQR(callback: LoginQRCallback): Promise<void> { this.calls.push("loginQR"); await this.qrScript(callback); }
  getOwnId(): string { return this.ownId; }
  async getAllGroups(): Promise<Record<string, unknown>> { this.calls.push("getAllGroups"); return this.groups; }
  /** Kết quả giả cho read(), theo tên; không có thì ném lỗi như Zalo từ chối. */
  readResults: Partial<Record<ZaloReadName, unknown>> = {};
  readonly reads: ZaloReadCall[] = [];
  async read(call: ZaloReadCall): Promise<unknown> {
    this.calls.push(`read:${call.name}`);
    this.reads.push(call);
    if (!(call.name in this.readResults)) throw Object.assign(new Error("fake zalo read refused"), { code: -1 });
    return this.readResults[call.name];
  }
  async getGroupInfo(ids: string[]): Promise<{ gridInfoMap?: Record<string, ZaloGroupInfo> }> {
    this.calls.push(`getGroupInfo:${ids.join(",")}`);
    return { gridInfoMap: Object.fromEntries(ids.filter((id) => this.groupInfo[id]).map((id) => [id, this.groupInfo[id]!])) };
  }
  async getUserInfo(ids: string[]): Promise<{ changed_profiles?: Record<string, ProfileInfo> }> {
    this.calls.push(`getUserInfo:${ids.join(",")}`);
    return { changed_profiles: Object.fromEntries(ids.filter((id) => this.userInfo[id]).map((id) => [id, this.userInfo[id]!])) };
  }
  /** Tin "đã gửi" của fake: không đi đâu cả. `sendScript` ném lỗi để giả Zalo từ chối. */
  readonly sent: { text: string; threadId: string; kind: ZaloThreadKind; attachments?: readonly ZaloAttachment[]; extras?: ZaloMessageExtras; special?: ZaloSpecialSend }[] = [];
  sendScript: () => Promise<ZaloSendResult> = async () => ({ msgId: "fake-msg" });
  async sendMessage(text: string, threadId: string, kind: ZaloThreadKind, attachments: readonly ZaloAttachment[] = [], extras: ZaloMessageExtras = {}): Promise<ZaloSendResult> {
    this.calls.push(`sendMessage:${threadId}:${kind}`);
    // Không có tệp hay phần thêm thì ghi đúng hình dạng cũ, để test chỉ-chữ không phải đổi.
    this.sent.push({ text, threadId, kind, ...(attachments.length > 0 ? { attachments } : {}), ...(Object.keys(extras).length > 0 ? { extras } : {}) });
    return this.sendScript();
  }
  async sendSpecial(send: ZaloSpecialSend, threadId: string, kind: ZaloThreadKind): Promise<ZaloSendResult> {
    this.calls.push(`sendSpecial:${send.name}:${threadId}:${kind}`);
    this.sent.push({ text: "", threadId, kind, special: send });
    return this.sendScript();
  }
  /** Tệp "đã tải lên" của fake. `uploadScript` ném lỗi, treo hay trả link khác để giả lỗi tải lên. */
  readonly uploads: { files: readonly ZaloAttachment[]; threadId: string; kind: ZaloThreadKind }[] = [];
  uploadScript: (files: readonly ZaloAttachment[]) => Promise<readonly (string | null)[]> = async (files) => files.map((_, index) => `https://file-gia.dlfl.vn/${index}`);
  async uploadMedia(files: readonly ZaloAttachment[], threadId: string, kind: ZaloThreadKind): Promise<readonly (string | null)[]> {
    this.calls.push(`uploadMedia:${threadId}:${kind}`);
    this.uploads.push({ files, threadId, kind });
    return this.uploadScript(files);
  }
  /** Thao tác "đã chạy" của fake: không đi đâu cả. `actScript` ném lỗi để giả Zalo từ chối. */
  readonly acts: ZaloActionCall[] = [];
  actScript: (call: ZaloActionCall) => Promise<unknown> = async () => ({ ok: true });
  async act(call: ZaloActionCall): Promise<unknown> {
    this.calls.push(`act:${call.name}`);
    this.acts.push(call);
    return this.actScript(call);
  }
  on(event: ListenerEvent, handler: ListenerHandler): void { this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler]); }
  readonly oldRequests: { kind: ZaloThreadKind; after: string }[] = [];
  requestOldMessages(kind: ZaloThreadKind, after: string): void { this.oldRequests.push({ kind, after }); }
  /** false: test tự emit("connected"), hoặc giả websocket không mở được. */
  autoConnect = true;
  start(): void { this.calls.push("start"); if (this.autoConnect) this.emit("connected"); }
  stop(): void { this.calls.push("stop"); }
  emit(event: ListenerEvent, ...args: unknown[]): void { for (const handler of this.handlers.get(event) ?? []) handler(...args); }
}
