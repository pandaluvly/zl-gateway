// Kiểm tham số nháp dạng mới (spec 2026-12-22 Phần B, B2): trả lời trích dẫn, nhắc tên @, định dạng chữ, mức khẩn;
// sticker, danh thiếp, link, chuyển tiếp; tin thoại và video (spec 2026-12-29). Mọi kiểm ở đây chạy lúc tạo và sửa nháp; lúc gửi outbox đọc lại tin được trích dẫn.
import type { Pool } from "pg";
import { quoteFromRaw } from "../zalo/quote.js";
import { ApiError } from "./errors.js";
import type { ApiKey } from "./keys.js";
import { inScope } from "./scope.js";

export const DRAFT_KINDS = ["message", "sticker", "card", "link", "forward", "voice", "video"] as const;
// Viết lại kiểu ở đây (không nạp module outbox: chỉ src/api/outbox.ts được nạp nó, test/read-only-source.test.ts).
type OutboxKind = (typeof DRAFT_KINDS)[number];
type OutboxOptions = Readonly<Record<string, unknown>>;
/** Mã định dạng chữ zca-js nhận (TextStyle), trừ thụt lề (cần thêm số khoảng trắng, chưa cần). */
export const TEXT_STYLES = ["b", "i", "u", "s", "c_db342e", "c_f27806", "c_f7b503", "c_15a85f", "f_13", "f_18", "lst_1", "lst_2"] as const;
const MAX_MENTIONS = 50;
const MAX_STYLES = 100;
const MAX_URL = 2000;
const MAX_FORWARD_TEXT = 2000;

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
    duration: { type: "integer", minimum: 1, maximum: 36_000 },
    width: { type: "integer", minimum: 1, maximum: 10_000 },
    height: { type: "integer", minimum: 1, maximum: 10_000 },
  },
} as const;

const KIND_OPTIONS: Record<OutboxKind, readonly string[]> = {
  message: ["quote_msg_id", "mentions", "styles", "urgency"],
  sticker: ["sticker_id", "cate_id", "type"],
  card: ["user_id"],
  link: ["url"],
  forward: ["msg_id"],
  voice: [],
  video: ["duration", "width", "height"],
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
    const extras = options.quote_msg_id !== undefined || (options.mentions as unknown[] | undefined)?.length || (options.styles as unknown[] | undefined)?.length
      || (options.urgency !== undefined && options.urgency !== 0);
    // zca-js không gửi trích dẫn, @tên, định dạng hay mức khẩn khi không có chữ.
    if (extras && text === "") throw bad("quote, mentions, styles and urgency need text");
    if (options.quote_msg_id !== undefined) {
      const found = await pool.query<{ raw: Record<string, unknown> | null }>(
        "SELECT raw FROM messages WHERE msg_id = $1 AND thread_id = $2 AND recalled_at IS NULL", [options.quote_msg_id, thread.id]);
      if (!quoteFromRaw(found.rows[0]?.raw)) throw bad("quote_msg_id must be a message of this chat that is not recalled and can be quoted");
      clean.quote_msg_id = options.quote_msg_id;
    }
    const mentions = (options.mentions ?? []) as { uid: string; pos: number; len: number }[];
    if (mentions.length > 0) {
      if (thread.type !== "group") throw bad("mentions are only for groups");
      for (const mention of mentions) {
        if (mention.pos + mention.len > units(text)) throw bad("a mention lies outside the text");
      }
      // zca-js từ chối khi tổng độ dài các @tên vượt độ dài chữ; chồng lấn thì cấm luôn.
      const sorted = [...mentions].sort((a, b) => a.pos - b.pos);
      if (sorted.some((mention, index) => index > 0 && mention.pos < sorted[index - 1]!.pos + sorted[index - 1]!.len)) throw bad("mentions must not overlap");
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
    // Chỉ người key thấy được (thành viên hay người gửi tin trong thread thuộc phạm vi; bạn bè chưa có chat hay nhóm chung thì không):
    // không gửi danh thiếp của người lạ, không lộ người ở thread ngoài phạm vi. Không có hay ngoài phạm vi: cùng một lỗi.
    const params: unknown[] = [options.user_id];
    const person = await pool.query(
      `SELECT 1 FROM people p WHERE p.uid = $1 AND (
         EXISTS (SELECT 1 FROM members mb WHERE mb.uid = p.uid AND ${inScope(key.scope, "mb.thread_id", params)})
         OR EXISTS (SELECT 1 FROM messages m WHERE m.sender_uid = p.uid AND ${inScope(key.scope, "m.thread_id", params)}))`,
      params,
    );
    if (person.rows.length === 0) throw bad("user_id must be a member or sender in a chat this key can see");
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

  if (kind === "voice") {
    if (text !== "") throw bad("a voice draft has no text");
    return { text, options: {} };
  }

  if (kind === "video") {
    // Thiếu cỡ thì lúc gửi lấy cỡ của ảnh bìa.
    if ((options.width === undefined) !== (options.height === undefined)) throw bad("width and height go together");
    return { text, options: { ...options } };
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
  if (row.text.length > MAX_FORWARD_TEXT) throw bad(`only a message of at most ${MAX_FORWARD_TEXT} characters can be forwarded`);
  return { text: row.text, options: { msg_id: options.msg_id } };
}
