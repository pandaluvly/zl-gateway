import { errorCode } from "../errors.js";
import { logger } from "../logger.js";
import type { AlertKind, QrNotifier } from "../notify/index.js";
import type { ZaloClient } from "../zalo/client.js";
import { LoginQRCallbackEventType, type LoginQRCallback, type LoginQRCallbackEvent } from "../zalo/zcaTypes.js";
import type { DbSessionProvider, ZaloCredentials } from "./dbSessionProvider.js";

export const QR_CAPTION = "Quét bằng app Zalo trên điện thoại trong 60 giây";
const MAX_RETRIES = 5;
const AUTO_GAP_MS = 600_000;
// zca-js tự cho mỗi mã 100s (6 mã ≈ 10 phút), nhưng các bước trước đó không có timeout.
const FLOW_DEADLINE_MS = 900_000;

export type QrResult<C> =
  | { status: "ok"; client: C }
  | { status: "busy" | "throttled" | "unavailable" | "expired" | "declined" | "failed" };

const summary = (error: unknown) => ({ name: error instanceof Error ? error.name : null, code: errorCode(error) ?? null });

export class QrLogin<C extends ZaloClient = ZaloClient> {
  private active = false;
  private lastStarted = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly createClient: () => C,
    private readonly sessions: Pick<DbSessionProvider, "save">,
    private readonly notifier: QrNotifier,
    private readonly now = () => Date.now(),
  ) {}

  /**
   * Một luồng QR mỗi lúc. Luồng tự động (manual=false) tối đa 1 lần / 10 phút;
   * lệnh `login:qr` truyền manual=true. Không bao giờ ném lỗi.
   */
  async run({ manual = false }: { manual?: boolean } = {}): Promise<QrResult<C>> {
    if (this.active) return { status: "busy" };
    if (!manual && this.now() - this.lastStarted < AUTO_GAP_MS) return { status: "throttled" };
    if (!this.notifier.deliversQr) {
      logger.error("QR login needs TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID to deliver the image");
      return { status: "unavailable" };
    }
    this.active = true;
    this.lastStarted = this.now();
    try {
      return await this.flow();
    } finally {
      this.active = false;
    }
  }

  private async flow(): Promise<QrResult<C>> {
    const state: {
      done: boolean;
      retries: number;
      ending?: "expired" | "declined";
      credentials?: ZaloCredentials;
      abort?: () => unknown;
    } = { done: false, retries: 0 };

    // zca-js không await callback: xử lý đồng bộ, không được ném, không để promise nào bị bỏ rơi.
    // retry()/abort() phải gọi ngay trong callback, nếu không promise của loginQR đã bị từ chối.
    const handle = (event: LoginQRCallbackEvent): void => {
      if (event.type === LoginQRCallbackEventType.GotLoginInfo) {
        const { cookie, imei, userAgent } = event.data;
        state.credentials = { cookie, imei, userAgent };
        return;
      }
      state.abort = event.actions.abort;
      if (state.done) {
        event.actions.abort();
        return;
      }
      switch (event.type) {
        case LoginQRCallbackEventType.QRCodeGenerated:
          void this.sendQr(event.data.image);
          break;
        case LoginQRCallbackEventType.QRCodeExpired:
          if (state.retries < MAX_RETRIES) {
            state.retries += 1;
            event.actions.retry();
          } else {
            state.ending = "expired";
            event.actions.abort();
          }
          break;
        case LoginQRCallbackEventType.QRCodeScanned:
          void this.alert("qr_scanned");
          break;
        case LoginQRCallbackEventType.QRCodeDeclined:
          state.ending = "declined";
          // zca-js không tự kết thúc promise ở nhánh này.
          event.actions.abort();
          break;
      }
    };
    const callback: LoginQRCallback = (event) => {
      try {
        handle(event);
      } catch (error) {
        logger.warn("QR callback failed", summary(error));
      }
    };

    let deadline: NodeJS.Timeout | undefined;
    try {
      const client = this.createClient();
      await Promise.race([
        client.loginQR(callback),
        new Promise<never>((_, reject) => {
          deadline = setTimeout(() => reject(new Error("QR login timed out")), FLOW_DEADLINE_MS);
        }),
      ]);
      if (!state.credentials) throw new Error("QR login returned no credentials");
      // Lưu sau khi đăng nhập xong vì lúc GotLoginInfo chưa biết uid.
      await this.sessions.save(state.credentials, client.getOwnId());
      await this.alert("login_ok");
      return { status: "ok", client };
    } catch (error) {
      const status = state.ending ?? "failed";
      if (status === "failed") {
        // Chỉ name và code: message của zca-js có thể chép nguyên phản hồi đăng nhập.
        logger.warn("QR login failed", summary(error));
        try {
          state.abort?.();
        } catch (abortError) {
          logger.warn("could not abort the QR login", summary(abortError));
        }
      }
      await this.alert(status === "expired" ? "qr_expired" : status === "declined" ? "qr_declined" : "qr_failed");
      return { status };
    } finally {
      state.done = true;
      if (deadline) clearTimeout(deadline);
    }
  }

  // Ảnh đã có sẵn dạng base64 trong sự kiện nên không phải ghi ra đĩa.
  private async sendQr(base64: string): Promise<void> {
    try {
      await this.notifier.sendQr(Buffer.from(base64, "base64"), QR_CAPTION);
    } catch (error) {
      logger.warn("could not send the QR image", summary(error));
    }
  }

  private async alert(kind: AlertKind): Promise<void> {
    try {
      await this.notifier.alert(kind);
    } catch (error) {
      logger.warn("could not send alert", { kind, ...summary(error) });
    }
  }
}
