// Câu báo kết quả cho chủ tài khoản, dùng chung cho Telegram và CLI. Chỉ nói "không nhận" khi Zalo trả mã lỗi rõ ràng;
// mọi lỗi khác đều có thể xảy ra SAU khi Zalo đã làm.
export const UNKNOWN_TEXT = "Chưa rõ kết quả. Mở Zalo xem trước khi làm lại.";

/** Tên đã được làm sạch lúc dựng kế hoạch (src/actions/groups.ts). */
const names = (people: unknown): string => Array.isArray(people) && people.length > 0
  ? people.map((person: { id?: unknown; name?: unknown }) => typeof person.name === "string" ? person.name : `mã …${String(person.id).slice(-6)}`).join(", ") : "không ai";

export function outcomeText(action: Readonly<{ status: string; error: string | null; result: unknown }>): string {
  const detail = (action.result ?? {}) as { verified?: unknown; done?: unknown; not_done?: unknown; group_id?: unknown; different?: unknown; requested_ok?: unknown; friend?: unknown; total?: unknown; ok?: unknown; refused?: unknown; unknown?: unknown; skipped?: unknown };
  if (action.status === "done") return detail.verified === false ? "Zalo báo đã nhận. Gateway không kiểm lại được, mở Zalo xem." : "Đã làm xong.";
  if (action.status === "failed") {
    // Thu hồi, xoá nhiều tin: nói từng tin theo số thứ tự trong tin xác nhận.
    if (Array.isArray(detail.ok)) {
      const say = (what: string, items: unknown): string[] => Array.isArray(items) && items.length > 0 ? [`${what}: tin số ${items.map((item: { no?: unknown }) => String(item.no)).join(", ")}.`] : [];
      const unsure = [...say("Chưa rõ", detail.unknown), ...say("Chưa thử", detail.skipped)];
      return [`Được ${detail.ok.length}/${String(detail.total)} tin.`, ...say("Zalo không nhận", detail.refused), ...unsure, ...(unsure.length > 0 ? ["Mở Zalo xem trước khi làm lại."] : [])].join("\n");
    }
    // Đã ghi mà đọc lại không khớp hay không đọc được: có kèm kết quả cũng vẫn là chưa rõ.
    if (action.error === "group_mismatch" && detail.requested_ok === true && Array.isArray(detail.different)) {
      return `Đã đổi đúng mục được yêu cầu, nhưng mục khác của nhóm cũng khác lúc trước (${detail.different.join(", ")}). Mở Zalo xem lại cài đặt nhóm.`;
    }
    if (action.error === "friend_mismatch" && detail.friend === true) return "Hai bên đã thành bạn, có thể vì người kia đã mời trước. Mở Zalo xem.";
    if (/^(group|friend|conversation|profile|bank)_(mismatch|unverified)$/.test(action.error ?? "")) return UNKNOWN_TEXT;
    if (action.error === "refused") return "Zalo không nhận, chưa làm được.";
    if (action.error === "partial") return `${detail.group_id === undefined ? "" : "Nhóm đã được tạo, đừng tạo lại. "}Mới làm được một phần.\nĐược: ${names(detail.done)}\nChưa được: ${names(detail.not_done)}`;
    if (action.result !== null && action.result !== undefined) return "Mới làm được một phần thì lỗi. Mở Zalo xem trước khi làm lại.";
    return /^zalo_-?\d+$/.test(action.error ?? "") ? "Zalo không nhận, chưa làm được." : UNKNOWN_TEXT;
  }
  if (action.status === "rejected") {
    return action.error === "confirm_interrupted" ? "Gateway dừng trước khi kịp chạy. Không có gì thay đổi trên Zalo." : "Yêu cầu đã bị rút hoặc hết hạn, không chạy.";
  }
  if (action.status === "draft") return "Chưa chạy, không có gì thay đổi trên Zalo. App có thể xin lại.";
  return UNKNOWN_TEXT;
}
