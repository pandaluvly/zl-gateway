// Phần chung của việc nặng có đọc lại (nhóm, bạn bè, hội thoại, hồ sơ): đọc Zalo → dựng lệnh → ghi → đọc lại để so.
import type { ZaloActionCall, ZaloReadCall } from "../zalo/client.js";

export type PlanRead = (call: ZaloReadCall) => Promise<unknown>;
/** Chỉ người gateway đã biết; người lạ không có trong kết quả. */
export type PeopleOf = (uids: readonly string[]) => Promise<ReadonlyMap<string, string | null>>;
export type CheckError = "partial" | "refused" | "group_mismatch" | "group_unverified" | "friend_mismatch" | "friend_unverified"
  | "conversation_mismatch" | "conversation_unverified" | "profile_mismatch" | "profile_unverified";
export type Checked<R> = Readonly<{ error: CheckError | null; result: R }>;
/** `call` null: Zalo đã đúng như muốn. `accepted` false: lệnh ghi lỗi mà chưa rõ Zalo đã làm chưa, nên chỉ được báo xong khi đọc lại thấy đúng. `writeKey`: thứ bị đổi, để lần ghi treo chặn các lần sau. */
export type CheckedPlan<T, R = object> = Readonly<{ target: T; call: ZaloActionCall | null; writeKey: string; check: (response: unknown, accepted: boolean) => Promise<Checked<R>> }>;

/** Không làm được với nhóm hay người này; chưa gọi lệnh ghi nào. */
export class PlanError extends Error {
  override readonly name = "PlanError";
  constructor(readonly code: "invalid_params" | "not_allowed" | "not_supported" | "nothing_to_do", message: string) { super(message); }
}

export const record = (value: unknown): Record<string, unknown> => value !== null && typeof value === "object" ? value as Record<string, unknown> : {};

/** Đọc lại tới khi khớp, tối đa hai lần: Zalo có thể trả bản cũ ngay sau khi ghi. null: không đọc được. */
export async function settle<T>(look: () => Promise<T | null>, good: (value: T) => boolean, recheckMs: number): Promise<T | null> {
  let last: T | null = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, recheckMs));
    try { last = await look(); } catch { last = null; }
    if (last !== null && good(last)) return last;
  }
  return last;
}
