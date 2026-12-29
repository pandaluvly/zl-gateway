// Outbox (spec 2026-12-17 §4.2, ADR-001 mục 4 và 6): nháp tin, sửa, bỏ, duyệt và gửi.
// Gửi thật chỉ khi SEND_MODE=approve (đọc lúc bấm gửi). Mặc định `off`: mọi lần gửi bị từ chối, nháp giữ nguyên.
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat, statfs, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Pool, PoolClient } from "pg";
import { isQuietGroupAllowed, isRecentIncomingRequired, readSendMaxPer10Min, readSendMaxPerDay, readSendMode } from "../config.js";
import { errorCode, isNetworkError } from "../errors.js";
import { logger } from "../logger.js";
import { hasRecentIncoming, INCOMING_DAYS } from "../recentIncoming.js";
import { isHttpsZaloUrl } from "../zalo/mediaUrl.js";
import { quoteFromRaw } from "../zalo/quote.js";
import type { ZaloAttachment, ZaloClient, ZaloMessageExtras, ZaloQuote, ZaloSpecialSend, ZaloThreadKind } from "../zalo/client.js";

export * from "./autoReplyRules.js";

export type OutboxSource = "manual" | "auto_rule" | "llm";
/** Loại nháp (spec 2026-12-22 B2): `message` là chữ (và file) như cũ. `voice`, `video` (spec 2026-12-29): file ở outbox_files, tải lên Zalo trước rồi gửi. */
export type OutboxKind = "message" | "sticker" | "card" | "link" | "forward" | "voice" | "video";
/**
 * Tham số của nháp, đã kiểm ở src/api/outbox.ts. `message`: quote_msg_id, mentions, styles, urgency.
 * `sticker`: sticker_id, cate_id, type. `card`: user_id. `link`: url. `forward`: msg_id (tin gốc, chữ đã chép vào `text`).
 * `video`: duration (giây), width, height; `voice`: không có.
 */
export type OutboxOptions = Readonly<Record<string, unknown>>;
export type OutboxStatus = "draft" | "approved" | "sent" | "rejected" | "failed";
export type OutboxItem = Readonly<{
  id: string;
  thread_id: string;
  text: string;
  kind: OutboxKind;
  options: OutboxOptions;
  zalo_msg_ids: readonly string[];
  source: OutboxSource;
  status: OutboxStatus;
  created_by: string | null;
  approved_by: string | null;
  approved_at: Date | null;
  sent_at: Date | null;
  error: string | null;
  created_at: Date;
}>;

export type OutboxFileKind = "image" | "file";
/** Metadata một tệp kèm; không bao giờ có byte. */
export type OutboxFile = Readonly<{
  id: string;
  kind: OutboxFileKind;
  filename: string;
  media_type: string;
  size: number;
  width: number | null;
  height: number | null;
}>;
/**
 * Tệp đã kiểm loại (src/api/fileTypes.ts) chờ ghi vào nháp: byte trong bộ nhớ, hoặc đã nằm ở một file tạm
 * trong thư mục tệp kèm (`stageUpload`, tải lên thô). File tạm được đổi tên thành file chính thức, hay bị xoá nếu không nhận.
 */
export type NewOutboxFile = Readonly<{
  kind: OutboxFileKind;
  filename: string;
  mediaType: string;
  width: number | null;
  height: number | null;
} & ({ bytes: Buffer } | { staged: StagedFile })>;
/** File tạm đã ghi xong trên đĩa, với cỡ và sha256 tính lúc ghi. */
export type StagedFile = Readonly<{ path: string; size: number; sha256: string }>;

/** SEND_MODE khác `approve` (kể cả `auto`: chưa có luồng tự gửi). */
export class OutboxDisabledError extends Error {
  override readonly name = "OutboxDisabledError";
  constructor() { super("Sending is disabled (SEND_MODE is not approve)"); }
}

/** Tin không tồn tại, hoặc trạng thái hiện tại không cho phép chuyển. */
export class OutboxStateError extends Error {
  override readonly name = "OutboxStateError";
  constructor(id: string, action: "approve" | "reject" | "edit" | "send" | "attach") { super(`cannot ${action} outbox item ${id}`); }
}

/** Vượt trần tệp kèm của một nháp: số file, cỡ một file, hoặc tổng cỡ. */
export class OutboxFileLimitError extends Error {
  override readonly name = "OutboxFileLimitError";
  constructor(readonly limit: "count" | "size" | "total") { super(`outbox file limit reached: ${limit}`); }
}

/** Nháp voice, video đã có file ở chỗ đó, hoặc file không thuộc loại nháp này nhận. */
export class OutboxFileSlotError extends Error {
  override readonly name = "OutboxFileSlotError";
  constructor(kind: "voice" | "video") {
    super(kind === "voice" ? "A voice draft holds exactly one audio file" : "A video draft holds exactly one mp4 file and one cover image");
  }
}

/** Nháp voice thiếu file âm thanh, hay nháp video thiếu mp4 hoặc ảnh bìa. */
export class OutboxMissingFileError extends Error {
  override readonly name = "OutboxMissingFileError";
  constructor(kind: "voice" | "video") {
    super(kind === "voice" ? "The voice draft needs its audio file; it is unchanged" : "The video draft needs one mp4 file and one cover image; it is unchanged");
  }
}

/** Ổ đĩa tệp kèm đã gần đầy, hoặc vượt hạn ngạch tổng. */
export class OutboxStorageFullError extends Error {
  override readonly name = "OutboxStorageFullError";
  constructor() { super("outbox file storage is full"); }
}

/** Tệp kèm không có (hoặc không thuộc nháp này). */
export class OutboxFileNotFoundError extends Error {
  override readonly name = "OutboxFileNotFoundError";
  constructor() { super("outbox file not found"); }
}

/** Bấm gửi nháp không có chữ và không có file. */
export class OutboxEmptyError extends Error {
  override readonly name = "OutboxEmptyError";
  constructor() { super("The draft has no text and no file"); }
}

/** Byte của tệp kèm đã bị dọn (nháp quá 30 ngày): không gửi thiếu file. */
export class OutboxFileExpiredError extends Error {
  override readonly name = "OutboxFileExpiredError";
  constructor() { super("A file of this draft was removed after the retention period"); }
}

/** Tin được trích dẫn không còn (bị thu hồi, không có dữ liệu thô): không gửi một trả lời trỏ vào chỗ trống. */
export class OutboxQuoteGoneError extends Error {
  override readonly name = "OutboxQuoteGoneError";
  constructor() { super("The quoted message is gone or cannot be quoted"); }
}


/** Phần thêm của tin chữ từ `options` đã kiểm. */
function messageExtras(options: OutboxOptions, quote: ZaloQuote | undefined): ZaloMessageExtras {
  const mentions = Array.isArray(options.mentions) ? options.mentions as ZaloMessageExtras["mentions"] : undefined;
  const styles = Array.isArray(options.styles) ? options.styles as ZaloMessageExtras["styles"] : undefined;
  const urgency = options.urgency === 1 || options.urgency === 2 ? options.urgency : undefined;
  return {
    ...(quote ? { quote } : {}),
    ...(mentions?.length ? { mentions } : {}),
    ...(styles?.length ? { styles } : {}),
    ...(urgency ? { urgency } : {}),
  };
}

/** Tham số đã lưu của nháp không đúng hình dạng (chỉ API ghi `options`, nên đây là chốt thứ hai): không gửi. */
export class OutboxInvalidOptionsError extends Error {
  override readonly name = "OutboxInvalidOptionsError";
  constructor() { super("The stored options of this draft are not valid; reject it and make a new one"); }
}

const positiveInt = (value: unknown): number | null => typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;

/** Nháp loại khác chữ ⇒ lệnh gửi riêng; `message` ⇒ null (đi sendMessage). Kiểm lại hình dạng tham số trước khi gửi. */
function specialSend(kind: OutboxKind, o: OutboxOptions, text: string): ZaloSpecialSend | null {
  switch (kind) {
    case "sticker": {
      const id = positiveInt(o.sticker_id), cateId = positiveInt(o.cate_id), type = o.type === undefined ? 1 : positiveInt(o.type);
      if (id === null || cateId === null || type === null) throw new OutboxInvalidOptionsError();
      return { name: "sendSticker", sticker: { id, cateId, type } };
    }
    case "card":
      if (typeof o.user_id !== "string" || !/^\d{1,30}$/.test(o.user_id)) throw new OutboxInvalidOptionsError();
      return { name: "sendCard", userId: o.user_id };
    case "link":
      if (typeof o.url !== "string" || !/^https?:\/\//i.test(o.url)) throw new OutboxInvalidOptionsError();
      return { name: "sendLink", link: o.url, msg: text };
    case "forward": return { name: "forwardMessage", message: text };
    default: return null;
  }
}

type MediaFile = Readonly<{ kind: OutboxFileKind; media_type: string; width: number | null; height: number | null }>;
/** Nháp voice, video: file tải lên theo thứ tự `files`, rồi `build` dựng lệnh gửi từ link Zalo trả (cùng thứ tự). */
type MediaPlan<T> = Readonly<{ files: readonly T[]; build: (urls: readonly string[]) => ZaloSpecialSend }>;

/** Loại file này có thuộc nháp voice hay video không, và là ảnh bìa hay file chính. */
const mediaSlot = (kind: "voice" | "video", file: Pick<MediaFile, "kind" | "media_type">): "main" | "cover" | null => {
  if (kind === "voice") return file.media_type.startsWith("audio/") ? "main" : null;
  if (file.media_type === "video/mp4") return "main";
  return file.kind === "image" ? "cover" : null;
};

/** Kiểm đủ file và tham số TRƯỚC khi đụng Zalo; loại nháp khác ⇒ null. */
function mediaPlan<T extends MediaFile>(kind: OutboxKind, o: OutboxOptions, text: string, files: readonly T[]): MediaPlan<T> | null {
  if (kind !== "voice" && kind !== "video") return null;
  const main = files.filter((file) => mediaSlot(kind, file) === "main"), covers = files.filter((file) => mediaSlot(kind, file) === "cover");
  if (main.length !== 1 || covers.length !== (kind === "video" ? 1 : 0) || files.length !== main.length + covers.length) throw new OutboxMissingFileError(kind);
  if (kind === "voice") return { files: main, build: ([voiceUrl]) => ({ name: "sendVoice", voiceUrl: voiceUrl! }) };
  const [cover] = covers;
  // Không khai cỡ thì lấy cỡ ảnh bìa: thường là một khung hình của video, nên ít nhất đúng tỉ lệ dọc hay ngang.
  const width = positiveInt(o.width ?? cover!.width), height = positiveInt(o.height ?? cover!.height);
  const duration = o.duration === undefined ? undefined : positiveInt(o.duration);
  if (width === null || height === null || duration === null) throw new OutboxInvalidOptionsError();
  return {
    files: [...main, ...covers],
    build: ([videoUrl, thumbnailUrl]) => ({
      name: "sendVideo", videoUrl: videoUrl!, thumbnailUrl: thumbnailUrl!, msg: text, width, height,
      ...(duration !== undefined ? { durationMs: duration * 1000 } : {}),
    }),
  };
}

/** Thread không có tin của người khác trong 30 ngày: không nhắn lạnh. */
export class OutboxNoRecentIncomingError extends Error {
  override readonly name = "OutboxNoRecentIncomingError";
  constructor() { super("The thread has no message from someone else in the last 30 days"); }
}

export class OutboxRateLimitError extends Error {
  override readonly name = "OutboxRateLimitError";
  constructor(readonly window: "10m" | "24h") { super(`Send limit reached for the last ${window}`); }
}

/** Listener chưa kết nối: không có phiên Zalo để gửi. */
export class OutboxUnavailableError extends Error {
  override readonly name = "OutboxUnavailableError";
  constructor() { super("Zalo session is not ready"); }
}

/** zca-js báo lỗi khi gửi; tin đã chuyển sang `failed`. */
export class OutboxSendFailedError extends Error {
  override readonly name = "OutboxSendFailedError";
  constructor(readonly item: OutboxItem) { super("Zalo did not accept the message"); }
  /** Mã `upload_…`: hỏng trước lệnh gửi, chắc chắn chưa có gì tới người nhận. */
  get nothingSent(): boolean { return this.item.error?.startsWith("upload_") ?? false; }
}

export const SEND_LIMITS = Object.freeze({ shortWindowMinutes: 10, incomingDays: INCOMING_DAYS, timeoutMs: 30_000, fileTimeoutMs: 120_000 });

/** Trần tệp kèm mỗi nháp khi byte nằm trong Postgres (spec 2026-12-18 §3.2): không đặt OUTBOX_FILES_DIR. */
export const FILE_LIMITS = Object.freeze({ perDraft: 5, maxFileBytes: 20 * 1024 * 1024, maxTotalBytes: 25 * 1024 * 1024 });
/** Trần khi byte nằm trên đĩa (spec 2026-12-21 §2.2): 100 MB mỗi file và mỗi nháp. */
export const DISK_FILE_LIMITS = Object.freeze({ perDraft: 5, maxFileBytes: 100 * 1024 * 1024, maxTotalBytes: 100 * 1024 * 1024 });
export type FileLimits = typeof FILE_LIMITS;
/** Tổng byte tệp kèm còn nằm trên đĩa (chưa dọn), mọi nháp cộng lại: chặn một key làm đầy ổ. */
export const DISK_QUOTA_BYTES = 5 * 1024 * 1024 * 1024;
/** Ổ phải còn trống ít nhất chừng này sau khi ghi file. */
const DISK_FREE_MARGIN_BYTES = 1024 * 1024 * 1024;
/** File số (tên là id) mới hơn chừng này chưa được coi là mồ côi: có thể vừa đổi tên, giao dịch chưa xong. */
const ORPHAN_MIN_AGE_MS = 10 * 60_000;
/** File tạm (tải lên dở, lỗi giữa chừng) quá chừng này thì dọn. */
const STAGED_MAX_AGE_MS = 24 * 60 * 60_000;
const STAGED_PREFIX = "upload-";

/** Giữ byte tệp kèm (spec 2026-12-18 §3.5, NĐ 13): nháp đã xong 7 ngày, nháp còn treo 30 ngày. Metadata giữ lại. */
export const FILE_RETENTION = Object.freeze({ finishedDays: 7, draftDays: 30 });

/** Gửi có file lâu hơn (tải lên CDN Zalo trước khi gửi tin): 120 giây, cộng 1 giây mỗi 256 KB, tối đa 10 phút. */
export const sendTimeoutMs = (totalBytes: number | null): number => totalBytes === null ? SEND_LIMITS.timeoutMs
  : Math.min(10 * 60_000, SEND_LIMITS.fileTimeoutMs + Math.ceil(totalBytes / (256 * 1024)) * 1000);

/** Mã lỗi ngắn cho cột `error`: không chép message (có thể chứa nội dung hay ngữ cảnh phiên). */
export function sendErrorCode(error: unknown): string {
  if (error instanceof Error && error.message === "zalo_send_timeout") return "timeout_unknown";
  // zca-js đọc cỡ file bằng HEAD trước khi gửi tin thoại, video; hỏng ở đó thì chưa gửi.
  if (error instanceof Error && /^Unable to get (voice|video) content/.test(error.message)) return "upload_unreadable";
  if (isNetworkError(error)) return "network";
  const code = errorCode(error);
  if (code !== undefined && /^-?\d{1,6}$/.test(code)) return `zalo_${code}`;
  return "send_failed";
}

/** Lỗi ở bước tải lên do gateway tự nhận ra. Mã luôn bắt đầu bằng `upload_`. */
class UploadError extends Error {
  override readonly name = "UploadError";
  constructor(readonly code: "upload_timeout" | "upload_failed" | "upload_unknown_host" | "upload_send_disabled") { super(code); }
}

/** Mã lỗi ngắn của bước tải lên (chưa gửi gì): `upload_timeout`, `upload_network`, `upload_zalo_114`, `upload_failed`… */
export function uploadErrorCode(error: unknown): string {
  if (error instanceof UploadError) return error.code;
  const code = sendErrorCode(error);
  return code === "send_failed" ? "upload_failed" : `upload_${code}`;
}

type SendRow = OutboxItem & { thread_type: ZaloThreadKind; owner_uid: string | null };

const FILE_COLUMNS = "id::text AS id, kind, filename, media_type, size, width, height";

const RETURNING = "id::text AS id, thread_id, text, kind, options, zalo_msg_ids, source, status, created_by, approved_by, approved_at, sent_at, error, created_at";
// Mọi lần gửi xếp hàng qua khoá này: đếm trần và chuyển trạng thái không bị hai request chen nhau.
const SEND_LOCK = "zalo_gateway_outbox_send";

/**
 * Đọc file trên đĩa theo luồng, băm dần (không chặn event loop với một lần băm 100 MB).
 * Null khi không có file, sai cỡ hay sai sha256.
 */
async function readVerified(path: string, size: number, sha256: string): Promise<Buffer | null> {
  const hash = createHash("sha256");
  const parts: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of createReadStream(path)) {
      const buffer = chunk as Buffer;
      total += buffer.length;
      if (total > size) return null;
      hash.update(buffer);
      parts.push(buffer);
    }
  } catch (error) {
    if (errorCode(error) === "ENOENT" || errorCode(error) === "EISDIR") return null;
    throw error;
  }
  return total === size && hash.digest("hex") === sha256 ? Buffer.concat(parts, total) : null;
}

export class OutboxService {
  constructor(
    private readonly database: Pool,
    /** Client của listener đang chạy; null khi chưa kết nối. Không bao giờ tạo phiên mới. */
    private readonly client: () => ZaloClient | null,
    private readonly environment: NodeJS.ProcessEnv = process.env,
    /** Thư mục cất byte tệp kèm (OUTBOX_FILES_DIR). Không đặt thì byte nằm trong Postgres. */
    private readonly filesDir: string | null = null,
  ) {}

  /** Trần tệp kèm đang áp dụng. */
  get limits(): FileLimits { return this.filesDir ? DISK_FILE_LIMITS : FILE_LIMITS; }

  private diskPath(fileId: string): string {
    if (!this.filesDir || !/^\d{1,18}$/.test(fileId)) throw new Error("invalid outbox file path");
    return join(this.filesDir, fileId);
  }

  /**
   * Kiểm trước khi nhận byte (tải lên thô): nháp còn `draft`, còn chỗ cho thêm một file cỡ `size` (số file, tổng nháp),
   * còn hạn ngạch đĩa và ổ còn trống. Không khoá: addFile kiểm lại trong khoá. Ném lỗi như addFile.
   */
  async checkRoom(id: string, size: number): Promise<void> {
    if (size > this.limits.maxFileBytes) throw new OutboxFileLimitError("size");
    const found = await this.database.query<{ status: OutboxStatus; kind: OutboxKind; count: number; total: string; disk: string }>(
      `SELECT o.status, o.kind,
         (SELECT count(*)::int FROM outbox_files f WHERE f.outbox_id = o.id) AS count,
         (SELECT coalesce(sum(size), 0)::text FROM outbox_files f WHERE f.outbox_id = o.id) AS total,
         (SELECT coalesce(sum(size), 0)::text FROM outbox_files f WHERE f.on_disk AND f.purged_at IS NULL) AS disk
       FROM outbox o WHERE o.id = $1`,
      [id],
    );
    const row = found.rows[0];
    if (row?.status !== "draft") throw new OutboxStateError(id, "attach");
    if ((row.kind === "voice" && row.count >= 1) || (row.kind === "video" && row.count >= 2)) throw new OutboxFileSlotError(row.kind);
    if (row.count >= this.limits.perDraft) throw new OutboxFileLimitError("count");
    if (Number(row.total) + size > this.limits.maxTotalBytes) throw new OutboxFileLimitError("total");
    if (this.filesDir) {
      if (Number(row.disk) + size > DISK_QUOTA_BYTES) throw new OutboxStorageFullError();
      await mkdir(this.filesDir, { recursive: true, mode: 0o700 });
      const fs = await statfs(this.filesDir);
      if (fs.bavail * fs.bsize < size + DISK_FREE_MARGIN_BYTES) throw new OutboxStorageFullError();
    }
  }

  /** Chỗ ghi một file tạm mới (chưa tạo file). Null khi không có thư mục tệp kèm. */
  async stagingPath(): Promise<string | null> {
    if (!this.filesDir) return null;
    await mkdir(this.filesDir, { recursive: true, mode: 0o700 });
    return join(this.filesDir, `${STAGED_PREFIX}${randomUUID()}`);
  }

  async createDraft(threadId: string, text: string, source: OutboxSource, createdBy: string, kind: OutboxKind = "message", options: OutboxOptions = {}): Promise<OutboxItem> {
    const result = await this.database.query<OutboxItem>(
      `INSERT INTO outbox (thread_id,text,source,status,created_by,kind,options) VALUES ($1,$2,$3,'draft',$4,$5,$6) RETURNING ${RETURNING}`,
      [threadId, text, source, createdBy, kind, options],
    );
    return result.rows[0]!;
  }

  /** Sửa chữ (và tham số nếu có), chỉ khi còn là nháp. */
  async updateText(id: string, text: string, options?: OutboxOptions): Promise<OutboxItem> {
    const result = await this.database.query<OutboxItem>(
      `UPDATE outbox SET text=$2, options=coalesce($3, options) WHERE id=$1 AND status='draft' AND kind <> 'forward' RETURNING ${RETURNING}`,
      [id, text, options ?? null],
    );
    if (!result.rows[0]) throw new OutboxStateError(id, "edit");
    return result.rows[0];
  }

  /**
   * Thêm một tệp (đã kiểm loại) vào nháp còn `draft`. Khoá dòng nháp để hai lần thêm cùng lúc không vượt trần.
   * Có thư mục tệp kèm: byte ghi ra đĩa (file tạm đổi tên thành `<id>` trong cùng giao dịch), DB chỉ giữ metadata và sha256.
   * Không có: byte nằm trong cột `data` như cũ. File tạm luôn bị xoá nếu tệp không được nhận.
   */
  async addFile(id: string, file: NewOutboxFile, createdBy: string): Promise<OutboxFile> {
    const staged = "staged" in file ? file.staged : null;
    try {
      const size = staged ? staged.size : (file as { bytes: Buffer }).bytes.length;
      if (size > this.limits.maxFileBytes) throw new OutboxFileLimitError("size");
      const bytes = staged
        ? (this.filesDir ? null : await readFile(staged.path))
        : (file as { bytes: Buffer }).bytes;
      const sha256 = staged ? staged.sha256 : createHash("sha256").update(bytes!).digest("hex");
      return await this.inTransaction(async (db) => {
        const draft = await db.query<{ status: OutboxStatus; kind: OutboxKind }>("SELECT status, kind FROM outbox WHERE id = $1 FOR UPDATE", [id]);
        if (draft.rows[0]?.status !== "draft" || !["message", "voice", "video"].includes(draft.rows[0].kind)) throw new OutboxStateError(id, "attach");
        const existing = await db.query<{ count: number; total: string }>(
          "SELECT count(*)::int AS count, coalesce(sum(size), 0)::text AS total FROM outbox_files WHERE outbox_id = $1",
          [id],
        );
        const { count = 0, total = "0" } = existing.rows[0] ?? {};
        if (count >= this.limits.perDraft) throw new OutboxFileLimitError("count");
        if (Number(total) + size > this.limits.maxTotalBytes) throw new OutboxFileLimitError("total");
        const { kind } = draft.rows[0];
        if (kind === "voice" || kind === "video") {
          const slot = mediaSlot(kind, { kind: file.kind, media_type: file.mediaType });
          const held = await db.query<{ kind: OutboxFileKind; media_type: string }>("SELECT kind, media_type FROM outbox_files WHERE outbox_id = $1", [id]);
          if (slot === null || held.rows.some((row) => mediaSlot(kind, row) === slot)) throw new OutboxFileSlotError(kind);
        }
        const onDisk = this.filesDir !== null;
        const inserted = await db.query<OutboxFile>(
          `INSERT INTO outbox_files (outbox_id,kind,filename,media_type,size,sha256,width,height,data,created_by,on_disk)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING ${FILE_COLUMNS}`,
          [id, file.kind, file.filename, file.mediaType, size, sha256, file.width, file.height, onDisk ? null : bytes, createdBy, onDisk],
        );
        const row = inserted.rows[0]!;
        if (onDisk) {
          const target = this.diskPath(row.id);
          if (staged) await rename(staged.path, target);
          else await writeFile(target, bytes!, { mode: 0o600, flag: "wx" });
        }
        return row;
      });
    } finally {
      // Đã đổi tên thì không còn file tạm; rm với force không báo lỗi.
      if (staged) await rm(staged.path, { force: true }).catch(() => undefined);
    }
  }

  /** Bỏ một tệp, chỉ khi nháp còn `draft`. */
  async removeFile(id: string, fileId: string): Promise<void> {
    await this.inTransaction(async (db) => {
      const draft = await db.query<{ status: OutboxStatus }>("SELECT status FROM outbox WHERE id = $1 FOR UPDATE", [id]);
      if (draft.rows[0]?.status !== "draft") throw new OutboxStateError(id, "attach");
      const removed = await db.query("DELETE FROM outbox_files WHERE id = $1::bigint AND outbox_id = $2", [fileId, id]);
      if (!removed.rowCount) throw new OutboxFileNotFoundError();
    });
    if (this.filesDir) await rm(this.diskPath(fileId), { force: true }).catch(() => undefined);
  }

  /**
   * Dọn byte tệp kèm (spec 2026-12-18 §3.5): nháp `sent`/`rejected`/`failed` quá 7 ngày và nháp `draft` quá 30 ngày.
   * Mốc thời gian của nháp đã xong là lần đổi trạng thái muộn nhất có ghi lại (gửi, duyệt), không có thì lúc tạo.
   * Byte trong DB: `data = NULL`. Byte trên đĩa: xoá file. Cả hai ghi `purged_at`, giữ metadata.
   * Cùng lúc dọn file mồ côi trên đĩa (dòng đã xoá, file tạm quá 1 ngày). Trả số tệp đã dọn.
   */
  async cleanupFiles(now: number = Date.now()): Promise<number> {
    const result = await this.database.query<{ id: string; on_disk: boolean }>(
      `UPDATE outbox_files f SET data = NULL, purged_at = now() FROM outbox o
       WHERE f.outbox_id = o.id AND f.purged_at IS NULL AND (f.on_disk OR f.data IS NOT NULL) AND (
         (o.status IN ('sent','rejected','failed','approved') AND greatest(o.created_at, o.approved_at, o.sent_at) < now() - make_interval(days => $1))
         OR (o.status = 'draft' AND o.created_at < now() - make_interval(days => $2)))
       RETURNING f.id::text AS id, f.on_disk`,
      [FILE_RETENTION.finishedDays, FILE_RETENTION.draftDays],
    );
    if (this.filesDir) {
      for (const row of result.rows) if (row.on_disk) await this.removeQuietly(this.diskPath(row.id));
      await this.removeOrphans(now);
    }
    return result.rowCount ?? 0;
  }

  /** File trên đĩa không còn dòng nào cần (dòng bị xoá, đã dọn), và file tạm quá 1 ngày. */
  private async removeOrphans(now: number): Promise<void> {
    let names: string[];
    try {
      names = await readdir(this.filesDir!);
    } catch (error) {
      if (errorCode(error) === "ENOENT") return;
      throw error;
    }
    const ids = names.filter((name) => /^\d{1,18}$/.test(name));
    if (ids.length > 0) {
      const live = await this.database.query<{ id: string }>(
        "SELECT id::text AS id FROM outbox_files WHERE id = ANY($1::bigint[]) AND on_disk AND purged_at IS NULL",
        [ids],
      );
      const keep = new Set(live.rows.map((row) => row.id));
      for (const id of ids) {
        if (keep.has(id)) continue;
        const path = join(this.filesDir!, id);
        const info = await stat(path).catch(() => null);
        if (info && now - info.mtimeMs > ORPHAN_MIN_AGE_MS) await this.removeQuietly(path);
      }
    }
    for (const name of names.filter((entry) => entry.startsWith(STAGED_PREFIX))) {
      const path = join(this.filesDir!, name);
      const info = await stat(path).catch(() => null);
      if (info && now - info.mtimeMs > STAGED_MAX_AGE_MS) await this.removeQuietly(path);
    }
  }

  /** Xoá một file; lỗi chỉ log mã, không dừng cả lượt dọn. */
  private async removeQuietly(path: string): Promise<void> {
    try {
      await rm(path, { force: true });
    } catch (error) {
      logger.warn("could not remove outbox file", { code: errorCode(error) ?? null });
    }
  }

  async approve(id: string, approvedBy: string): Promise<OutboxItem> {
    const result = await this.database.query<OutboxItem>(
      `UPDATE outbox SET status='approved',approved_by=$2,approved_at=now() WHERE id=$1 AND status='draft' RETURNING ${RETURNING}`,
      [id, approvedBy],
    );
    if (!result.rows[0]) throw new OutboxStateError(id, "approve");
    return result.rows[0];
  }

  /** Bỏ được tin nháp, và tin đã duyệt nhưng chưa gửi. */
  async reject(id: string): Promise<OutboxItem> {
    const result = await this.database.query<OutboxItem>(
      `UPDATE outbox SET status='rejected' WHERE id=$1 AND status IN ('draft','approved') RETURNING ${RETURNING}`,
      [id],
    );
    if (!result.rows[0]) throw new OutboxStateError(id, "reject");
    return result.rows[0];
  }

  /**
   * Duyệt rồi gửi một nháp, đúng một lần, không tự thử lại.
   *
   * Thứ tự: SEND_MODE (không đụng DB) → khoá gửi → nháp còn `draft` (có chữ hoặc file, file còn byte) → có tin người khác trong 30 ngày (trừ nhóm trong SEND_QUIET_GROUPS, hoặc RECENT_INCOMING_CHECK=off)
   * → trần SEND_MAX_PER_10_MIN tin/10 phút (mặc định 10) và SEND_MAX_PER_DAY tin/24 giờ (mặc định 50) → có phiên Zalo → `draft`→`approved` → gọi Zalo → `sent` hoặc `failed`.
   * Nháp voice, video có thêm một bước trước khi gọi lệnh gửi: tải file lên Zalo (`uploadForSend`). Hỏng ở đó thì `failed` với mã `upload_…`.
   */
  async send(id: string, approvedBy: string): Promise<OutboxItem> {
    // Đọc tại thời điểm gọi, không nhớ từ lúc khởi động.
    const mode = readSendMode(this.environment);
    if (mode !== "approve") {
      logger.info("outbox send refused", { id, mode });
      throw new OutboxDisabledError();
    }

    const { item, client, attachments, quote, special: plainSpecial, media } = await this.inTransaction(async (db) => {
      await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [SEND_LOCK]);
      const found = await db.query<SendRow>(
        `SELECT o.id::text AS id, o.status, o.text, o.kind, o.options, o.thread_id, t.type AS thread_type, a.zalo_uid AS owner_uid
         FROM outbox o JOIN threads t ON t.id = o.thread_id JOIN accounts a ON a.id = t.account_id
         WHERE o.id = $1 FOR UPDATE OF o`,
        [id],
      );
      const row = found.rows[0];
      if (!row || row.status !== "draft") throw new OutboxStateError(id, "send");

      // Mỗi nháp là MỘT lần gửi dù có bao nhiêu file. Byte đọc trong khoá, cùng lúc với trạng thái.
      const files = await db.query<{ id: string; kind: OutboxFileKind; filename: string; media_type: string; size: number; width: number | null; height: number | null;
        data: Buffer | null; on_disk: boolean; purged_at: Date | null; sha256: string }>(
        "SELECT id::text AS id, kind, filename, media_type, size, width, height, data, on_disk, purged_at, sha256 FROM outbox_files WHERE outbox_id = $1 ORDER BY id",
        [id],
      );
      if (row.kind === "message" && row.text.trim() === "" && files.rows.length === 0) throw new OutboxEmptyError();
      if (row.kind === "forward" && row.text.trim() === "") throw new OutboxEmptyError();
      const special = specialSend(row.kind, row.options, row.text);
      const media = mediaPlan(row.kind, row.options, row.text, files.rows);
      // Trích dẫn: đọc lại tin gốc trong khoá (phải còn, cùng cuộc chat, chưa thu hồi). Hỏng thì không gửi thiếu.
      let quote: ZaloQuote | undefined;
      const quoteId = row.kind === "message" ? row.options.quote_msg_id : undefined;
      if (typeof quoteId === "string") {
        const quoted = await db.query<{ raw: Record<string, unknown> | null; recalled_at: Date | null }>(
          "SELECT raw, recalled_at FROM messages WHERE msg_id = $1 AND thread_id = $2",
          [quoteId, row.thread_id],
        );
        const built = quoted.rows[0] && !quoted.rows[0].recalled_at ? quoteFromRaw(quoted.rows[0].raw) : null;
        if (!built) throw new OutboxQuoteGoneError();
        quote = built;
      }
      if (files.rows.some((file) => file.purged_at !== null || (!file.on_disk && file.data === null))) throw new OutboxFileExpiredError();
      const attachments: ZaloAttachment[] = [];
      for (const file of media?.files ?? files.rows) {
        let data = file.data;
        if (file.on_disk) {
          if (!this.filesDir) throw new OutboxFileExpiredError();
          const read = await readVerified(this.diskPath(file.id), file.size, file.sha256);
          // File trên đĩa phải đúng byte đã nhận lúc tải lên.
          if (read === null) throw new OutboxFileExpiredError();
          data = read;
        }
        attachments.push({
          data: data!, filename: file.filename, totalSize: file.size,
          ...(file.kind === "image" && file.width !== null && file.height !== null ? { width: file.width, height: file.height } : {}),
        });
      }

      const client = this.client();
      const quietAllowed = !isRecentIncomingRequired(this.environment) || (row.thread_type === "group" && isQuietGroupAllowed(row.thread_id, this.environment));
      if (!quietAllowed && !await hasRecentIncoming(db, row.thread_id, row.owner_uid, client?.getOwnId() ?? null)) throw new OutboxNoRecentIncomingError();

      // Đếm cả tin `approved` đang gửi dở (giữa hai bước), để hai request liền nhau không vượt trần.
      const counts = await db.query<{ short: number; day: number }>(
        `SELECT count(*) FILTER (WHERE at > now() - make_interval(mins => $1))::int AS short,
                count(*) FILTER (WHERE at > now() - interval '24 hours')::int AS day
         FROM (SELECT coalesce(sent_at, approved_at) AS at FROM outbox
               WHERE status = 'sent' OR (status = 'approved' AND sent_at IS NULL)) sent`,
        [SEND_LIMITS.shortWindowMinutes],
      );
      const { short = 0, day = 0 } = counts.rows[0] ?? {};
      if (short >= readSendMaxPer10Min(this.environment)) throw new OutboxRateLimitError("10m");
      if (day >= readSendMaxPerDay(this.environment)) throw new OutboxRateLimitError("24h");

      if (!client) throw new OutboxUnavailableError();

      const approved = await db.query<OutboxItem>(
        `UPDATE outbox SET status='approved', approved_by=$2, approved_at=now() WHERE id=$1 AND status='draft' RETURNING ${RETURNING}`,
        [id, approvedBy],
      );
      if (!approved.rows[0]) throw new OutboxStateError(id, "send");
      return { item: { ...approved.rows[0], thread_type: row.thread_type }, client, attachments, quote, special, media };
    });

    // Bước tải lên tách hẳn khỏi lệnh gửi: quá giờ ở đây thì lệnh gửi không bao giờ được gọi, dù Zalo báo tải xong muộn.
    const special = media ? media.build(await this.uploadForSend(client, item, attachments)) : plainSpecial;

    let timer: NodeJS.Timeout | undefined;
    let msgIds: readonly string[];
    try {
      const sending = special
        ? client.sendSpecial(special, item.thread_id, item.thread_type)
        : client.sendMessage(item.text, item.thread_id, item.thread_type, attachments, messageExtras(item.options, quote));
      const result = await Promise.race([
        sending,
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("zalo_send_timeout")), sendTimeoutMs(!media && attachments.length > 0 ? attachments.reduce((sum, file) => sum + file.totalSize, 0) : null)); }),
      ]);
      msgIds = result.msgIds ?? (result.msgId ? [result.msgId] : []);
    } catch (error) {
      throw await this.markFailed(item, sendErrorCode(error));
    } finally {
      if (timer) clearTimeout(timer);
    }

    // Không kèm điều kiện trạng thái: tin đã đi rồi thì ghi `sent`, kể cả khi có ai bấm Bỏ giữa chừng.
    const sent = await this.database.query<OutboxItem>(
      `UPDATE outbox SET status='sent', sent_at=now(), error=NULL, zalo_msg_ids=$2 WHERE id=$1 RETURNING ${RETURNING}`,
      [id, msgIds],
    );
    logger.info("outbox sent", { id, status: "sent" });
    return sent.rows[0]!;
  }

  private async markFailed(item: OutboxItem, code: string): Promise<OutboxSendFailedError> {
    // Chỉ id, trạng thái, mã lỗi: không log chữ của tin, link hay message của lỗi.
    logger.warn("outbox send failed", { id: item.id, status: "failed", code });
    const failed = await this.database.query<OutboxItem>(
      `UPDATE outbox SET status='failed', error=$2 WHERE id=$1 RETURNING ${RETURNING}`,
      [item.id, code],
    );
    return new OutboxSendFailedError(failed.rows[0] ?? { ...item, status: "failed", error: code });
  }

  /**
   * Tải file của nháp voice, video lên Zalo, một lần, có giới hạn thời gian; trả link theo thứ tự file. Chưa gửi gì tới người nhận.
   * Tải lên có thể mất vài phút, nên xong thì xét lại SEND_MODE và việc nháp có bị Bỏ giữa chừng không.
   */
  private async uploadForSend(client: ZaloClient, item: OutboxItem & { thread_type: ZaloThreadKind }, files: readonly ZaloAttachment[]): Promise<string[]> {
    let timer: NodeJS.Timeout | undefined;
    try {
      const uploaded = await Promise.race([
        client.uploadMedia(files, item.thread_id, item.thread_type),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new UploadError("upload_timeout")), sendTimeoutMs(files.reduce((sum, file) => sum + file.totalSize, 0)));
        }),
      ]);
      const urls = uploaded.filter((url): url is string => url !== null);
      if (urls.length !== files.length) throw new UploadError("upload_failed");
      const unknown = urls.find((url) => !isHttpsZaloUrl(url));
      if (unknown !== undefined) {
        // Chỉ tên máy chủ, để biết cần thêm gì vào danh sách; không log link.
        logger.warn("outbox upload host not allowed", { id: item.id, host: URL.canParse(unknown) ? new URL(unknown).hostname : "invalid" });
        throw new UploadError("upload_unknown_host");
      }
      if (readSendMode(this.environment) !== "approve") throw new UploadError("upload_send_disabled");
      const current = await this.database.query<{ status: OutboxStatus }>("SELECT status FROM outbox WHERE id = $1", [item.id]);
      if (current.rows[0]?.status !== "approved") throw new OutboxStateError(item.id, "send");
      return urls;
    } catch (error) {
      if (error instanceof OutboxStateError) throw error;
      throw await this.markFailed(item, uploadErrorCode(error));
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async inTransaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.database.connect();
    try {
      await client.query("BEGIN");
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
}
