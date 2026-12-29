// Link file của Zalo được phép dùng: tải file khách gửi (src/api/messageFile.ts), và link Zalo trả sau khi tải lên (tin thoại, video).

// mdchat.me: máy chủ video của Zalo, dlmd.me chuyển hướng sang đó (đo 22/12/2026). Bản của job (consumers/lib/zaloMedia.ts) chưa cần: job không tải video.
export const ALLOWED_HOST_SUFFIXES = ["zdn.vn", "zadn.vn", "dlfl.vn", "flchat.vn", "dlmd.me", "mdchat.me"] as const;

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

/** Như trên nhưng chỉ https: gateway không bao giờ gọi hay gửi link http. */
export const isHttpsZaloUrl = (raw: string): boolean => isAllowedUrl(raw) && new URL(raw).protocol === "https:";
