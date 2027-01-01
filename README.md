# zl-gateway

Gateway lưu tin Zalo của một tài khoản cá nhân vào Postgres, rồi cho các ứng dụng được cấp key tra cứu qua API. Kèm theo là các job chạy định kỳ: bản tin sáng, báo tin gấp, bot hỏi đáp trên Telegram, báo cáo lên Google Sheets. Phạm vi và quyết định v1 nằm trong [spec v1](docs/specs/2026-12-07-zl-gateway-v1.md). Cài cho tài khoản của bạn: [docs/cai-dat-cho-nguoi-moi.md](docs/cai-dat-cho-nguoi-moi.md).

Đã có trợ lý riêng (Hermes, bot khác)? Xem [chia việc giữa gateway và trợ lý](docs/gateway-va-tro-ly.md) để hai bên không nhắn trùng.

> **Đọc trước khi dùng.** Gateway nghe Zalo qua [zca-js](https://github.com/RFS-ADRENO/zca-js), một thư viện không chính thức. Zalo không hỗ trợ cách này và có thể khoá tài khoản. Tin nhắn là dữ liệu cá nhân của bạn và của người nhắn cho bạn: tự lo chỗ lưu, quyền đọc và thời gian giữ. Gửi tin mặc định tắt (`SEND_MODE=off`).

## Cài nhanh

Cần một máy chạy 24/7 có Docker (kèm Compose v2), và app Zalo trên điện thoại. Không cần cài Node hay Postgres.

```sh
git clone https://github.com/pandaluvly/zl-gateway.git && cd zl-gateway
./setup.sh                       # 1. tạo .env, tự sinh khoá; nối Telegram nếu muốn
docker compose run --rm login    # 2. quét mã QR hiện trên màn hình bằng app Zalo
docker compose up -d --wait      # 3. chạy, đợi tới khi sẵn sàng
docker compose exec gateway node dist/cli.js key:create --name thu --all   # 4. tạo key, chỉ hiện một lần
read -rs ZG_KEY                  # 5. dán key rồi Enter (không hiện ra, không vào lịch sử lệnh), sau đó đọc tin
curl -H "Authorization: Bearer $ZG_KEY" "http://127.0.0.1:8790/v1/messages?order=desc&limit=20"
```

Gateway chỉ có tin từ lúc bắt đầu chạy, nên hãy nhờ ai đó nhắn một câu trước bước 5. Đừng mở chat.zalo.me khi gateway đang chạy: Zalo chỉ cho một phiên web, hai bên sẽ đá nhau.

### Thêm báo tin gấp, bản tin và bot Telegram

Gateway chỉ lưu tin. Muốn được nhắn trên Telegram khi có người tag tên, gọi nhỡ hay chờ trả lời quá lâu, kèm bản tin sáng, chốt cuối ngày và bot hỏi đáp, thì chạy thêm sau khi gateway đã đăng nhập Zalo:

```sh
./setup.sh jobs                       # hỏi bot Telegram, tên, cách gọi, token Claude; tự tạo key
docker compose up -d --build --wait   # chạy thêm các job
```

- **Claude:** dùng để tóm tắt, soạn nháp và trả lời câu hỏi, chạy bằng gói Claude của bạn. Không có thì bỏ qua: vẫn báo tag tên, gọi nhỡ, người chờ và từ khoá gấp, còn bản tin chỉ có số tin và ai đang chờ.
- **Hẹn:** khi hai bên chốt giờ trong chat, bot nhắn kèm nút [Tạo lịch]. Bấm thì nhận một file lịch, mở bằng Apple Calendar hay Google Calendar đều được. Việc này cần Claude.
- **Nhóm:** chat riêng được theo dõi hết, nhóm thì phải gắn nhãn `theo-doi`. Chạy `docker compose exec gateway node dist/cli.js tag:rule:add --tag theo-doi --regex 'một phần tên nhóm'`, rồi `docker compose exec gateway node dist/cli.js tag:apply-rules`.
- **Giờ báo, số giờ chờ, cách gọi:** sửa `profile/chu.json`, lần chạy sau nhận ngay ([các trường](consumers/README.md#profile-chủ-hộp-thư-spec-2026-12-17-4)). Giờ gửi bản tin và tắt bớt job nằm trong `.env.jobs`, sửa xong chạy `docker compose up -d`.
- **Nút xác nhận việc nặng:** một bot Telegram chỉ một nơi đọc được. Dùng `CONFIRM_CHANNEL=telegram` cùng các job thì tạo thêm một bot và ghi `CONFIRM_TELEGRAM_BOT_TOKEN` vào `.env`. Không có bot thứ hai thì bot hỏi đáp sẽ không chạy.

### Việc hay cần

| Muốn | Làm |
|---|---|
| Xem gateway có ổn không | `curl http://127.0.0.1:8790/healthz`, `docker compose logs -f gateway` |
| Đăng nhập lại khi mất phiên | `docker compose stop gateway`, chạy lại bước 2 rồi bước 3 |
| Cho phép gửi tin | đổi `SEND_MODE=approve` trong `.env`, chạy `docker compose up -d`, tạo key có `--outbox` |
| Cho phép việc nặng, có bạn đồng ý từng việc | đặt `SEND_MODE=approve` và `CONFIRM_CHANNEL=telegram` (hoặc `cli`, hoặc `webhook` để hỏi ở kênh bạn chọn) trong `.env`, chạy `docker compose up -d`, tạo key có `--manage`; xem [cách xác nhận](docs/tich-hop-su-kien.md#việc-nặng-chủ-tài-khoản-phải-đồng-ý) |
| Cập nhật bản mới | `git pull && docker compose up -d --build` |
| Thêm Telegram sau này | ghi `TELEGRAM_BOT_TOKEN` và `TELEGRAM_CHAT_ID` vào `.env`, chạy `docker compose up -d` |
| Sao lưu | `docker compose exec -T db pg_dump -U zalo_gateway zalo_gateway > sao-luu.sql`; file này chứa toàn bộ tin, cất như mật khẩu. Giữ kèm một bản `.env`, `.env.jobs` và thư mục `profile` |
| Đổi cổng | thêm `API_PORT=<cổng>` vào `.env`, chạy `docker compose up -d` |

Dữ liệu nằm trong volume của Docker. `docker compose down` giữ nguyên dữ liệu, còn `docker compose down -v` xoá hết tin đã lưu. Tin nằm trên đĩa ở dạng đọc được, nên hãy bật mã hoá ổ đĩa của máy.

Chạy từ mã nguồn để sửa code: `pnpm install`, `cp .env.example .env`, điền database của bạn, đặt `SESSION_ENC_KEY` bằng kết quả của `openssl rand -base64 32`, `pnpm migrate:dev`, rồi `pnpm dev`.

Trạng thái hiện tại: đã có listener, đăng nhập QR, báo qua Telegram, API đọc, webhook, sự kiện chung, nháp trả lời kèm hình và file. Gửi tin chỉ qua nút Gửi của nháp, khi gateway đặt `SEND_MODE=approve`.

## Chạy trên Coolify

Đặt restart policy là `unless-stopped`. Khi Zalo từ chối đăng nhập, tiến trình ghi `accounts.status = 'need_qr'`, báo động rồi đứng chờ, không tự thoát. Đừng thêm healthcheck hay script khởi động lại container ở trạng thái này, vì mỗi lần khởi động là một lần đăng nhập Zalo nữa. Giới hạn 60 giây giữa hai lần đăng nhập chỉ tính trong một tiến trình, nên khởi động lại liên tục sẽ vượt qua giới hạn đó.

Daemon giữ khoá Postgres `zalo_gateway_zalo_api` suốt thời gian chạy. Muốn chạy `node dist/cli.js sync:directory --force` thì dừng daemon trước.

## Đăng nhập Zalo bằng QR

Không dùng Telegram: dừng gateway rồi chạy `node dist/cli.js login:qr --terminal`, mã hiện ngay trên màn hình (bước 2 ở trên).

Dùng Telegram thì cần `TELEGRAM_BOT_TOKEN` và `TELEGRAM_CHAT_ID`. Khi mất phiên, bot nhắn cho bạn, còn mã QR chỉ được tạo khi bạn chạy lệnh này trong container:

```sh
node dist/cli.js login:qr
```

Daemon đang chạy thì lệnh chỉ ghi yêu cầu rồi thoát, và daemon gửi ảnh QR qua Telegram trong khoảng 30 giây (thêm tối đa một phút nếu vừa có lần đăng nhập trước đó). Daemon không chạy thì lệnh tự gửi QR và chờ bạn quét. Mã hết hạn được thay mã mới tối đa 5 lần.

Phiên được mã hoá bằng `SESSION_ENC_KEY` rồi lưu trong database. Đổi khoá này thì phải quét lại. `ZALO_CREDENTIALS_FILE` chỉ dùng khi chạy thử: còn đặt biến đó thì lần khởi động sau vẫn đọc file, không đọc phiên vừa quét.

## API và key

Các lệnh `node dist/cli.js …` trong tài liệu này chạy bên trong container. Cài bằng Docker thì thêm phía trước: `docker compose exec gateway node dist/cli.js …`.

API nghe ở `API_HOST:API_PORT`, chạy chung tiến trình với listener. `GET /healthz` không cần key. Mọi đường `/v1` cần header `Authorization: Bearer <key>`.

Tạo key trong container. Key chỉ hiện một lần, database chỉ giữ mã băm:

```sh
node dist/cli.js key:create --name bao-cao --tags khach-hang,noi-bo
```

Quyền thêm khi tạo key: `--tasks` (đọc và ghi việc), `--tasks-read` (chỉ đọc việc), `--outbox` (nháp tin, bấm Gửi), `--transcribe` (chỉ cho app nhận giọng nói, đi với `--all`). Nút Gửi chỉ gửi thật khi gateway đặt `SEND_MODE=approve`; mặc định `off` thì trả 409 `send_disabled` (ADR-001 mục 6). `--events` (phát sự kiện), `--events-read` (đọc sự kiện, đăng ký webhook sự kiện), `--manage` (xin chạy việc nặng, kèm luôn `--outbox`); `--all` không tự bật ba quyền này. Key đang dùng cần thêm quyền thì `key:grant --name <app> --events` (không đổi giá trị key, không tắt quyền nào).

Các lệnh còn lại: `key:list`, `key:grant`, `key:revoke`, `tag:list`, `tag:add`, `tag:remove`, `tag:rule:add`, `tag:apply-rules`, `alias:add`. Gõ `node dist/cli.js` để xem tham số.

### Bảng route

Chi tiết từng route, tham số và mã lỗi ở [`openapi.yaml`](openapi.yaml).

| Route | Quyền | Việc |
|---|---|---|
| `GET /healthz` | không cần key | trạng thái listener và DB |
| `GET /v1/threads`, `GET /v1/threads/{id}` | đọc | danh sách cuộc chat, một cuộc chat kèm thành viên |
| `GET /v1/threads/{id}/messages`, `GET /v1/messages` | đọc | tin theo thời gian; mỗi tin có trường `file` |
| `GET /v1/messages/{msg_id}/file` | đọc | tải file, hình, video, tin thoại, gif khách gửi (gateway chuyển thẳng từ Zalo, không lưu, mặc định tối đa 2 GB) |
| `GET /v1/search` | đọc | tìm tin theo từ khoá |
| `GET /v1/people`, `GET /v1/people/{uid}` | đọc | người trong các cuộc chat thuộc phạm vi |
| `POST`, `GET /v1/webhooks`; `DELETE /v1/webhooks/{id}` | đọc (`--events-read` cho loại khác `message.created`) | đăng ký, xem, xoá webhook |
| `GET`, `POST /v1/tasks`; `PATCH /v1/tasks/{id}` | `--tasks-read` / `--tasks` | việc cần theo dõi |
| `GET`, `POST /v1/outbox`; `GET`, `PATCH /v1/outbox/{id}` | `--outbox` | nháp trả lời (chữ được rỗng nếu có file); `kind`, `options`: trả lời trích dẫn, @tên, định dạng, sticker, danh thiếp, link, chuyển tiếp, tin thoại, video |
| `POST /v1/outbox/{id}/files` (base64), `PUT /v1/outbox/{id}/files?filename=` (byte thô); `DELETE /v1/outbox/{id}/files/{file_id}` | `--outbox` | thêm, bỏ file của nháp: mọi loại trừ chương trình, tối đa 5 file; 100 MB khi có `OUTBOX_FILES_DIR`, không thì 20 MB mỗi file, 25 MB tổng |
| `POST /v1/outbox/{id}/reject` | `--outbox` | bỏ nháp |
| `POST /v1/outbox/{id}/send` | `--outbox` | gửi thật, chỉ khi `SEND_MODE=approve`, body `{"confirm": true}`, luôn do người bấm |
| `GET`, `POST /v1/actions`; `GET /v1/actions/{id}`; `POST /v1/actions/{id}/reject` | `--outbox` | nháp thao tác Zalo: bình chọn, nhắc hẹn, ghi chú nhóm, cảm xúc, thu hồi tin gateway gửi, ghim, tắt báo, lưu trữ, nhãn, tin nhắn nhanh, trả lời tự động |
| `POST /v1/actions/{id}/run` | `--outbox` | chạy thật, chỉ khi `SEND_MODE=approve`, body `{"confirm": true}`; gateway không tự chạy, app phải để người bấm. Việc nặng trả 202 và chờ chủ tài khoản đồng ý |
| `GET /v1/transcripts/pending`, `PUT /v1/messages/{id}/transcript` | `--transcribe` | app nhận giọng nói lấy tin thoại chờ nghe và ghi chữ, xem [stt](stt/README.md) |
| `POST /v1/confirmations` | `--manage` | app đang đọc bot Telegram chuyển lượt bấm nút xác nhận về gateway |
| `POST /v1/confirmations/answer` | không cần key, có chữ ký riêng | app cầu nối trả lời xác nhận khi `CONFIRM_CHANNEL=webhook` |
| `POST /v1/events` | `--events` | job phát sự kiện |
| `GET /v1/events`, `GET /v1/events/{id}` | `--events-read` | đọc sự kiện |

**Tin xếp cũ trước.** `/v1/messages` và `/v1/threads/{id}/messages` mặc định trả từ tin cũ nhất, nên chỉ gửi `limit=20` thì nhận 20 tin cũ nhất. Muốn 20 tin mới nhất thì thêm `order=desc`, khi đó `cursor` đi dần về tin cũ.

Đọc tin mới theo kiểu nối tiếp (để `order` mặc định): lưu `last_cursor` của lần đọc trước rồi gửi lại qua `cursor`. Còn `next_cursor` là `null` khi đã hết trang.

Webhook được ký bằng header `X-ZG-Signature: sha256=<HMAC của thân request>`. Hàng đợi nằm trong bộ nhớ, nên tiến trình khởi động lại thì tin đang chờ gửi bị mất. Bên nhận đọc bù qua `GET /v1/messages`.

## Giấy phép

[MIT](LICENSE). Phần mềm được cung cấp nguyên trạng, không bảo hành. Bạn tự chịu rủi ro khi dùng zca-js với tài khoản Zalo của mình.
