# SPEC: báo cuộc gọi nhỡ và tin thoại

- **Ngày:** 27/12/2026 · Trạng thái: đã duyệt.
- **Rủi ro:** 🟡. Chỉ sửa `consumers/`, không đổi schema, không đổi API, không ghi gì lên Zalo.

## Dữ liệu
- Zalo gửi cuộc gọi về như tin `chat.recommended`. `attachment.action` là `recommened.misscall` (không ai nghe) hoặc `recommened.calltime` (đã nói chuyện). Người gửi tin là người gọi. `params.reason` chưa rõ nghĩa nên không dùng.
- Tin thoại là `chat.voice`, không có chữ; `file.duration` là số giây.

## Hành vi
1. `telegram-alert` thêm hai lý do cho chat riêng, xét trong ô 15 phút: gọi nhỡ, tin thoại. Mỗi loại một câu, gộp số lần. Bỏ qua khi sau đó chủ hộp thư đã nhắn, đã gọi lại, hoặc hai bên đã nói chuyện.
2. Phát sự kiện `alert.waiting`. Không gọi Claude, không soạn nháp ở bước này.
3. Cuộc gọi đã nói chuyện không còn tính là chờ trả lời, ở báo gấp, tin tối, bản tin sáng và tổng kết tuần.
4. Prompt cho Claude ghi rõ “cuộc gọi nhỡ”, “tin thoại 12 giây” thay cho “tin không có chữ” hay mã nội bộ của Zalo.
5. Ngoài 07:00–22:59 không báo ngay, như các lý do khác.

## Chưa làm ở đây
Chuyển tin thoại thành chữ: spec riêng.
