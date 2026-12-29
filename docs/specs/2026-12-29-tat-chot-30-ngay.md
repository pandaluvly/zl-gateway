# SPEC: tắt được chốt "có người nhắn trong 30 ngày"

- **Ngày:** 29/12/2026 · Trạng thái: chủ tài khoản yêu cầu làm.
- **Rủi ro:** 🔴. Bỏ một chốt chống nhắn lạnh khi bật. Mặc định không đổi gì. Không đổi schema.

## Hành vi
1. `RECENT_INCOMING_CHECK` là `on` hoặc `off`, mặc định `on`: như cũ.
2. `off`: bỏ chốt 30 ngày cho mọi cuộc chat, cả chat riêng, cả gửi tin và thao tác người khác thấy (bình chọn, nhắc hẹn, ghi chú, cảm xúc, thẻ ngân hàng). `SEND_QUIET_GROUPS` lúc đó không còn tác dụng.
3. Giữ nguyên: `SEND_MODE`, phạm vi và quyền của key, `confirm: true`, trần gửi, và việc nặng phải được chủ tài khoản đồng ý từng lần.
4. Giá trị khác thì gateway không khởi động; đọc lúc chạy mà sai thì vẫn giữ chốt.

## Đánh đổi
Zalo dễ coi tài khoản là spam hơn khi nhắn vào nơi lâu không ai trả lời. Trần gửi là phần còn lại để hạn chế.
