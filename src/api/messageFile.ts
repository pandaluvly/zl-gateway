// Tải file, hình, video, tin thoại khách gửi (spec 2026-12-18 §2, mở rộng spec 2026-12-21 §2.1): GET /v1/messages/{msg_id}/file
// chuyển thẳng byte từ CDN của Zalo tới app (stream), không đệm cả file trong RAM, không ghi đĩa.
// Luật host chép từ consumers/lib/zaloMedia.ts (isAllowedUrl) và cách chọn URL chép từ consumers/lib/mediaAttach.ts:
// gateway không import consumers/. Khác bản của job: chỉ nhận https, không thử lại, trần mặc định 2 GB (biến MAX_DOWNLOAD_BYTES),
// không có byte trong 30 giây thì cắt. Không log URL (có chữ ký, coi như bí mật), tên file hay nội dung: chỉ msg_id, kết quả, cỡ.
import { Readable } from "node:stream";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { logger } from "../logger.js";
import { ApiError, notFound } from "./errors.js";
import { extensionFor, sniffMediaType } from "./fileTypes.js";
import type { ApiKey } from "./keys.js";
import { inScope } from "./scope.js";

// mdchat.me: máy chủ video của Zalo, dlmd.me chuyển hướng sang đó (đo 22/12/2026). Bản của job (consumers/lib/zaloMedia.ts) chưa cần: job không tải video.
export const ALLOWED_HOST_SUFFIXES = ["zdn.vn", "zadn.vn", "dlfl.vn", "flchat.vn", "dlmd.me", "mdchat.me"] as const;
/** Trần mặc định: 2 GB, cỡ file lớn nhất Zalo cho gửi (Panda nêu 22/12/2026; gateway ghi trần thật của Zalo vào log lúc đăng nhập). */
export const MAX_DOWNLOAD_BYTES = 2 * 1024 * 1024 * 1024;
/** Không có byte nào trong chừng này thì cắt (lúc chờ header và lúc đang chảy). */
export const DOWNLOAD_IDLE_MS = 30_000;
export const MAX_REDIRECTS = 5;
/** Ảnh `hd` chỉ dùng khi biết cỡ và cỡ không quá chừng này; không thì dùng `href` (bản thường). */
const MAX_HD_PHOTO_BYTES = 25 * 1024 * 1024;
/** Loại tin có file tải được. */
const FILE_MESSAGE_TYPES = ["chat.photo", "share.file", "chat.video.msg", "chat.voice", "chat.gif"] as const;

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

/**
 * Trường `file` của một tin trong danh sách: app biết tin có file tải được mà không đọc `attachment` thô.
 * `duration`: số giây của video và tin thoại khi Zalo cho biết; loại khác null.
 */
export type MessageFileKind = "image" | "file" | "video" | "voice" | "gif";
export type MessageFile = Readonly<{ kind: MessageFileKind; name: string; size: number | null; ext: string | null; duration: number | null }>;
type Resolved = MessageFile & Readonly<{ url: string }>;

type MessageRow = Readonly<{ msg_id: string; type: string | null; attachment: unknown; recalled_at: unknown }>;

/** Đuôi theo đường dẫn URL, null khi không có hay URL hỏng. */
const urlExt = (url: string): string | null => {
  try {
    return extOf(/\.([^./]+)$/.exec(new URL(url).pathname)?.[1]);
  } catch {
    return null;
  }
};

/** Zalo ghi `duration` theo mili giây. */
const durationSeconds = (params: Record<string, unknown>): number | null => {
  const ms = Number(params.duration);
  return Number.isFinite(ms) && ms > 0 ? Math.round(ms / 1000) : null;
};

/**
 * File của một tin chưa thu hồi, có URL; null với loại tin khác.
 * - Ảnh (`chat.photo`): bản `hd` khi biết cỡ và cỡ ≤ 25 MB; không thì `href`.
 * - File (`share.file`): `href`, tên theo `title`.
 * - Video (`chat.video.msg`): `href` (mp4).
 * - Tin thoại (`chat.voice`): `params.m4a` nếu có, không thì `href` (aac).
 * - Gif (`chat.gif`): `params.hd` nếu có, không thì `href`.
 * URL chỉ chọn ở đây; host được kiểm lúc tải (URL lạ ⇒ 502), để app vẫn thấy tin có file.
 */
export function resolveFile(message: MessageRow): Resolved | null {
  if (message.recalled_at || !(FILE_MESSAGE_TYPES as readonly string[]).includes(message.type ?? "")) return null;
  const attachment = asRecord(message.attachment);
  const params = attachmentParams(attachment);
  const size = declaredSize(params);
  const href = attachment.href;
  const id = message.msg_id;
  switch (message.type) {
    case "chat.photo": {
      const url = isUrl(params.hd) && size !== null && size <= MAX_HD_PHOTO_BYTES ? params.hd : isUrl(href) ? href : isUrl(params.hd) ? params.hd : null;
      if (url === null) return null;
      // Ảnh Zalo không có tên; đuôi lấy theo đường dẫn URL (thường .jpg), không có thì jpg.
      const ext = urlExt(url) ?? "jpg";
      return { kind: "image", name: `${id}.${ext}`, size, ext, duration: null, url };
    }
    case "chat.video.msg": {
      if (!isUrl(href)) return null;
      return { kind: "video", name: `${id}.mp4`, size, ext: "mp4", duration: durationSeconds(params), url: href };
    }
    case "chat.voice": {
      const url = isUrl(params.m4a) ? params.m4a : isUrl(href) ? href : null;
      if (url === null) return null;
      const ext = urlExt(url) ?? (url === params.m4a ? "m4a" : "aac");
      return { kind: "voice", name: `${id}.${ext}`, size, ext, duration: durationSeconds(params), url };
    }
    case "chat.gif": {
      const url = isUrl(params.hd) ? params.hd : isUrl(href) ? href : null;
      if (url === null) return null;
      return { kind: "gif", name: `${id}.gif`, size, ext: "gif", duration: null, url };
    }
    default: {
      if (!isUrl(href)) return null;
      const title = typeof attachment.title === "string" ? attachment.title.trim() : "";
      const ext = extOf(params.fileExt) ?? extOf(/\.([^./\\]{1,5})$/.exec(title)?.[1]);
      const name = title !== "" ? title : `${id}${ext ? `.${ext}` : ""}`;
      return { kind: "file", name, size, ext, duration: null, url: href };
    }
  }
}

export type MessageLocation = Readonly<{ latitude: number; longitude: number; title: string | null }>;
export type MessagePoll = Readonly<{ poll_id: string; action: string | null; question: string | null }>;

const finiteNumber = (value: unknown): number | null => {
  const number = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
  return Number.isFinite(number) ? number : null;
};

/** Toạ độ của tin vị trí (`chat.location.new`); null với loại khác hay toạ độ hỏng. */
export function resolveLocation(message: MessageRow): MessageLocation | null {
  if (message.type !== "chat.location.new" || message.recalled_at) return null;
  const attachment = asRecord(message.attachment);
  const params = attachmentParams(attachment);
  const latitude = finiteNumber(params.latitude), longitude = finiteNumber(params.longitude);
  if (latitude === null || longitude === null || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return null;
  const title = typeof attachment.title === "string" && attachment.title.trim() !== "" ? attachment.title.trim() : null;
  return { latitude, longitude, title };
}

/** Bình chọn của tin `group.poll` (tạo, bỏ phiếu, đóng…): mã poll để xem chi tiết qua `GET /v1/messages/{id}/poll`. */
export function resolvePoll(message: MessageRow): MessagePoll | null {
  if (message.type !== "group.poll") return null;
  const attachment = asRecord(message.attachment);
  const params = attachmentParams(attachment);
  const pollId = params.pollId;
  if ((typeof pollId !== "number" && typeof pollId !== "string") || !/^\d{1,15}$/.test(String(pollId))) return null;
  const action = typeof attachment.action === "string" && attachment.action !== "" ? attachment.action : null;
  const question = typeof params.question === "string" && params.question !== "" ? params.question : null;
  return { poll_id: String(pollId), action, question };
}

/** Gắn `file`, `location`, `poll` vào một tin trả ra ngoài (danh sách tin, tìm kiếm, webhook). */
export function withMessageExtras<Row extends MessageRow>(row: Row): Row & { file: MessageFile | null; location: MessageLocation | null; poll: MessagePoll | null } {
  return { ...withFile(row), location: resolveLocation(row), poll: resolvePoll(row) };
}

/** Gắn trường `file` vào một tin trả ra ngoài (danh sách tin, tìm kiếm, webhook). */
export function withFile<Row extends MessageRow>(row: Row): Row & { file: MessageFile | null } {
  const resolved = resolveFile(row);
  return { ...row, file: resolved ? { kind: resolved.kind, name: resolved.name, size: resolved.size, ext: resolved.ext, duration: resolved.duration } : null };
}

export type DownloadFailure = Readonly<{ ok: false; reason: "host" | "redirect" | "http" | "too_large" | "timeout" | "network" }>;
/**
 * Tải được: `head` là mấy byte đầu (để nhận diện loại), `body` là TOÀN BỘ file (gồm cả `head`) chảy dần, không đệm cả file.
 * `body` tự ngắt (lỗi `too_large` / `timeout` / `network`) khi vượt trần, đứng yên quá lâu, hay mạng hỏng giữa chừng.
 */
export type DownloadStream = Readonly<{ ok: true; head: Buffer; body: Readable; contentType: string | null; contentLength: number | null }>;
export type DownloadResult = DownloadStream | DownloadFailure;

/** Lỗi khi đang chảy (sau khi đã trả 200): Fastify cắt kết nối, app thấy file tải dở. */
export class DownloadAbortedError extends Error {
  override readonly name = "DownloadAbortedError";
  constructor(readonly reason: "too_large" | "timeout" | "network") { super(`download aborted: ${reason}`); }
}

const isAbort = (error: unknown): boolean => error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
/** Byte đầu đủ để nhận diện loại (sniffMediaType cần tối đa 12). */
const HEAD_BYTES = 64;

/**
 * Mở luồng tải (≤ maxBytes). Tự theo chuyển hướng (redirect: manual), kiểm host trước MỖI lần gọi. Chỉ nhận HTTP 200.
 * Timeout theo tốc độ: không có byte nào trong `idleMs` thì cắt (lúc chờ header cũng tính). Không ném lỗi trước khi
 * trả kết quả, không thử lại. Người gọi phải đọc hết hoặc huỷ `body`.
 */
export async function openDownload(url: string, options: Readonly<{ fetch: FetchFn; maxBytes?: number; idleMs?: number }>): Promise<DownloadResult> {
  const maxBytes = options.maxBytes ?? MAX_DOWNLOAD_BYTES;
  const idleMs = options.idleMs ?? DOWNLOAD_IDLE_MS;
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const touch = (): void => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(new DOMException("idle", "TimeoutError")), idleMs);
    timer.unref?.();
  };
  const stop = (): void => clearTimeout(timer);
  const failed = (reason: DownloadFailure["reason"]): DownloadFailure => { stop(); return { ok: false, reason }; };
  const errorReason = (error: unknown): "timeout" | "network" => isAbort(error) || controller.signal.aborted ? "timeout" : "network";

  touch();
  let current = url;
  let response: Response;
  for (let hop = 0; ; hop += 1) {
    if (!fetchable(current)) return failed(hop === 0 ? "host" : "redirect");
    try {
      response = await options.fetch(current, { method: "GET", redirect: "manual", signal: controller.signal });
    } catch (error) {
      return failed(errorReason(error));
    }
    if (response.status < 300 || response.status >= 400) break;
    const location = response.headers.get("location");
    await response.body?.cancel().catch(() => undefined);
    if (!location || hop >= MAX_REDIRECTS) return failed("redirect");
    try {
      current = new URL(location, current).toString();
    } catch {
      return failed("redirect");
    }
  }
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => undefined);
    return failed("http");
  }
  const declaredRaw = response.headers.get("content-length");
  const declared = declaredRaw !== null && /^\d+$/.test(declaredRaw.trim()) ? Number(declaredRaw) : null;
  // fetch tự giải nén gzip/br: khi có content-encoding, content-length là cỡ bản nén, không dùng để trả cho app.
  const encoded = (response.headers.get("content-encoding") ?? "identity").trim().toLowerCase() !== "identity";
  if (declared !== null && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    return failed("too_large");
  }

  const reader = response.body?.getReader();
  /**
   * Một lần đọc upstream, có hẹn giờ idle chỉ trong lúc chờ (không tính lúc app đọc chậm). fetch thật huỷ body khi signal bị huỷ,
   * nhưng không phải luồng nào cũng vậy: mỗi lần đọc tự nghe signal và gỡ ngay khi xong, không giữ chunk nào lại.
   */
  const read = (): Promise<ReadableStreamReadResult<Uint8Array>> => new Promise((resolve, reject) => {
    touch();
    const onAbort = (): void => reject(controller.signal.reason ?? new DOMException("idle", "TimeoutError"));
    if (controller.signal.aborted) { onAbort(); return; }
    controller.signal.addEventListener("abort", onAbort, { once: true });
    reader!.read().then(
      (result) => { controller.signal.removeEventListener("abort", onAbort); stop(); resolve(result); },
      (error: unknown) => { controller.signal.removeEventListener("abort", onAbort); stop(); reject(error); },
    );
  });
  const headChunks: Uint8Array[] = [];
  let total = 0;
  let finished = reader === undefined;
  try {
    while (!finished && total < HEAD_BYTES) {
      const { done, value } = await read();
      if (done) { finished = true; break; }
      total += value.byteLength;
      if (total > maxBytes) {
        await reader!.cancel().catch(() => undefined);
        return failed("too_large");
      }
      headChunks.push(value);
    }
  } catch (error) {
    await reader?.cancel().catch(() => undefined);
    return failed(errorReason(error));
  }
  if (finished) stop();
  const head = Buffer.concat(headChunks);

  async function* chunks(): AsyncGenerator<Buffer> {
    try {
      if (head.length > 0) yield head;
      if (finished) return;
      for (;;) {
        let next: ReadableStreamReadResult<Uint8Array>;
        try {
          next = await read();
        } catch (error) {
          throw new DownloadAbortedError(errorReason(error));
        }
        if (next.done) { finished = true; return; }
        total += next.value.byteLength;
        if (total > maxBytes) throw new DownloadAbortedError("too_large");
        yield Buffer.from(next.value.buffer, next.value.byteOffset, next.value.byteLength);
      }
    } finally {
      stop();
      if (!finished) await reader?.cancel().catch(() => undefined);
    }
  }
  return { ok: true, head, body: Readable.from(chunks(), { objectMode: false }), contentType: response.headers.get("content-type"), contentLength: encoded ? null : declared };
}

/** Đọc hết vào bộ nhớ: chỉ cho test và file nhỏ. */
export async function readAll(result: DownloadStream): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const chunk of result.body) parts.push(chunk as Buffer);
  return Buffer.concat(parts);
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
  // Surrogate lẻ (tên do người gửi đặt) làm encodeURIComponent ném lỗi. Cắt theo code point, không cắt đôi emoji.
  // eslint-disable-next-line no-control-regex
  const cleaned = name.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD").replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069/\\]/g, "_");
  const safe = [...cleaned].slice(0, 255).join("") || "file";
  const encoded = encodeURIComponent(safe).replace(/['()*!]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  const ascii = safe.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/đ/g, "d").replace(/Đ/g, "D")
    .replace(/[^A-Za-z0-9 ._()-]/g, "_") || "file";
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

const mb = (bytes: number): string => `${Math.round(bytes / 1024 / 1024)} MB`;

const failure = (reason: DownloadFailure["reason"], maxBytes: number): ApiError => {
  const table: Record<DownloadFailure["reason"], [number, string, string]> = {
    host: [502, "file_unavailable", "The file link is not on a Zalo server"],
    redirect: [502, "file_unavailable", "The file server redirected somewhere not allowed"],
    http: [502, "file_unavailable", "The file server did not return the file"],
    network: [502, "file_unavailable", "Could not reach the file server"],
    too_large: [413, "file_too_large", `The file is larger than ${mb(maxBytes)}`],
    timeout: [504, "file_timeout", `The file server sent nothing for ${DOWNLOAD_IDLE_MS / 1000} seconds`],
  };
  const [status, code, text] = table[reason];
  return new ApiError(status, code, text);
};

const MSG_ID = /^[^\0]{1,200}$/;

export type MessageFileOptions = Readonly<{ maxBytes?: number; idleMs?: number }>;

export function registerMessageFileRoute(
  v1: FastifyInstance, pool: Pool, keyOf: (request: FastifyRequest) => ApiKey, fetchFn: FetchFn, options: MessageFileOptions = {},
): void {
  const maxBytes = options.maxBytes ?? MAX_DOWNLOAD_BYTES;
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
      // Zalo đã ghi cỡ và cỡ vượt trần: báo ngay, không gọi CDN.
      if (file.size !== null && file.size > maxBytes) {
        logger.info("message file", { msg_id: msgId, result: "too_large", size: file.size });
        throw new ApiError(413, "file_too_large", `The file is ${mb(file.size)}, larger than the ${mb(maxBytes)} limit`);
      }

      // Tính header từ tên trước khi mở luồng: lỗi ở đây không để luồng upstream treo.
      const disposition = contentDisposition(file.name);
      const result = await openDownload(file.url, { fetch: fetchFn, maxBytes, ...(options.idleMs !== undefined ? { idleMs: options.idleMs } : {}) });
      if (!result.ok) {
        logger.info("message file", { msg_id: msgId, result: result.reason });
        throw failure(result.reason, maxBytes);
      }
      const type = responseType(result.contentType, result.head);
      const sniffed = sniffMediaType(result.head);
      // Ảnh không có tên: đổi đuôi theo loại thật (vd CDN trả png).
      const name = file.kind === "image" && sniffed?.startsWith("image/") ? `${msgId}.${extensionFor(sniffed)}` : null;
      const started = Date.now();
      let sent = 0;
      result.body.on("data", (chunk: Buffer) => { sent += chunk.length; });
      result.body.on("end", () => logger.info("message file", { msg_id: msgId, result: "ok", size: sent, ms: Date.now() - started }));
      result.body.on("error", (error) => {
        logger.warn("message file", { msg_id: msgId, result: error instanceof DownloadAbortedError ? error.reason : "network", size: sent });
      });
      request.rowsReturned = 1;
      reply
        .header("content-type", type)
        .header("content-disposition", name === null ? disposition : contentDisposition(name))
        .header("cache-control", "no-store")
        .header("x-content-type-options", "nosniff")
        // Loại do CDN (người gửi) quyết, có thể là text/html hay svg: trình duyệt có mở nhầm cũng không chạy được gì.
        .header("content-security-policy", "sandbox; default-src 'none'");
      if (result.contentLength !== null) reply.header("content-length", result.contentLength);
      return reply.send(result.body);
    },
  );
}
