// Kênh xác nhận Telegram: gửi tin có hai nút, đổi tin thành kết quả, và (chế độ poll) đọc lượt bấm. Không quyết định gì:
// ai được bấm, còn hạn không, chạy hay không đều ở src/actions/confirm.ts.
// URL chứa token và nút chứa mã dùng một lần: không log URL, không log body, không log message của lỗi fetch.
import { formatRequest, formatStatus } from "./format.js";
import { errorCode } from "../errors.js";
import { logger } from "../logger.js";
import type { TelegramConfirmSettings } from "./settings.js";

const BUTTON = /^zg:([yn]):([A-Za-z0-9_-]{22})$/;
export const buttonData = (nonce: string, approve: boolean): string => `zg:${approve ? "y" : "n"}:${nonce}`;
/** Null khi nút không phải của gateway (bot dùng chung có nút của app khác). */
export function parseButton(data: string): { nonce: string; approve: boolean } | null {
  const match = BUTTON.exec(data);
  return match ? { approve: match[1] === "y", nonce: match[2]! } : null;
}

export type Press = Readonly<{ callbackId: string; data: string; userId: string; chatId: string }>;

export class TelegramConfirmError extends Error {
  override readonly name = "TelegramConfirmError";
  constructor(readonly method: string, readonly status: number | null) { super(`Telegram ${method} failed`); }
}

const record = (value: unknown): Record<string, unknown> | null => value !== null && typeof value === "object" ? value as Record<string, unknown> : null;

export class TelegramConfirmChannel {
  private offset: number | undefined;

  constructor(private readonly settings: TelegramConfirmSettings, private readonly request: typeof fetch = fetch) {}

  /** Trả mã tin. Không thử lại: hỏng thì thao tác về nháp, app xin lại. */
  async ask(summary: string, nonce: string, photoId: number | null = null): Promise<number> {
    const result = record(await this.call("sendMessage", {
      chat_id: this.settings.chatId, ...formatRequest(summary),
      ...(photoId === null ? {} : { reply_parameters: { message_id: photoId } }),
      reply_markup: { inline_keyboard: [[{ text: "Đồng ý", callback_data: buttonData(nonce, true) }, { text: "Bỏ", callback_data: buttonData(nonce, false) }]] },
    }));
    if (typeof result?.message_id !== "number") throw new TelegramConfirmError("sendMessage", null);
    return result.message_id;
  }

  /** Gửi ảnh chủ tài khoản sẽ duyệt, trước câu hỏi. Trả mã tin. */
  async showPhoto(photo: Buffer, caption: string): Promise<number> {
    const form = new FormData();
    form.set("chat_id", this.settings.chatId);
    form.set("caption", caption);
    form.set("photo", new Blob([new Uint8Array(photo)], { type: "image/jpeg" }), "anh.jpg");
    const result = record(await this.call("sendPhoto", form, 60_000));
    if (typeof result?.message_id !== "number") throw new TelegramConfirmError("sendPhoto", null);
    return result.message_id;
  }

  /** Đổi tin thành trạng thái hay kết quả; bỏ luôn hai nút. False: hỏng tạm thời, gọi lại sau. Telegram từ chối hẳn (tin đã xoá, đã đúng nội dung) thì coi như xong. */
  async settle(messageId: string, summary: string, status: string): Promise<boolean> {
    try {
      await this.call("editMessageText", { chat_id: this.settings.chatId, message_id: Number(messageId), ...formatStatus(summary, status) });
      return true;
    } catch (error) {
      return error instanceof TelegramConfirmError && error.status === 400;
    }
  }

  /**
   * Trả lời lượt bấm. True khi Telegram nhận: `callbackId` là của một lượt bấm có thật trên bot này. Chế độ relay dựa vào đó,
   * vì `callback_data` thì mọi thành viên trong nhóm đọc được bằng app Telegram tự viết, còn mã lượt bấm chỉ bot nhận được.
   */
  async acknowledge(callbackId: string, text: string): Promise<boolean> {
    try {
      return await this.call("answerCallbackQuery", { callback_query_id: callbackId, text }) === true;
    } catch {
      return false;
    }
  }

  /** Chờ lượt bấm tối đa `seconds` giây. Chỉ đọc callback_query. */
  async presses(seconds: number, signal: AbortSignal): Promise<Press[]> {
    const updates = await this.call("getUpdates", {
      timeout: seconds, allowed_updates: ["callback_query"], ...(this.offset === undefined ? {} : { offset: this.offset }),
    }, (seconds + 10) * 1000, signal);
    const found: Press[] = [];
    for (const item of Array.isArray(updates) ? updates : []) {
      const update = record(item);
      if (typeof update?.update_id === "number") this.offset = Math.max(this.offset ?? 0, update.update_id + 1);
      const query = record(update?.callback_query);
      const user = record(query?.from)?.id;
      const chat = record(record(query?.message)?.chat)?.id;
      if (typeof query?.id === "string" && typeof query.data === "string" && typeof user === "number" && typeof chat === "number") {
        found.push({ callbackId: query.id, data: query.data, userId: String(user), chatId: String(chat) });
      }
    }
    return found;
  }

  /** Mã cập nhật của Telegram có thể đếm lại từ số khác sau một tuần im lặng: mỗi đợt đọc bắt đầu lại từ đầu. */
  forgetOffset(): void { this.offset = undefined; }

  private async call(method: string, body: object | FormData, timeoutMs = 10_000, signal?: AbortSignal): Promise<unknown> {
    let status: number | null = null;
    try {
      const timeout = AbortSignal.timeout(timeoutMs);
      const response = await this.request(`https://api.telegram.org/bot${this.settings.botToken}/${method}`, {
        method: "POST", ...(body instanceof FormData ? { body } : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      });
      status = response.status;
      const answer = record(await response.json());
      if (response.ok && answer?.ok === true) return answer.result;
    } catch (error) {
      if (!signal?.aborted) logger.warn("Telegram confirm request failed", { method, name: error instanceof Error ? error.name : null, code: errorCode((error as { cause?: unknown } | null)?.cause) ?? null });
      throw new TelegramConfirmError(method, status);
    }
    logger.warn("Telegram confirm request failed", { method, status });
    throw new TelegramConfirmError(method, status);
  }
}
