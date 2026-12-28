# SPEC: thu hồi tin chủ tài khoản tự gõ

- **Ngày:** 28/12/2026 · Trạng thái: đã chạy. Phần một tin (`msg_id`) thay bởi `2026-12-28-thu-hoi-xoa-nhieu-tin.md`.
- **Rủi ro:** 🔴. Mở thêm một lệnh ghi trên Zalo thật, không lùi lại được. Không đổi schema.

## Vì sao
`message.undo` chỉ thu hồi tin do gateway gửi. Tin chủ tài khoản tự gõ thì chưa gỡ được qua gateway.

## Hành vi
1. Thao tác mới `message.recall`, tham số `msg_id`, kèm `thread_id`. `message.undo` giữ nguyên.
2. Luôn là việc nặng: cần key có quyền `manage` và chủ tài khoản bấm đồng ý cho từng tin. Mỗi lần một tin.
3. Chỉ nhận tin do chính tài khoản này gửi, nằm trong đúng cuộc chat, có đủ mã, chưa bị thu hồi. Kiểm lúc tạo nháp, lúc xin và lúc chạy.
4. Tin xác nhận ghi giờ gửi, nội dung (300 ký tự đầu; tin không có chữ thì ghi loại tin) và nơi gửi.
5. Chạy xong, gateway chờ Zalo báo lại việc thu hồi. Thấy thì `verified: true`; Zalo nhận mà chưa thấy báo thì `verified: false`; không rõ Zalo đã nhận chưa thì `conversation_unverified`.
6. Không cần có người nhắn trong 30 ngày: đây là dọn dẹp, như `message.undo`.

## Không làm
- Thu hồi nhiều tin một lần, thu hồi tin của người khác trong nhóm.
- Tự đoán hạn thu hồi của Zalo: quá hạn thì để Zalo từ chối.
