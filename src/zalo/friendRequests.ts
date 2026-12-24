// Lời mời kết bạn đã nhận: dùng chung cho API đọc và hàng chờ thao tác.
const record = (value: unknown): Record<string, unknown> => value !== null && typeof value === "object" ? value as Record<string, unknown> : {};

const RECEIVED = 2;
export type ReceivedRequest = { uid: string; display_name: string | null; zalo_name: string | null; message: string | null; sent_at: string | null };
/** Lời mời đang chờ chủ tài khoản. Bỏ gợi ý kết bạn, và bỏ số điện thoại, ngày sinh mà Zalo trả kèm. null: hình dạng lạ. */
export function parseReceived(value: unknown): ReceivedRequest[] | null {
  const { recommItems } = record(value);
  if (!Array.isArray(recommItems)) return null;
  const text = (item: unknown): string | null => typeof item === "string" && item !== "" ? item : null;
  const infos = recommItems.map((item) => record(record(item).dataInfo));
  // Bỏ qua mục lạ thì một lời mời có thể biến mất và bị hiểu là đã xử lý xong.
  if (infos.some((info) => typeof info.recommType !== "number" || (info.recommType === RECEIVED && !/^\d+$/.test(String(info.userId))))) return null;
  return infos.filter((info) => info.recommType === RECEIVED).map((info) => {
    const at = Number(info.recommTime);
    return { uid: String(info.userId), display_name: text(info.displayName), zalo_name: text(info.zaloName), message: text(record(info.recommInfo).message),
      sent_at: Number.isFinite(at) && at > 1e12 && at < 8.64e15 ? new Date(at).toISOString() : null };
  });
}
