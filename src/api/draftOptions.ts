// Kiểm tham số nháp dạng mới (spec 2026-12-22 Phần B, B2): trả lời trích dẫn, nhắc tên @, định dạng chữ, mức khẩn;
// sticker, danh thiếp, link, chuyển tiếp. Mọi kiểm ở đây chạy lúc tạo và sửa nháp; lúc gửi outbox đọc lại tin được trích dẫn.
import type { Pool } from "pg";
import { ApiError } from "./errors.js";
import type { ApiKey } from "./keys.js";
import { inScope } from "./scope.js";

export const DRAFT_KINDS = ["message", "sticker", "card", "link", "forward"] as const;
// Viết lại kiểu ở đây (không nạp module outbox: chỉ src/api/outbox.ts được nạp nó, test/read-only-source.test.ts).
type OutboxKind = (typeof DRAFT_KINDS)[number];
type OutboxOptions = Readonly<Record<string, unknown>>;
/** Mã định dạng chữ zca-js nhận (TextStyle), trừ thụt lề (cần thêm số khoảng trắng, chưa cần). */
export const TEXT_STYLES = ["b", "i", "u", "s", "c_db342e", "c_f27806", "c_f7b503", "c_15a85f", "f_13", "f_18", "lst_1", "lst_2"] as const;
const MAX_MENTIONS = 50;
const MAX_STYLES = 100;
const MAX_URL = 2000;

const range = { type: "integer", minimum: 0, maximum: 2000 } as const;
/** Schema JSON của `options` (Fastify kiểm hình dạng; ý nghĩa kiểm ở checkDraftOptions). */
export const optionsSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    quote_msg_id: { type: "string", minLength: 1, maxLength: 200 },
    mentions: {
      type: "array", maxItems: MAX_MENTIONS,
      items: { type: "object", additionalProperties: false, required: ["uid", "pos", "len"],
        properties: { uid: { type: "string", minLength: 1, maxLength: 50 }, pos: range, len: { type: "integer", minimum: 1, maximum: 2000 } } },
    },
    styles: {
      type: "array", maxItems: MAX_STYLES,
      items: { type: "object", additionalProperties: false, required: ["start", "len", "st"],
        properties: { start: range, len: { type: "integer", minimum: 1, maximum: 2000 }, st: { type: "string", enum: [...TEXT_STYLES] } } },
    },
    urgency: { type: "integer", enum: [0, 1, 2] },
    sticker_id: { type: "integer", minimum: 1, maximum: 999_999_999 },
    cate_id: { type: "integer", minimum: 1, maximum: 999_999_999 },
    type: { type: "integer", minimum: 1, maximum: 99 },
    user_id: { type: "string", minLength: 1, maxLength: 50, pattern: "^\\d{1,30}$" },
    url: { type: "string", minLength: 8, maxLength: MAX_URL },
    msg_id: { type: "string", minLength: 1, maxLength: 200 },
  },
} as const;

const KIND_OPTIONS: Record<OutboxKind, readonly string[]> = {
  message: ["quote_msg_id", "mentions", "styles", "urgency"],
  sticker: ["sticker_id", "cate_id", "type"],
  card: ["user_id"],
  link: ["url"],
  forward: ["msg_id"],
};

const bad = (message: string): ApiError => new ApiError(400, "invalid_options", message);
/** Độ dài theo đơn vị UTF-16, như Zalo tính vị trí nhắc tên và định dạng. */
const units = (text: string): number => text.length;

export type CheckedDraft = Readonly<{ text: string; options: OutboxOptions }>;

/**
 * Kiểm `options` cho một loại nháp, trong cuộc chat `thread` (đã kiểm phạm vi). Trả chữ (forward: chữ của tin gốc) và options sạch.
 * Lỗi: 400 `invalid_options` kèm lý do; tin gốc ngoài phạm vi key hay không có: 404.
 */
export async function checkDraftOptions(
  pool: Pool, key: ApiKey, thread: Readonly<{ id: string; type: "group" | "user" }>, kind: OutboxKind, text: string, options: OutboxOptions,
): Promise<CheckedDraft> {
  const extra = Object.keys(options).filter((name) => !KIND_OPTIONS[kind].includes(name));
  if (extra.length > 0) throw bad(`options not allowed for ${kind}: ${extra.join(", ")}`);

  if (kind === "message") {
    const clean: Record<string, unknown> = {};
    if (options.quote_msg_id !== undefined) {
      const found = await pool.query("SELECT 1 FROM messages WHERE msg_id = $1 AND thread_id = $2 AND recalled_at IS NULL AND raw IS NOT NULL", [options.quote_msg_id, thread.id]);
      if (found.rows.length === 0) throw bad("quote_msg_id must be a message of this chat that is not recalled");
      clean.quote_msg_id = options.quote_msg_id;
    }
    const mentions = (options.mentions ?? []) as { uid: string; pos: number; len: number }[];
    if (mentions.length > 0) {
      if (thread.type !== "group") throw bad("mentions are only for groups");
      for (const mention of mentions) {
        if (mention.pos + mention.len > units(text)) throw bad("a mention lies outside the text");
      }
      const uids = [...new Set(mentions.map((mention) => mention.uid).filter((uid) => uid !== "-1"))];
      if (uids.length > 0) {
        const members = await pool.query<{ uid: string }>("SELECT uid FROM members WHERE thread_id = $1 AND uid = ANY($2::text[]) AND left_at IS NULL", [thread.id, uids]);
        const known = new Set(members.rows.map((row) => row.uid));
        if (uids.some((uid) => !known.has(uid))) throw bad("every mentioned uid must be a current member of the group (or -1 for everyone)");
      }
      clean.mentions = mentions.map(({ uid, pos, len }) => ({ uid, pos, len }));
    }
    const styles = (options.styles ?? []) as { start: number; len: number; st: string }[];
    if (styles.some((style) => style.start + style.len > units(text))) throw bad("a style lies outside the text");
    if (styles.length > 0) clean.styles = styles.map(({ start, len, st }) => ({ start, len, st }));
    if (options.urgency === 1 || options.urgency === 2) clean.urgency = options.urgency;
    return { text, options: clean };
  }

  if (kind === "sticker") {
    if (text !== "") throw bad("a sticker draft has no text");
    if (typeof options.sticker_id !== "number" || typeof options.cate_id !== "number") throw bad("sticker_id and cate_id are required (from GET /v1/stickers)");
    return { text, options: { sticker_id: options.sticker_id, cate_id: options.cate_id, type: typeof options.type === "number" ? options.type : 1 } };
  }

  if (kind === "card") {
    if (text !== "") throw bad("a contact card draft has no text");
    if (typeof options.user_id !== "string") throw bad("user_id is required");
    // Chỉ người đã có trong danh bạ của gateway (đã nhắn, hay cùng nhóm): không gửi danh thiếp của người lạ.
    const person = await pool.query("SELECT 1 FROM people WHERE uid = $1", [options.user_id]);
    if (person.rows.length === 0) throw bad("user_id must be someone the gateway knows (GET /v1/people)");
    return { text, options: { user_id: options.user_id } };
  }

  if (kind === "link") {
    if (typeof options.url !== "string") throw bad("url is required");
    let url: URL;
    try {
      url = new URL(options.url);
    } catch {
      throw bad("url is not a valid URL");
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") throw bad("url must be http or https");
    if (url.username || url.password) throw bad("url must not contain credentials");
    return { text, options: { url: url.toString() } };
  }

  // forward: chữ của tin gốc (trong phạm vi key), không sửa được.
  if (typeof options.msg_id !== "string") throw bad("msg_id is required");
  const params: unknown[] = [options.msg_id];
  const source = await pool.query<{ text: string | null }>(
    `SELECT m.text FROM messages m WHERE m.msg_id = $1 AND m.recalled_at IS NULL AND ${inScope(key.scope, "m.thread_id", params)}`,
    params,
  );
  const row = source.rows[0];
  if (!row) throw new ApiError(404, "not_found", "Not found");
  if (!row.text || row.text.trim() === "") throw bad("only a message with text can be forwarded");
  if (text !== "" && text !== row.text) throw bad("a forward draft carries the original text; leave text empty");
  return { text: row.text.slice(0, 2000), options: { msg_id: options.msg_id } };
}
