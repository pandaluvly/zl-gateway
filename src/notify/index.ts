import { logger } from "../logger.js";

export type AlertKind =
  | "kicked_repeatedly" | "buffer_overflow" | "directory_sync_failed" | "need_qr" | "thread_info_failed" | "unstable_connection"
  | "qr_scanned" | "qr_expired" | "qr_declined" | "qr_failed" | "login_ok";
export interface Notifier { alert(kind: AlertKind, detail?: string): Promise<void>; }
export interface QrNotifier extends Notifier {
  /** false: không có kênh nào đưa ảnh QR tới chủ hộp thư, đừng mở luồng QR. */
  readonly deliversQr: boolean;
  sendQr(image: Buffer, caption: string): Promise<void>;
}

export class LogNotifier implements QrNotifier {
  readonly deliversQr = false;
  async alert(kind: AlertKind, detail?: string): Promise<void> { logger.warn("listener alert", { kind, detail }); }
  async sendQr(): Promise<void> { logger.warn("QR image not delivered: Telegram is not configured"); }
}
