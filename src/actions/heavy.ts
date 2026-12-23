// Việc nặng: chỉ chạy sau khi chủ tài khoản đồng ý ở kênh riêng (spec 2026-12-23 xác nhận việc nặng).
// Thêm loại nặng là thêm một dòng ở đây; thiếu câu mô tả thì không biên dịch được.
import type { ActionName } from "./catalog.js";

export type HeavyActionName = Extract<ActionName, "confirm.test">;
type Heavy = Readonly<{
  /** Việc sắp làm và ai bị ảnh hưởng, mỗi ý một dòng. */
  describe: (params: Record<string, unknown>) => string[];
  irreversible: boolean;
}>;

const HEAVY: Readonly<Record<HeavyActionName, Heavy>> = {
  "confirm.test": { describe: () => ["Thử nút xác nhận. Không đổi gì trên Zalo."], irreversible: false },
};

export const isHeavy = (action: ActionName): action is HeavyActionName => Object.hasOwn(HEAVY, action);

/** Tên nhóm, tên key do người khác đặt: bỏ xuống dòng và ký tự điều khiển để không giả được một dòng của tin xác nhận. */
export const oneLine = (value: string, max = 100): string => {
  const clean = value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, " ").trim();
  return [...clean].length > max ? `${[...clean].slice(0, max - 1).join("")}…` : clean;
};

export function summarize(item: { id: string; action: HeavyActionName; params: Record<string, unknown>; thread_id: string | null; thread_name: string | null; thread_type: string | null }, keyName: string, minutes: number): string {
  const { describe, irreversible } = HEAVY[item.action];
  const place = item.thread_id === null ? "cả tài khoản" : `${item.thread_type === "group" ? "nhóm" : "chat với"} “${oneLine(item.thread_name ?? item.thread_id)}”`;
  return [
    `Cần xác nhận việc số ${item.id}`,
    ...describe(item.params),
    `Nơi: ${place}`,
    `App xin: ${oneLine(keyName)}`,
    ...(irreversible ? ["Không hoàn tác được."] : []),
    `Hết hạn sau ${minutes} phút.`,
  ].join("\n").slice(0, 3500);
}
