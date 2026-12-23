// Câu báo kết quả cho chủ tài khoản, dùng chung cho Telegram và CLI. Chỉ nói "không nhận" khi Zalo trả mã lỗi rõ ràng;
// mọi lỗi khác đều có thể xảy ra SAU khi Zalo đã làm.
export const UNKNOWN_TEXT = "Chưa rõ kết quả. Mở Zalo xem trước khi làm lại.";

export function outcomeText(action: Readonly<{ status: string; error: string | null; result: unknown }>): string {
  if (action.status === "done") return "Đã làm xong.";
  if (action.status === "failed") {
    if (action.result !== null && action.result !== undefined) return "Mới làm được một phần thì lỗi. Mở Zalo xem trước khi làm lại.";
    return /^zalo_-?\d+$/.test(action.error ?? "") ? "Zalo không nhận, chưa làm được." : UNKNOWN_TEXT;
  }
  if (action.status === "rejected") {
    return action.error === "confirm_interrupted" ? "Gateway dừng trước khi kịp chạy. Không có gì thay đổi trên Zalo." : "Yêu cầu đã bị rút hoặc hết hạn, không chạy.";
  }
  if (action.status === "draft") return "Chưa chạy, không có gì thay đổi trên Zalo. App có thể xin lại.";
  return UNKNOWN_TEXT;
}
