import { errorCode } from "../errors.js";
import { logger } from "../logger.js";
import { LogNotifier, type AlertKind, type QrNotifier } from "./index.js";

export const ALERT_TEXT: Record<AlertKind, string> = {
  need_qr: "ZL gateway mất phiên, cần quét QR lại.\nChạy trong container: node dist/cli.js login:qr",
  kicked_repeatedly: "ZL gateway bị phiên khác đá 3 lần trong 10 phút (có mở chat.zalo.me?), đã dừng.",
  unstable_connection: "ZL gateway bị ngắt liên tục (5 lần/30 phút). Có thể đang có phiên Zalo web hoặc listener khác cùng tài khoản.",
  directory_sync_failed: "ZL gateway không đồng bộ được danh bạ.",
  thread_info_failed: "ZL gateway không lấy được thông tin của một số cuộc trò chuyện.",
  buffer_overflow: "ZL gateway không ghi được vào cơ sở dữ liệu, bộ đệm đã đầy và đang mất tin.",
  qr_scanned: "Đã quét mã QR. Bấm xác nhận trên điện thoại.",
  qr_expired: "Mã QR hết hạn nhiều lần, đã dừng.\nChạy lại: node dist/cli.js login:qr",
  qr_declined: "Điện thoại đã từ chối đăng nhập bằng QR, đã dừng.",
  qr_failed: "Đăng nhập bằng QR không thành công.\nChạy lại: node dist/cli.js login:qr",
  login_ok: "ZL gateway đã đăng nhập lại.",
};

/** Chờ trước lần thử thứ 2 và thứ 3. Tổng tối đa 3 lần gửi. */
export const RETRY_DELAYS_MS = [2000, 5000] as const;
/** Telegram bảo chờ lâu hơn mức này (429 `retry_after`) thì bỏ, không giữ người gọi quá lâu. */
const MAX_RETRY_AFTER_MS = 30_000;

type Attempt = { retryAfterMs: number } | "done";

const sleepFor = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

/** Đọc `parameters.retry_after` (giây) trong thân lỗi 429 của Bot API; không đọc được thì trả undefined. */
async function retryAfterMs(response: Response): Promise<number | undefined> {
  try {
    const body: unknown = await response.json();
    const seconds = (body as { parameters?: { retry_after?: unknown } } | null)?.parameters?.retry_after;
    return typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : undefined;
  } catch {
    return undefined;
  }
}

export class TelegramNotifier implements QrNotifier {
  readonly deliversQr = true;

  constructor(
    private readonly botToken: string,
    private readonly chatId: string,
    private readonly request: typeof fetch = fetch,
    private readonly sleep: (ms: number) => Promise<void> = sleepFor,
  ) {}

  // `detail` chỉ vào log tại chỗ, không gửi qua Telegram: nội dung tin Zalo không bao giờ ra ngoài.
  async alert(kind: AlertKind, detail?: string): Promise<void> {
    logger.warn("listener alert", { kind, detail });
    await this.call("sendMessage", {
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: this.chatId, text: ALERT_TEXT[kind] }),
    });
  }

  async sendQr(image: Buffer, caption: string): Promise<void> {
    const form = new FormData();
    form.append("chat_id", this.chatId);
    form.append("caption", caption);
    form.append("photo", new Blob([new Uint8Array(image)], { type: "image/png" }), "qr.png");
    await this.call("sendPhoto", { body: form });
  }

  // Thử lại tối đa 3 lần cho lỗi mạng, timeout, 5xx, 429; 4xx khác (sai token, sai chat id) thử lại vẫn hỏng.
  private async call(method: "sendMessage" | "sendPhoto", init: RequestInit): Promise<void> {
    for (let attempt = 0; ; attempt += 1) {
      const result = await this.attempt(method, init, attempt + 1);
      if (result === "done") return;
      const delay = Math.max(RETRY_DELAYS_MS[attempt] ?? Number.POSITIVE_INFINITY, result.retryAfterMs);
      if (attempt >= RETRY_DELAYS_MS.length || delay > MAX_RETRY_AFTER_MS) {
        logger.warn("Telegram request gave up", { method, attempts: attempt + 1 });
        return;
      }
      await this.sleep(delay);
    }
  }

  // URL chứa token: không log URL, không log message của lỗi fetch, không ném.
  private async attempt(method: "sendMessage" | "sendPhoto", init: RequestInit, attempt: number): Promise<Attempt> {
    try {
      const response = await this.request(`https://api.telegram.org/bot${this.botToken}/${method}`, {
        ...init,
        method: "POST",
        signal: AbortSignal.timeout(10_000),
      });
      if (response.ok) {
        await response.body?.cancel();
        return "done";
      }
      logger.warn("Telegram request failed", { method, status: response.status, attempt });
      if (response.status === 429) return { retryAfterMs: (await retryAfterMs(response)) ?? 0 };
      await response.body?.cancel();
      return response.status >= 500 ? { retryAfterMs: 0 } : "done";
    } catch (error) {
      // fetch chỉ ném khi không tới được máy chủ hoặc quá thời gian: đều là lỗi mạng.
      logger.warn("Telegram request failed", { method, attempt, name: error instanceof Error ? error.name : null, code: errorCode(error) ?? errorCode((error as { cause?: unknown } | null)?.cause) ?? null });
      return { retryAfterMs: 0 };
    }
  }
}

export function createNotifier(config: { TELEGRAM_BOT_TOKEN?: string; TELEGRAM_CHAT_ID?: string }): QrNotifier {
  return config.TELEGRAM_BOT_TOKEN && config.TELEGRAM_CHAT_ID
    ? new TelegramNotifier(config.TELEGRAM_BOT_TOKEN, config.TELEGRAM_CHAT_ID)
    : new LogNotifier();
}
