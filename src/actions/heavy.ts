// Việc nặng: chỉ chạy sau khi chủ tài khoản đồng ý ở kênh riêng (spec 2026-12-23 xác nhận việc nặng).
// Thêm loại nặng là thêm một dòng ở đây; thiếu câu mô tả thì không biên dịch được.
import { describeAutoReply, type AutoReplyTarget } from "./autoReplies.js";
import type { ActionName } from "./catalog.js";

export type HeavyActionName = Extract<ActionName, "confirm.test" | "auto_reply.create" | "auto_reply.update">;
type Heavy = Readonly<{
  /** Việc sắp làm và ai bị ảnh hưởng, mỗi ý một dòng. */
  describe: (params: Record<string, unknown>, target: unknown) => string[];
  irreversible: boolean;
}>;

const autoReply: Heavy = { describe: (_params, target) => describeAutoReply(target as AutoReplyTarget), irreversible: false };

const HEAVY: Readonly<Record<HeavyActionName, Heavy>> = {
  "confirm.test": { describe: () => ["Thử nút xác nhận. Không đổi gì trên Zalo."], irreversible: false },
  "auto_reply.create": autoReply,
  "auto_reply.update": autoReply,
};

export const isHeavy = (action: ActionName): action is HeavyActionName => Object.hasOwn(HEAVY, action);

/** Tên nhóm, tên key do người khác đặt: bỏ xuống dòng và ký tự điều khiển để không giả được một dòng của tin xác nhận. */
export const oneLine = (value: string, max = 100): string => {
  const clean = value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, " ").trim();
  return [...clean].length > max ? `${[...clean].slice(0, max - 1).join("")}…` : clean;
};

export function summarize(item: { id: string; action: HeavyActionName; params: Record<string, unknown>; target?: unknown; thread_id: string | null; thread_name: string | null; thread_type: string | null }, keyName: string, minutes: number): string {
  const { describe, irreversible } = HEAVY[item.action];
  return confirmText({ id: item.id, lines: describe(item.params, item.target ?? null), irreversible, thread: item.thread_id === null ? null : { id: item.thread_id, name: item.thread_name, type: item.thread_type }, keyName, minutes });
}

const MAX_DESCRIPTION = 3000;

/** Chủ tài khoản phải đọc được hết thứ mình đồng ý: không hiện hết trong một tin thì không xin. */
export class ConfirmTooLongError extends Error {
  override readonly name = "ConfirmTooLongError";
  constructor() { super("This action is too long to show in full to the account owner"); }
}

/** Mỗi dòng mô tả đều được làm sạch ở đây; không bao giờ cắt. */
export function confirmText(input: Readonly<{ id: string; lines: readonly string[]; irreversible: boolean; thread: Readonly<{ id: string; name: string | null; type: string | null }> | null; keyName: string; minutes: number }>): string {
  const lines = input.lines.map((item) => oneLine(item, Number.POSITIVE_INFINITY));
  // `length` đếm như Telegram (UTF-16), nên emoji không lọt trần 4096 của một tin.
  if (lines.join("\n").length > MAX_DESCRIPTION) throw new ConfirmTooLongError();
  const { thread } = input;
  // Hai nhóm có thể trùng tên: kèm đuôi mã để phân biệt.
  const place = thread === null ? "cả tài khoản" : `${thread.type === "group" ? "nhóm" : "chat với"} “${oneLine(thread.name ?? "không tên")}” (mã …${oneLine(thread.id).slice(-6)})`;
  return [
    `Cần xác nhận việc số ${input.id}`,
    ...lines,
    `Nơi: ${place}`,
    `App xin: ${oneLine(input.keyName)}`,
    ...(input.irreversible ? ["Không hoàn tác được."] : []),
    `Hết hạn sau ${input.minutes} phút.`,
  ].join("\n");
}
