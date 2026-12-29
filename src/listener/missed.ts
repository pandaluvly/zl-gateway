// Lấy bù tin lỡ trong lúc gateway không nghe (khởi động lại, rớt mạng) — spec 2026-12-29.
// Hỏi qua chính websocket đang mở, mỗi loại chat một yêu cầu, không gọi API theo từng nhóm.
// Không log nội dung tin, không log message của lỗi.
import { errorCode } from "../errors.js";
import { logger } from "../logger.js";
import type { ZaloClient, ZaloThreadKind } from "../zalo/client.js";
import { ThreadType, type Message, type Undo } from "../zalo/zcaTypes.js";
import type { MessageStore } from "./store.js";

/** Lùi thêm chừng này trước mốc: tin tới muộn hay lệch giờ vẫn được xét. Trùng thì bỏ theo msg_id. */
const MARGIN_MS = 2 * 60_000;
/** Không lấy tin cũ hơn chừng này, dù gateway tắt lâu hơn. */
const MAX_AGE_MS = 7 * 86_400_000;
const ANSWER_TIMEOUT_MS = 15_000;
const PAGE_GAP_MS = 1_000;
/** Trang thật có 50 tin. */
const MAX_PAGES = 100;
/** Chưa xong thì thử lại trong cùng kết nối; hết lượt thì chờ lần nối sau. */
const RETRY_MS = [60_000, 300_000, 900_000] as const;

export type MissedItem = { event: "message"; data: Message } | { event: "undo"; data: Undo };
type Store = Pick<MessageStore, "markMissed" | "clearMissed" | "lastKnown" | "unknownMessages" | "awaitsUndo">;
/** `done`: không cần hỏi lại; `retry`: Zalo chưa trả đủ, giữ mốc. */
type Collected = Readonly<{ messages: Message[]; done: boolean }>;

const idOf = (message: Message): string => String(message.data?.msgId ?? "");
const timeOf = (message: Message): number => Number(message.data?.ts);
const recalledId = (message: Message): string | null => {
  const content = message.data?.content as unknown;
  if (content === null || typeof content !== "object" || !("deleteMsg" in content)) return null;
  return String((content as { globalMsgId?: unknown }).globalMsgId ?? "");
};
const iso = (ms: number): string | null => Number.isFinite(ms) ? new Date(ms).toISOString() : null;

export class MissedMessages {
  /** Mốc đang phải lấy bù, bản sao của accounts.missed_since. */
  private since: number | null = null;
  /** Lúc rớt kết nối, chưa kịp ghi vào database. */
  private lostAt: number | null = null;
  /** Lần ghi mốc gần nhất hỏng: phải ghi lại trước khi lấy bù. */
  unmarked = false;
  /** Tăng mỗi lần dừng: lượt lấy bù của kết nối cũ tự bỏ. */
  private generation = 0;
  private running = false;
  private retries = 0;
  /** Loại chat đã đọc xong trong kết nối này: lượt thử lại không hỏi lại. */
  private readonly finished = new Set<ZaloThreadKind>();
  /** Số lần Zalo trả rỗng trong kết nối này, từng loại chat. Lần không trả lời không tính. */
  private readonly empties = new Map<ZaloThreadKind, number>();
  private marking?: Promise<void>;
  private retryTimer?: NodeJS.Timeout;
  private waiting?: { kind: ZaloThreadKind; settle: (messages: unknown) => void };
  private wake?: () => void;

  /** `save` phải ném khi database hỏng: lưu chưa được thì chưa xong. */
  constructor(private readonly client: Pick<ZaloClient, "requestOldMessages">, private readonly store: Store,
    private readonly save: (item: MissedItem) => Promise<void>, private readonly now = () => Date.now()) {}

  /** Kết nối vừa rớt. Mốc này dùng khi lúc nối lại không hỏi được database. */
  lost(): void {
    this.stop();
    this.lostAt ??= this.now();
  }

  /** Gọi TRƯỚC khi mở kết nối: tin mới lưu sau đó sẽ đẩy "tin cuối" qua khỏi khoảng lỡ. Không ném. */
  async mark(): Promise<void> {
    this.stop();
    this.retries = 0;
    this.finished.clear();
    this.empties.clear();
    try {
      await this.writeMark();
    } catch (error) {
      this.unmarked = true;
      // Dùng khi database chưa có tin nào khác để làm mốc sớm hơn.
      this.lostAt ??= this.now();
      logger.warn("could not record where missed messages start", { code: errorCode(error) ?? null });
    }
  }

  /**
   * Gọi trước khi lưu tin nếu còn `unmarked`: phải có mốc trước, kẻo tin sắp lưu thành "tin cuối" và che mất khoảng lỡ.
   * Ném khi database hỏng: người gọi giữ tin lại.
   */
  writeMark(): Promise<void> {
    return this.marking ??= this.storeMark().finally(() => { this.marking = undefined; });
  }

  private async storeMark(): Promise<void> {
    this.since = (await this.store.markMissed(this.lostAt === null ? null : new Date(this.lostAt)))?.getTime() ?? null;
    this.lostAt = null;
    this.unmarked = false;
  }

  /** Dừng lượt đang chạy (rớt, nối lại, tắt). Mốc vẫn giữ. */
  stop(): void {
    this.generation += 1;
    this.running = false;
    clearTimeout(this.retryTimer);
    this.waiting?.settle(null);
    this.wake?.();
  }

  /** Zalo trả lời một yêu cầu. Không ai chờ thì bỏ qua. */
  received(messages: unknown, type: unknown): void {
    const kind = type === ThreadType.Group ? "group" : "user";
    if (this.waiting?.kind === kind) this.waiting.settle(messages);
  }

  /** Gọi khi kết nối đã có khoá giải mã. Đang chạy rồi thì thôi. Không ném. */
  async run(): Promise<void> {
    if (this.running || (this.since === null && !this.unmarked)) return;
    clearTimeout(this.retryTimer);
    this.running = true;
    const generation = this.generation;
    const complete = await this.recover(generation);
    if (generation !== this.generation) return;
    this.running = false;
    const wait = RETRY_MS[this.retries];
    if (complete || wait === undefined) return;
    this.retries += 1;
    this.retryTimer = setTimeout(() => void this.run(), wait);
  }

  /** Một lượt lấy bù. True: xong, mốc đã xoá. Không ném. */
  private async recover(generation: number): Promise<boolean> {
    const failed = (error: unknown): false => {
      logger.warn("could not recover missed messages", { code: errorCode(error) ?? null });
      return false;
    };
    try {
      if (this.unmarked) await this.writeMark();
    } catch (error) {
      return failed(error);
    }
    if (this.since === null) return true;
    const oldest = this.now() - MAX_AGE_MS;
    if (this.since < oldest) logger.warn("missed messages older than seven days are not recovered", { since: iso(this.since) });
    const cutoff = Math.max(this.since - MARGIN_MS, oldest);
    let complete = true;
    for (const kind of ["user", "group"] as const) {
      if (generation !== this.generation) return false;
      if (this.finished.has(kind)) continue;
      // Loại này hỏng thì vẫn thử loại kia.
      try {
        const { messages, done } = await this.collect(kind, this.since, cutoff, generation);
        const recovered = await this.saveUnknown(messages, kind, generation);
        if (recovered > 0) logger.info("missed messages recovered", { type: kind, recovered });
        if (done && generation === this.generation) this.finished.add(kind);
        complete &&= done;
      } catch (error) {
        complete = failed(error);
      }
    }
    if (!complete || generation !== this.generation) return false;
    try {
      await this.store.clearMissed();
    } catch (error) {
      return failed(error);
    }
    if (generation === this.generation) this.since = null;
    return true;
  }

  /** Đọc tới từ tin cuối đã có, chưa lưu gì cho tới khi gom xong: lệnh thu hồi phải xét sau tin gốc. */
  private async collect(kind: ZaloThreadKind, since: number, cutoff: number, generation: number): Promise<Collected> {
    const startedAt = this.now();
    const anchor = await this.store.lastKnown(kind, new Date(since), new Date(cutoff));
    // Chưa từng có tin loại này: không có mốc để hỏi, và gateway không kéo lịch sử cũ về.
    if (anchor === null || generation !== this.generation) return { messages: [], done: anchor === null };
    const found = new Map<string, Message>();
    let newest = anchor.at.getTime();
    let oldest = Number.POSITIVE_INFINITY;
    let cursor = anchor.msgId;
    let page = 0;
    // `newest`, `oldest` cho biết Zalo thật sự trả khoảng nào.
    const finish = (end: "reached" | "gap" | "empty" | "no_answer" | "repeated" | "wrong_order" | "page_limit", done: boolean): Collected => {
      logger[end === "reached" ? "info" : "warn"]("missed messages checked", { type: kind, end, since: iso(cutoff), pages: page, received: found.size, newest: found.size > 0 ? iso(newest) : null, oldest: iso(oldest) });
      const messages = [...found.values()].filter((message) => timeOf(message) >= cutoff).sort((left, right) => timeOf(left) - timeOf(right));
      return { messages, done };
    };
    // Tin đã có đứng ngay sau mốc phải nằm trong trang đầu; không thì Zalo đã bỏ qua một đoạn.
    const caughtUp = (): Collected => finish(anchor.nextAt !== null && oldest > anchor.nextAt.getTime() ? "gap" : "reached", true);
    for (;;) {
      page += 1;
      const answer = await this.ask(kind, cursor);
      if (generation !== this.generation) return { messages: [], done: false };
      if (!Array.isArray(answer)) return finish("no_answer", false);
      const rest = (answer as Message[]).filter((message) => idOf(message) !== cursor);
      if (rest.length === 0) {
        if (page > 1) return caughtUp();
        // Có tin đã biết sau mốc mà Zalo trả rỗng: hỏi lại vài lần, vẫn rỗng thì thôi, không giữ mốc mãi.
        const empties = (this.empties.get(kind) ?? 0) + 1;
        this.empties.set(kind, empties);
        return finish("empty", anchor.nextAt === null || empties > RETRY_MS.length);
      }
      const fresh = rest.filter((message) => idOf(message) !== "" && idOf(message) !== anchor.msgId && Number.isFinite(timeOf(message)) && !found.has(idOf(message)));
      // Trang có tin mà không tin nào mới: Zalo lặp trang cũ, chưa chắc đã hết.
      if (fresh.length === 0) return finish(page === 1 ? "no_answer" : "repeated", false);
      // Hỏi tin sau mốc mà chỉ nhận tin trước mốc: Zalo không theo mốc, phần lỡ chưa lấy được.
      const backwards = fresh.every((message) => timeOf(message) < newest);
      for (const message of fresh) {
        found.set(idOf(message), message);
        oldest = Math.min(oldest, timeOf(message));
        if (timeOf(message) >= newest) { newest = timeOf(message); cursor = idOf(message); }
      }
      if (backwards) return finish("wrong_order", false);
      // Từ đây trở đi kết nối đang mở đã nghe được.
      if (newest >= startedAt) return caughtUp();
      if (page >= MAX_PAGES) return finish("page_limit", true);
      await this.pause();
      if (generation !== this.generation) return { messages: [], done: false };
    }
  }

  /** Lưu theo thứ tự gửi, chỉ thứ chưa có. Trả số tin (và lần thu hồi) vừa thêm. */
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

  private ask(kind: ZaloThreadKind, cursor: string): Promise<unknown> {
    return new Promise((resolve) => {
      const settle = (messages: unknown): void => {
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
