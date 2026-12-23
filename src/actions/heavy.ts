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
  return confirmText({ id: item.id, lines: describe(item.params), irreversible, thread: item.thread_id === null ? null : { id: item.thread_id, name: item.thread_name, type: item.thread_type }, keyName, minutes });
}

const MAX_DESCRIPTION = 3000;

/** Mỗi dòng mô tả đều được làm sạch ở đây. Mô tả dài thì chỉ cắt mô tả: nơi, app xin và "không hoàn tác được" luôn còn. */
export function confirmText(input: Readonly<{ id: string; lines: readonly string[]; irreversible: boolean; thread: Readonly<{ id: string; name: string | null; type: string | null }> | null; keyName: string; minutes: number }>): string {
  const lines: string[] = [];
  let used = 0;
  let cut = false;
  for (const line of input.lines.map((item) => oneLine(item, MAX_DESCRIPTION))) {
    if (used + line.length > MAX_DESCRIPTION) { cut = true; break; }
    lines.push(line);
    used += line.length + 1;
  }
  const { thread } = input;
  // Hai nhóm có thể trùng tên: kèm đuôi mã để phân biệt.
  const place = thread === null ? "cả tài khoản" : `${thread.type === "group" ? "nhóm" : "chat với"} “${oneLine(thread.name ?? "không tên")}” (mã …${oneLine(thread.id).slice(-6)})`;
  return [
    `Cần xác nhận việc số ${input.id}`,
    ...lines,
    ...(cut ? ["(Nội dung dài, phần còn lại không hiện ở đây.)"] : []),
    `Nơi: ${place}`,
    `App xin: ${oneLine(input.keyName)}`,
    ...(input.irreversible ? ["Không hoàn tác được."] : []),
    `Hết hạn sau ${input.minutes} phút.`,
  ].join("\n");
}
