# Chia việc giữa gateway và trợ lý riêng

Gateway chạy đủ khi đứng một mình. Ai có trợ lý riêng (Hermes, bot khác) thì nối thêm vào và tắt bớt phần trùng. Chốt ngày 01/01/2027.

## Nguyên tắc
1. **Gateway lo Zalo:** lưu và tìm tin, gửi tin, phân quyền, phát hiện việc cần chú ý, phát sự kiện. Không biết gì về nghiệp vụ riêng của chủ hộp thư ngoài profile.
2. **Trợ lý lo phần cần hiểu việc của chủ:** soạn trả lời theo lịch sử, tính giá, mail, lịch, CRM. Trợ lý chỉ đi qua API và sự kiện, không đọc database.
3. **Mỗi loại tin chỉ một bên nhắn cho chủ hộp thư.** Hai bên cùng làm được thì tắt một bên.
4. **Công tắc mặc định là bật.** Cài gateway và các job (`./setup.sh jobs`, hoặc Scheduled Task trên Coolify) mà không đặt gì thêm là đủ dùng. Tắt tự soạn nháp thì tin báo và sự kiện báo vẫn có; bỏ hẳn một job thì sự kiện của job đó cũng không còn.

## Bảng chia việc

Cột cuối ghi cho Coolify. Cài bằng Docker Compose thì bỏ một job bằng `JOBS_OFF=<tên job>` trong `.env.jobs`.

| Việc | Chỉ có gateway | Có trợ lý riêng | Cách tắt ở gateway |
|---|---|---|---|
| Lưu, tìm, gửi tin; phân quyền; xác nhận việc nặng | gateway | gateway | không tắt |
| Báo gấp, chờ trả lời, tag tên, gọi nhỡ | gateway báo | gateway báo, trợ lý nhận xét thêm nếu cần | bỏ Scheduled Task `telegram-alert` |
| Soạn nháp trả lời | `telegram-alert` tự soạn câu ngắn; `/tl` của `telegram-bot` | trợ lý, khi chủ nhờ | `ALERT_DRAFTS_OFF=1` |
| Hẹn vừa chốt trong chat | gateway nhắn kèm nút [Tạo lịch]; `telegram-bot` gửi file lịch, hoặc ghi vào Google Calendar nếu đã nối | gateway nhắn, trợ lý xử lý nút và kiểm trùng giờ | `ALERT_EVENTS_OFF=1` |
| Khách hỏi giá | gateway phát hiện, tạo việc | trợ lý tính giá, làm file | `quote: null` trong profile |
| Hỏi đáp, nút bấm trên Telegram | `telegram-bot` | trợ lý | bỏ Scheduled Task `telegram-bot` (một bot Telegram chỉ một nơi đọc được) |
| Bản tin sáng | gateway | trợ lý gộp với nguồn khác, dựng lại từ `digest.morning` | `DIGEST_TELEGRAM_OFF=1` (job vẫn chạy và phát sự kiện) |
| Chốt tối, tổng kết tuần | gateway | gateway, hoặc trợ lý gộp với nguồn khác | bỏ Scheduled Task của job đó |
| Mail, xem và sắp lịch, CRM, báo giá, file | không có | trợ lý | |

Trợ lý nối vào theo [tài liệu sự kiện](tich-hop-su-kien.md). Khi tắt tự soạn nháp, trợ lý dựa vào `alert.waiting` và `alert.mention` để biết ai đang chờ.

## Thêm việc mới thì đặt ở đâu
- Người không có trợ lý có cần không, và chỉ cần dữ liệu Zalo là làm được không? Cả hai đều có ⇒ gateway, và phải có cách tắt.
- Cần dữ liệu ngoài Zalo, hay luật riêng của một người ⇒ trợ lý.
