// Lấy bù tin lỡ trong lúc gateway không nghe (khởi động lại, rớt mạng) — spec 2026-12-29.
// Hỏi qua chính websocket đang mở, mỗi loại chat một yêu cầu, như Zalo Web làm lúc mở lên; không gọi API theo từng nhóm.
// Không log nội dung tin, không log message của lỗi.
import { errorCode } from "../errors.js";
import { logger } from "../logger.js";
import type { ZaloClient, ZaloThreadKind } from "../zalo/client.js";
import { ThreadType, type Message, type Undo } from "../zalo/zcaTypes.js";
import type { MessageStore } from "./store.js";

/** Lùi thêm chừng này trước tin cuối đã lưu: tin tới muộn hay lệch giờ vẫn được xét. Trùng thì bỏ theo msg_id. */
const MARGIN_MS = 2 * 60_000;
/** Không lấy tin cũ hơn chừng này, dù gateway tắt lâu hơn. */
const MAX_AGE_MS = 7 * 86_400_000;
const ANSWER_TIMEOUT_MS = 15_000;
const PAGE_GAP_MS = 1_000;
const MAX_PAGES = 10;

export type MissedItem = { event: "message"; data: Message } | { event: "undo"; data: Undo };
type Store = Pick<MessageStore, "lastMessageAt" | "unknownMessages" | "awaitsUndo">;

const idOf = (message: Message): string => String(message.data?.msgId ?? "");
const timeOf = (message: Message): number => Number(message.data?.ts);
const recalledId = (message: Message): string | null => {
  const content = message.data?.content as unknown;
  if (content === null || typeof content !== "object" || !("deleteMsg" in content)) return null;
  return String((content as { globalMsgId?: unknown }).globalMsgId ?? "");
};
const iso = (ms: number): string | null => Number.isFinite(ms) ? new Date(ms).toISOString() : null;

export class MissedMessages {
  /** Tin cuối đã lưu trước khoảng lỡ. Giữ tới khi lấy bù xong: lần nối này hỏng thì lần nối sau lấy từ đúng chỗ đó. */
  private since: number | null = null;
  /** Tăng mỗi lần nối lại: lượt lấy bù của kết nối cũ tự dừng. */
  private generation = 0;
  private waiting?: { kind: ZaloThreadKind; settle: (messages: Message[] | null) => void };
  private wake?: () => void;

  constructor(private readonly client: Pick<ZaloClient, "requestOldMessages">, private readonly store: Store,
    private readonly save: (item: MissedItem) => Promise<void>, private readonly now = () => Date.now()) {}

  /** Gọi TRƯỚC khi mở kết nối: tin mới lưu sau đó sẽ đẩy mốc "tin cuối" qua khỏi khoảng lỡ. Không ném. */
  async mark(): Promise<void> {
    this.stop();
    try {
      const last = await this.store.lastMessageAt();
      // Chưa có tin nào: máy mới cài, không kéo lịch sử cũ về.
      if (last !== null) this.since = Math.min(this.since ?? Infinity, last.getTime());
    } catch (error) {
      logger.warn("could not find the last saved message", { code: errorCode(error) ?? null });
    }
  }

  /** Dừng lượt đang chạy (nối lại, tắt). Mốc vẫn giữ. */
  stop(): void {
    this.generation += 1;
    this.waiting?.settle(null);
    this.wake?.();
  }

  /** Zalo trả lời một yêu cầu. Không ai chờ thì bỏ qua. */
  received(messages: unknown, type: unknown): void {
    const kind = type === ThreadType.Group ? "group" : "user";
    if (this.waiting?.kind === kind) this.waiting.settle(Array.isArray(messages) ? messages as Message[] : []);
  }

  /** Gọi khi kết nối đã có khoá giải mã. Không ném. */
  async run(): Promise<void> {
    if (this.since === null) return;
    this.stop();
    const generation = this.generation;
    const cutoff = Math.max(this.since - MARGIN_MS, this.now() - MAX_AGE_MS);
    let complete = true;
    for (const kind of ["user", "group"] as const) {
      try {
        if (!await this.fill(kind, cutoff, generation)) complete = false;
      } catch (error) {
        complete = false;
        logger.warn("could not recover missed messages", { type: kind, code: errorCode(error) ?? null });
      }
      if (generation !== this.generation) return;
    }
    if (complete) this.since = null;
  }

  /** Đi từ tin mới nhất lùi về mốc. False: chưa xong, lần nối sau làm lại. */
  private async fill(kind: ZaloThreadKind, cutoff: number, generation: number): Promise<boolean> {
    const seen = new Set<string>();
    let cursor: string | null = null;
    let recovered = 0;
    let newest = Number.NEGATIVE_INFINITY;
    let oldest = Number.POSITIVE_INFINITY;
    for (let page = 1; ; page += 1) {
      const answer = await this.ask(kind, cursor);
      if (generation !== this.generation) return false;
      if (answer === null) {
        logger.warn("Zalo did not answer the missed message request", { type: kind, page, recovered });
        return false;
      }
      const fresh = answer.filter((message) => idOf(message) !== "" && Number.isFinite(timeOf(message)) && !seen.has(idOf(message)))
        .sort((left, right) => timeOf(left) - timeOf(right));
      for (const message of fresh) seen.add(idOf(message));
      const first = fresh[0];
      const last = fresh.at(-1);
      if (first && last) {
        oldest = Math.min(oldest, timeOf(first));
        newest = Math.max(newest, timeOf(last));
      }
      recovered += await this.saveUnknown(fresh.filter((message) => timeOf(message) >= cutoff), kind, generation);
      if (generation !== this.generation) return false;

      const reached = first === undefined || timeOf(first) < cutoff;
      if (reached || page >= MAX_PAGES) {
        // `newest`, `oldest` cho biết Zalo thật sự trả khoảng nào; `reached: false` là còn tin cũ hơn chưa lấy.
        logger[reached ? "info" : "warn"]("missed messages checked", { type: kind, since: iso(cutoff), pages: page, received: seen.size, recovered, newest: iso(newest), oldest: iso(oldest), reached });
        return true;
      }
      cursor = idOf(first);
      await this.pause();
      if (generation !== this.generation) return false;
    }
  }

  /** Lưu theo đúng thứ tự gửi, chỉ thứ chưa có. Trả số tin (và lần thu hồi) vừa thêm. */
  private async saveUnknown(messages: Message[], kind: ZaloThreadKind, generation: number): Promise<number> {
    if (messages.length === 0) return 0;
    const unknown = await this.store.unknownMessages(messages.map(idOf));
    let saved = 0;
    for (const message of messages) {
      if (generation !== this.generation) return saved;
      const recalled = recalledId(message);
      if (recalled !== null) {
        // Chỉ khi tin gốc đã lưu mà chưa đánh dấu: lấy bù lại lần nữa không ghi thêm sự kiện.
        if (recalled === "" || !await this.store.awaitsUndo(recalled)) continue;
        await this.save({ event: "undo", data: { data: message.data, threadId: message.threadId, isSelf: message.isSelf, isGroup: kind === "group" } as unknown as Undo });
      } else {
        if (!unknown.has(idOf(message))) continue;
        await this.save({ event: "message", data: message });
      }
      saved += 1;
    }
    return saved;
  }

  private ask(kind: ZaloThreadKind, cursor: string | null): Promise<Message[] | null> {
    return new Promise((resolve) => {
      const settle = (messages: Message[] | null): void => {
        clearTimeout(timer);
        this.waiting = undefined;
        resolve(messages);
      };
      const timer = setTimeout(() => settle(null), ANSWER_TIMEOUT_MS);
      this.waiting = { kind, settle };
      try {
        this.client.requestOldMessages(kind, cursor);
      } catch {
        settle(null);
      }
    });
  }

  private pause(): Promise<void> {
    return new Promise((resolve) => {
      const done = (): void => { clearTimeout(timer); this.wake = undefined; resolve(); };
      const timer = setTimeout(done, PAGE_GAP_MS);
      this.wake = done;
    });
  }
}
