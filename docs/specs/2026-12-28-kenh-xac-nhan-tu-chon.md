# SPEC: xác nhận việc nặng qua kênh tự chọn

- **Ngày:** 28/12/2026 · Trạng thái: chủ tài khoản yêu cầu làm.
- **Rủi ro:** 🔴. Đụng tới chốt chặn trước mọi việc nặng, và có migration 0017.

## Vì sao
Việc nặng chỉ xác nhận được qua Telegram hoặc lệnh trong container. Người cài khác dùng Discord, Slack hay trang web riêng thì không có đường nào.

## Hành vi
1. Thêm `CONFIRM_CHANNEL=webhook`, cùng `CONFIRM_WEBHOOK_URL` và `CONFIRM_WEBHOOK_SECRET`. Thiếu một cái thì gateway không khởi động.
2. Gateway gửi câu hỏi kèm mã dùng một lần tới app cầu nối. App hiện ở đâu tuỳ người cài.
3. App trả lời ở `POST /v1/confirmations/answer`, ký HMAC trên giờ, mã và lựa chọn.
4. Có kết cục thì gateway báo lại app: đã chạy, đã bỏ, hết hạn, bị rút.
5. Các luật cũ giữ nguyên: 10 phút, 10 yêu cầu/24 giờ, kiểm lại trước khi chạy, chạy đúng một lần. Telegram và CLI không đổi.

## Bảo mật
- Đường trả lời không nhận API key. App xin việc có key, nên có key không chứng minh được là chủ tài khoản.
- Cần cả mã lẫn khoá: lộ mã trong kênh chat mà không có khoá thì không đồng ý được.
- Chữ ký gồm cả lựa chọn, và chỉ dùng được trong 5 phút.
- Địa chỉ nhận đặt trong env. Ra ngoài mạng nội bộ phải là https. Không theo redirect.
- API không trả mã cho app xin việc. Database chỉ lưu băm.

## Không làm
- Viết sẵn từng kênh (Discord, Slack…).
- Bật nhiều kênh cùng lúc, hay tự chuyển kênh khi một kênh hỏng.
