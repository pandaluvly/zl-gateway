/* eslint-disable @typescript-eslint/no-explicit-any */
import { readFile } from "node:fs/promises";
import * as zca from "zca-js";
import { readSendMode } from "../config.js";
import { logger } from "../logger.js";
import { SessionStoreError, SessionUnavailableError } from "./loginError.js";
import { processLoginThrottle, type LoginThrottle } from "./loginThrottle.js";
import { ThreadType, type GroupInfo, type LoginQRCallback, type ProfileInfo } from "./zcaTypes.js";

export type ListenerEvent = "connected" | "message" | "undo" | "group_event" | "reaction" | "closed" | "error";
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
  | Readonly<{ name: "forwardMessage"; message: string }>;
/**
 * Một tệp kèm để gửi. `filename` phải có đuôi đúng loại: zca-js chọn cách tải lên theo đuôi
 * (jpg/jpeg/png/webp là ảnh, gif là gif, còn lại là file). Ảnh và gif cần `width`, `height`.
 */
export type ZaloAttachment = Readonly<{ data: Buffer; filename: string; totalSize: number; width?: number; height?: number }>;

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
  | Readonly<{ name: "getAllFriends"; page: number; count: number }>
  | Readonly<{ name: "getAliasList"; page: number; count: number }>
  | Readonly<{ name: "getSentFriendRequest" }>
  | Readonly<{ name: "getLabels" }>
  | Readonly<{ name: "getPinConversations" }>
  | Readonly<{ name: "getMute" }>
  | Readonly<{ name: "getArchivedChatList" }>
  | Readonly<{ name: "getHiddenConversations" }>
  | Readonly<{ name: "searchSticker"; keyword: string; limit: number }>
  | Readonly<{ name: "getStickersDetail"; stickerIds: number[] }>;
export type ZaloReadName = ZaloReadCall["name"];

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
      case "getAllFriends": return this.api.getAllFriends(call.count, call.page);
      case "getAliasList": return this.api.getAliasList(call.count, call.page);
      case "getSentFriendRequest": return this.api.getSentFriendRequest();
      case "getLabels": return this.api.getLabels();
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
        attachments: attachments.map((file) => ({
          data: file.data,
          filename: file.filename,
          metadata: { totalSize: file.totalSize, ...(file.width !== undefined && file.height !== undefined ? { width: file.width, height: file.height } : {}) },
        })),
      } : {}),
    };
    const response = await this.api.sendMessage(message, threadId, kind === "group" ? ThreadType.Group : ThreadType.User) as
      { message?: { msgId?: unknown } | null; attachment?: { msgId?: unknown }[] } | undefined;
    const ids = [response?.message?.msgId, ...(response?.attachment ?? []).map((item) => item?.msgId)]
      .filter((id) => id !== undefined && id !== null && String(id) !== "").map(String);
    return { msgId: ids[0] ?? null, msgIds: ids };
  }

  // Chỗ DUY NHẤT gọi các lệnh gửi dạng khác của zca-js (sendSticker, sendCard, sendLink, forwardMessage). Test nguồn chặn chỗ khác.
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
    }
    const msgId = (response as { msgId?: unknown } | undefined)?.msgId;
    const id = msgId === undefined || msgId === null || String(msgId) === "" ? null : String(msgId);
    return { msgId: id, msgIds: id ? [id] : [] };
  }

  on(event: ListenerEvent, handler: ListenerHandler): void {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler]);
    if (this.attached) this.api.listener.on(event as any, handler as any);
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
  on(event: ListenerEvent, handler: ListenerHandler): void { this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler]); }
  /** false: test tự emit("connected"), hoặc giả websocket không mở được. */
  autoConnect = true;
  start(): void { this.calls.push("start"); if (this.autoConnect) this.emit("connected"); }
  stop(): void { this.calls.push("stop"); }
  emit(event: ListenerEvent, ...args: unknown[]): void { for (const handler of this.handlers.get(event) ?? []) handler(...args); }
}
