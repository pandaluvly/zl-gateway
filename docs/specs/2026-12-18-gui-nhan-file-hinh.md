# Gửi và nhận file, hình qua API

Ngày: 18/12/2026. Trạng thái: đã duyệt. Quyết định: bật gửi, cho app có key (ví dụ một agent nhận webhook) nhận và gửi file, kể cả hình, qua gateway.

## 1. Mục tiêu

- **Nhận:** app có key tải được file và hình khách gửi vào qua gateway. App không phải tự đọc JSON thô của Zalo, cũng không tự gọi CDN của Zalo.
- **Gửi:** nháp trả lời (outbox) kèm được hình và file. Gửi thật vẫn qua đúng một cửa: `POST /v1/outbox/{id}/send` với `{"confirm": true}`. Chế độ gửi phải là `approve`, và vẫn có đủ các chốt chặn hiện có: có tin khách trong 30 ngày, giới hạn 10 tin mỗi 10 phút và 50 tin mỗi ngày.
- Muốn gửi thật thì đặt `SEND_MODE=approve` trong env của gateway (mặc định `off`), có hiệu lực từ lần khởi động sau.

Không làm trong đợt này: tự gửi (`auto`), gửi sticker, gửi danh thiếp, chuyển tiếp tin, sửa job alert để nháp tự kèm file.

## 2. Nhận file: `GET /v1/messages/{msg_id}/file`

- Quyền: key đọc thường. Thread của tin phải nằm trong phạm vi key, ngoài phạm vi thì trả 404 như các route khác.
- Gateway lấy URL tải từ cột `attachment`, theo đúng cách `consumers/lib/mediaAttach.ts` đang chọn:
  - `chat.photo`: dùng bản `hd` khi biết cỡ và cỡ không vượt giới hạn; không thì dùng `href`.
  - `share.file`: dùng `href`.
  - Loại tin khác: 404 `no_file`.
- URL chỉ được tải khi host nằm trong danh sách CDN của Zalo, đúng như `consumers/lib/zaloMedia.ts` `isAllowedUrl`. Chép luật đó sang `src/`, không import từ `consumers/`. Không theo redirect sang host ngoài danh sách. URL không phải https thì 502 `file_unavailable`.
- Giới hạn 25 MB. Đọc theo luồng, quá cỡ thì ngắt và trả 413 `file_too_large`. Timeout 30 giây, hết giờ trả 504.
- Trả byte của file:
  - `Content-Type`: lấy từ CDN; nếu là loại chung chung thì nhận diện bằng mấy byte đầu.
  - `Content-Disposition: attachment; filename*=UTF-8''<tên>`: tên lấy từ `title` của tin file, hoặc `<msg_id>.<đuôi>`.
  - `Cache-Control: no-store`.
- Không lưu file trên gateway. Không log URL, tên file hay nội dung; chỉ log msg_id, mã kết quả và cỡ.
- Danh sách tin (`/v1/threads/{id}/messages`, `/v1/messages`, `/v1/search`) thêm trường `file`: `{kind: "image"|"file", name, size|null, ext|null}` khi tin có file tải được, không có thì `null`. Trường `attachment` thô vẫn giữ để app cũ không vỡ.

## 3. Gửi file: tệp kèm cho nháp

### 3.1 Migration 0009

Bảng `outbox_files`:

| cột | kiểu | ghi chú |
|---|---|---|
| id | bigserial PK | |
| outbox_id | bigint NOT NULL FK outbox ON DELETE CASCADE | |
| kind | text CHECK in ('image','file') | |
| filename | text NOT NULL | dài 1–200 ký tự, không có `/`, `\` hay ký tự điều khiển |
| media_type | text NOT NULL | |
| size | integer NOT NULL | |
| sha256 | text NOT NULL | |
| width, height | integer NULL | chỉ ảnh |
| data | bytea NULL | NULL sau khi dọn |
| created_by | text | tên key |
| created_at | timestamptz DEFAULT now() | |

Có index trên `outbox_id`. `outbox.text` vẫn là `NOT NULL`, nhưng được phép là chuỗi rỗng (xem §3.3).

### 3.2 API

- `POST /v1/outbox/{id}/files` (`can_draft`, thread trong phạm vi, nháp còn `draft`, nếu không thì 409):
  - body JSON `{filename, media_type, data_base64}`;
  - trả 201 với `{id, kind, filename, media_type, size, width, height}`.
- `DELETE /v1/outbox/{id}/files/{file_id}`: chỉ khi nháp còn `draft`; trả 204.
- Item outbox (GET, list, kết quả send) thêm `files: [{id, kind, filename, media_type, size, width, height}]`. Không bao giờ trả `data`.
- `bodyLimit` riêng cho route upload khoảng 28 MB, vừa với base64 của file 20 MB. Các route khác giữ giới hạn cũ.

Luật nhận file:

- Mỗi nháp tối đa 5 file, mỗi file tối đa 20 MB, tổng tối đa 25 MB.
- Loại được nhận:
  - ảnh (`kind=image`): jpeg, png, webp, gif;
  - file: pdf, doc, docx, xls, xlsx, ppt, pptx, txt, csv, zip.
- `media_type` khai báo phải khớp với mấy byte đầu (ảnh, pdf, zip/ooxml, ole cũ); với txt và csv thì kiểm UTF-8 hợp lệ. Không khớp thì 415 `unsupported_media_type`.
- Đuôi file phải khớp loại. Không nhận file chạy được, kể cả khi đổi đuôi.
- Ảnh: đọc width và height từ header ảnh. Đọc không được thì 415.
- base64 sai thì 400.

### 3.3 Chữ của nháp

- Tạo và sửa nháp: `text` được để rỗng (sau khi bỏ khoảng trắng). Giới hạn vẫn 2000 ký tự.
- Bấm gửi khi chữ rỗng và không có file thì 400 `empty_message`, nháp giữ nguyên.

### 3.4 Gửi

- `OutboxService.send` giữ nguyên thứ tự chốt: SEND_MODE, khoá, trạng thái, tin khách 30 ngày, giới hạn số tin. Mỗi nháp tính là một lần gửi, dù có bao nhiêu file.
- `ZaloClient.sendMessage(text, threadId, kind, attachments?)` là chỗ duy nhất gọi zca-js:
  - zca-js 2.4.0: `api.sendMessage({ msg, attachments: [{ data: Buffer, filename, metadata: { totalSize, width?, height? } }] }, threadId, type)`;
  - đọc mã nguồn zca-js trong `node_modules` để chắc cách nó gửi chữ cùng file (một lần gọi hay nhiều tin), rồi ghi lại vào chú thích;
  - chốt thứ hai về SEND_MODE vẫn giữ.
- Timeout gửi: 30 giây khi chỉ có chữ, 120 giây khi có file. Hết giờ thì `timeout_unknown` như hiện nay, không thử lại.
- Gửi xong (`sent`) thì giữ metadata, `data` để nguyên cho tới khi bị dọn.

### 3.5 Dọn dữ liệu (NĐ 13: giữ ít nhất có thể)

Gateway đặt `data = NULL` cho file của nháp đã `sent`, `rejected` hoặc `failed` quá 7 ngày, và của nháp `draft` quá 30 ngày. Nháp kẹt ở `approved` (gateway chết giữa lúc gửi) tính như nháp đã xong: dọn sau 7 ngày (thêm 18/12/2026 sau review). Chạy lúc khởi động và mỗi giờ một lần, giống cách dọn sự kiện. Metadata giữ lại.

## 4. Client, openapi, tài liệu

- `openapi.yaml`: thêm 3 route mới, trường `file` của tin, `files` của item outbox, các mã lỗi mới.
- `client/src/index.ts`:
  - `downloadFile(msgId)` trả `{bytes, mediaType, filename}`;
  - `addDraftFile(id, {filename, mediaType, bytes})`;
  - `removeDraftFile(id, fileId)`.
- `docs/tich-hop-su-kien.md`: thêm mục “Nhận và gửi file” có ví dụ curl. Nhắc lại: gửi luôn cần người bấm, app không tự gọi send.
- README: bảng route.

## 5. Kiểm

- Test (DB thật như các test outbox hiện có):
  - phạm vi key ở cả route file và route upload;
  - từng giới hạn cỡ, số file, loại file; byte không khớp `media_type`;
  - upload vào nháp không còn `draft`;
  - gửi chữ rỗng không file thì 400; gửi có file đi đúng `attachments` tới client giả;
  - timeout 120 giây khi có file;
  - dọn dữ liệu;
  - route tải file: host lạ, redirect lạ, quá 25 MB, CDN trả lỗi (dùng fetch giả, không gọi mạng thật).
- `test/read-only-source.test.ts` vẫn xanh: chỉ outbox được gọi lệnh gửi.
- Chạy typecheck, lint và test:db.
