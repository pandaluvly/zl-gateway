// Kênh xác nhận webhook: gateway gửi câu hỏi tới app cầu nối của chủ tài khoản, app đó hiện ở đâu tuỳ ý (Discord, Slack, web…)
// rồi trả lời về POST /v1/confirmations/answer. Địa chỉ do người cài đặt trong env, không phải do app có key đặt.
// Thân gửi đi chứa mã dùng một lần: không log thân, không log URL, không log message của lỗi fetch.
import { createHmac, timingSafeEqual } from "node:crypto";
import { signV2 } from "../api/webhooks.js";
import { errorCode } from "../errors.js";
import { logger } from "../logger.js";
import type { WebhookConfirmSettings } from "./settings.js";
import type { Confirmation } from "./store.js";

const TIMEOUT_MS = 10_000;
/** Giờ ký lệch quá mức này thì từ chối. */
const MAX_SKEW_SECONDS = 300;

export type Answer = Readonly<{ code: string; answer: "approve" | "decline"; timestamp: string; signature: string }>;
/** `status`: kết cục cho máy đọc; `text`: câu cho chủ tài khoản đọc. */
export type Closing = Readonly<{ id: string; action_id: string; status: "finished" | "declined" | "expired" | "cancelled"; action_status: string; text: string }>;

export class WebhookConfirmError extends Error {
  override readonly name = "WebhookConfirmError";
  constructor(readonly status: number | null) { super("The confirmation webhook failed"); }
}

/** Chữ ký của câu trả lời: ký cả lựa chọn, nên chữ ký của "decline" không dùng lại cho "approve" được. */
export const signAnswer = (secret: string, timestamp: string, code: string, answer: string): string =>
  createHmac("sha256", secret).update(`${timestamp}.${code}.${answer}`).digest("hex");

export class WebhookConfirmChannel {
  constructor(private readonly settings: WebhookConfirmSettings, private readonly request: typeof fetch = fetch) {}

  /** Không thử lại: hỏng thì thao tác về nháp, app xin lại. */
  async ask(confirmation: Confirmation, code: string): Promise<void> {
    await this.post("confirmation.requested", `ask-${confirmation.id}`, {
      id: confirmation.id, action_id: confirmation.action_id, text: confirmation.summary, code, expires_at: confirmation.expires_at.toISOString(),
    });
  }

  /** False: chưa tới, gọi lại sau. */
  async close(closing: Closing): Promise<boolean> {
    try {
      await this.post("confirmation.closed", `close-${closing.id}`, closing);
      return true;
    } catch {
      return false;
    }
  }

  /** Câu trả lời có đúng do app cầu nối ký, và mới ký không. */
  verify({ code, answer, timestamp, signature }: Answer, nowMs = Date.now()): boolean {
    if (!(Math.abs(nowMs / 1000 - Number(timestamp)) <= MAX_SKEW_SECONDS)) return false;
    const expected = Buffer.from(signAnswer(this.settings.secret, timestamp, code, answer), "utf8");
    const given = Buffer.from(signature, "utf8");
    return given.length === expected.length && timingSafeEqual(given, expected);
  }

  private async post(event: string, requestId: string, confirmation: object): Promise<void> {
    const body = JSON.stringify({ event_type: event, confirmation });
    const timestamp = String(Math.floor(Date.now() / 1000));
    let status: number;
    try {
      const response = await this.request(this.settings.url, {
        // Không theo redirect: câu hỏi kèm mã chỉ tới đúng địa chỉ người cài đã đặt.
        method: "POST", redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS), body,
        headers: { "content-type": "application/json", "X-Webhook-Timestamp": timestamp, "X-Webhook-Signature-V2": signV2(this.settings.secret, timestamp, body), "X-Request-ID": requestId },
      });
      status = response.status;
      await response.body?.cancel().catch(() => undefined);
    } catch (error) {
      logger.warn("confirmation webhook failed", { event, name: error instanceof Error ? error.name : null, code: errorCode((error as { cause?: unknown } | null)?.cause) ?? null });
      throw new WebhookConfirmError(null);
    }
    if (status >= 200 && status < 300) return;
    logger.warn("confirmation webhook failed", { event, status });
    throw new WebhookConfirmError(status);
  }
}
