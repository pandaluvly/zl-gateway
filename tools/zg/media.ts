// `zg xem`: tải ảnh, file, video, tin thoại của một tin từ máy chủ Zalo về thư mục tạm trên Mac, đổi sang dạng Claude đọc được, rồi `zg don` xoá.
// Không lưu gì lâu dài. Spec: docs/specs/2026-12-16-lenh-zg-hoi-zalo-tu-moi-repo.md §6.
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Message } from "../../client/src/index.js";

export const ALLOWED_HOST_SUFFIXES = ["zdn.vn", "zadn.vn", "dlfl.vn", "flchat.vn", "dlmd.me", "mdchat.me"] as const; // dlmd.me chuyển hướng video sang mdchat.me (như gateway)
export const MAX_BYTES = 50 * 1024 * 1024;
export const DOWNLOAD_TIMEOUT_MS = 60_000;
/** Video nặng hơn ảnh, file nên trần riêng. Cả file nằm trong RAM lúc tải. */
export const VIDEO_MAX_BYTES = 200 * 1024 * 1024;
export const VIDEO_DOWNLOAD_TIMEOUT_MS = 300_000;
export const MAX_REDIRECTS = 5;
export const TEMP_MAX_AGE_MS = 60 * 60_000;
const IMAGE_MAX_BYTES = 1.5 * 1024 * 1024;
const READABLE_IMAGE_EXTS = new Set(["jpg", "jpeg", "png", "gif", "webp"]);
const IMAGE_EXTS = new Set([...READABLE_IMAGE_EXTS, "heic", "heif", "tif", "tiff", "bmp"]);
const TEXTUTIL_EXTS = new Set(["docx", "doc", "rtf", "odt"]);
const SHEET_EXTS = new Set(["xlsx", "xls", "ods", "csv"]);

export type MediaKind = "photo" | "file" | "gif" | "video" | "voice" | "sticker";

const KINDS: Record<string, MediaKind> = {
  "chat.photo": "photo",
  "share.file": "file",
  "chat.gif": "gif",
  "chat.video.msg": "video",
  "chat.voice": "voice",
  "chat.sticker": "sticker",
};

export const mediaKind = (type: string | null): MediaKind | null => (type ? KINDS[type] ?? null : null);

/** Loại `zg xem` mở được: mọi loại trừ sticker. */
export const isViewable = (kind: MediaKind | null): kind is Exclude<MediaKind, "sticker"> => kind !== null && kind !== "sticker";

export type MediaRef = { threadId: string; msgId: string; ms?: number };

const REF_RE = /^([A-Za-z0-9_-]{1,64})\/([A-Za-z0-9_-]{1,64})(?:@(\d{10,16}))?$/;

export function parseRef(text: string): MediaRef | null {
  const m = REF_RE.exec(text.trim());
  if (!m) return null;
  return { threadId: m[1]!, msgId: m[2]!, ...(m[3] ? { ms: Number(m[3]) } : {}) };
}

export const refOf = (message: Message): string => `${message.thread_id}/${message.msg_id}@${new Date(message.ts).getTime()}`;

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};

/** `params` của Zalo là chuỗi JSON; hỏng thì coi như rỗng. */
export function attachmentParams(attachment: Record<string, unknown> | null): Record<string, unknown> {
  const raw = attachment?.params;
  if (typeof raw === "string") {
    try {
      return asRecord(JSON.parse(raw));
    } catch {
      return {};
    }
  }
  return asRecord(raw);
}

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
  if (/^[\d.]+$/.test(host) || host.includes(":")) return false; // IP trần (v4, v6)
  return ALLOWED_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
}

export const safeExt = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const ext = value.trim().toLowerCase().replace(/^\./, "");
  return /^[a-z0-9]{1,5}$/.test(ext) ? ext : undefined;
};

const extFromName = (name: unknown): string | undefined =>
  typeof name === "string" ? safeExt(/\.([^./\\]{1,5})$/.exec(name.trim())?.[1]) : undefined;

const EXT_BY_TYPE: Record<string, string> = {
  "image/jpeg": "jpg", "image/jpg": "jpg", "image/png": "png", "image/gif": "gif", "image/webp": "webp",
  "image/heic": "heic", "image/tiff": "tiff", "application/pdf": "pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/msword": "doc",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.ms-excel": "xls",
  "text/csv": "csv", "text/plain": "txt", "video/mp4": "mp4", "video/quicktime": "mov",
};

export const extFromContentType = (contentType: string | null): string | undefined =>
  contentType ? EXT_BY_TYPE[contentType.split(";")[0]!.trim().toLowerCase()] : undefined;

export type Source =
  | { ok: true; kind: MediaKind; url: string; ext?: string; name?: string; declaredBytes?: number; seconds?: number }
  | { ok: false; kind: MediaKind | null; reason: string };

/** Độ dài video, tin thoại do Zalo khai (mili giây trong `params.duration`), đổi ra giây. */
export function secondsOf(message: Message): number | undefined {
  const kind = mediaKind(message.type);
  if (kind !== "video" && kind !== "voice") return undefined;
  const ms = Number(attachmentParams(message.attachment).duration);
  return Number.isFinite(ms) && ms > 0 ? ms / 1000 : undefined;
}

/** Chọn link tải cho một tin. Ảnh ưu tiên bản `hd`. */
export function pickSource(message: Message): Source {
  const kind = mediaKind(message.type);
  if (message.recalled_at) return { ok: false, kind, reason: "tin đã thu hồi" };
  if (!isViewable(kind)) {
    return { ok: false, kind, reason: kind ? "Claude chưa xem được sticker" : "tin không có ảnh hay file" };
  }
  const attachment = message.attachment;
  const params = attachmentParams(attachment);
  const candidates = kind === "photo" ? [params.hd, attachment?.href] : kind === "voice" ? [params.m4a, attachment?.href] : [attachment?.href];
  const url = candidates.find((c): c is string => typeof c === "string" && isAllowedUrl(c));
  if (!url) return { ok: false, kind, reason: "không có link hợp lệ tới máy chủ Zalo" };
  const name = typeof attachment?.title === "string" && kind === "file" ? attachment.title : undefined;
  const ext = kind === "file" ? safeExt(params.fileExt) ?? extFromName(name) : kind === "voice" ? (url === params.m4a ? "m4a" : "aac") : kind === "video" ? "mp4" : undefined;
  const seconds = secondsOf(message);
  const size = Number(params.fileSize);
  return {
    ok: true, kind, url,
    ...(ext ? { ext } : {}),
    ...(name ? { name } : {}),
    ...(Number.isFinite(size) && size > 0 ? { declaredBytes: size } : {}),
    ...(seconds !== undefined ? { seconds } : {}),
  };
}

export class DownloadError extends Error {
  /** Lỗi mạng tạm thời: thử lại được. */
  constructor(message: string, readonly retryable = false) {
    super(message);
  }
}

const causeCode = (error: unknown): string => {
  const code = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
  return typeof code === "string" && /^[A-Z_]{2,40}$/.test(code) ? ` (${code})` : "";
};

/** `download` có thử lại đúng một lần khi lỗi mạng tạm thời (không thử lại lỗi HTTP, quá cỡ, host lạ). */
export async function downloadWithRetry(
  url: string,
  fetchFn: typeof fetch,
  options: { maxBytes?: number; timeoutMs?: number; retryDelayMs?: number } = {},
): Promise<{ bytes: Buffer; contentType: string | null }> {
  try {
    return await download(url, fetchFn, options);
  } catch (error) {
    if (!(error instanceof DownloadError) || !error.retryable) throw error;
    await new Promise((resolve) => setTimeout(resolve, options.retryDelayMs ?? 1000));
    return download(url, fetchFn, options);
  }
}

/** Tải về bộ nhớ, tự theo chuyển hướng (kiểm host mỗi lần), chặn quá `maxBytes`. */
export async function download(
  url: string,
  fetchFn: typeof fetch,
  { maxBytes = MAX_BYTES, timeoutMs = DOWNLOAD_TIMEOUT_MS }: { maxBytes?: number; timeoutMs?: number } = {},
): Promise<{ bytes: Buffer; contentType: string | null }> {
  const signal = AbortSignal.timeout(timeoutMs);
  let current = url;
  for (let hop = 0; ; hop++) {
    if (!isAllowedUrl(current)) throw new DownloadError("link không thuộc máy chủ Zalo, không tải");
    let response: Response;
    try {
      response = await fetchFn(current, { redirect: "manual", signal });
    } catch (error) {
      const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
      throw new DownloadError(timedOut ? `quá ${timeoutMs / 1000} giây chưa tải xong` : `lỗi mạng khi tải${causeCode(error)}`, !timedOut);
    }
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      await response.body?.cancel();
      if (!location) throw new DownloadError(`máy chủ Zalo trả ${response.status} không kèm địa chỉ mới`);
      if (hop >= MAX_REDIRECTS) throw new DownloadError("chuyển hướng quá nhiều lần");
      current = new URL(location, current).toString();
      continue;
    }
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new DownloadError(response.status === 404 || response.status === 410
        ? `link đã hết hạn hoặc file đã bị xoá trên Zalo (HTTP ${response.status})`
        : `máy chủ Zalo trả HTTP ${response.status}`);
    }
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel();
      throw new DownloadError(`file lớn hơn ${Math.round(maxBytes / 1024 / 1024)} MB, không tải`);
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
            await reader.cancel();
            throw new DownloadError(`file lớn hơn ${Math.round(maxBytes / 1024 / 1024)} MB, không tải`);
          }
          chunks.push(value);
        }
      } catch (error) {
        if (error instanceof DownloadError) throw error;
        throw new DownloadError(signal.aborted ? `quá ${timeoutMs / 1000} giây chưa tải xong` : `lỗi mạng khi tải${causeCode(error)}`, !signal.aborted);
      }
    }
    return { bytes: Buffer.concat(chunks), contentType: response.headers.get("content-type") };
  }
}

export type Exec = (command: string, args: string[], timeoutMs: number) => Promise<boolean>;

/**
 * Lệnh đổi định dạng mở file của người lạ (xlsx có thể chứa link ngoài, WEBSERVICE…). Trên macOS chạy trong
 * `sandbox-exec` cấm mọi kết nối ra mạng (vẫn cho socket nội bộ mà LibreOffice cần). Máy khác thì chạy thẳng.
 */
export const SANDBOX_PROFILE = "(version 1)(allow default)(deny network-outbound (remote ip))";
export const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

export function sandboxed(command: string, args: string[], platform: string): [string, string[]] {
  return platform === "darwin" ? [SANDBOX_EXEC, ["-p", SANDBOX_PROFILE, command, ...args]] : [command, args];
}

export type Converted = { textPaths: string[]; imagePath?: string; note?: string };

/** Đổi file đã tải sang dạng Claude đọc được. Lỗi đổi không làm hỏng lệnh: vẫn còn file gốc. */
export async function convert(dir: string, path: string, ext: string, size: number, exec: Exec): Promise<Converted> {
  const base = path.replace(/\.[^./]+$/, "");
  if (IMAGE_EXTS.has(ext)) {
    if (READABLE_IMAGE_EXTS.has(ext) && size <= IMAGE_MAX_BYTES) return { textPaths: [], imagePath: path };
    const out = `${base}.view.jpg`;
    const ok = await exec("sips", ["-Z", "2000", "-s", "format", "jpeg", path, "--out", out], 60_000);
    return ok ? { textPaths: [], imagePath: out } : { textPaths: [], imagePath: path, note: "không thu nhỏ được ảnh, mở file gốc" };
  }
  if (ext === "pdf") {
    const out = `${base}.txt`;
    const ok = await exec("pdftotext", ["-layout", "-enc", "UTF-8", path, out], 60_000);
    return ok ? { textPaths: [out] } : { textPaths: [], note: "chưa tách được chữ, Claude đọc thẳng PDF" };
  }
  if (TEXTUTIL_EXTS.has(ext)) {
    const out = `${base}.txt`;
    const ok = await exec("textutil", ["-convert", "txt", "-encoding", "UTF-8", "-output", out, path], 60_000);
    return ok ? { textPaths: [out] } : { textPaths: [], note: "không đổi được sang chữ" };
  }
  if (SHEET_EXTS.has(ext)) {
    if (ext === "csv") return { textPaths: [path] };
    const outDir = join(dir, "csv");
    await mkdir(outDir, { mode: 0o700 });
    // 44=dấu phẩy, 34=nháy kép, 76=UTF-8, …, -1 ở cuối = xuất mọi sheet (mỗi sheet một file).
    const filter = "csv:Text - txt - csv (StarCalc):44,34,76,1,,0,false,true,false,false,false,-1";
    // Hồ sơ LibreOffice riêng trong thư mục tạm: không đụng LibreOffice người dùng đang mở, không dùng cấu hình macro của máy.
    const profile = `file://${join(dir, "lo-profile")}`;
    const ok = await exec("soffice", [`-env:UserInstallation=${profile}`, "--headless", "--norestore", "--convert-to", filter, "--outdir", outDir, path], 120_000);
    const files = ok ? (await readdir(outDir)).filter((f) => f.endsWith(".csv")).sort().map((f) => join(outDir, f)) : [];
    return files.length ? { textPaths: files } : { textPaths: [], note: "không đổi được bảng tính sang CSV (cần LibreOffice)" };
  }
  return { textPaths: [], note: `loại .${ext} không mở, không giải nén` };
}

export type CaptureResult = { status: "ok" | "missing" | "timeout" | "failed"; stdout: string };
/** Như `Exec`, thêm chữ lệnh in ra và lý do hỏng (`missing`: máy chưa cài lệnh). */
export type Capture = (command: string, args: string[], timeoutMs: number) => Promise<CaptureResult>;

/**
 * Chạy lệnh trong sandbox cấm mạng, không qua shell. Quá giờ thì giết hẳn (ffmpeg có thể lờ SIGTERM).
 * Dưới sandbox-exec, lệnh chưa cài không ra ENOENT mà ra mã 71 kèm dòng "execvp() of … failed".
 */
export const capture: Capture = (command, args, timeoutMs) =>
  new Promise((resolve) => {
    const [file, argv] = sandboxed(command, args, process.platform);
    execFile(file, argv, { timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      if (!error) return resolve({ status: "ok", stdout });
      const missing = error.code === "ENOENT" || (error.code === 71 && /execvp\(\) of .+ failed/.test(stderr));
      resolve({ status: missing ? "missing" : error.killed ? "timeout" : "failed", stdout });
    });
  });

export const MAX_FRAMES = 8;
const FFMPEG_CALL_MS = 20_000;
/** Trần thời gian tách khung của một tin, tính cả ffprobe. */
const FFMPEG_TOTAL_MS = 90_000;
/** Khung hình khai quá lớn (file cố tình) thì bộ giải mã từ chối. */
const MAX_PIXELS = "50000000";
const FRAME_SCALE = "scale=w='min(1280,iw)':h='min(1280,ih)':force_original_aspect_ratio=decrease";
export const NO_FFMPEG_NOTE = "máy này chưa có ffmpeg nên không tách được khung hình (cài: brew install ffmpeg, rồi chạy lại)";

export type Frame = { path: string; at: number };
export type Frames = { frames: Frame[]; seconds?: number; note?: string };

/** Bộ đọc của ffmpeg cho file này, null nếu không phải loại tách khung. Ép đúng loại để file giả đuôi (danh sách phát, SVG…) không được mở. */
export const frameFormat = (ext: string): "mov" | "gif" | null =>
  ext === "mp4" || ext === "mov" || ext === "m4v" ? "mov" : ext === "gif" ? "gif" : null;

/** Mốc giữa của các đoạn bằng nhau: không rơi vào khung đen đầu hay cuối video. Video ngắn thì ít khung hơn (2 khung mỗi giây). */
export function frameTimes(seconds: number): number[] {
  const count = Math.min(MAX_FRAMES, Math.max(1, Math.ceil(seconds * 2)));
  return Array.from({ length: count }, (_, i) => Math.round(((i + 0.5) * seconds / count) * 100) / 100);
}

/** Tách khung hình đều nhau ra jpg. File là của người lạ: chỉ đọc file trên máy, ép định dạng, có trần thời gian và cỡ khung. */
export async function extractFrames(path: string, format: "mov" | "gif", declaredSeconds: number | undefined, capture: Capture, clock: () => number = Date.now): Promise<Frames> {
  const deadline = clock() + FFMPEG_TOTAL_MS;
  const input = ["-v", "error", "-protocol_whitelist", "file", "-f", format];
  const probe = await capture("ffprobe", [...input, "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", path], FFMPEG_CALL_MS);
  if (probe.status === "missing") return { frames: [], note: NO_FFMPEG_NOTE };
  const broken = `không tách được khung hình (file hỏng hoặc không phải ${format === "gif" ? "gif" : "mp4, mov"})`;
  if (probe.status === "timeout") return { frames: [], note: "ffprobe chạy quá lâu, dừng" };
  if (probe.status !== "ok") return { frames: [], note: broken };
  const probed = Number.parseFloat(probe.stdout);
  const seconds = Number.isFinite(probed) && probed > 0 ? probed : declaredSeconds;
  const times = seconds === undefined ? [0] : frameTimes(seconds);
  const base = path.replace(/\.[^./]+$/, "");
  const frames: Frame[] = [];
  let stopped = "";
  for (const [index, at] of times.entries()) {
    const left = deadline - clock();
    if (left <= 0) {
      stopped = ", dừng vì quá lâu";
      break;
    }
    const out = `${base}.khung-${index + 1}.jpg`;
    const result = await capture("ffmpeg", [
      "-nostdin", ...input, "-max_pixels", MAX_PIXELS, "-ss", String(at), "-i", path,
      "-map", "0:v:0", "-frames:v", "1", "-vf", FRAME_SCALE, "-q:v", "4", "-f", "image2", "-update", "1", "-y", out,
    ], Math.min(FFMPEG_CALL_MS, left));
    if (result.status === "missing") return { frames, ...(seconds !== undefined ? { seconds } : {}), note: NO_FFMPEG_NOTE };
    // ffmpeg trả 0 cả khi mốc nằm sau khung cuối và không ghi gì.
    if (result.status === "ok" && ((await stat(out).catch(() => null))?.size ?? 0) > 0) frames.push({ path: out, at });
  }
  const note = !frames.length ? (stopped ? "tách khung hình chạy quá lâu, dừng" : broken)
    : frames.length < times.length ? `chỉ tách được ${frames.length}/${times.length} khung${stopped}` : undefined;
  return { frames, ...(seconds !== undefined ? { seconds } : {}), ...(note ? { note } : {}) };
}

/** Xoá thư mục tạm cũ hơn `maxAgeMs`. Trả số thư mục đã xoá. */
export async function purgeOld(root: string, now: Date, maxAgeMs = TEMP_MAX_AGE_MS): Promise<number> {
  let entries: string[];
  try {
    entries = await readdir(root);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const entry of entries) {
    const path = join(root, entry);
    const info = await stat(path).catch(() => null);
    if (info && now.getTime() - info.mtimeMs > maxAgeMs) {
      await rm(path, { recursive: true, force: true });
      removed++;
    }
  }
  return removed;
}

export async function cleanAll(root: string): Promise<void> {
  await rm(root, { recursive: true, force: true });
}

export async function newWorkDir(root: string): Promise<string> {
  await mkdir(root, { recursive: true, mode: 0o700 });
  return mkdtemp(join(root, "x-"));
}

export async function saveFile(dir: string, msgId: string, ext: string, bytes: Buffer): Promise<string> {
  const path = join(dir, `${msgId}.${ext}`);
  await writeFile(path, bytes, { mode: 0o600, flag: "wx" });
  return path;
}

/** `3.5` ⇒ `3,5 giây`. */
export const formatSeconds = (seconds: number): string => `${(Math.round(seconds * 10) / 10).toString().replace(".", ",")} giây`;

export const formatBytes = (n: number): string =>
  n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1).replace(".", ",")} MB` : `${Math.max(1, Math.round(n / 1024))} KB`;
