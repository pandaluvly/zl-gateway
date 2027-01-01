# Cài zl-gateway cho một người khác

Dùng khi chuyển giao gateway cho người khác, hoặc dựng thêm một bộ cho tài khoản Zalo khác. Người nhận sẽ có một gateway **riêng**, chạy tài khoản Zalo của chính họ.

## Không chuyển giao (NĐ 13/2023)
Những thứ sau là dữ liệu cá nhân hay khoá của chủ cũ. **Không** chép sang máy người mới, kể cả để “chạy thử”:
- database Postgres (tin, danh bạ, nháp, việc);
- phiên Zalo đã mã hoá và `SESSION_ENC_KEY`;
- key `zg_…`, secret webhook, token Telegram, token Claude, khoá Google;
- profile của chủ cũ (biến `JOBS_PROFILE`: giọng nhắn, tên công ty, nhãn).

Chỉ chuyển **code** (repo git). Người mới tự tạo mọi thứ còn lại.

## Cách nhanh
Trên một máy có Docker thì làm theo mục **Cài nhanh** trong [README](../README.md). Chỉ cần gateway thì không cần Telegram; muốn cả báo gấp, bản tin, bot thì chạy thêm `./setup.sh jobs`. Phần dưới dành cho người cài trên Coolify, hoặc cần job `sheet-daily`.

## 1. Chuẩn bị
- Một máy chạy 24/7: VPS hoặc máy luôn bật. Laptop hay gập máy thì listener mất kết nối, có thể sót tin trong lúc ngủ.
- Docker và Postgres 16. Trên Coolify: một app gateway (`Dockerfile` ở gốc repo), một app jobs (`consumers/Dockerfile`), một database.
- Bot Telegram riêng (BotFather) và id chat riêng của người mới. Chỉ bắt buộc khi chạy các job.
- Tài khoản Zalo của người mới. **Một tài khoản chỉ một listener:** không chạy gateway ở hai nơi cùng lúc, không mở chat.zalo.me trên trình duyệt khi gateway đang chạy.

## 2. Gateway
Biến môi trường (xem `.env.example`):

| Biến | Cách có |
|---|---|
| `DATABASE_URL` | database **mới, trống** |
| `SESSION_ENC_KEY` | `openssl rand -base64 32`, tạo mới |
| `API_HOST`, `API_PORT` | `0.0.0.0`, `8790` trong container |
| `SEND_MODE` | `off`. Đổi sang `approve` là quyết định riêng của chủ mới, sau khi đã thử kỹ |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | bot và chat của người mới (nhận mã QR, báo động) |
| `CONFIRM_CHANNEL` | `off`. Muốn dùng việc nặng thì đặt `telegram`, `webhook` hoặc `cli`; xem [cách xác nhận](tich-hop-su-kien.md#việc-nặng-chủ-tài-khoản-phải-đồng-ý) |
| `KUMA_PUSH_URL` | tuỳ chọn |
| `OUTBOX_FILES_DIR` | tuỳ chọn: thư mục trên volume để cất file chờ gửi (vd `/data/outbox-files`). Có thì gửi được file tới 100 MB; không có thì file nằm trong Postgres, tối đa 20 MB |
| `SEND_MAX_PER_DAY` | tuỳ chọn: trần tin gửi đi trong 24 giờ, mặc định 50, tối đa 100. Càng cao thì tài khoản càng dễ bị Zalo khoá. |
| `SEND_MAX_PER_10_MIN` | tuỳ chọn: trần tin gửi đi trong 10 phút, mặc định 10, tối đa 30. App gửi nhiều nơi nên tự giãn cách từng tin, đừng gửi dồn |
| `SEND_QUIET_GROUPS` | tuỳ chọn: id các nhóm quen vẫn gửi được dù 30 ngày qua không ai khác nhắn, cách nhau dấu phẩy. Chỉ áp cho nhóm, không áp cho chat riêng hay thao tác khác; các chốt còn lại giữ nguyên |
| `RECENT_INCOMING_CHECK` | tuỳ chọn: mặc định `on`, chỉ gửi tin và làm thao tác người khác thấy trong cuộc chat có người khác nhắn trong 30 ngày. Đặt `off` thì bỏ điều kiện này cho mọi cuộc chat, tài khoản dễ bị Zalo coi là spam hơn. Trần gửi và việc cần chủ tài khoản đồng ý vẫn giữ nguyên |
| `BANK_ACCOUNTS` | tuỳ chọn: tài khoản ngân hàng được phép gửi thẻ, dạng JSON như trong `.env.example`. `bank` là tên trong danh sách ngân hàng của zca-js (`ACB`, `BIDV`, `Vietcombank`…), `holder` viết hoa không dấu. Trống hay sai thì phần ngân hàng đóng |
| `MAX_DOWNLOAD_BYTES` | tuỳ chọn: trần tải hộ file khách gửi, mặc định 2 GB |

Chạy xong thì đăng nhập: trong container gõ `node dist/cli.js login:qr`, quét mã QR gửi về Telegram bằng app Zalo của người mới. Migration tự chạy lúc khởi động.

## 3. Nhãn chat
Job chỉ xét group có nhãn (chat riêng thì xét hết). Gắn nhãn cho group cần theo dõi:

```sh
node dist/cli.js tag:add --thread <thread_id> --tag <nhãn>
node dist/cli.js tag:list
```

## 4. Profile của chủ mới
Chép `consumers/profiles/mau.json` thành `consumers/profiles/<tên>.json` rồi sửa:
- `owner`: tên (ghi trong prompt và đánh dấu tin của chủ), cách bot gọi chủ (`anh`, `chị`), cách bot xưng (`em`), tên gọi thân mật nếu có (`alias`, để `null` nếu không);
- `scope_tags`: các nhãn group cần theo dõi;
- `digest_sections`, `weekly_sections`: mục trong bản tin sáng và tổng kết tuần;
- `quote`: nhãn, tên công ty và một câu giới thiệu công ty để xét khách hỏi giá (các trường ghi ở mục **Profile chủ hộp thư** của `consumers/README.md`); để `null` nếu không cần;
- `alert`: giờ bắt đầu và ngừng báo (`from_hour`, `to_hour`), số giờ chưa trả lời thì nhắc (`wait_hours`); bỏ trống thì 7, 23, 3;
- `reply_style`: giọng nhắn của chủ mới; để `null` thì nháp dùng giọng lịch sự mặc định;
- `sheet_daily`: nhãn, tên tab và câu dặn tóm tắt nếu muốn job `sheet-daily` ghi báo cáo hằng ngày vào Google Sheet; để `null` nếu không cần.

Đặt `JOBS_PROFILE=<tên>` cho app jobs. Không muốn đưa profile vào repo thì đặt thẳng JSON vào `JOBS_PROFILE` (chuỗi bắt đầu bằng `{`). Không đặt `JOBS_PROFILE` thì mọi job dừng và báo lỗi ở bước `profile`.

## 5. Key cho job
Trong container gateway, mỗi job một key (`consumers/README.md` ghi job nào dùng biến nào):

```sh
node dist/cli.js key:create --name jobs-alert  --all --tasks --outbox --events
node dist/cli.js key:create --name jobs-digest --all --tasks --events
node dist/cli.js key:create --name jobs-bot    --all --tasks --outbox --events
node dist/cli.js key:create --name jobs-weekly --all --tasks-read --events
```

Đặt key vào env app jobs, cùng `GATEWAY_URL`, `TELEGRAM_BOT_TOKEN`, `DIGEST_TELEGRAM_CHAT_ID`, `OWNER_UID` (uid Zalo của chủ mới: cột `zalo_uid` của bảng `accounts` sau khi đăng nhập), `OWNER_MENTION_NAMES`, `CLAUDE_CODE_OAUTH_TOKEN` (token `claude setup-token` của chủ mới). Lịch chạy từng job ghi ở `consumers/README.md`.

Job `sheet-daily` chỉ chạy khi profile có `sheet_daily` và đủ biến Google (`consumers/README.md`, mục `sheet-daily`). Không dùng thì không tạo Scheduled Task cho nó.

## 6. Nối thêm bên nhận
Hermes, chat khác hay app khác nối vào theo [tài liệu sự kiện](tich-hop-su-kien.md).

## 7. Kiểm sau khi cài
- `GET /healthz` trả `ok`, log listener báo đã kết nối.
- Nhắn thử một tin vào tài khoản Zalo mới, thấy tin trong `GET /v1/messages`.
- Chạy tay `telegram-digest` một lần, bản tin tới đúng Telegram của người mới, xưng hô đúng profile.
