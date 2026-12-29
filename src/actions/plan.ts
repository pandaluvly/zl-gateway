// Phần chung của việc nặng có đọc lại (nhóm, bạn bè, hội thoại, hồ sơ): đọc Zalo → dựng lệnh → ghi → đọc lại để so.
import type { ZaloActionCall, ZaloReadCall } from "../zalo/client.js";

export type PlanRead = (call: ZaloReadCall) => Promise<unknown>;
/** Chỉ người gateway đã biết; người lạ không có trong kết quả. */
export type PeopleOf = (uids: readonly string[]) => Promise<ReadonlyMap<string, string | null>>;
export type CheckError = "partial" | "refused" | "group_mismatch" | "group_unverified" | "friend_mismatch" | "friend_unverified"
  | "conversation_mismatch" | "conversation_unverified" | "profile_mismatch" | "profile_unverified" | "messages_unverified" | "bank_mismatch" | "bank_unverified";
/** Kết quả từng lệnh của `batch`. unknown: Zalo có thể đã làm. */
export type CallOutcome = Readonly<{ kind: "answered"; response: unknown } | { kind: "refused"; code: string } | { kind: "unknown" }>;
/** Ảnh ở Zalo, bỏ tên máy chủ vì Zalo đổi luân phiên. Rỗng: chưa có ảnh. */
export const avatarPath = (url: unknown): string => {
  if (typeof url !== "string" || url === "") return "";
  try { const { pathname, search } = new URL(url); return pathname + search; } catch { return url; }
};
export type Checked<R> = Readonly<{ error: CheckError | null; result: R }>;
/** `call` null: Zalo đã đúng như muốn. `accepted` false: lệnh ghi lỗi mà chưa rõ Zalo đã làm chưa, nên chỉ được báo xong khi đọc lại thấy đúng. `writeKey`: thứ bị đổi, để lần ghi treo chặn các lần sau.
 * `batch`: nhiều lệnh, lệnh này bị từ chối không dừng lệnh kia; `check` nhận `CallOutcome[]` theo đúng thứ tự, thiếu phần cuối là chưa thử. */
export type CheckedPlan<T, R = object> = Readonly<{ target: T; call: ZaloActionCall | null; batch?: readonly ZaloActionCall[]; writeKey: string; check: (response: unknown, accepted: boolean) => Promise<Checked<R>> }>;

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

export const callsOf = (plan: Pick<CheckedPlan<unknown>, "call" | "batch">): ZaloActionCall[] => plan.batch ? [...plan.batch] : plan.call ? [plan.call] : [];
