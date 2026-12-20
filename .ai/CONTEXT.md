# CONTEXT: zl-gateway

- **Là gì:** nghe một tài khoản Zalo cá nhân bằng zca-js, lưu mọi tin từ lúc chạy trở đi vào Postgres, cho các app tra cứu qua API `/v1` (mỗi app một key, phạm vi theo nhãn). Kèm các job chạy định kỳ trong `consumers/`: bản tin sáng, báo gấp, bot Telegram, chốt cuối ngày, tổng kết tuần, báo cáo lên Google Sheets.
- **Ai dùng:** chủ hộp thư (thấy tất cả, quét QR khi mất phiên) và các app được cấp key.
- **Stack:** Node 22 + TypeScript, zca-js 2.4.0 (ghim), Fastify, Postgres 16, Docker. Chạy được trên Coolify (một app gateway, một app jobs, một database).
- **Cấu hình riêng của từng người** (profile, Sheet, Calendar, key) nằm ở biến môi trường, không nằm trong repo. Mẫu: `consumers/profiles/mau.json`, `.env.example`, `docs/cai-dat-cho-nguoi-moi.md`.
- **Luật riêng:**
  - Tin nhắn có thông tin cá nhân của người khác (NĐ 13/2023): không đưa ra khỏi hạ tầng của chủ hộp thư, không gửi nội dung tin cho dịch vụ bên thứ ba (kể cả LLM) khi chủ hộp thư chưa đồng ý.
  - `SEND_MODE` mặc định `off`. Đổi mode là việc rủi ro cao, chủ hộp thư tự quyết.
  - Gọi API Zalo chậm, không spam getGroupInfo (20 id mỗi lần, nghỉ ít nhất 3 giây).
  - Một tài khoản chỉ một listener. Không mở chat.zalo.me khi listener đang chạy.
  - Test, fixture và tài liệu chỉ dùng tên giả.
- **Tài liệu:** `docs/specs/`, `docs/adr/ADR-001-*.md`, `openapi.yaml`, `consumers/README.md`.
