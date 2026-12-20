# SPEC: theo dõi việc tới khi xong, đề xuất lịch, tổng kết tuần

- **Ngày:** 13/12/2026 · Claude (điều phối)
- **Trạng thái:** đã duyệt 13/12/2026 cho tính năng 1, 2, 4; tính năng 3 làm sau; tính năng 5 để sau.
- **Quyết định (13/12):** việc lưu ở DB gateway, có API ghi riêng. Lịch tạo vào lịch chính của chủ hộp thư, chỉ sau khi chủ hộp thư bấm đồng ý.
- **Rủi ro:** 🔴
  - API gateway có quyền GHI lần đầu.
  - Bot Telegram lần đầu NHẬN lệnh.
  - Thêm service account Google (đổi IAM).
  - Có migration.
  - Không có gì gửi lên Zalo. `SEND_MODE` giữ `off`.

## 1. Vì sao
- Bản tin 07:00 chỉ kể việc của 24 giờ qua. Việc hôm kia chưa làm thì hôm nay không còn ai nhắc, nên chủ hộp thư vẫn sót việc.
- Hẹn trong tin Zalo ("9h thứ 5 khảo sát") không tự vào lịch.
- Chưa có chỗ nào nhìn cả tuần: khách nào đang chờ, dự án nào im.

## 2. Dữ liệu (gateway, migration 0005)
- Bảng `tasks`:

  | Cột | Kiểu, ý nghĩa |
  |---|---|
  | `id` | bigserial |
  | `thread_id` | FK `threads` |
  | `kind` | `task` hoặc `event` |
  | `text` | ≤ 200 ký tự, do Claude viết lại, không nguyên văn |
  | `due_date` | date, có thể null |
  | `event_start`, `event_end` | timestamptz, có thể null |
  | `status` | `open`, `done`, `snoozed`, `dismissed` |
  | `snooze_until` | date |
  | `done_by` | `panda` hoặc `auto` |
  | `calendar_event_id` | text |
  | `fingerprint` | unique theo `(thread_id, fingerprint)` để chạy lại không sinh trùng |
  | `created_at`, `updated_at`, `closed_at` | |

- Key có thêm quyền `tasks` (cột mới trên `api_keys`). CLI dùng `key:create … --tasks`. Mặc định là không có quyền này.

## 3. API mới (chỉ key có quyền `tasks`, chỉ thread trong phạm vi key)
- `GET /v1/tasks?status=&tag=&kind=`
- `POST /v1/tasks`: gửi một lô, tối đa 100 việc. Trùng `fingerprint` thì bỏ qua và trả id có sẵn.
- `PATCH /v1/tasks/:id`: đổi `status`, `snooze_until`, `calendar_event_id`, `done_by` (chỉ khi việc ở `done`). Rời `snoozed` thì xoá `snooze_until`; rời `done` thì xoá `done_by`.
- Thread ngoài phạm vi trả 404 như các route cũ. Mọi lượt gọi ghi `access_log`.
- Cập nhật `openapi.yaml` và test đối chiếu route.

## 4. Tính năng 1: việc tới khi xong
- `telegram-digest` đổi cách gọi Claude. Mỗi thread, Claude nhận tin 24 giờ qua kèm các việc đang `open` của thread đó (id và chữ). Claude trả JSON gồm:
  - `tasks`: việc mới, mỗi việc có chữ và hạn nếu có.
  - `events`: hẹn có ngày giờ rõ.
  - `done`: id các việc cũ mà tin cho thấy chủ hộp thư đã làm hoặc đã trả lời.

  Job parse chặt. JSON hỏng thì quay về cách hiện tại (chỉ hiện việc, không ghi DB) và đếm là lỗi tóm tắt.
- Bản tin sáng có thêm mục "Việc còn tồn". Mục này gồm việc `open`, và việc `snoozed` đã tới ngày, kèm số ngày tồn. Việc tồn quá 3 ngày được xếp lên đầu.
- Mỗi việc có số thứ tự trong tin. Dưới tin có nút `Xong 3` và `Mai 3`. Tin dài thì tách nhiều tin, mỗi tin mang nút của việc nằm trong tin đó.
- Claude tự đánh dấu `done` (`done_by=auto`). Dòng đó hiện ở cuối bản tin với chữ "đã tự đánh dấu xong", để chủ hộp thư thấy và mở lại được.

## 5. Tính năng 2: đề xuất lịch
- Mỗi `event` Claude rút ra được gửi thành một tin riêng: "Tạo lịch T5, 18/12/2026 09:00–10:00: khảo sát …?", kèm nút `Tạo lịch` và `Bỏ`.
- Hẹn không có giờ kết thúc thì mặc định kéo dài 1 giờ. Hẹn đã qua giờ thì không đề xuất.
- Khi chủ hộp thư bấm `Tạo lịch`, job gọi Google Calendar API tạo sự kiện ở lịch chính của chủ hộp thư. Mô tả sự kiện chỉ ghi "Từ Zalo: <tên cuộc chat>", không chép nguyên văn tin. Job lưu `calendar_event_id` rồi sửa lại tin Telegram thành "Đã tạo lịch".
- Service account mới `<service account>@<project>.iam.gserviceaccount.com` chỉ để ghi lịch, dùng chung WIF pool/provider đang có. Chủ hộp thư share lịch chính cho SA này với quyền "Thay đổi sự kiện" (có hướng dẫn từng bước).

## 6. Bot nhận nút: job `telegram-bot`
- Coolify Scheduled Task mỗi phút. Mỗi lượt long-poll `getUpdates` (timeout 50 giây) và tự dừng trước 58 giây, nên nút được xử lý gần như ngay.
- Job chỉ nhận `callback_query` có `from.id` bằng id Telegram của chủ hộp thư và `message.chat.id` bằng chat riêng của chủ hộp thư. Mọi update khác bị bỏ và chỉ đếm. Không ai khác bấm được nút, kể cả khi bot bị thêm vào group.
- `callback_data` có dạng `t:<id>:done`, `t:<id>:snooze`, `e:<id>:create`, `e:<id>:dismiss`. Job kiểm định dạng chặt, sau đó gọi `PATCH /v1/tasks`.
- Mỗi nút bấm đều được trả `answerCallbackQuery`. Việc đã đóng thì báo "việc này đã đóng".
- `offset` được Telegram tự giữ (mỗi lượt gửi `offset = update_id cuối + 1`), nên không cần DB.

## 7. Tính năng 4: tổng kết tuần
- Job `telegram-weekly` chạy thứ 2 lúc 07:15 (`15 0 * * 1` UTC), gửi vào chat riêng của chủ hộp thư.
- Theo từng mảng (vd Nắng, Bếp), tin có 4 phần:
  1. Việc còn tồn, xếp theo tuổi.
  2. Cuộc chat đang chờ chủ hộp thư trả lời: tin cuối do người kia gửi, quá 2 ngày.
  3. Group im quá 5 ngày.
  4. Lịch đã tạo trong tuần tới.
- Không gọi Claude, chỉ đếm và liệt kê.

## 8. Luật dữ liệu (NĐ 13)
- Bảng `tasks` chỉ chứa chữ Claude viết lại, không nguyên văn tin.
- Telegram và Calendar chỉ nhận tên cuộc chat, chữ của việc và giờ hẹn.
- Log chỉ ghi số đếm.

## 9. Kiểm
- Test cho migration, quyền `tasks` (không có quyền thì 403, thread ngoài phạm vi thì 404), dedupe theo fingerprint, PATCH sai trạng thái, `openapi`.
- Test cho parse JSON của Claude (hỏng thì quay về cách cũ), mục việc tồn, nút, tách tin.
- Test bot: update từ người lạ bị bỏ, `callback_data` rác, bấm hai lần, Calendar lỗi.
- Test tổng kết tuần: các biên 2 ngày và 5 ngày.
- Review opus từng phần.
