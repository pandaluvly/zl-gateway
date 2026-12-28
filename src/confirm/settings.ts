// Kênh xác nhận việc nặng do người cài chọn (spec 2026-12-23 §1, §3). Không tự đổi sang kênh khác khi kênh đang chọn hỏng.
import type { Config } from "../config.js";

export type TelegramConfirmSettings = Readonly<{ botToken: string; chatId: string; ownerId: string; receive: "poll" | "relay" }>;
/** `secret` ký cả hai chiều: câu hỏi gateway gửi đi và câu trả lời app cầu nối gửi về. */
export type WebhookConfirmSettings = Readonly<{ url: string; secret: string }>;
export type ConfirmSettings =
  | Readonly<{ channel: "off" }>
  | Readonly<{ channel: "cli" }>
  | Readonly<{ channel: "telegram"; telegram: TelegramConfirmSettings }>
  | Readonly<{ channel: "webhook"; webhook: WebhookConfirmSettings }>;

export const CONFIRM_OFF: ConfirmSettings = Object.freeze({ channel: "off" });

type Input = Pick<Partial<Config>, "CONFIRM_CHANNEL" | "CONFIRM_WEBHOOK_URL" | "CONFIRM_WEBHOOK_SECRET" | "CONFIRM_TELEGRAM_RECEIVE" | "CONFIRM_TELEGRAM_BOT_TOKEN" | "CONFIRM_TELEGRAM_CHAT_ID" | "TELEGRAM_BOT_TOKEN" | "TELEGRAM_CHAT_ID" | "TELEGRAM_OWNER_ID">;

/** loadConfig đã báo lỗi khi thiếu; ở đây thiếu gì thì đóng (off), không mở. */
export function confirmSettings(config: Input): ConfirmSettings {
  if (config.CONFIRM_CHANNEL === "cli") return { channel: "cli" };
  if (config.CONFIRM_CHANNEL === "webhook") {
    const { CONFIRM_WEBHOOK_URL: url, CONFIRM_WEBHOOK_SECRET: secret } = config;
    return url && secret ? { channel: "webhook", webhook: { url, secret } } : CONFIRM_OFF;
  }
  if (config.CONFIRM_CHANNEL !== "telegram") return CONFIRM_OFF;
  const botToken = config.CONFIRM_TELEGRAM_BOT_TOKEN ?? config.TELEGRAM_BOT_TOKEN;
  const chatId = config.CONFIRM_TELEGRAM_CHAT_ID ?? config.TELEGRAM_CHAT_ID;
  // Chat riêng với bot: mã chat chính là mã người.
  const ownerId = config.TELEGRAM_OWNER_ID ?? (chatId && /^[1-9]\d*$/.test(chatId) ? chatId : undefined);
  if (!botToken || !chatId || !ownerId) return CONFIRM_OFF;
  return { channel: "telegram", telegram: { botToken, chatId, ownerId, receive: config.CONFIRM_TELEGRAM_RECEIVE ?? "poll" } };
}
