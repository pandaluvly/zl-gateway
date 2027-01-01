# Cài nhanh có kèm job, đọc tin mới nhất, giờ báo chỉnh được

Ngày 02/01/2027. Mục đích: người không có Coolify, không có trợ lý riêng vẫn dùng được báo gấp, bản tin và bot Telegram.

## 1. Job trong bản cài nhanh
- `./setup.sh jobs`, chạy sau khi gateway đã đăng nhập Zalo. Script hỏi bot Telegram (nếu chưa nối), tên Zalo, cách gọi, token Claude (bỏ qua được), rồi tự lấy uid, tạo key, ghi `.env.jobs` (0600) và `profile/chu.json`.
- Service `jobs` nằm ở `docker-compose.jobs.yml`, chỉ được nạp khi `.env` có `COMPOSE_FILE`. Người chỉ dùng gateway không thấy gì khác. Container `jobs` không nhận `SESSION_ENC_KEY` hay mật khẩu database.
- `consumers/scheduler` chạy các job đúng giờ Việt Nam trong một tiến trình, thay cho Scheduled Task của Coolify. Một job không chạy chồng lên chính nó. Lỡ giờ vì máy tắt thì bỏ lượt đó, không chạy bù.
- Job hỏng nhiều lượt liền thì nhắn Telegram một lần, khỏi rồi mới nhắn lại lần sau: bản cài nhanh không có Kuma.
- Một bot Telegram chỉ một nơi đọc được. Gateway đang tự đọc nút xác nhận bằng cùng bot (`CONFIRM_CHANNEL=telegram`) thì scheduler không chạy `telegram-bot` và ghi log lý do.
- Không có Claude: đặt `JOBS_NO_CLAUDE=1`. Vẫn báo tag tên, chờ trả lời, gọi nhỡ, tin thoại, từ khoá gấp; bản tin chỉ có số tin và ai đang chờ. Không soạn nháp, không xét báo giá. Không có token mà cũng không đặt biến này thì job vẫn dừng và báo lỗi như trước, để mất token không bị im lặng.
- Image jobs chạy được cả amd64 và arm64.

## 2. Đọc tin mới nhất trước
`GET /v1/messages` và `GET /v1/threads/{id}/messages` nhận `order=asc|desc`, mặc định `asc` như cũ. Với `desc`, `cursor` đi dần về tin cũ. Cursor không nhớ chiều: gửi lại đúng `order` đã dùng.

## 3. Chỉnh trong profile
- `alert`: `{from_hour, to_hour, wait_hours}`, mặc định 7, 23, 3.
- `quote.keywords`: danh sách từ khoá hỏi giá thay cho danh sách có sẵn; `null` thì dùng danh sách có sẵn.

Profile đang chạy không có các trường này thì giữ nguyên hành vi.

## Không làm
Không đổi schema. `done_by: "panda"` để lượt khác.
