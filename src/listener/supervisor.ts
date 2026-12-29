import type { Pool } from "pg";
import { backoffMs, errorCode, isConnectionError } from "../errors.js";
import { logger } from "../logger.js";
import type { AlertKind, Notifier } from "../notify/index.js";
import type { ZaloClient } from "../zalo/client.js";
import { isLoginRejected } from "../zalo/loginError.js";
import { CloseReason, type GroupEvent, type Message, type Reaction, type Undo } from "../zalo/zcaTypes.js";
import { MissedMessages } from "./missed.js";
import type { MessageStore } from "./store.js";

export type ListenerStatus = "connected" | "reconnecting" | "need_qr" | "db_down" | "stopped";
type BufferedEvent =
  | { event: "message"; data: Message }
  | { event: "undo"; data: Undo }
  | { event: "group_event"; data: GroupEvent }
  | { event: "reaction"; data: Reaction };

// Mã đóng khi phiên khác đá mình; mọi mã còn lại coi là mạng / máy chủ.
const KICK_CODES = new Set<number>([CloseReason.DuplicateConnection, CloseReason.KickConnection]);
// Kết nối giữ được chừng này thì backoff quay về 5s.
const STABLE_CONNECTION_MS = 60_000;
// Chờ websocket mở tối đa chừng này.
const OPEN_TIMEOUT_MS = 30_000;
// Đóng sớm hơn 5 phút là kết nối không bền (vd listener khác cùng tài khoản giành phiên bằng mã 1000).
const UNSTABLE_CONNECTION_MS = 300_000;
const UNSTABLE_WINDOW_MS = 1_800_000;
const UNSTABLE_LIMIT = 5;
const UNSTABLE_ALERT_GAP_MS = 3_600_000;
type OpenResult = "open" | "timeout" | "aborted";

// Chỉ name và code: message của lỗi zca-js có thể chép bản rõ của tin hoặc ngữ cảnh phiên.
const errorSummary = (error: unknown): { name: string | null; code: string | null } => {
  const wrapper = error !== null && typeof error === "object" ? error as { error?: unknown } : undefined;
  const inner = wrapper?.error ?? error; // ws bọc lỗi thật trong ErrorEvent.error
  const name = inner !== null && typeof inner === "object" && "name" in inner ? String(inner.name) : null;
  return { name, code: errorCode(inner) ?? null };
};

export class ListenerSupervisor {
  status: ListenerStatus = "reconnecting";
  private kicks: number[] = [];
  private shortConnections: number[] = [];
  private lastUnstableAlert = Number.NEGATIVE_INFINITY;
  private settleOpen?: (result: OpenResult) => void;
  private attempts = 0;
  private connectedAt?: number;
  private stopped = false;
  private shuttingDown = false;
  private reconnectScheduled = false;
  private reconnectTimer?: NodeJS.Timeout;
  private heartbeat?: NodeJS.Timeout;
  private drainTimer?: NodeJS.Timeout;
  private drainWork?: Promise<void>;
  private lastOverflowAlert = Number.NEGATIVE_INFINITY;
  private buffer: BufferedEvent[] = [];
  private readonly missed: MissedMessages;

  constructor(
    private readonly client: ZaloClient,
    private readonly store: MessageStore,
    private readonly pool: Pool,
    private readonly accountId: number,
    private readonly notifier: Notifier,
    private readonly kumaUrl?: string,
    private readonly now = () => Date.now(),
  ) {
    this.missed = new MissedMessages(client, store, (item) => this.saveMissed(item), now);
  }

  async start(alreadyLoggedIn = false): Promise<void> {
    this.client.on("connected", () => this.settleOpen?.("open"));
    this.client.on("message", (data) => void this.persist({ event: "message", data: data as Message }));
    this.client.on("undo", (data) => void this.persist({ event: "undo", data: data as Undo }));
    this.client.on("group_event", (data) => void this.persist({ event: "group_event", data: data as GroupEvent }));
    this.client.on("reaction", (data) => void this.persist({ event: "reaction", data: data as Reaction }));
    this.client.on("cipher_key", () => void this.missed.run());
    this.client.on("old_messages", (messages, type) => this.missed.received(messages, type));
    this.client.on("closed", (code) => void this.closed(Number(code)));
    // "error" không có nghĩa là mất kết nối; đứt thật thì zca-js phát thêm "closed".
    this.client.on("error", (error) => logger.warn("Zalo listener error", errorSummary(error)));
    this.heartbeat = setInterval(() => void this.beat(), 60_000);
    await this.tryConnect(alreadyLoggedIn);
  }

  private async tryConnect(alreadyLoggedIn: boolean): Promise<void> {
    try {
      await this.connect(alreadyLoggedIn);
    } catch (error) {
      if (this.stopped) return;
      logger.warn("Zalo connect failed", errorSummary(error));
      if (isLoginRejected(error)) await this.needQr();
      else this.scheduleReconnect();
    }
  }

  private waitForOpen(): Promise<OpenResult> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.settleOpen?.("timeout"), OPEN_TIMEOUT_MS);
      this.settleOpen = (result) => {
        clearTimeout(timer);
        this.settleOpen = undefined;
        resolve(result);
      };
    });
  }

  private async connect(alreadyLoggedIn: boolean): Promise<void> {
    let opened: Promise<OpenResult>;
    try {
      if (!alreadyLoggedIn) {
        this.client.stop();
        await this.client.login();
      }
      await this.missed.mark();
      if (this.stopped) return;
      opened = this.waitForOpen(); // đặt trước start() để không lỡ "connected"
      this.client.start();
    } catch (error) {
      this.settleOpen?.("aborted");
      throw error;
    } finally {
      this.reconnectScheduled = false;
    }
    const result = await opened;
    // "aborted": closed() hoặc stop() đã lo phần còn lại.
    if (result === "aborted") return;
    if (result === "timeout") {
      logger.warn("Zalo listener did not connect in time", { timeoutMs: OPEN_TIMEOUT_MS });
      this.missed.lost();
      this.client.stop();
      this.scheduleReconnect();
      return;
    }
    try {
      this.status = "connected";
      this.connectedAt = this.now();
      logger.info("Zalo listener connected", { attempt: this.attempts });
      await this.pool.query("UPDATE accounts SET status='active',last_connected_at=now(),updated_at=now() WHERE id=$1", [this.accountId]);
      await this.drain();
    } catch (error) {
      this.connectedAt = undefined;
      this.missed.lost();
      this.client.stop();
      throw error;
    }
  }

  private async closed(code: number): Promise<void> {
    // Đóng trước khi mở xong: huỷ lượt chờ, kẻo hết 30s nó dừng nhầm lượt nối sau.
    this.settleOpen?.("aborted");
    this.missed.lost();
    if (this.stopped || this.status === "need_qr" || this.reconnectScheduled) return;
    logger.warn("Zalo listener closed", { code });
    const lifetime = this.connectedAt === undefined ? undefined : this.now() - this.connectedAt;
    if (lifetime !== undefined && lifetime >= STABLE_CONNECTION_MS) this.attempts = 0;
    this.connectedAt = undefined;

    if (KICK_CODES.has(code)) {
      this.kicks = this.kicks.filter((time) => this.now() - time < 600_000);
      this.kicks.push(this.now());
      if (this.kicks.length >= 3) {
        this.stopped = true;
        this.status = "stopped";
        this.client.stop();
        await this.recordStatus("stopped");
        await this.alert("kicked_repeatedly", `another session closed the listener (code ${code})`);
        return;
      }
    }
    this.scheduleReconnect();
    if (lifetime !== undefined && lifetime < UNSTABLE_CONNECTION_MS) await this.countShortConnection();
  }

  private async countShortConnection(): Promise<void> {
    const now = this.now();
    this.shortConnections = this.shortConnections.filter((time) => now - time < UNSTABLE_WINDOW_MS);
    this.shortConnections.push(now);
    if (this.shortConnections.length < UNSTABLE_LIMIT || now - this.lastUnstableAlert < UNSTABLE_ALERT_GAP_MS) return;
    this.lastUnstableAlert = now;
    await this.alert("unstable_connection", "có thể có phiên Zalo web/listener khác đang chạy");
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.status === "need_qr" || this.reconnectScheduled) return;
    this.reconnectScheduled = true;
    this.status = "reconnecting";
    const wait = backoffMs(this.attempts);
    this.attempts += 1;
    this.reconnectTimer = setTimeout(() => void this.tryConnect(false), wait);
  }

  private async needQr(): Promise<void> {
    this.status = "need_qr";
    this.client.stop();
    await this.recordStatus("need_qr");
    await this.alert("need_qr");
  }

  private async recordStatus(status: "stopped" | "need_qr"): Promise<void> {
    try {
      await this.pool.query("UPDATE accounts SET status=$2,updated_at=now() WHERE id=$1", [this.accountId, status]);
    } catch (error) {
      logger.error("could not record listener status", { code: errorCode(error), error });
    }
  }

  private async alert(kind: AlertKind, detail?: string): Promise<void> {
    try {
      await this.notifier.alert(kind, detail);
    } catch (error) {
      logger.error("could not send alert", { kind, code: errorCode(error) });
    }
  }

  private async save(item: BufferedEvent): Promise<void> {
    if (this.missed.unmarked) {
      try {
        await this.missed.writeMark();
      } catch (error) {
        // Database hỏng: tin vào đệm, chờ ghi được mốc. Lỗi khác thì vẫn lưu, không vì cái mốc mà bỏ tin.
        if (isConnectionError(error)) throw error;
        logger.warn("could not record where missed messages start", { code: errorCode(error) ?? null });
      }
    }
    if (item.event === "message") await this.store.saveMessage(item.data);
    else if (item.event === "undo") await this.store.saveUndo(item.data);
    else if (item.event === "reaction") await this.store.saveReaction(item.data);
    else await this.store.saveGroupEvent(item.data);
  }

  /** Tin lấy bù: database hỏng thì ném để giữ mốc, không vào đệm. Tin hỏng thì bỏ như tin mới. */
  private async saveMissed(item: BufferedEvent): Promise<void> {
    try {
      await this.save(item);
    } catch (error) {
      if (isConnectionError(error)) throw error;
      this.logDiscarded(item, error);
    }
  }

  // Không log nội dung tin, kể cả error.message (Postgres có thể chép giá trị cột vào đó).
  private logDiscarded(item: BufferedEvent, error: unknown): void {
    const msgId = item.event === "message" ? item.data.data?.msgId
      : item.event === "undo" ? item.data.data?.content?.globalMsgId
      : undefined;
    logger.error("discarding invalid listener event", {
      msg_id: msgId == null ? null : String(msgId),
      thread_id: item.data.threadId || null,
      code: errorCode(error) ?? null,
    });
  }

  // db_down chỉ thay cho "connected": không được che "stopped", "need_qr", "reconnecting".
  private markDbDown(): void {
    if (this.status === "connected") this.status = "db_down";
  }

  private markDbUp(): void {
    if (this.status === "db_down") this.status = "connected";
  }

  // Vẫn xả đệm khi listener đã dừng vì bị đá; chỉ ngừng hẹn giờ khi tiến trình tắt.
  private scheduleDrain(): void {
    if (this.shuttingDown || this.buffer.length === 0 || this.drainTimer) return;
    this.drainTimer = setTimeout(() => {
      this.drainTimer = undefined;
      void this.drain().finally(() => this.scheduleDrain());
    }, 15_000);
  }

  private async persist(item: BufferedEvent): Promise<void> {
    try {
      await this.save(item);
      this.markDbUp();
      if (this.buffer.length) void this.drain();
    } catch (error) {
      if (!isConnectionError(error)) {
        this.logDiscarded(item, error);
        return;
      }
      this.markDbDown();
      this.buffer.push(item);
      if (this.buffer.length > 10_000) {
        this.buffer.shift();
        if (this.now() - this.lastOverflowAlert >= 600_000) {
          this.lastOverflowAlert = this.now();
          await this.alert("buffer_overflow", "listener memory buffer exceeded 10000 events");
        }
      }
      logger.error("database unavailable; buffered listener event", { code: errorCode(error), error });
      this.scheduleDrain();
    }
  }

  private drain(): Promise<void> {
    if (this.drainWork) return this.drainWork;
    this.drainWork = this.runDrain().finally(() => { this.drainWork = undefined; });
    return this.drainWork;
  }

  private async runDrain(): Promise<void> {
    while (this.buffer.length) {
      const item = this.buffer.shift();
      if (!item) continue;
      try {
        await this.save(item);
        this.markDbUp();
      } catch (error) {
        if (!isConnectionError(error)) {
          this.logDiscarded(item, error);
          continue;
        }
        this.buffer.unshift(item);
        this.markDbDown();
        logger.error("database still unavailable; retaining listener buffer", { code: errorCode(error), error });
        this.scheduleDrain();
        return;
      }
    }
  }

  private async beat(): Promise<void> {
    if (!this.kumaUrl || this.status !== "connected") return;
    try {
      await fetch(this.kumaUrl, { signal: AbortSignal.timeout(10_000) });
    } catch (error) {
      logger.warn("Kuma heartbeat failed", { error });
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.shuttingDown = true;
    if (this.heartbeat) clearInterval(this.heartbeat);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.drainTimer) clearTimeout(this.drainTimer);
    this.settleOpen?.("aborted");
    this.missed.stop();
    this.client.stop();

    // Hạn chung 10s cho cả xả đệm lẫn flushInfo (flushInfo gọi Zalo, có thể kẹt lâu).
    const flush = async (): Promise<void> => {
      await this.drain();
      try {
        await this.store.flush();
      } catch (error) {
        logger.warn("could not flush thread info on shutdown", { code: errorCode(error), error });
      }
    };
    let deadline: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        flush(),
        new Promise<void>((resolve) => { deadline = setTimeout(resolve, 10_000); }),
      ]);
    } finally {
      if (deadline) clearTimeout(deadline);
    }
    if (this.buffer.length) logger.error("shutting down with unsaved listener events", { count: this.buffer.length });
  }
}
