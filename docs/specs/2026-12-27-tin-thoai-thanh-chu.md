# SPEC: chuyển tin thoại thành chữ

- **Ngày:** 27/12/2026 · Trạng thái: đã duyệt hướng làm (Whisper chạy trên máy chủ của chủ hộp thư).
- **Rủi ro:** 🔴 khi lên thật: thêm một bảng, một quyền key, một app mới. Không ghi gì lên Zalo.

## Dữ liệu cá nhân
Âm thanh chỉ đi từ gateway tới app nhận giọng nói trên cùng máy chủ, không gửi dịch vụ nhận dạng bên ngoài, không ghi ra đĩa. Log chỉ có số đếm và mã lỗi. Chữ nghe được coi như chữ của tin: cùng phạm vi key, cùng luật với các job.

## Cách chạy
1. App `stt/` (Python, faster-whisper, CPU) hỏi `GET /v1/transcripts/pending` mỗi 60 giây.
2. Có việc thì tải `GET /v1/messages/{id}/file`, nghe, rồi gửi `PUT /v1/messages/{id}/transcript` với `text`, hoặc `error`.
3. Mỗi lượt nghe chạy trong một tiến trình con; xong thì thoát để trả khoảng 3 GB RAM. RAM trống dưới 4 GB thì đợi lượt sau. Tiến trình con giải mã file của người lạ nên chỉ nhận âm thanh qua ống, không có key và không đọc được môi trường của tiến trình cha.
4. Tin quá 5 phút không nghe (`too_long`). Mỗi tin tối đa 10 phút xử lý.

## Gateway
- Bảng `message_transcripts`: `msg_id` (khoá), `status` (`done`, `failed`), `text`, `error`, `attempts`, `updated_at`.
- Chờ nghe: tin `chat.voice`, chưa thu hồi, trong 7 ngày, chưa `done`, hỏng dưới 3 lần, lần hỏng trước cách ít nhất 10 phút. Mới nhất trước.
- Quyền key mới `can_transcribe` (`key:create --transcribe`), chỉ dùng được với key phạm vi tất cả.
- Mỗi tin trả thêm `transcript` (chữ, hoặc null). `text` giữ nguyên null: máy nghe có thể sai, app phải phân biệt được với chữ người ta gõ. Tin thu hồi thì `transcript` là null và dòng chữ bị xoá khỏi bảng.
- `GET /v1/search` tìm cả trong chữ nghe được.

## Job
- Báo gấp theo từ khoá xét cả chữ nghe được.
- Prompt của bản tin, báo gấp, nháp ghi `(tin thoại 12 giây, máy nghe) …`.
- Không có app nhận giọng nói thì mọi thứ chạy như trước.

## Đo thử
Tin 6 giây: nạp model 6 giây, nghe 10 giây, 3 GB RAM, 4 luồng CPU, chữ đúng.
