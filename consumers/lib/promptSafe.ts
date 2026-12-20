// Chữ không tin được (tin Zalo, tên người, chữ việc, câu hỏi) đặt vào prompt bên trong các khối kiểu <tin_nhan>…</tin_nhan>.
// Đổi hẳn mọi dấu < > thành ‹ › để không chuỗi nào dựng lại được thẻ đóng/mở khối, kể cả kiểu lồng `</tin_</tin_nhan>nhan>`
// hay có dấu cách `</ tin_nhan >`. Gỡ thẻ bằng regex một lượt thì lọt các kiểu đó.
export function neutralizeTags(value: string): string {
  return value.replace(/</g, "‹").replace(/>/g, "›");
}
