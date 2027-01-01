// Bot API của Telegram: sendMessage (mặc định plain text; `parseMode: "HTML"` chỉ cho tin nháp đã escape), editMessageText,
// editMessageReplyMarkup, answerCallbackQuery, getUpdates. Lỗi không bao giờ chứa token, URL hay nội dung tin:
// chỉ "HTTP <status>", "network", "timeout" (+ mô tả của Telegram, đã xoá token).
import { z } from "zod";
import type { FetchFn } from "./gateway.js";

export const TELEGRAM_CHUNK_LIMIT = 3900;
const TIMEOUT_MS = 15_000;
const DESCRIPTION_LIMIT = 200;

export class TelegramError extends Error {
  /**
   * `network` hoặc `timeout` khi chưa nhận được phản hồi HTTP nào (mất mạng, hết giờ); vắng mặt khi Telegram đã trả lời
   * (kể cả mã lỗi: lúc đó có `status`). Chỉ là nhãn, không chứa URL hay token.
   */
  constructor(message: string, readonly status?: number, readonly transport?: "network" | "timeout") {
    super(message);
    this.name = "TelegramError";
  }
}

/** Nút gọi lại bot (callback_data ≤ 64 byte), hoặc nút chép chữ của Bot API (`copy_text.text` 1–256 ký tự, chép ngay trên máy, không gọi bot). */
export type InlineButton = Readonly<{ text: string; callback_data: string }> | Readonly<{ text: string; copy_text: Readonly<{ text: string }> }>;
/** Mỗi phần tử là một hàng nút. Telegram: ≤ 100 nút/tin, callback_data ≤ 64 byte. */
export type InlineKeyboard = ReadonlyArray<ReadonlyArray<InlineButton>>;

export type TelegramOptions = Readonly<{
  botToken: string;
  chatId: string;
  text: string;
  fetch?: FetchFn;
  timeoutMs?: number;
  /** Mặc định 3900 (Telegram cho 4096). */
  chunkLimit?: number;
  /** Nút inline. Text dài bị tách nhiều tin thì nút nằm ở tin CUỐI; muốn nút đúng từng tin, tách trước rồi gọi từng lần. */
  replyMarkup?: InlineKeyboard;
  /**
   * `HTML`: người gọi đã escape mọi chữ không tin được. Tin HTML KHÔNG bị tách (tách giữa thẻ sẽ hỏng): người gọi giữ tin
   * dưới 4096 ký tự sau khi Telegram bỏ thẻ.
   */
  parseMode?: "HTML";
}>;

/** Cắt cứng một dòng quá dài thành các đoạn ≤ `limit` đơn vị UTF-16, không tách một code point. */
function hardSplit(line: string, limit: number): string[] {
  const pieces: string[] = [];
  let current = "";
  for (const char of line) {
    if (current.length + char.length > limit) {
      pieces.push(current);
      current = "";
    }
    current += char;
  }
  if (current) pieces.push(current);
  return pieces;
}

/** Tách tin dài thành nhiều tin ≤ `limit` ký tự ở ranh giới dòng; dòng đơn quá dài thì cắt cứng. */
export function splitMessage(text: string, limit = TELEGRAM_CHUNK_LIMIT): string[] {
  const chunks: string[] = [];
  let current = "";
  const flush = () => {
    if (current.trim() !== "") chunks.push(current);
    current = "";
  };
  for (const line of text.split("\n")) {
    const pieces = line.length > limit ? hardSplit(line, limit) : [line];
    for (const piece of pieces) {
      const joined = current === "" ? piece : `${current}\n${piece}`;
      if (joined.length <= limit) {
        current = joined;
      } else {
        flush();
        current = piece;
      }
    }
  }
  flush();
  return chunks;
}

async function describeFailure(response: Response, botToken: string): Promise<string> {
  let description = "";
  try {
    const body = (await response.json()) as { description?: unknown };
    if (typeof body.description === "string") description = body.description;
  } catch {
    // Không đọc được thân: chỉ báo mã HTTP.
  }
  const cleaned = description.split(botToken).join("***").replace(/\s+/g, " ").trim().slice(0, DESCRIPTION_LIMIT);
  return cleaned ? `: ${cleaned}` : "";
}

type ApiCall = Readonly<{
  botToken: string;
  method: string;
  /** FormData khi gửi kèm file, còn lại là JSON. */
  payload: Record<string, unknown> | FormData;
  fetch?: FetchFn;
  timeoutMs: number;
  /** ` (part 2/3)` khi gửi nhiều đoạn. */
  part?: string;
}>;

/** Gọi một method của Bot API; trả `result`. Mọi lỗi là TelegramError, không chứa token/URL/nội dung. */
async function callApi(call: ApiCall): Promise<unknown> {
  const doFetch = call.fetch ?? fetch;
  const part = call.part ?? "";
  let response: Response;
  try {
    response = await doFetch(`https://api.telegram.org/bot${call.botToken}/${call.method}`, {
      method: "POST",
      // FormData: fetch tự đặt content-type kèm boundary.
      ...(call.payload instanceof FormData ? { body: call.payload } : { headers: { "content-type": "application/json" }, body: JSON.stringify(call.payload) }),
      signal: AbortSignal.timeout(call.timeoutMs),
    });
  } catch (error) {
    const reason = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError") ? "timeout" : "network";
    throw new TelegramError(`Telegram ${call.method} failed${part}: ${reason}`, undefined, reason);
  }
  if (!response.ok) {
    const detail = await describeFailure(response, call.botToken);
    throw new TelegramError(`Telegram ${call.method} failed${part}: HTTP ${response.status}${detail}`, response.status);
  }
  const body = await response.json().then((value: unknown) => value as { ok?: unknown; result?: unknown } | null, () => null);
  if (body?.ok !== true) throw new TelegramError(`Telegram ${call.method} failed${part}: response not ok`, response.status);
  return body.result;
}

const markup = (keyboard: InlineKeyboard) => ({ inline_keyboard: keyboard.map((row) => [...row]) });

/** Gửi tuần tự từng đoạn; trả số tin đã gửi. Ném TelegramError khi một đoạn lỗi. */
export async function sendTelegram(options: TelegramOptions): Promise<number> {
  const chunks = options.parseMode ? [options.text] : splitMessage(options.text, options.chunkLimit ?? TELEGRAM_CHUNK_LIMIT);
  for (const [index, chunk] of chunks.entries()) {
    const last = index === chunks.length - 1;
    await callApi({
      botToken: options.botToken,
      method: "sendMessage",
      payload: {
        chat_id: options.chatId,
        text: chunk,
        disable_web_page_preview: true,
        ...(options.parseMode ? { parse_mode: options.parseMode } : {}),
        ...(last && options.replyMarkup && options.replyMarkup.length > 0 ? { reply_markup: markup(options.replyMarkup) } : {}),
      },
      ...(options.fetch ? { fetch: options.fetch } : {}),
      timeoutMs: options.timeoutMs ?? TIMEOUT_MS,
      part: chunks.length > 1 ? ` (part ${index + 1}/${chunks.length})` : "",
    });
  }
  return chunks.length;
}

/** Gửi một file chữ nhỏ kèm chú thích (≤ 1024 ký tự). */
export async function sendDocument(options: Readonly<{ botToken: string; chatId: string; filename: string; mediaType: string; content: string; caption: string; fetch?: FetchFn; timeoutMs?: number }>): Promise<void> {
  const form = new FormData();
  form.set("chat_id", options.chatId);
  form.set("caption", options.caption);
  form.set("document", new Blob([options.content], { type: options.mediaType }), options.filename);
  await callApi({ botToken: options.botToken, method: "sendDocument", payload: form, ...(options.fetch ? { fetch: options.fetch } : {}), timeoutMs: options.timeoutMs ?? TIMEOUT_MS });
}

export type EditOptions = Readonly<{
  botToken: string;
  chatId: string;
  messageId: number;
  text: string;
  /** Không truyền ⇒ Telegram gỡ nút. Truyền bàn phím mới để thay nút. */
  replyMarkup?: InlineKeyboard;
  /** Như sendTelegram: `HTML` chỉ khi người gọi đã escape chữ. */
  parseMode?: "HTML";
  fetch?: FetchFn;
  timeoutMs?: number;
}>;

/** Sửa chữ của một tin đã gửi (mặc định plain text). Chữ phải ≤ 4096. */
export async function editMessageText(options: EditOptions): Promise<void> {
  await callApi({
    botToken: options.botToken,
    method: "editMessageText",
    payload: {
      chat_id: options.chatId,
      message_id: options.messageId,
      text: options.text,
      disable_web_page_preview: true,
      ...(options.parseMode ? { parse_mode: options.parseMode } : {}),
      ...(options.replyMarkup && options.replyMarkup.length > 0 ? { reply_markup: markup(options.replyMarkup) } : {}),
    },
    ...(options.fetch ? { fetch: options.fetch } : {}),
    timeoutMs: options.timeoutMs ?? TIMEOUT_MS,
  });
}

/** Gỡ hết nút của một tin, giữ nguyên chữ (và định dạng) của tin. */
export async function removeReplyMarkup(options: Readonly<{ botToken: string; chatId: string; messageId: number; fetch?: FetchFn; timeoutMs?: number }>): Promise<void> {
  await callApi({
    botToken: options.botToken,
    method: "editMessageReplyMarkup",
    payload: { chat_id: options.chatId, message_id: options.messageId, reply_markup: { inline_keyboard: [] } },
    ...(options.fetch ? { fetch: options.fetch } : {}),
    timeoutMs: options.timeoutMs ?? TIMEOUT_MS,
  });
}

export type AnswerOptions = Readonly<{
  botToken: string;
  callbackQueryId: string;
  /** Telegram cho tối đa 200 ký tự. */
  text?: string;
  /** true ⇒ hộp thoại (phải bấm OK), false ⇒ toast ngắn. */
  showAlert?: boolean;
  fetch?: FetchFn;
  timeoutMs?: number;
}>;

export const ANSWER_TEXT_LIMIT = 200;

/** Trả lời một lần bấm nút (tắt vòng quay chờ ở nút). */
export async function answerCallbackQuery(options: AnswerOptions): Promise<void> {
  await callApi({
    botToken: options.botToken,
    method: "answerCallbackQuery",
    payload: {
      callback_query_id: options.callbackQueryId,
      ...(options.text === undefined ? {} : { text: [...options.text].slice(0, ANSWER_TEXT_LIMIT).join("") }),
      ...(options.showAlert ? { show_alert: true } : {}),
    },
    ...(options.fetch ? { fetch: options.fetch } : {}),
    timeoutMs: options.timeoutMs ?? TIMEOUT_MS,
  });
}

export type TelegramCallback = Readonly<{
  id: string;
  fromId: number | null;
  chatId: number | null;
  data: string | null;
  /** Tin chứa nút (để sửa tin sau khi xử lý); thiếu ⇒ null. */
  messageId: number | null;
  messageText: string | null;
}>;

export type TelegramMessage = Readonly<{
  messageId: number | null;
  fromId: number | null;
  chatId: number | null;
  /** Chữ của tin; tin không có chữ (ảnh, sticker…) ⇒ null. */
  text: string | null;
  /** Giờ gửi, giây Unix; thiếu ⇒ null. */
  date: number | null;
  /** Tin này trả lời (reply) tin nào: id và chữ (plain, Telegram đã bỏ định dạng) của tin đó. Không reply ⇒ null. */
  replyTo: Readonly<{ messageId: number | null; text: string | null }> | null;
}>;

export type TelegramUpdate = Readonly<{
  updateId: number;
  kind: "callback_query" | "message" | "other";
  /** Có khi kind = callback_query và đọc được; thiếu trường ⇒ null (người nhận coi là không tin được). */
  callback: TelegramCallback | null;
  /** Có khi kind = message và đọc được; thiếu trường ⇒ null (người nhận coi là không tin được). */
  message: TelegramMessage | null;
}>;

const callbackSchema = z.object({
  id: z.string(),
  from: z.object({ id: z.number() }).optional(),
  message: z.object({ chat: z.object({ id: z.number() }), message_id: z.number().int().optional(), text: z.string().optional() }).optional(),
  data: z.string().optional(),
});

const messageSchema = z.object({
  message_id: z.number().int().optional(),
  from: z.object({ id: z.number() }).optional(),
  chat: z.object({ id: z.number() }).optional(),
  text: z.string().optional(),
  date: z.number().optional(),
  reply_to_message: z.object({ message_id: z.number().int().optional(), text: z.string().optional() }).optional(),
});

const updateIdSchema = z.object({ update_id: z.number().int() });

export type GetUpdatesOptions = Readonly<{
  botToken: string;
  /** Xác nhận mọi update có update_id < offset. */
  offset?: number;
  /** Giây Telegram giữ kết nối chờ update; 0 = trả ngay. */
  timeoutSec: number;
  allowedUpdates?: readonly string[];
  fetch?: FetchFn;
  /** Hạn của cả lần gọi; mặc định timeoutSec + GET_UPDATES_SLACK_MS. */
  timeoutMs?: number;
}>;

/** Fetch được thêm 10 giây so với `timeoutSec` để Telegram kịp trả lời trước khi ta bỏ cuộc. */
export const GET_UPDATES_SLACK_MS = 10_000;

/** Long-poll getUpdates. Update không có `update_id` hợp lệ bị bỏ (không thể xác nhận). */
export async function getUpdates(options: GetUpdatesOptions): Promise<TelegramUpdate[]> {
  const result = await callApi({
    botToken: options.botToken,
    method: "getUpdates",
    payload: {
      timeout: options.timeoutSec,
      ...(options.offset === undefined ? {} : { offset: options.offset }),
      ...(options.allowedUpdates ? { allowed_updates: [...options.allowedUpdates] } : {}),
    },
    ...(options.fetch ? { fetch: options.fetch } : {}),
    timeoutMs: options.timeoutMs ?? options.timeoutSec * 1000 + GET_UPDATES_SLACK_MS,
  });
  if (!Array.isArray(result)) throw new TelegramError("Telegram getUpdates failed: unexpected result");
  const updates: TelegramUpdate[] = [];
  for (const item of result as unknown[]) {
    const id = updateIdSchema.safeParse(item);
    if (!id.success) continue;
    const record = item as Record<string, unknown>;
    if (record.callback_query !== undefined) {
      const parsed = callbackSchema.safeParse(record.callback_query);
      updates.push({
        updateId: id.data.update_id,
        kind: "callback_query",
        callback: parsed.success
          ? {
            id: parsed.data.id,
            fromId: parsed.data.from?.id ?? null,
            chatId: parsed.data.message?.chat.id ?? null,
            data: parsed.data.data ?? null,
            messageId: parsed.data.message?.message_id ?? null,
            messageText: parsed.data.message?.text ?? null,
          }
          : null,
        message: null,
      });
    } else if (record.message !== undefined) {
      const parsed = messageSchema.safeParse(record.message);
      updates.push({
        updateId: id.data.update_id,
        kind: "message",
        callback: null,
        message: parsed.success
          ? {
            messageId: parsed.data.message_id ?? null,
            fromId: parsed.data.from?.id ?? null,
            chatId: parsed.data.chat?.id ?? null,
            text: parsed.data.text ?? null,
            date: parsed.data.date ?? null,
            replyTo: parsed.data.reply_to_message
              ? { messageId: parsed.data.reply_to_message.message_id ?? null, text: parsed.data.reply_to_message.text ?? null }
              : null,
          }
          : null,
      });
    } else {
      updates.push({ updateId: id.data.update_id, kind: "other", callback: null, message: null });
    }
  }
  return updates;
}
