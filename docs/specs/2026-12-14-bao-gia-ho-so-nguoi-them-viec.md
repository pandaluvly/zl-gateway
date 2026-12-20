# SPEC: bắt yêu cầu báo giá cho Nắng, hồ sơ một người, thêm việc trên Telegram

- **Ngày:** 14/12/2026 · Claude (điều phối)
- **Trạng thái:** đã duyệt 14/12/2026 cả bốn việc, mục tiêu là sót ít việc nhất; việc số 4 (sao lưu) đã xong, không tự xoá tin.
- **Rủi ro:** 🔴 vì đổi schema (migration 0006) và đổi API `/v1/tasks`, `/v1/messages`. Phần còn lại 🟡.
  - Không ghi gì vào Zalo; `SEND_MODE` giữ `off`.
  - Nội dung chỉ đi giữa gateway, Claude và chat Telegram riêng của chủ hộp thư (như các job đã duyệt).

## 0. Sao lưu (số 4)
- DB của gateway nằm trong bản sao lưu hằng đêm và hằng giờ của máy chủ (bản dump mã hoá, cất ngoài máy chủ). Mất tối đa khoảng 1 giờ tin.
- Không tự xoá tin cũ (chủ hộp thư tự làm sau).

## 1. Bắt yêu cầu báo giá cho Nắng (trong job `telegram-alert`, mỗi 15 phút)
1. Ứng viên: tin trong ô 15 phút, ở thread có nhãn `nang`, người gửi không phải chủ hộp thư, chữ khớp `QUOTE_RE`:
   `báo giá|bảng giá|giá thuê|thuê|bao nhiêu tiền|giá bao nhiêu|chi phí|ngân sách|budget|combo|trọn gói|quote|xin giá|gửi giá`.
   Gom theo thread như lý do từ khoá gấp; ngữ cảnh 2 giờ (`pickContext`).
2. Claude (mỗi thread một lần) trả JSON:
   `{"quote":true|false,"customer":"…","need":"…","date":"…"|null,"place":"…"|null,"items":["…"],"budget":"…"|null}`.
   - `quote=false` khi chỉ là chuyện giá cả chung, không phải khách hỏi Nắng làm giá.
   - Mọi trường là chữ Claude diễn đạt lại, mỗi trường ≤ 120 ký tự, `items` ≤ 8 dòng.
   - JSON hỏng hoặc Claude lỗi: không báo (đã có báo gấp lo phần gấp), đếm `quote_fail`.
3. `quote=true` thì tạo việc qua `POST /v1/tasks`: `kind=task`, `text="Báo giá cho <customer>: <need>"` (cắt 160), `due_date` = hôm nay theo VN,
   `fingerprint = sha256(thread_id, "quote", ngày VN)` cắt 32 hex. Mỗi thread tối đa một việc báo giá mỗi ngày.
4. Chỉ khi việc **mới tạo** (`created=true`) mới gửi một tin Telegram riêng, có nút `Xong` / `Mai` của việc đó:
   ```
   Khách hỏi giá · <tên cuộc chat>
   Khách: …
   Cần: …
   Ngày: … · Nơi: …
   Hạng mục:
   - …
   Ngân sách: …
   (Dán khối này vào Claude để dựng báo giá.)
   ```
   Dòng nào trống thì bỏ.
5. Key `alert` cần quyền `tasks`: tạo key mới có `--tasks` cùng nhãn, thay env, thu hồi key cũ.
6. Dựng bản nháp báo giá tự động (Drive) để đợt sau; cần nối Drive cho service account, sẽ chốt riêng.

## 2. Hồ sơ một người: `/nguoi <tên>` (trong job `telegram-bot`)
1. `GET /v1/people?q=<tên>` (key `ask`, phạm vi nhãn của nó).
   - 0 người: “Em không tìm thấy ai tên này.”
   - Bỏ chữ xưng hô ở đầu tên trước khi tìm (“anh Tâm” thành “Tâm”), vì tên Zalo thường không có.
   - Nhiều hơn 1: chọn người khớp nguyên tên (tên hiển thị, tên Zalo hoặc bí danh; xét tên gõ trước, rồi tên đã bỏ xưng hô). Không có thì chọn người có chat riêng với tin gần nhất trong 60 ngày, nếu hơn hẳn người thứ hai. Vẫn không phân định được thì liệt kê tối đa 5 tên kèm tên Zalo, nhắn “Anh gõ tên đầy đủ hơn”. Không gọi Claude.
2. Gom tin 60 ngày gần nhất:
   - Chat riêng với người đó (thread `type=user`, id = uid), nếu nằm trong phạm vi.
   - Tin người đó gửi ở mọi thread trong phạm vi: **API mới** `GET /v1/messages?sender=<uid>&since=…` (thêm bộ lọc `sender` vào `/v1/messages`, cùng luật phạm vi).
   - Tối đa 120 tin mới nhất, mỗi tin 400 ký tự; tin của chủ hộp thư ghi `[<tên chủ>]` (vd `[Minh]`).
   - Việc còn mở (`open`/`snoozed`) ở chat riêng đó.
3. Claude trả lời ≤ 1.500 ký tự, chữ thường, các mục: `Là ai` (vai trò, nhóm chung) · `Đang bàn` · `Anh đã hứa` · `Họ đã hứa` · `Còn treo` · `Lần cuối nói chuyện` (dd/MM/yyyy). Không đủ thông tin thì nói thẳng.
4. Dùng chung khung hỏi đáp: xác nhận offset trước khi gọi Claude, tối đa 1 lệnh tốn Claude mỗi lượt, trễ > 10 phút thì xin gõ lại, chặn thẻ (`neutralizeTags`).

## 3. Thêm việc trên Telegram: `/viec <nội dung>` (trong job `telegram-bot`)
1. Ví dụ: `/viec gọi anh Bình chốt sân khấu thứ 5`, `/viec họp ALPHA 14h thứ 6`.
2. Claude đọc câu (kèm hôm nay theo VN) trả JSON `{"kind":"task"|"event","text":"…","due_date":"YYYY-MM-DD"|null,"start":"YYYY-MM-DDTHH:mm"|null,"end":…|null}`.
   - JSON hỏng hoặc Claude lỗi: lưu việc `task` với chính câu đó (cắt 160), không hạn. Thà lưu thô còn hơn mất.
   - `event` thiếu `start` hợp lệ hoặc đã qua thì thành `task`.
3. Lưu bằng `POST /v1/tasks` với việc **không gắn cuộc chat** (xem mục 4), `fingerprint = sha256("manual", update_id)`.
4. Trả lời:
   - task: “Đã thêm: <text> · hạn T5, 18/12/2026” kèm nút `Xong` / `Mai`.
   - event: tin đề xuất y như digest (“Tạo lịch T6, 19/12/2026 14:00 – 15:00: …?”) kèm nút `Tạo lịch` / `Bỏ`.
5. Việc tự thêm hiện ở “Việc còn tồn” của bản tin sáng với tên nguồn “Anh tự thêm”, và trong tổng kết tuần ở mục riêng “Việc anh tự thêm”.
6. `/help` cập nhật thêm `/viec` và `/nguoi`.

## 4. Schema và API (migration 0006)
- `tasks.thread_id` bỏ `NOT NULL`. Thêm `source text NOT NULL DEFAULT 'zalo' CHECK (source IN ('zalo','manual'))`,
  `CHECK ((source = 'manual') = (thread_id IS NULL))`, và unique index một phần `(fingerprint) WHERE thread_id IS NULL`.
  Rollback ghi đầu file (xoá việc manual trước khi đặt lại `NOT NULL`).
- `/v1/tasks`:
  - Mọi key có quyền `tasks` thấy việc `manual` (chỉ job của chủ hộp thư có quyền này). Bộ lọc `tag` loại việc manual.
  - Thêm query `source=zalo|manual`.
  - `POST` item có `source: "manual"` thì không có `thread_id`; có `thread_id` thì là `zalo` như cũ. Thiếu cả hai: 400.
  - `PATCH` thấy việc manual như trên.
  - `thread_id`, `thread_name` trả `null` với việc manual; thêm trường `source`. `LEFT JOIN threads`.
- `/v1/messages`: thêm query `sender` (uid số), lọc `m.sender_uid`.
- Cập nhật `openapi.yaml`, client TS (`client/`), `consumers/lib/gateway.ts` (schema cho `thread_id` null, `source`, `listMessagesBySender`, `listPeople`, tạo việc manual).

## 5. Kiểm
- Test DB cho migration và API: việc manual thấy được với key có `tasks`, không lọt qua `tag`, 403 với key không có quyền, unique fingerprint manual, sender filter đúng phạm vi.
- Test thuần: `QUOTE_RE`, parse JSON báo giá / `/viec` (hỏng thì lưu thô), chọn người cho `/nguoi`, định dạng tin.
- Test job: tạo việc báo giá chỉ gửi tin khi `created=true`; `/viec` xác nhận offset trước khi gọi Claude; người lạ bị bỏ.
- Chạy thật trên máy chủ: `/viec` một việc thử rồi bấm Xong; `/nguoi` một người của Nắng; alert chạy một ô.

## 6. Luật dữ liệu
- Log chỉ số đếm: không câu lệnh, không tên người, không nội dung.
- Brief báo giá và hồ sơ người là chữ Claude diễn đạt lại, chỉ gửi vào chat riêng của chủ hộp thư.
