// Gửi message.created và sự kiện chung (spec 2026-12-17 §2.4) tới webhook đăng ký đúng loại.
// Hàng đợi nằm trong bộ nhớ: tiến trình tắt thì thứ đang chờ mất, bên nhận đọc bù bằng GET /v1/messages
// hoặc GET /v1/events?after=.
import { createHmac, randomBytes } from "node:crypto";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { setTimeout as delay } from "node:timers/promises";
import type { Pool } from "pg";
import { errorCode } from "../errors.js";
import { logger } from "../logger.js";
import { decryptSession, encryptSession } from "../session/crypto.js";
import { EVENT_COLUMNS, eventInScope, MESSAGE_CREATED } from "./events.js";
import { messageColumns } from "./messageColumns.js";
import { inScope, type ThreadScope } from "./scope.js";
import { checkWebhookUrl, type Resolver, type WebhookTarget } from "./ssrf.js";

export type ThreadFilter = Readonly<{ tags?: string[]; thread_ids?: string[] }>;
export type Sender = (target: WebhookTarget, body: string, headers: Record<string, string>) => Promise<number>;

const RETRY_DELAYS_MS = [1000, 5000, 30_000];
const TIMEOUT_MS = 5000;
// Webhook chết thì mỗi tin giữ hàng đợi gần một phút; không chặn trên thì bộ nhớ phình mãi.
const MAX_QUEUED_PER_WEBHOOK = 1000;

export const signBody = (secret: string, body: string): string =>
  `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;

/** Chữ ký "generic V2" của Hermes: hex HMAC-SHA256 của `<timestamp>.<body>`. */
export const signV2 = (secret: string, timestamp: string, body: string): string =>
  createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");

/** Header gửi kèm mỗi lần thử: cả bộ cũ (x-zg-*) lẫn bộ V2, cùng một timestamp. */
export function signedHeaders(secret: string, body: string, requestId: string, nowMs = Date.now()): Record<string, string> {
  const timestamp = String(Math.floor(nowMs / 1000));
  return {
    "content-type": "application/json",
    "x-zg-signature": signBody(secret, body),
    "x-zg-timestamp": timestamp,
    "X-Webhook-Timestamp": timestamp,
    "X-Webhook-Signature-V2": signV2(secret, timestamp, body),
    "X-Request-ID": requestId,
  };
}

/** Thứ cần gửi: một tin vừa lưu hoặc một sự kiện vừa ghi. */
type Item = Readonly<{ kind: "message" | "event"; id: string }>;
const itemLog = (item: Item) => item.kind === "message" ? { msg_id: item.id } : { event_id: item.id };

export function createWebhookSecret(encryptionKey: Buffer) {
  const secret = randomBytes(32).toString("base64url");
  const encrypted = encryptSession({ secret }, encryptionKey);
  return { secret, ciphertext: encrypted.session_ciphertext, iv: encrypted.session_iv, tag: encrypted.session_tag };
}

/** node:http không tự theo redirect, và `lookup` ghim kết nối vào IP đã kiểm (chống DNS rebinding). */
export const postWebhook: Sender = (target, body, headers) => new Promise((resolve, reject) => {
  const send = target.url.protocol === "https:" ? httpsRequest : httpRequest;
  const outgoing = send(target.url, {
    method: "POST",
    headers: { ...headers, "content-length": String(Buffer.byteLength(body)) },
    agent: false,
    signal: AbortSignal.timeout(TIMEOUT_MS),
    lookup: (_host, options, callback) => {
      if (options.all) callback(null, [{ address: target.address, family: 4 }]);
      else callback(null, target.address, 4);
    },
  }, (response) => {
    resolve(response.statusCode ?? 0);
    response.destroy(); // không cần thân phản hồi
  });
  outgoing.on("error", reject);
  outgoing.end(body);
});

type Webhook = {
  id: string;
  url: string;
  thread_filter: ThreadFilter | null;
  events: string[];
  secret_ciphertext: Buffer;
  secret_iv: Buffer;
  secret_tag: Buffer;
  scope_all: boolean;
  scope_tags: string[];
  scope_thread_ids: string[];
};

const ACTIVE_WEBHOOKS = `SELECT w.id::text AS id, w.url, w.thread_filter, w.events, w.secret_ciphertext, w.secret_iv, w.secret_tag, k.scope_all, k.scope_tags, k.scope_thread_ids
  FROM webhooks w JOIN api_keys k ON k.id = w.key_id WHERE w.active AND k.revoked_at IS NULL`;

const filterScope = (filter: ThreadFilter | null): ThreadScope => ({
  all: !filter?.tags?.length && !filter?.thread_ids?.length,
  tags: filter?.tags ?? [],
  threadIds: filter?.thread_ids ?? [],
});

export type DispatcherOptions = Readonly<{
  resolve?: Resolver;
  send?: Sender;
  sleep?: (ms: number, signal: AbortSignal) => Promise<unknown>;
}>;

export class WebhookDispatcher {
  private intake: Promise<void> = Promise.resolve();
  private readonly queues = new Map<string, { tail: Promise<void>; size: number }>();
  private readonly stopped = new AbortController();

  constructor(private readonly pool: Pool, private readonly encryptionKey: Buffer, private readonly options: DispatcherOptions = {}) {}

  /** Gọi sau khi tin đã lưu. Không bao giờ ném: lỗi webhook không được làm listener tưởng lưu hỏng. */
  publish(msgId: string): void {
    this.accept({ kind: "message", id: msgId });
  }

  /** Gọi sau khi sự kiện đã ghi (POST /v1/events). Không bao giờ ném, không chặn phản hồi. */
  publishEvent(eventId: string): void {
    this.accept({ kind: "event", id: eventId });
  }

  /** Chờ hàng đợi cạn (dùng cho test). */
  async idle(): Promise<void> {
    await this.intake;
    await Promise.all([...this.queues.values()].map((queue) => queue.tail));
  }

  stop(): void {
    this.stopped.abort();
  }

  private accept(item: Item): void {
    if (this.stopped.signal.aborted) return;
    this.intake = this.intake.then(() => this.fanOut(item)).catch((error: unknown) => {
      logger.warn("could not queue webhooks", { ...itemLog(item), code: errorCode(error) ?? null });
    });
  }

  private async fanOut(item: Item): Promise<void> {
    const webhooks = await this.pool.query<Webhook>(`${ACTIVE_WEBHOOKS} ORDER BY w.id`);
    for (const webhook of webhooks.rows) {
      if (await this.matching(webhook, item)) this.enqueue(webhook.id, item);
    }
  }

  private matching(webhook: Webhook, item: Item): Promise<object | undefined> {
    return item.kind === "message" ? this.matchingMessage(webhook, item.id) : this.matchingEvent(webhook, item.id);
  }

  /** Webhook phải đăng ký message.created; tin phải nằm trong phạm vi của key VÀ khớp thread_filter của webhook. */
  private async matchingMessage(webhook: Webhook, msgId: string): Promise<object | undefined> {
    if (!webhook.events.includes(MESSAGE_CREATED)) return undefined;
    const params: unknown[] = [msgId];
    const key = inScope({ all: webhook.scope_all, tags: webhook.scope_tags, threadIds: webhook.scope_thread_ids }, "m.thread_id", params);
    const filter = inScope(filterScope(webhook.thread_filter), "m.thread_id", params);
    const result = await this.pool.query<object>(`SELECT ${messageColumns()} FROM messages m WHERE m.msg_id=$1 AND ${key} AND ${filter}`, params);
    return result.rows[0];
  }

  /**
   * Webhook phải đăng ký đúng loại. Sự kiện có thread: trong phạm vi key VÀ khớp thread_filter.
   * Sự kiện không có thread: chỉ webhook của key `scope_all` (thread_filter chỉ lọc sự kiện có thread).
   */
  private async matchingEvent(webhook: Webhook, eventId: string): Promise<{ type: string } | undefined> {
    const params: unknown[] = [eventId, webhook.events];
    const key = eventInScope({ all: webhook.scope_all, tags: webhook.scope_tags, threadIds: webhook.scope_thread_ids }, params);
    const filter = inScope(filterScope(webhook.thread_filter), "e.thread_id", params);
    const result = await this.pool.query<{ type: string }>(
      `SELECT ${EVENT_COLUMNS} FROM api_events e WHERE e.id = $1::bigint AND e.type = ANY($2::text[]) AND ${key} AND (e.thread_id IS NULL OR ${filter})`,
      params,
    );
    return result.rows[0];
  }

  private enqueue(webhookId: string, item: Item): void {
    const queue = this.queues.get(webhookId) ?? { tail: Promise.resolve(), size: 0 };
    if (queue.size >= MAX_QUEUED_PER_WEBHOOK) {
      logger.warn("webhook queue is full; dropping an item", { webhook_id: webhookId, ...itemLog(item) });
      return;
    }
    this.queues.set(webhookId, queue);
    queue.size += 1;
    queue.tail = queue.tail
      .then(() => this.deliver(webhookId, item))
      .catch((error: unknown) => logger.warn("webhook delivery crashed", { webhook_id: webhookId, code: errorCode(error) ?? null }))
      .finally(() => {
        queue.size -= 1;
        if (queue.size === 0) this.queues.delete(webhookId);
      });
  }

  private async deliver(webhookId: string, item: Item): Promise<void> {
    const sleep = this.options.sleep ?? ((ms: number, signal: AbortSignal) => delay(ms, undefined, { signal }));
    for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length && !this.stopped.signal.aborted; attempt += 1) {
      let status: number | null = null;
      try {
        // Đọc lại mỗi lần thử: webhook đã xoá, key đã thu hồi hay thread đã gỡ nhãn thì thôi gửi.
        const webhook = (await this.pool.query<Webhook>(`${ACTIVE_WEBHOOKS} AND w.id=$1`, [webhookId])).rows[0];
        if (!webhook) return;
        const found = await this.matching(webhook, item);
        if (!found) return;
        const { secret } = decryptSession({ session_ciphertext: webhook.secret_ciphertext, session_iv: webhook.secret_iv, session_tag: webhook.secret_tag }, this.encryptionKey) as { secret: string };
        const target = await checkWebhookUrl(webhook.url, this.options.resolve);
        // Tin giữ trường `event` cũ cho bên nhận đang dùng; sự kiện để cả bản ghi trong `event`.
        const body = item.kind === "message"
          ? JSON.stringify({ event_type: MESSAGE_CREATED, event: MESSAGE_CREATED, message: found })
          : JSON.stringify({ event_type: (found as { type: string }).type, event: found });
        // Ký ngay lúc gửi: mỗi lần thử có timestamp mới (Hermes từ chối lệch quá 300 giây).
        status = await (this.options.send ?? postWebhook)(target, body, signedHeaders(secret, body, `${item.kind === "message" ? "msg" : "evt"}-${item.id}`));
      } catch (error) {
        logger.warn("webhook delivery failed", { webhook_id: webhookId, code: errorCode(error) ?? (error instanceof Error ? error.name : null) });
      }
      try {
        await this.pool.query("UPDATE webhooks SET last_delivery_at=now(), last_status=$2 WHERE id=$1", [webhookId, status]);
      } catch (error) {
        logger.warn("could not record webhook status", { webhook_id: webhookId, code: errorCode(error) ?? null });
      }
      if (status !== null && status >= 200 && status < 300) return;
      const wait = RETRY_DELAYS_MS[attempt];
      if (wait === undefined) return;
      try {
        await sleep(wait, this.stopped.signal);
      } catch {
        return; // đang tắt
      }
    }
  }
}
