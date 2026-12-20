// Tải file, hình khách gửi (spec 2026-12-18 §2): GET /v1/messages/{msg_id}/file proxy byte từ CDN của Zalo.
// Luật host chép từ consumers/lib/zaloMedia.ts (isAllowedUrl) và cách chọn URL chép từ consumers/lib/mediaAttach.ts:
// gateway không import consumers/. Khác bản của job: chỉ nhận https, không thử lại, trần 25 MB, 30 giây.
// Không lưu file, không ghi đĩa. Không log URL (có chữ ký, coi như bí mật), tên file hay nội dung: chỉ msg_id, kết quả, cỡ.
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { logger } from "../logger.js";
import { ApiError, notFound } from "./errors.js";
import { extensionFor, sniffMediaType } from "./fileTypes.js";
import type { ApiKey } from "./keys.js";
import { inScope } from "./scope.js";

export const ALLOWED_HOST_SUFFIXES = ["zdn.vn", "zadn.vn", "dlfl.vn", "flchat.vn", "dlmd.me"] as const;
export const MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024;
export const DOWNLOAD_TIMEOUT_MS = 30_000;
export const MAX_REDIRECTS = 5;
/** Loại tin có file tải được. */
const FILE_MESSAGE_TYPES = ["chat.photo", "share.file"] as const;

export type FetchFn = typeof fetch;

/** Link được phép gọi: http(s), host thuộc allowlist (đúng tên hoặc tên con), không IP trần, không cổng, không user:pass. */
export function isAllowedUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return false;
  if (url.username || url.password || url.port) return false;
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (/^[\d.]+$/.test(host) || host.includes(":") || host.startsWith("[")) return false; // IP trần (v4, v6)
  return ALLOWED_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
}

/** Gateway chỉ gọi https (spec §2), dù allowlist của job nhận cả http. */
const fetchable = (raw: string): boolean => isAllowedUrl(raw) && new URL(raw).protocol === "https:";

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};

/** `params` của Zalo là chuỗi JSON (đôi khi đã là object); hỏng thì coi như rỗng. */
function attachmentParams(attachment: Record<string, unknown>): Record<string, unknown> {
  const raw = attachment.params;
  if (typeof raw === "string") {
    try {
      return asRecord(JSON.parse(raw));
    } catch {
      return {};
    }
  }
  return asRecord(raw);
}

const extOf = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const ext = value.trim().toLowerCase().replace(/^\./, "");
  return /^[a-z0-9]{1,5}$/.test(ext) ? ext : null;
};

const declaredSize = (params: Record<string, unknown>): number | null => {
  const size = Number(params.fileSize ?? params.size);
  return Number.isFinite(size) && size > 0 ? Math.floor(size) : null;
};

const isUrl = (value: unknown): value is string => typeof value === "string" && value !== "";

/** Trường `file` của một tin trong danh sách: app biết tin có file tải được mà không đọc `attachment` thô. */
export type MessageFile = Readonly<{ kind: "image" | "file"; name: string; size: number | null; ext: string | null }>;
type Resolved = MessageFile & Readonly<{ url: string }>;

type MessageRow = Readonly<{ msg_id: string; type: string | null; attachment: unknown; recalled_at: unknown }>;

/**
 * File của một tin: ảnh (`chat.photo`) hoặc file (`share.file`), chưa thu hồi, có URL. Null với loại tin khác.
 * Ảnh: bản `hd` khi biết cỡ và cỡ không vượt trần 25 MB; không thì `href`. File: `href`.
 * URL chỉ chọn ở đây; host được kiểm lúc tải (URL lạ ⇒ 502), để app vẫn thấy tin có file.
 */
export function resolveFile(message: MessageRow): Resolved | null {
  if (message.recalled_at || !(FILE_MESSAGE_TYPES as readonly string[]).includes(message.type ?? "")) return null;
  const attachment = asRecord(message.attachment);
  const params = attachmentParams(attachment);
  const size = declaredSize(params);
  const href = attachment.href;
  if (message.type === "chat.photo") {
    const url = isUrl(params.hd) && size !== null && size <= MAX_DOWNLOAD_BYTES ? params.hd : isUrl(href) ? href : isUrl(params.hd) ? params.hd : null;
    if (url === null) return null;
    // Ảnh Zalo không có tên; đuôi lấy theo đường dẫn URL (thường .jpg), không có thì jpg.
    let ext = "jpg";
    try {
      ext = extOf(/\.([^./]+)$/.exec(new URL(url).pathname)?.[1]) ?? "jpg";
    } catch { /* URL hỏng: giữ jpg, lúc tải sẽ 502 */ }
    return { kind: "image", name: `${message.msg_id}.${ext}`, size, ext, url };
  }
  if (!isUrl(href)) return null;
  const title = typeof attachment.title === "string" ? attachment.title.trim() : "";
  const ext = extOf(params.fileExt) ?? extOf(/\.([^./\\]{1,5})$/.exec(title)?.[1]);
  const name = title !== "" ? title : `${message.msg_id}${ext ? `.${ext}` : ""}`;
  return { kind: "file", name, size, ext, url: href };
}

/** Gắn trường `file` vào một tin trả ra ngoài (danh sách tin, tìm kiếm, webhook). */
export function withFile<Row extends MessageRow>(row: Row): Row & { file: MessageFile | null } {
  const resolved = resolveFile(row);
  return { ...row, file: resolved ? { kind: resolved.kind, name: resolved.name, size: resolved.size, ext: resolved.ext } : null };
}

export type DownloadResult =
  | Readonly<{ ok: true; bytes: Buffer; contentType: string | null }>
  | Readonly<{ ok: false; reason: "host" | "redirect" | "http" | "too_large" | "timeout" | "network" }>;

const isAbort = (error: unknown): boolean => error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");

/**
 * Tải cả file vào bộ nhớ (≤ maxBytes). Tự theo chuyển hướng (redirect: manual), kiểm host trước MỖI lần gọi.
 * Chỉ nhận HTTP 200. Đọc theo luồng, quá cỡ thì huỷ ngay. Không ném lỗi, không thử lại.
 */
export async function downloadFile(url: string, options: Readonly<{ fetch: FetchFn; maxBytes?: number; timeoutMs?: number }>): Promise<DownloadResult> {
  const maxBytes = options.maxBytes ?? MAX_DOWNLOAD_BYTES;
  const signal = AbortSignal.timeout(options.timeoutMs ?? DOWNLOAD_TIMEOUT_MS);
  let current = url;
  let response: Response;
  for (let hop = 0; ; hop += 1) {
    if (!fetchable(current)) return { ok: false, reason: hop === 0 ? "host" : "redirect" };
    try {
      response = await options.fetch(current, { method: "GET", redirect: "manual", signal });
    } catch (error) {
      return { ok: false, reason: isAbort(error) || signal.aborted ? "timeout" : "network" };
    }
    if (response.status < 300 || response.status >= 400) break;
    const location = response.headers.get("location");
    await response.body?.cancel().catch(() => undefined);
    if (!location || hop >= MAX_REDIRECTS) return { ok: false, reason: "redirect" };
    try {
      current = new URL(location, current).toString();
    } catch {
      return { ok: false, reason: "redirect" };
    }
  }
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => undefined);
    return { ok: false, reason: "http" };
  }
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    return { ok: false, reason: "too_large" };
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = response.body?.getReader();
  if (reader) {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          return { ok: false, reason: "too_large" };
        }
        chunks.push(value);
      }
    } catch (error) {
      return { ok: false, reason: isAbort(error) || signal.aborted ? "timeout" : "network" };
    }
  }
  return { ok: true, bytes: Buffer.concat(chunks), contentType: response.headers.get("content-type") };
}

/** Content-type CDN hay trả cho file: khi đó mới nhận diện bằng byte đầu. */
const GENERIC_TYPES = new Set(["", "application/octet-stream", "binary/octet-stream", "application/download", "application/force-download"]);
const TOKEN = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/;

/** Content-Type trả cho app: của CDN nếu cụ thể và đúng dạng; chung chung thì đoán theo byte đầu; không được thì octet-stream. */
export function responseType(contentType: string | null, bytes: Buffer): string {
  const declared = (contentType ?? "").split(";")[0]!.trim().toLowerCase();
  if (!GENERIC_TYPES.has(declared) && TOKEN.test(declared)) return declared;
  return sniffMediaType(bytes) ?? "application/octet-stream";
}

/**
 * `attachment; filename="…"; filename*=UTF-8''…` (RFC 6266/8187). Ký tự điều khiển, ký tự đổi chiều chữ, `/`, `\` thay bằng `_`.
 * `filename` là bản chỉ chữ ASCII (bỏ dấu tiếng Việt) cho công cụ không đọc `filename*`, như `curl -J`.
 */
export function contentDisposition(name: string): string {
  // eslint-disable-next-line no-control-regex
  const safe = name.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069/\\]/g, "_").slice(0, 255) || "file";
  const encoded = encodeURIComponent(safe).replace(/['()*!]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  const ascii = safe.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/đ/g, "d").replace(/Đ/g, "D")
    .replace(/[^A-Za-z0-9 ._()-]/g, "_") || "file";
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

const STATUS: Record<Exclude<DownloadResult, { ok: true }>["reason"], [number, string, string]> = {
  host: [502, "file_unavailable", "The file link is not on a Zalo server"],
  redirect: [502, "file_unavailable", "The file server redirected somewhere not allowed"],
  http: [502, "file_unavailable", "The file server did not return the file"],
  network: [502, "file_unavailable", "Could not reach the file server"],
  too_large: [413, "file_too_large", `The file is larger than ${MAX_DOWNLOAD_BYTES / 1024 / 1024} MB`],
  timeout: [504, "file_timeout", `The file server did not answer within ${DOWNLOAD_TIMEOUT_MS / 1000} seconds`],
};

const MSG_ID = /^[^\0]{1,200}$/;

export function registerMessageFileRoute(v1: FastifyInstance, pool: Pool, keyOf: (request: FastifyRequest) => ApiKey, fetchFn: FetchFn): void {
  v1.get<{ Params: { msg_id: string } }>(
    "/messages/:msg_id/file",
    { schema: { querystring: { type: "object", additionalProperties: false, properties: {}, required: [] } } },
    async (request, reply) => {
      const { msg_id: msgId } = request.params;
      if (!MSG_ID.test(msgId)) throw notFound();
      const params: unknown[] = [msgId];
      const found = await pool.query<MessageRow>(
        `SELECT m.msg_id, m.msg_type AS type, m.attachment, m.recalled_at FROM messages m WHERE m.msg_id = $1 AND ${inScope(keyOf(request).scope, "m.thread_id", params)}`,
        params,
      );
      const message = found.rows[0];
      if (!message) throw notFound();
      const file = resolveFile(message);
      if (!file) throw new ApiError(404, "no_file", "This message has no downloadable file");

      const result = await downloadFile(file.url, { fetch: fetchFn });
      if (!result.ok) {
        logger.info("message file", { msg_id: msgId, result: result.reason });
        const [status, code, text] = STATUS[result.reason];
        throw new ApiError(status, code, text);
      }
      const type = responseType(result.contentType, result.bytes);
      const sniffed = sniffMediaType(result.bytes);
      // Ảnh không có tên: đổi đuôi theo loại thật (vd CDN trả png).
      const name = file.kind === "image" && sniffed?.startsWith("image/") ? `${msgId}.${extensionFor(sniffed)}` : file.name;
      logger.info("message file", { msg_id: msgId, result: "ok", size: result.bytes.length });
      request.rowsReturned = 1;
      return reply
        .header("content-type", type)
        .header("content-disposition", contentDisposition(name))
        .header("cache-control", "no-store")
        .header("x-content-type-options", "nosniff")
        .send(result.bytes);
    },
  );
}
