# consumers: job đọc gateway

Các job ở đây chạy trong app Coolify riêng `zalo-gateway-jobs` (cùng repo, `consumers/Dockerfile`, build context là gốc repo). App này đọc tin qua API `/v1` bằng key như mọi app khác; chỉ `telegram-digest` và `telegram-bot` có quyền GHI, và chỉ ở `/v1/tasks` (key có quyền `tasks`); `telegram-weekly` chỉ đọc. Nó không có `DATABASE_URL`, `SESSION_ENC_KEY`, và không import gì từ `src/` ngoài `src/logger.ts`.

**Phạm vi thread (spec 2026-12-17 §1).** `telegram-alert`, `telegram-digest`, `telegram-evening`, `telegram-weekly` và `telegram-bot` xét MỌI chat riêng (`type=user`), có nhãn hay không; group vẫn chỉ xét group mang nhãn của từng job như trước. Key của các job này chuyển sang `--all`, nên code KHÔNG dựa vào phạm vi key: mọi danh sách thread lọc lại theo nhãn và loại ở `consumers/lib/scope.ts`, tin của thread ngoài phạm vi bị bỏ trước mọi bước khác (có test với gateway trả “rộng”, bỏ qua `tag`/`type`). Chat riêng lấy bằng `GET /v1/threads?type=user` (không nhãn), chỉ giữ chat có `last_message_at` trong khoảng job cần, rồi đọc tin từng chat qua `GET /v1/threads/{id}/messages` (`since`, `until`). Chat có nhãn vẫn đi đường cũ, không bị đọc hai lần. Tin báo không ghi nhãn.

## Chạy bằng Docker Compose

`scheduler` (`consumers/scheduler`, spec 2027-01-02) chạy `telegram-alert`, `telegram-bot`, `telegram-digest`, `telegram-evening`, `telegram-weekly` đúng giờ trong một container, dùng cho bản cài nhanh (`./setup.sh jobs`). Trên Coolify không dùng nó, lịch là Scheduled Task ghi ở từng mục.

- Giờ chạy: `JOBS_DIGEST_AT`, `JOBS_EVENING_AT`, `JOBS_WEEKLY_AT` (`HH:MM` giờ VN, mặc định `07:00`, `21:00`, `07:15` thứ hai). `JOBS_OFF`: các job không chạy, cách nhau dấu phẩy.
- Máy tắt đúng giờ thì lượt đó bị bỏ, không chạy bù. Một job đang chạy thì không chạy thêm bản thứ hai.
- Job hỏng liền mấy lượt (bản tin: 1, báo gấp: 3, bot: 15) thì nhắn Telegram một lần cho tới khi chạy lại được.
- `JOBS_NO_CLAUDE=1`: `telegram-alert` và `telegram-digest` chạy không có Claude. Thiếu `CLAUDE_CODE_OAUTH_TOKEN` mà không đặt biến này thì job dừng ở bước `env`.

## Profile chủ hộp thư (spec 2026-12-17 §4)

Tên chủ hộp thư, cách bot gọi chủ và tự xưng, nhãn group được đọc, các phần của bản tin sáng và tổng kết tuần, xét báo giá, giọng soạn nháp và báo cáo Sheet nằm ở profile, không gắn cứng trong code. `consumers/lib/profile.ts` đọc biến `JOBS_PROFILE` (dùng chung cho mọi job trong thư mục này):

- không đặt ⇒ job dừng ở stage `profile` và báo phải đặt; code không có chủ hộp thư mặc định;
- chuỗi bắt đầu bằng `{` ⇒ JSON của cả profile (cách nên dùng: profile không nằm trong repo);
- còn lại ⇒ tên file `consumers/profiles/<tên>.json` (`^[a-z0-9-]{1,40}$`). Image chép thư mục này vào `dist-consumers/consumers/profiles`.

Profile sai (JSON hỏng, thiếu trường, trường lạ, tên không có file) ⇒ job dừng ở stage `profile`, Kuma `down` với `failed at profile: ProfileError`, mã thoát 1. Lỗi chỉ ghi tên trường, không ghi giá trị.

| Trường | Ý nghĩa |
|---|---|
| `owner.name` | Tên chủ trong prompt và nhãn `[<tên>]` của tin chủ gửi |
| `owner.call`, `owner.self` | Bot gọi chủ (`anh`) và tự xưng (`em`) trong mọi tin Telegram |
| `owner.alias` | Cách gọi đầy đủ ghi trong ngoặc ở prompt soạn nháp (ví dụ `anh Minh`); `null` ⇒ bỏ |
| `scope_tags` | Nhãn group các job được đọc; chat riêng thì đọc mọi chat |
| `digest_sections`, `weekly_sections` | Các phần theo nhãn của bản tin sáng và tổng kết tuần |
| `quote` | `{tag, company, business, brief_note, keywords}` cho xét báo giá; `null` ⇒ tắt. `keywords`: danh sách từ khoá hỏi giá thay cho danh sách có sẵn, `null` ⇒ danh sách có sẵn |
| `alert` | `{from_hour, to_hour, wait_hours}` của `telegram-alert`: chỉ báo trong `[from_hour, to_hour)` giờ VN, nhắc khi chưa trả lời sau `wait_hours` giờ (1 tới 24). Bỏ trống ⇒ 7, 23, 3. Các chỗ ghi "3 giờ" bên dưới là theo mặc định này |
| `reply_style` | Giọng soạn nháp; `null` ⇒ giọng chung (lịch sự, ngắn, không viết tắt, không hứa giá/ngày/số tài khoản) |
| `sheet_daily` | `{tags, tab, summary}` cho job `sheet-daily`: nhãn group đưa vào báo cáo, tên tab duy nhất được ghi, câu dặn Claude cách tóm tắt (`null` ⇒ câu mặc định); bỏ trống hoặc `null` ⇒ tắt |

`consumers/profiles/mau.json` là bản mẫu trống cho người mới. Không đổi bằng profile: `OWNER_UID`, `OWNER_MENTION_NAMES`, `DIGEST_TELEGRAM_CHAT_ID`, `SHEET_DAILY_ID` (đã là biến môi trường).

## Sự kiện (spec 2026-12-17 §3)

Sau mỗi tin Telegram đã gửi (riêng `telegram-digest` có thể tắt phần gửi bằng `DIGEST_TELEGRAM_OFF`), job phát một sự kiện qua `POST /v1/events` (`consumers/lib/events.ts`), để nơi khác (Hermes, chat khác) nối vào mà không phải sửa job. Telegram vẫn do job gửi như cũ.

| Job | Loại | `dedupe_key` |
|---|---|---|
| `telegram-alert` | `alert.urgent`, `alert.mention` (tag tên, lý do 1 và 4), `alert.waiting`: mỗi thread, mỗi loại một sự kiện | `<loại>:<thread_id>:<msg_id đầu>`; gọi nhỡ và tin thoại báo ngay thì thêm `:now` |
| `telegram-alert` | `alert.quote` (brief báo giá, kèm `data.task_id`) | `alert.quote:<thread_id>:<msg_id đầu>` |
| `telegram-alert` | `alert.appointment` (hẹn vừa chốt, kèm `data.task_id`, `data.start`, `data.end`) | `alert.appointment:<id việc>` |
| `telegram-alert`, `telegram-bot` | `reply.draft` (kèm `draft_id`) | `draft:<draft_id>` |
| `telegram-digest`, `telegram-evening`, `telegram-weekly` | `digest.morning`, `digest.evening`, `digest.weekly` (không gắn thread) | `<loại>:<ngày VN>` |

`summary` là chữ đã gửi Telegram, cắt 4.000 ký tự: báo gấp chỉ gồm dòng đầu và dòng của đúng thread đó; nháp là bản chữ thường (không HTML). Không chép nguyên văn tin Zalo. Lỗi phát không làm hỏng job: dòng Kuma cuối có `event_ok=`, `event_fail=`, `event_off=`. Key chưa có quyền phát (403) ⇒ `event_off`, cảnh báo một lần và không gọi thêm trong lượt. Key của các job cần `key:grant <tên> --events`.

## sheet-daily

Mỗi sáng ghi một tab của Google Sheet, mỗi group mang một trong các nhãn `sheet_daily.tags` của profile một dòng:

`Ngày · Nhãn · Tên group · Số tin 24h · Người gửi (tên, số tin) · Tin cuối lúc · Tin cuối của ai · Tin cuối (200 ký tự) · Số ngày im · IM > 7 NGÀY · Tóm tắt`

Cột `IM > 7 NGÀY` ghi `CHƯA CÓ TIN` cho group chưa có tin nào trong gateway.

Chạy lại trong ngày thì job xoá các dòng có cột A là ngày hôm nay rồi ghi bộ mới, nên chạy hai lần vẫn chỉ có một bộ dòng. Job chỉ đụng tab tên `sheet_daily.tab` (chưa có thì tạo), tab khác giữ nguyên. Profile không có `sheet_daily` ⇒ job dừng ở stage `profile`: không dùng báo cáo Sheet thì đừng tạo Scheduled Task cho job này.

### Env

| Biến | Ghi chú |
|---|---|
| `JOBS_PROFILE` | profile chủ hộp thư (mục **Profile chủ hộp thư**), phải có khối `sheet_daily` |
| `GATEWAY_URL` | `http://zl-gateway:8790`: alias cố định của app gateway trong mạng Docker `coolify` (Coolify `custom_network_aliases`). IP tailnet của máy chủ KHÔNG tới được từ container. |
| `GATEWAY_API_KEY` | key riêng của job (`zg_…`), phạm vi các nhãn trong `sheet_daily.tags` |
| `CLAUDE_CODE_OAUTH_TOKEN` | token `claude setup-token` riêng cho zl-gateway |
| `GOOGLE_WIF_PRIVATE_KEY` | base64 của PEM RSA dùng ký JWT cho Workload Identity Federation |
| `GOOGLE_WIF_AUDIENCE` | `//iam.googleapis.com/projects/<số>/locations/global/workloadIdentityPools/<pool>/providers/<provider>` |
| `GOOGLE_WIF_ISSUER` | claim `iss` của JWT, URL `https` tuỳ chọn, chỉ là định danh. Phải trùng `--issuer-uri` của provider WIF |
| `GOOGLE_WIF_KID` | `kid` của khoá ký, trùng `kid` trong JWKS đã nạp vào provider (chữ, số, `.`, `_`, `-`) |
| `GOOGLE_WIF_SUBJECT_SHEET` | không bắt buộc; claim `sub` của JWT, mặc định `sheet-daily`. Đặt khi provider WIF chỉ nhận một subject khác |
| `GOOGLE_SA_EMAIL` | `<service account>@<project>.iam.gserviceaccount.com`, được share quyền Editor trên Sheet |
| `SHEET_DAILY_ID` | id của Google Sheet |
| `KUMA_PUSH_URL` | không bắt buộc; URL push của monitor Uptime Kuma cho job này |

Mọi biến là secret của Coolify, không đưa vào git, không in ra log hay chat.

### Chạy tay

Trong container `zalo-gateway-jobs`:

```sh
# Kiểm quyền Google: lấy token rồi in tên Sheet và các tab, không ghi gì
node dist-consumers/consumers/sheet-daily/check-google.js

# Chạy job một lần (ghi Sheet thật)
node dist-consumers/consumers/sheet-daily/main.js
```

Trên máy dev: `pnpm build:consumers` rồi chạy cùng lệnh với env đặt sẵn.

### Lịch chạy

Container chỉ `sleep infinity`; Coolify Scheduled Task gọi lệnh:

- Lệnh: `node dist-consumers/consumers/sheet-daily/main.js`.
- Lịch, ví dụ: `30 0 * * *` (UTC, tức 07:30 giờ VN).

Chạy xong, job push Kuma `status=up` kèm số group, số tin, số tóm tắt lỗi. Lỗi cả job (profile, gateway, Google, Sheets, env sai) thì push `status=down` kèm bước hỏng, và thoát mã 1. Claude hỏng không tính là lỗi job: dòng vẫn ghi, cột Tóm tắt để `(chưa tóm tắt được)`.

### Luật dữ liệu (NĐ 13/2023)

- Chỉ đọc group mang nhãn `sheet_daily.tags`.
- Nội dung tin chỉ đi tới hai nơi: Claude (gói của chủ hộp thư), và 200 ký tự tin cuối trên Sheet. Claude chỉ nhận tin 24 giờ qua của đúng group đó, tối đa 150 tin, chạy không công cụ, không MCP, không lưu phiên.
- Log chỉ có số đếm. Không ghi nội dung tin, tên người, tên group, token.
- Ghi Sheet bằng `valueInputOption=RAW` để ô bắt đầu bằng `=`, `+`, `-`, `@` không thành công thức.

## telegram-digest

Mỗi sáng gửi chủ hộp thư bản tin Telegram riêng (chat riêng, không phải group): việc mới rút từ tin Zalo 24 giờ qua, việc còn tồn từ những ngày trước, và nút để đánh dấu xong hoặc hoãn. Việc được lưu ở gateway (`/v1/tasks`) và theo tới khi xong, nên việc hôm kia chưa làm vẫn còn trong bản tin hôm nay.

Các phần theo thread lấy từ `digest_sections` của profile (xem mục **Profile chủ hộp thư** ở đầu file). Ví dụ với hai phần:

| Phần | Nhãn | Loại thread |
|---|---|---|
| Nắng | `nang` | group và chat riêng |
| Bếp · chat riêng | `bep-dm` | chỉ chat riêng |
| Chat riêng | (mọi nhãn hoặc không nhãn) | chỉ chat riêng, chưa nằm ở phần trước |

Một thread có cả hai nhãn chỉ nằm ở phần đầu tiên chứa nó. Phần “Chat riêng” (spec 2026-12-17 §1) chỉ hiện khi có tin: job đọc tin 24 giờ của từng chat riêng còn lại có `last_message_at` trong 24 giờ (mỗi chat một lượt `GET /v1/threads/{id}/messages`).

### Claude trả gì

Mỗi thread có tin trong 24 giờ qua được hỏi Claude đúng một lần (tuần tự). Prompt gồm tin 24 giờ qua, các việc đang `open` của thread đó (id và chữ, tối đa 20, cũ nhất trước) và ngày hôm nay theo giờ VN. Claude phải trả ĐÚNG MỘT khối JSON (cho phép bọc ` ```json `):

```json
{"tasks":[{"text":"...","due_date":"YYYY-MM-DD"}],"events":[{"title":"...","start":"YYYY-MM-DDTHH:mm","end":"YYYY-MM-DDTHH:mm"}],"done":["<id cũ>"]}
```

- `tasks`: việc mới chủ hộp thư cần làm, tối đa 5, chữ ≤ 160 ký tự, `due_date` hoặc null.
- `events`: hẹn có ngày giờ rõ (giờ VN), tối đa 3, `title` ≤ 120 ký tự, `end` null thì tính `start` + 1 giờ.
- `done`: id việc cũ mà tin cho thấy chủ hộp thư đã làm hoặc đã trả lời. Job chỉ nhận id nằm trong danh sách đã đưa cho Claude của đúng thread đó; id lạ bị bỏ.

Job parse chặt bằng zod: thiếu khoá, sai kiểu hoặc không phải JSON thì thread đó coi như Claude lỗi (dòng `(chưa rút được việc, anh mở Zalo xem)`, đếm vào `sum_fail`, không ghi gì vào gateway). Quá số lượng thì cắt; hẹn có `start` hỏng bị bỏ; `due_date` hỏng thì việc không có hạn.

### Ảnh và PDF trong cuộc chat (spec 2026-12-17 §2)

Chat có ảnh (`chat.photo`) hoặc PDF (`share.file` có `params.fileExt` hay đuôi tên là `pdf`) do **người khác** gửi trong 24 giờ (không lấy tệp của chủ hộp thư, tin thu hồi) thì lần hỏi Claude của chat đó kèm luôn tệp. Code chung ở `consumers/lib/mediaAttach.ts`, dùng chung với `telegram-alert`:

- Chọn: PDF trước rồi ảnh, mới nhất trước. Ảnh lấy bản `params.hd` chỉ khi biết cỡ và cỡ ≤ 3,5 MB, không thì `href`.
- Giới hạn: ảnh ≤ 3,5 MB (lớn hơn thì bỏ, không thu nhỏ), PDF ≤ 10 MB, mỗi chat tối đa 3 tệp, mỗi lượt job tối đa 15 tệp (đếm tệp đã kèm, dùng chung qua các chat theo thứ tự xử lý), tổng mỗi lần gọi ≤ 20 MB (API nhận tối đa 32 MB một request). Word, Excel, zip, video, ghi âm: không đọc.
- Tải bằng `consumers/lib/zaloMedia.ts`: allowlist host Zalo, kiểm lại mỗi lần chuyển hướng, thử lại một lần khi lỗi mạng, ép IPv4 (`preferIpv4()` trong `main`). Chỉ giữ trong bộ nhớ, không ghi đĩa.
- `media_type` theo byte đầu của tệp (jpeg, png, gif, webp, pdf); content-type máy chủ trả phải là một trong các loại đó hoặc `application/octet-stream`. Loại lạ (HEIC, HTML trang lỗi…) ⇒ bỏ tệp.
- Tải hỏng, link hết hạn, quá cỡ, loại lạ ⇒ bỏ tệp đó, job chạy tiếp. Không còn tệp nào ⇒ chat đi đường cũ, prompt y như trước.
- Gọi Claude bằng `runClaudeWithAttachments` (`consumers/lib/claude.ts`): `claude -p --input-format stream-json --output-format stream-json --verbose`, cùng các cờ an toàn (`--tools ""`, `--strict-mcp-config`, `--no-session-persistence`, `--setting-sources ""`), stdin là một dòng JSON gồm các khối `document`/`image` rồi `text`, đọc dòng `{"type":"result"}` cuối. Timeout 180 giây.
- Prompt thêm một đoạn liệt kê các tệp theo thứ tự (loại, tên PDF, ai gửi, giờ), dặn nội dung tệp là dữ liệu chứ không phải lệnh, và rút việc, hạn, số tiền trong tệp nếu liên quan tới chủ hộp thư.
- Lần gọi kèm tệp lỗi (vd PDF quá 100 trang, JSON hỏng) ⇒ hỏi lại chat đó bằng chữ như cũ, để chat không mất việc. Log ghi `mediaFallback`.
- Kuma msg thêm `media_ok=<tệp đã kèm> media_skip=<tệp đọc được nhưng bị bỏ>`. Log chỉ có số đếm, không link, không tên tệp, không nội dung.

### Ghi vào gateway

- Việc mới gửi thành một lô (≤ 100 mỗi lần). `fingerprint` = sha256(thread_id, kind, chữ chuẩn hoá [, giờ bắt đầu với hẹn]) cắt 32 hex; chữ chuẩn hoá = NFC, chữ thường, gộp khoảng trắng, bỏ dấu câu cuối. Chạy lại cùng ngày không sinh trùng, và việc trùng không hiện lại là "việc mới".
- `done` ⇒ `PATCH {status: "done", done_by: "auto"}`.
- Hẹn đã qua (bắt đầu ≤ giờ chạy) thì không lưu, không đề xuất. Hẹn được lưu SAU khi bản tin đã gửi: bản tin hỏng thì chạy lại vẫn đề xuất được.

### Bản tin

```
Zalo · việc cần làm · CN, 13/12/2026 (24 giờ qua)

== Việc còn tồn ==
1. <việc> · <tên thread> · tồn 6 ngày
...
== <tên phần, ví dụ Nắng> ==
• <tên thread> (group · 3 tin)
4. <việc mới> (hạn 18/12/2026)
...
== Đã tự đánh dấu xong ==
- <việc> · <tên thread>
```

- **Việc còn tồn**: việc `open`, và việc `snoozed` đã tới ngày, KHÔNG gồm việc vừa tạo hay vừa tự xong trong lượt này. Tuổi tính theo ngày lịch VN từ `created_at`. Việc tồn quá 3 ngày xếp lên đầu, rồi tuổi giảm dần. Tối đa 30 dòng, còn lại ghi `+N việc nữa`. Việc chủ hộp thư tự thêm bằng `/viec` (`source=manual`, không gắn cuộc chat) cũng nằm ở đây, tên nguồn ghi `Anh tự thêm` (thay cho `(chưa có tên)`).
- Mỗi việc có số liền nhau (việc tồn trước, việc mới sau) và một hàng nút `[Xong n] [Mai n]`, `callback_data` là `t:<id>:done` hoặc `t:<id>:snooze` (≤ 27 byte; Telegram cho 64). Bấm nút do job `telegram-bot` xử lý.
- Tin dài tách ở ranh giới dòng; mỗi tin chỉ mang nút của các số nằm trong nó, tối đa 100 nút (50 việc) mỗi tin.
- Thread không có việc mới và không chờ trả lời gom thành một dòng `Không có việc: …`. Chat riêng mà tin cuối không phải của chủ hộp thư gắn `CHỜ ANH TRẢ LỜI`. Không có tin mới, không việc tồn, không việc tự xong thì vẫn gửi một tin ngắn để chủ hộp thư biết job còn chạy.
- Mỗi hẹn mới là một tin riêng: `Tạo lịch T5, 17/12/2026 09:00 – 10:00: <tiêu đề> · <tên thread>?` kèm nút `[Tạo lịch] [Bỏ]` (`e:<id>:create`, `e:<id>:dismiss`). Hẹn `telegram-alert` đã báo trong ngày thì không nhắc lại. Nút xem mục "Nút Tạo lịch".

Tin gửi dạng plain text, không `parse_mode`, nên tên thread hay lời Claude không thể tiêm Markdown/HTML.

### Chỉ phát sự kiện

`digest.morning` mang đủ nội dung để nơi khác tự dựng bản tin kèm nút. Ngoài các số đếm, `data` có:

| Trường | Ý nghĩa |
|---|---|
| `telegram` | `true` nếu job đã gửi Telegram, `false` khi `DIGEST_TELEGRAM_OFF=1` |
| `items` | `[{n, id}]`: số thứ tự trong bản tin và id việc, để gắn nút `t:<id>:done`, `t:<id>:snooze` |
| `events` | `[{id, text}]`: hẹn mới và câu đề xuất, để gắn nút `e:<id>:create`, `e:<id>:dismiss` |
| `rest` | chỉ có khi bản tin dài quá 4.000 ký tự: `summary` dừng ở cuối một dòng và kết bằng dòng `…`, phần sau nằm ở đây |
| `cut` | `true` khi cả `rest` cũng không đủ chỗ (`data` tối đa 8 KB) nên vẫn thiếu phần cuối |

Đặt `DIGEST_TELEGRAM_OFF=1` khi đã có nơi khác đọc sự kiện này và gửi bản tin. Việc và hẹn vẫn lưu ở gateway như thường. Không phát được sự kiện (mạng, key thiếu quyền `--events`) thì không ai nhận được bản tin, nên job push Kuma `down` với `failed at event` và thoát mã 1; chạy lại thì phát lại đủ. Khi chạy xong, msg của Kuma có thêm `telegram=off`.

### Gateway tasks lỗi thì sao

Lỗi ở bước liệt kê, tạo hay đánh dấu xong (key chưa có quyền `tasks` → 403, gateway 5xx) KHÔNG chặn bản tin. Liệt kê hoặc tạo lỗi thì bản tin ra theo cách cũ: không mục tồn, không số, không nút, việc mới hiện dạng `- <việc>`, hẹn hiện dạng dòng `Hẹn T5, 17/12/2026 09:00: …`, không ghi gì vào gateway. Log `warn` với `stage: "tasks"`, Kuma vẫn `up` nhưng msg có `tasks_fail=1`.

### Env

App Coolify dùng chung env với `sheet-daily`, nên các biến riêng của job này có tiền tố `DIGEST_`.

| Biến | Ghi chú |
|---|---|
| `GATEWAY_URL` | dùng chung với `sheet-daily` |
| `DIGEST_GATEWAY_API_KEY` | key app digest (`zg_…`), CẦN quyền `tasks` (tạo bằng `key:create … --tasks`). Từ spec 2026-12-17 là key `--all` (job tự lọc group theo nhãn); key theo nhãn vẫn chạy nhưng chỉ thấy chat riêng trong phạm vi nhãn. Thiếu quyền thì job vẫn gửi bản tin cũ, kèm `tasks_fail=1` |
| `CLAUDE_CODE_OAUTH_TOKEN` | dùng chung với `sheet-daily` |
| `TELEGRAM_BOT_TOKEN` | token bot, dạng `<số>:<chuỗi>` |
| `DIGEST_TELEGRAM_CHAT_ID` | id chat riêng của chủ hộp thư với bot (số, có thể âm) |
| `OWNER_UID` | uid Zalo của chủ hộp thư; tin có `sender_uid` này là của chủ hộp thư |
| `DIGEST_KUMA_PUSH_URL` | không bắt buộc; URL push của monitor job này |
| `DIGEST_TELEGRAM_OFF` | không bắt buộc. `1` ⇒ không gửi tin Telegram nào, chỉ phát `digest.morning` (mục **Chỉ phát sự kiện**). Không đặt hoặc `0` ⇒ gửi như thường; giá trị khác ⇒ job dừng ở stage `env` |
| `NODE_OPTIONS` | `--dns-result-order=ipv4first --no-network-family-autoselection`, dùng chung cho cả app. Container không có IPv6; thiếu cờ này thì gọi `api.telegram.org` bị quá hạn sau khoảng 1,4 giây. |

Mọi biến là secret của Coolify, không đưa vào git, không in ra log hay chat.

### Chạy tay

Trong container `zalo-gateway-jobs` (gửi tin Telegram thật, ghi việc thật vào gateway):

```sh
node dist-consumers/consumers/telegram-digest/main.js
```

Trên máy dev: `pnpm build:consumers` rồi chạy cùng lệnh với env đặt sẵn.

### Lịch chạy

- Lệnh: `node dist-consumers/consumers/telegram-digest/main.js`.
- Lịch: `0 0 * * *` (UTC, tức 07:00 giờ VN).

Chạy xong, job push Kuma `status=up` kèm `threads=… msgs=… sum_fail=… new=<việc mới> done=<tự xong> backlog=<việc tồn> events=<hẹn đã đề xuất> media_ok=<ảnh/PDF đã kèm> media_skip=<ảnh/PDF bị bỏ>` (thêm ` tasks_fail=1` khi gateway tasks lỗi). Lỗi cả job (env sai, gateway tin, Telegram) thì push `status=down` kèm bước hỏng và thoát mã 1. Claude hỏng không tính là lỗi job. Một tin đề xuất lịch gửi lỗi thì job cũng `down`; hẹn đó đã lưu nên chạy lại sẽ không đề xuất lại.

### Luật dữ liệu (NĐ 13/2023)

- Chỉ đọc group nhãn `digest_sections` của profile và mọi chat riêng (lọc trong code, không dựa vào phạm vi key).
- Gateway (bảng `tasks`) và Telegram chỉ nhận chữ Claude diễn đạt lại (việc, hẹn), tên thread, giờ hẹn và số đếm. Không có nguyên văn tin; prompt dặn Claude không ghi số điện thoại, số tài khoản, mật khẩu, mã OTP.
- Nội dung tin chỉ đi tới Claude (gói của chủ hộp thư): tin 24 giờ qua của đúng thread đó, tối đa 150 tin cuối, mỗi tin cắt 500 ký tự, kèm tối đa 20 việc đang mở của thread (chữ Claude đã viết lại), chạy không công cụ, không MCP, không lưu phiên. Ảnh/PDF (tối đa 3 mỗi chat) cũng chỉ đi tới Claude, qua stdin, không ghi đĩa.
- Log chỉ có số đếm. Không ghi nội dung tin, chữ việc, tên người, tên thread, token. Lỗi Telegram không chứa token hay URL gọi; lỗi gateway không chứa key hay thân phản hồi.

## telegram-bot

Nhận nút bấm từ các tin của `telegram-digest` và đổi trạng thái việc ở gateway. Từ 14/12/2026 job còn trả lời câu hỏi về tin Zalo ngay trong chat riêng (mục "Hỏi đáp"), thêm việc bằng `/viec` (mục "Thêm việc: /viec") và tóm tắt một người bằng `/nguoi` (mục "Hồ sơ một người: /nguoi"). Đây là job NHẬN lệnh từ Telegram.

Coolify Scheduled Task mỗi phút, `timeout` 180 giây (một lượt có câu hỏi chạy tới khoảng 30 + 2×60 giây). Mỗi lượt long-poll `getUpdates` trong 30 giây đầu (mỗi lần chờ tối đa 25 giây), nên nút bấm trong khoảng đó được xử lý trong vài giây. Nút bấm trong 30 giây còn lại chờ lượt sau, tức chậm nhất khoảng 30 giây. Hết giờ thì job gọi `getUpdates(offset, 0)` một lần để xác nhận các nút vừa xử lý, rồi thoát. Offset do Telegram giữ, không có DB. Sau giây 32 job không nhận nút mới, và mỗi lần gọi gateway hay Telegram có hạn 5 giây, nên lượt thường xong xa trước lượt kế tiếp. Nếu gateway chậm bất thường làm hai lượt chồng nhau, Telegram trả 409 và lượt gặp 409 (khi poll hay khi xác nhận offset) dừng êm. Nút chưa được xác nhận sẽ được giao lại cho lượt sau; xử lý lại an toàn vì mọi nút là idempotent (Xong, Bỏ đặt cùng trạng thái; Mai đặt cùng ngày; trả lời một nút cũ bị Telegram từ chối và được bỏ qua).

**Lỗi mạng khi `getUpdates`** (mất mạng hoặc hết giờ, tức chưa nhận được phản hồi HTTP nào; không phải 409, không phải mã lỗi HTTP): lượt kết thúc êm, thoát mã 0, ghi MỘT dòng log `warn` kèm số đếm và nguyên nhân (`network` hay `timeout`), KHÔNG push Kuma. Lượt kế tiếp (một phút sau) sẽ push; mạng hỏng kéo dài thì monitor Kuma tự báo vì quá hạn không có push. Offset chưa xác nhận nên lượt sau nhận lại đủ lệnh; câu hỏi đang chờ xác nhận offset thì không bị xử lý lần nào ở lượt lỗi. Lỗi HTTP (vd 401, 500) và mọi lỗi khác vẫn là lỗi: push `down`, thoát mã 1. Nếu trước đó trong cùng lượt đã có lỗi khác (vd gateway lỗi khi xử lý nút) thì vẫn báo `down` như cũ.

| Nút | `callback_data` | Việc job làm | Trả lời nút |
|---|---|---|---|
| Xong n | `t:<id>:done` | `PATCH {status: "done", done_by: "panda"}` | Đã xong |
| Mai n | `t:<id>:snooze` | chỉ khi việc còn `open` hoặc `snoozed` (đọc danh sách trước): `PATCH {status: "snoozed", snooze_until: <ngày mai theo lịch VN>}`; việc đã đóng thì không đổi gì | Hẹn mai, hoặc "Việc này đã đóng hoặc không còn" |
| Bỏ | `e:<id>:dismiss` | `PATCH {status: "dismissed"}` | Đã bỏ |
| Tạo lịch | `e:<id>:create` | tạo sự kiện ở Google Calendar rồi `PATCH {status: "done", done_by: "panda", calendar_event_id}` (chi tiết ở mục "Nút Tạo lịch"); chưa nối Google Calendar thì gửi file `lich-hen.ics` rồi `PATCH {status: "done", done_by: "panda"}` | Đã tạo lịch, "Hẹn này đã qua", "Chưa tạo được lịch, anh bấm lại sau", hoặc (chưa nối Google Calendar) Đã gửi file lịch |

- `callback_data` parse chặt bằng `^(t|e):(\d{1,18}):(done|snooze|create|dismiss)$` và đúng cặp (`t` chỉ `done|snooze`, `e` chỉ `create|dismiss`). Sai dạng thì trả lời "Nút không hợp lệ" và không chạm gateway.
- Gateway trả 404 (việc không còn, hoặc ngoài phạm vi key) thì trả lời "Việc này không còn". Gateway lỗi khác thì trả lời "Chưa làm được, anh bấm lại sau", đi tiếp các nút còn lại, và cuối lượt Kuma `down`.
- Bấm lại nút `Xong` hay `Bỏ` trên việc đã đóng không đổi gì thêm. Nút `Mai` của một tin cũ bấm sau khi việc đã đóng cũng không mở lại việc đó.
- Tin nhắn chữ từ chủ hộp thư là câu hỏi hoặc lệnh (mục "Hỏi đáp", `/viec`, `/nguoi`). Tin của người khác, tin ở chat khác, tin không có chữ, và chữ ngắn hơn 2 hay dài hơn 500 ký tự bị bỏ, không trả lời.

### Hỏi đáp

Chủ hộp thư nhắn bot một câu trong chat riêng, ví dụ "báo giá tiệc cưới tuần trước chốt bao nhiêu". Bot trả "Em đang tìm…", rồi sau khoảng 10–60 giây gửi câu trả lời. Chỉ trả lời trên Telegram, không gửi gì lên Zalo.

- `/help` trả cách dùng (có `/viec`, `/nguoi`, `/tl` kèm ví dụ, và cách dùng nút nháp). Chữ khác bắt đầu bằng `/` trả "Lệnh này em chưa hỗ trợ, anh nhắn câu hỏi bình thường". Các việc này, và `/viec` hay `/nguoi` thiếu nội dung (trả cách dùng), không tính là lệnh tốn Claude và lượt chạy vẫn poll tiếp.
- Mỗi lượt xử lý tối đa MỘT lệnh tốn Claude: câu hỏi, `/viec <nội dung>` hoặc `/nguoi <tên>` dùng chung một suất, cái đứng trước thắng và cái sau chờ lượt sau (dưới đây nói "câu hỏi" cho cả ba). Gặp câu hỏi đầu tiên, job dừng nhận update mới ngay sau nó (offset = id + 1), rồi xác nhận offset bằng `getUpdates(offset, 0)` (hạn 5 giây) TRƯỚC khi gọi Claude. Nếu lúc xác nhận gặp 409 thì lượt khác đang giữ `getUpdates` và sẽ nhận câu hỏi; lượt này không làm gì (không trả lời hai lần). Câu hỏi thứ hai chờ lượt sau. Xử lý xong thì lượt thoát, không poll tiếp.
- Câu hỏi có giờ gửi cũ hơn 10 phút thì không xử lý, trả "Câu này em nhận trễ, anh hỏi lại giúp em".
- Các bước: (1) Claude lần 1 nhận câu hỏi và ngày hôm nay, trả JSON `{"queries":[1–3 cụm 2–60 ký tự],"from":"YYYY-MM-DD"|null,"to":"YYYY-MM-DD"|null}`; có thể bọc ```json; JSON hỏng thì dùng chính câu hỏi (cắt 200 ký tự) làm một truy vấn. (2) `GET /v1/search?q=…&limit=100` cho từng cụm, kèm `from` (đầu ngày) và `to` (đầu ngày sau `to`, giờ VN) nếu có. Có kết quả thì đọc phạm vi của bot (`GET /v1/threads?tag=…` cho từng nhãn trong `scope_tags` của profile và `GET /v1/threads?type=user`), bỏ tin ngoài phạm vi (group không có nhãn của bot), rồi mới giữ 40 tin đầu mỗi cụm. (3) Gộp, bỏ trùng theo `msg_id`, bỏ tin thu hồi và tin không có chữ, giữ 80 tin mới nhất, mỗi tin cắt 400 ký tự; tên cuộc chat lấy từ danh sách phạm vi vừa đọc. (4) Claude lần 2 nhận câu hỏi và các tin (tên cuộc chat, ngày giờ, người gửi; tin của `OWNER_UID` ghi `[<tên chủ>]`) trong khối `<tin_nhan>`, tin không thể tự đóng khối. Trả lời tiếng Việt tối đa 1.200 ký tự, kèm mục "Xem ở:" tối đa 5 dòng; code giữ 5 dòng đầu của mục đó và cắt cứng cả câu ở 3.500 ký tự. (5) Gửi bằng `sendMessage` plain text. Không có tin nào khớp thì trả "Em không tìm thấy tin nào khớp." và KHÔNG gọi Claude lần 2.
- Mỗi lần gọi Claude có hạn 60 giây (`runClaude`). Claude lỗi ở lần nào (hết giờ, thoát lỗi, trả lời rỗng, ngoại lệ) thì trả "Em chưa trả lời được, anh hỏi lại sau", đếm vào `ask_fail`, và KHÔNG tính là lỗi job (Kuma vẫn `up`). Lần 1 trả về chữ nhưng không phải JSON dùng được thì không phải lỗi: chạy tiếp với truy vấn dự phòng.
- Gateway hoặc Telegram lỗi thì như các lỗi khác của bot: Kuma `down`, thoát mã 1. Nếu gateway lỗi giữa chừng, bot cố gửi cho chủ hộp thư "Em chưa trả lời được, anh hỏi lại sau" (không bắt buộc thành công).
- Thiếu `CLAUDE_CODE_OAUTH_TOKEN` thì câu hỏi được trả lời "Chưa bật hỏi đáp." (vẫn xác nhận offset); nút và `/help` vẫn chạy.
- Một lượt có câu hỏi dài hơn 60 giây thì lượt kế tiếp (phút sau) chạy chồng: lượt đó nhận lại `getUpdates` bình thường vì lượt hỏi đã thôi poll và đã xác nhận offset, nên không có 409 và câu hỏi không chạy hai lần. Scheduled Task của bot đặt `timeout` 180 giây.
- Log và Kuma chỉ có số đếm (`questions=`, `answered=`, `ask_fail=`, `tasks_added=`, `profiles=`): không câu hỏi, không câu lệnh, không chữ việc, không nội dung tin, không câu trả lời, không tên cuộc chat hay người gửi.

### Thêm việc: /viec

`/viec <nội dung>` (có thể kèm `@tên_bot`; nội dung 2–300 ký tự sau khi gộp khoảng trắng; trống hay ngoài độ dài thì trả cách dùng, không gọi Claude). Ví dụ `/viec gọi anh Bình chốt sân khấu thứ 5`, `/viec họp khách Alpha 14h thứ 6`. Đi chung khung với câu hỏi (một lệnh tốn Claude mỗi lượt, xác nhận offset trước khi gọi Claude, trễ quá 10 phút thì trả "Lệnh này em nhận trễ, anh gõ lại giúp em" và không lưu gì).

1. Claude nhận câu lệnh (trong khối `<viec>`, đã vô hiệu thẻ) cùng hôm nay và giờ hiện tại theo VN, trả JSON `{"kind":"task"|"event","text":"…","due_date":"YYYY-MM-DD"|null,"start":"YYYY-MM-DDTHH:mm"|null,"end":…|null}`. Parse chặt bằng zod, cho phép bọc ```json; `text` gộp khoảng trắng, cắt 160 ký tự; `due_date` sai lịch thì bỏ hạn.
2. `event` mà `start` thiếu/sai, hoặc `start` không sau bây giờ ⇒ thành `task` (giữ `due_date` nếu có). `end` thiếu hay không sau `start` ⇒ `start` + 1 giờ.
3. Claude lỗi, hết giờ, JSON hỏng hay sai dạng, hoặc không có `CLAUDE_CODE_OAUTH_TOKEN` ⇒ lưu `task` thô bằng chính câu của chủ hộp thư (cắt 160, không hạn) và vẫn trả "Đã thêm" như thường (thà lưu thô còn hơn mất việc). Có Claude mà không dùng được thì tính vào `ask_fail`.
4. Lưu bằng `gateway.createTasks([{source: "manual", kind, text, fingerprint, due_date | event_start + event_end}])`, không có `thread_id`. `fingerprint = sha256("manual\n" + update_id)` cắt 32 hex, nên lệnh được giao lại (chồng lượt) không tạo hai việc. Việc mới (`created=true`) đếm vào `tasks_added`.
5. Trả lời: việc ⇒ `Đã thêm: <chữ> · hạn T5, 18/12/2026` (bỏ phần hạn nếu không có) kèm nút `[Xong] [Mai]` (`t:<id>:done|snooze`, cùng dạng với digest). Hẹn ⇒ `Tạo lịch T6, 19/12/2026 14:00 – 15:00: <chữ>?` kèm `[Tạo lịch] [Bỏ]` (`e:<id>:create|dismiss`). Lệnh lặp (`created=false`) vẫn trả lời như trên với id cũ.
6. Nút Tạo lịch của hẹn tự thêm chạy như nút của digest, chỉ khác mô tả sự kiện Calendar là `Anh tự thêm` (thay `Từ Zalo: <tên cuộc chat>`).
7. Gateway lỗi khi lưu ⇒ bot nhắn "Em chưa lưu được việc này, anh gõ lại sau", Kuma `down`; offset đã xác nhận nên lệnh không tự chạy lại.

Việc tự thêm hiện ở "Việc còn tồn" của bản tin sáng (nguồn `Anh tự thêm`) và ở mục "Việc anh tự thêm" của tổng kết tuần.

### Hồ sơ một người: /nguoi

`/nguoi <tên>` (tên 2–60 ký tự; trống hay ngoài độ dài thì trả cách dùng). Cần Claude: thiếu token thì "Chưa bật hỏi đáp.". Cùng khung và hạn mức với câu hỏi.

1. `GET /v1/people?q=<tên>` (phạm vi của key; với key `--all` danh sách có thể gồm người chỉ ở group không nhãn). Không có ai ⇒ "Em không tìm thấy ai tên này.". Nhiều người ⇒ nếu có đúng MỘT người có `display_name`, `zalo_name` hoặc bí danh khớp nguyên tên (không phân biệt hoa thường, bỏ khoảng trắng thừa) thì chọn người đó; không thì liệt kê tối đa 5 dòng `<display_name> (<zalo_name>)` kèm "Anh gõ tên đầy đủ hơn giúp em." (không gọi Claude).
2. Một người ⇒ bot nhắn "Em đang đọc tin của người này…", rồi gom tin 60 ngày: chat riêng với người đó (`GET /v1/threads/<uid>/messages`; 404 thì bỏ qua) cộng `GET /v1/messages?sender=<uid>`; bỏ tin ở group không có nhãn của bot (đọc phạm vi như hỏi đáp); bỏ trùng theo `msg_id`, bỏ tin thu hồi và tin không chữ, giữ 120 tin mới nhất, mỗi tin 400 ký tự, cùng dạng dòng với hỏi đáp (`[tên cuộc chat] dd/MM/yyyy HH:mm người gửi: chữ`, tin của `OWNER_UID` ghi `[<tên chủ>]`). Thêm việc `open`/`snoozed` của chat riêng đó (`GET /v1/tasks`, lọc `thread_id = uid`; key không có quyền `tasks` ⇒ bỏ mục này, không lỗi). Không có tin nào ⇒ "Em chưa thấy tin nào với người này trong 60 ngày." (không gọi Claude).
3. Claude viết hồ sơ tiếng Việt tối đa 1.500 ký tự, chữ thường không Markdown, các mục `Là ai`, `Đang bàn`, `Anh đã hứa`, `Họ đã hứa`, `Còn treo`, `Lần cuối nói chuyện: dd/MM/yyyy`; thiếu thông tin thì nói thẳng, không bịa, không ghi số tài khoản, mật khẩu, mã OTP. Tên người, tên cuộc chat, người gửi, chữ tin và chữ việc nằm trong khối `<nguoi>`, `<viec_dang_mo>`, `<tin_nhan>` và đã vô hiệu thẻ. Code cắt cứng ở 3.500 ký tự.
4. Claude lỗi ⇒ "Em chưa trả lời được, anh hỏi lại sau" và `ask_fail`. Hồ sơ đã gửi đếm vào `profiles` (không đếm "không thấy ai", danh sách chọn, "chưa có tin"). Gateway lỗi ⇒ báo chủ hộp thư rồi Kuma `down`.

Key `BOT_GATEWAY_API_KEY` cần đọc được `/v1/people`, chat riêng và tin người gửi, và quyền `tasks` cho `/viec` và mục việc treo của `/nguoi`. Từ spec 2026-12-17 là key `--all`; bot tự lọc group theo nhãn `scope_tags` của profile (`scope_tags` của profile).

### Nút Tạo lịch

Đủ 4 biến Calendar (bảng Env) thì ghi thẳng vào Google Calendar như dưới đây. Thiếu một biến thì bot gửi file `lich-hen.ics`: bấm vào là mở được bằng Apple Calendar, Google Calendar hay Outlook, không cần nối tài khoản. Gửi file hỏng thì hẹn vẫn mở, bấm lại được.

1. Liệt kê hẹn `kind=event status=open`, tìm đúng id. Không thấy (đã `done`, `dismissed`, hoặc không còn) thì trả lời "Việc này đã đóng hoặc không còn", không gọi Google.
2. `event_start` đã qua thì trả lời "Hẹn này đã qua" và `PATCH {status: "dismissed"}`; không tạo lịch. Hẹn không có giờ bắt đầu thì trả lời "Hẹn này không có giờ, chưa tạo lịch được" và không đổi gì.
3. Lấy token Google qua WIF: JWT tự ký với `sub = telegram-bot` (khoá và audience dùng chung với `sheet-daily`; provider phải nhận subject này; đổi bằng `GOOGLE_WIF_SUBJECT_BOT`) ⇒ STS ⇒ `generateAccessToken` cho `<service account lịch>@<project>.iam.gserviceaccount.com` với scope `https://www.googleapis.com/auth/calendar.events`. Token dùng lại trong cả lượt chạy.
4. `events.insert` vào `CALENDAR_ID`: `summary` là chữ việc, `description` chỉ có `Từ Zalo: <tên cuộc chat>` (không chép tin), giờ theo `Asia/Ho_Chi_Minh`, nhắc mặc định của lịch. Không có giờ kết thúc (hoặc kết thúc không sau bắt đầu) thì kéo dài 1 giờ.
5. `PATCH {status: "done", done_by: "panda", calendar_event_id}`, trả lời "Đã tạo lịch", rồi `editMessageText` sửa tin đề xuất thành `Đã tạo lịch: <giờ và việc>` (bỏ chữ "Tạo lịch" đầu dòng và dấu `?` cuối; nút biến mất). Telegram từ chối sửa (400, tin quá cũ) thì bỏ qua.

Không tạo trùng: id sự kiện là `gt` + base32hex của `task-<id việc>` (Calendar nhận chữ `a–v` và số, nên tiền tố không dùng `z`). Bấm lại sau khi việc đã `done` thì ở bước 1 đã dừng. Nếu hai lượt chạy chồng nhau, hoặc `PATCH` lỗi sau khi lịch đã tạo, lần tạo sau gặp 409 và coi là đã có, nên chỉ có một sự kiện.

Calendar hoặc Google lỗi (token, STS, `events.insert` trừ 409) thì trả lời "Chưa tạo được lịch, anh bấm lại sau", KHÔNG `PATCH` (việc vẫn `open`, bấm lại được), đi tiếp các nút còn lại, và cuối lượt Kuma `down` ở bước `calendar`. Lỗi chỉ có `HTTP <mã>`, `network` hay `timeout`, không có token hay nội dung sự kiện.

Mỗi lần gọi có hạn 5 giây (liệt kê 1, token 2, tạo lịch 1, PATCH 1, trả lời 1, sửa tin 1); lượt vẫn xong xa trước lượt kế tiếp.

### Bảo mật

Job chỉ xử lý `callback_query` (nút) và `message` (câu hỏi, lệnh) có `from.id` VÀ chat đều bằng `DIGEST_TELEGRAM_CHAT_ID` (chat riêng của chủ hộp thư; id người dùng là số dương, nên chat nhóm không bao giờ khớp). Mọi update khác (người lạ, chat lạ, loại khác) bị bỏ, chỉ đếm, và không được trả lời gì, nên người lạ nhắn bot hay bot bị thêm vào group cũng không bấm được nút hay hỏi được gì. Key gateway của bot (`BOT_GATEWAY_API_KEY`) là key riêng có quyền `tasks`; từ spec 2026-12-17 phạm vi `--all`, code lọc group theo nhãn `scope_tags` của profile và nhận mọi chat riêng.

Không đặt webhook cho bot này: `getUpdates` và webhook không dùng chung được (Telegram trả 409). Hai lượt chạy chồng nhau cũng gây 409. Khi gặp 409 lúc poll hoặc lúc xác nhận offset, lượt đó dừng êm (không tính lỗi, Kuma `up` với `conflict=1`), vì lượt kia đang xử lý nút.

### Env

| Biến | Ghi chú |
|---|---|
| `GATEWAY_URL` | dùng chung với các job khác |
| `BOT_GATEWAY_API_KEY` | key app bot (`zg_…`), có quyền `tasks`. Từ spec 2026-12-17 là key `--all` (`--tasks --outbox`); bot tự lọc: group nhãn `scope_tags` của profile + mọi chat riêng. Key theo nhãn vẫn chạy nhưng chỉ thấy chat riêng trong nhãn |
| `CLAUDE_CODE_OAUTH_TOKEN` | không bắt buộc; dùng chung với `sheet-daily` và `telegram-digest`. Thiếu ⇒ hỏi đáp tắt ("Chưa bật hỏi đáp.") |
| `OWNER_UID` | không bắt buộc; uid Zalo của chủ hộp thư, dùng chung với `telegram-digest`. Thiếu ⇒ không gắn `[<tên chủ>]` cho tin của chủ hộp thư khi đưa cho Claude |
| `TELEGRAM_BOT_TOKEN` | dùng chung với `telegram-digest` |
| `DIGEST_TELEGRAM_CHAT_ID` | dùng chung: chat riêng của chủ hộp thư. Phải là số dương (id người dùng) |
| `BOT_KUMA_PUSH_URL` | không bắt buộc; URL push của monitor riêng job này |
| `GOOGLE_WIF_PRIVATE_KEY` | không bắt buộc; dùng chung với `sheet-daily` (khoá ký JWT WIF) |
| `GOOGLE_WIF_AUDIENCE` | không bắt buộc; dùng chung với `sheet-daily` |
| `GOOGLE_WIF_ISSUER`, `GOOGLE_WIF_KID` | dùng chung với `sheet-daily`; thiếu thì nút "Tạo lịch" báo lỗi Calendar |
| `CALENDAR_SA_EMAIL` | không bắt buộc; `<service account lịch>@<project>.iam.gserviceaccount.com` |
| `CALENDAR_ID` | không bắt buộc; id lịch của chủ hộp thư (lịch chính đã share cho SA với quyền "Thay đổi sự kiện") |
| `NODE_OPTIONS` | dùng chung, như ở `telegram-digest` |

Đủ bốn biến Google/Calendar thì nút Tạo lịch ghi vào Google Calendar; thiếu một biến thì bot gửi file lịch (không lỗi). Giá trị sai dạng (khoá không phải PEM, email không phải service account) chỉ lộ ra lúc bấm nút, như một lỗi Calendar. Mọi biến là secret của Coolify, không đưa vào git, không in ra log hay chat.

### Chạy tay

Trong container `zalo-gateway-jobs` (chạy khoảng 30 giây, xử lý nút thật):

```sh
node dist-consumers/consumers/telegram-bot/main.js
```

### Lịch chạy

- Lệnh: `node dist-consumers/consumers/telegram-bot/main.js`.
- Lịch: `* * * * *` (UTC, mỗi phút).
- `timeout` của Scheduled Task: 180 giây (trước đây ngắn hơn; một lượt có câu hỏi chạy lâu hơn lượt chỉ có nút).
- Kuma: monitor push interval 180 giây (lỡ một lượt vẫn chưa báo).

Chạy xong, job push Kuma `status=up` kèm `updates=… handled=… ignored=… invalid=… gone=… err=… conflict=… questions=… answered=… ask_fail=… tasks_added=… profiles=… drafts=… draft_edits=…`. Lỗi (env sai, Telegram, gateway khi xử lý một nút) thì push `status=down` kèm bước hỏng và số đếm, thoát mã 1. Lượt không có nút nào không ghi log.

### Luật dữ liệu (NĐ 13/2023)

- Với nút bấm, job không đọc tin Zalo, chỉ đọc/ghi trạng thái việc theo id. Với hỏi đáp, job đọc tin qua `/v1/search` rồi tự lọc còn nhãn `scope_tags` của profile và chat riêng; tin và câu hỏi chỉ đi tới Claude (CLI `claude -p` của gói chủ hộp thư, như `telegram-digest`) và câu trả lời chỉ đi về chat riêng của chủ hộp thư. Với `/viec`, câu lệnh đi tới Claude và gateway (việc `manual`); với `/nguoi`, tin 60 ngày của một người đi tới Claude và hồ sơ chỉ đi về chat riêng của chủ hộp thư. Calendar của việc tự thêm chỉ nhận chữ việc, giờ hẹn và mô tả `Anh tự thêm`.
- Google Calendar chỉ nhận chữ việc, giờ hẹn và tên cuộc chat (`Từ Zalo: <tên>`); không nhận nội dung tin.
- Log chỉ có số đếm: không ghi `callback_data`, id việc, id Telegram, chữ việc, câu hỏi, nội dung tin, câu trả lời, token, key.

## Nháp trả lời

Bot soạn sẵn tin trả lời Zalo theo giọng của chủ hộp thư, gửi lên chat riêng Telegram để chủ hộp thư đọc, sửa, chép rồi tự gửi (spec 2026-12-17 §5). Code ở `consumers/lib/reply.ts` (ngữ cảnh, prompt, gọi Claude), `consumers/lib/draftMessage.ts` (tin nháp, nút, đăng nháp), `consumers/telegram-bot/reply.ts` (`/tl`, nút, sửa). Nháp nằm ở bảng `outbox` của gateway (`/v1/outbox`), key cần quyền `outbox` (`--outbox`).

**Đợt này không có tin nào lên Zalo.** Nút Gửi đã có mã nhưng đang tắt: gateway chạy `SEND_MODE=off` nên mọi lần bấm Gửi thật đều nhận 409 `send_disabled`. Bật nút Gửi là việc 🔴: đổi `SEND_MODE=approve` ở gateway và restart, chủ hộp thư duyệt từng lần (ADR-001 mục 6). Consumers không có công tắc nào để bật.

### Khi nào có nháp

- **Báo gấp** (`telegram-alert`): thread có lý do `chờ anh trả lời hơn 3 giờ` (chat riêng) hoặc `tag tên anh trong group, 3 giờ chưa thấy anh trả lời`. Mỗi thread một nháp, tối đa 5 lần soạn mỗi lượt. Thread đã có nháp `draft` tạo trong 6 giờ qua thì bỏ qua (`GET /v1/outbox?status=draft&thread_id=…`). Tin nháp đi sau tin báo và tin báo giá. Chỉ soạn khi có điều để trả lời, Claude được nói không cần nháp (spec [01/01/2027](../docs/specs/2027-01-01-loc-nhap-tu-soan.md)). Đặt `ALERT_DRAFTS_OFF=1` để tắt hẳn khi đã có trợ lý riêng lo phần trả lời ([chia việc](../docs/gateway-va-tro-ly.md)).
- **Chủ hộp thư nhờ** (`telegram-bot`): `/tl <tên chat hoặc người> [| ý anh muốn nói]`, ví dụ `/tl chị Hoa | hẹn thứ 6 gửi báo giá`. Tên 2–60 ký tự, ý tối đa 300 ký tự. `/tl` tốn Claude nên dùng chung suất “một lệnh tốn Claude mỗi lượt” với câu hỏi, `/viec`, `/nguoi`, và offset được xác nhận trước khi gọi Claude.

### `/tl` tìm cuộc chat thế nào

1. `GET /v1/threads?q=<tên>`; không ra thì thử lại với tên đã bỏ xưng hô (`anh Tâm` thành `Tâm`). Chỉ giữ thread trong phạm vi bot: mọi chat riêng, và group mang nhãn `scope_tags` của profile. Group không nhãn không bao giờ lọt, kể cả khi trùng tên.
2. Không có thread nào thì tìm người (`/v1/people`), rồi lấy chat riêng của từng người (thread id = uid).
3. Khớp một thread, hoặc nhiều thread nhưng chỉ một cái trùng nguyên tên: soạn nháp. Khớp nhiều: bot gửi danh sách, mỗi thread một nút (tối đa 8, mới nhắn trước), `callback_data` là `r:<thread_id>`. Ý của chủ hộp thư ghi ở dòng `Ý anh: …` trong tin danh sách để nút chọn đọc lại, vì bot không lưu trạng thái. Thread id không phải số (hoặc dài hơn 40 chữ số) thì không có nút, chủ hộp thư gõ tên rõ hơn. Bấm nút chọn: bot kiểm lại thread có trong phạm vi không, bỏ nút ở tin danh sách, rồi soạn.
4. Không khớp: “Em không thấy cuộc chat nào tên này trong các chat em đọc được.”

Chat chưa có ai nhắn trong 7 ngày và chủ hộp thư không ghi ý: bot xin thêm ý, không gọi Claude. Thiếu `CLAUDE_CODE_OAUTH_TOKEN` hoặc `OWNER_UID`: “Chưa bật soạn nháp.”

### Soạn nháp

- Một lượt đọc tin 30 ngày của thread (`/v1/threads/{id}/messages`), lấy tối đa 30 tin gần nhất trong 7 ngày (cả hai phía, tin của `OWNER_UID` ghi `[<tên chủ>]`, có tên người gửi và giờ VN, mỗi tin cắt 500 ký tự) và tối đa 15 tin có chữ của chủ hộp thư để giữ cách xưng hô. Không kèm ảnh hay tệp.
- Prompt gồm bộ luật giọng `reply_style` của profile (nguyên văn; `null` ⇒ giọng chung `DEFAULT_REPLY_STYLE`), lý do, ý chủ hộp thư (khối `<y_chu>`) và các khối tin. Mọi chữ không tin được qua `neutralizeTags` nên không tự đóng được khối dữ liệu.
- Luật nháp: 1–3 câu, xưng hô theo cách chủ hộp thư đã gọi người đó (chưa có thì “e” với “anh/chị”, có “dạ”, “ạ”), không bịa giá, ngày, số tài khoản hay cam kết (để `[...]` kèm gợi ý), đúng chính tả nhưng giữ chữ tắt quen.
- Gọi `runClaude` (đường chữ). Hậu xử lý: bỏ rào ```, trim, bỏ tiền tố kiểu `Nháp:`, bỏ ngoặc kép bao ngoài, cắt tối đa 2.000 ký tự. Rỗng hoặc Claude lỗi thì không tạo nháp: báo gấp đếm `draft_fail` (job vẫn `up`), bot trả "Em chưa soạn được nháp, anh thử lại sau." và đếm `ask_fail`.
- Tạo nháp bằng `POST /v1/outbox` (`source: "llm"`). Gửi tin Telegram lỗi thì bỏ nháp vừa tạo, để nháp mồ côi không chặn lượt báo gấp sau 6 giờ.

### Tin nháp và nút

Tin gửi bằng `parse_mode: HTML`, mọi chữ đã escape, nháp nằm trong `<code>` để chạm là chép. Tin HTML không bị tách (nháp ≤ 2.000 ký tự nên luôn vừa một tin).

```
Nháp trả lời · <tên chat>
<lý do ngắn>

<code>nháp</code>

Mã nháp: 123 · Sửa: trả lời tin này bằng nội dung mới.
```

Lý do: `Chờ anh trả lời hơn 3 giờ`, `Tag tên anh trong group, 3 giờ chưa thấy anh trả lời`, `Anh nhờ em soạn`, hoặc `Theo ý anh: <ý>`.

| Nút | `callback_data` | Việc bot làm |
|---|---|---|
| Chép | (không, `copy_text`) | Telegram chép nháp ngay trên máy, không gọi bot. Chỉ có khi nháp ≤ 256 ký tự; dài hơn thì chạm khung chữ để chép |
| Gửi | `o:<id>:send` | sửa tin thành “Gửi tin này cho <tên chat>?” kèm nháp, nút [Gửi thật] [Thôi]. Chưa gọi `/send` |
| Gửi thật | `o:<id>:ok` | `POST /v1/outbox/<id>/send {confirm: true}`. 409 `send_disabled`: hộp báo “Nút Gửi đang tắt. Anh bấm Chép rồi gửi trên Zalo giúp em.” và trả lại tin nháp đủ nút. 200: “Đã gửi lúc HH:mm cho <tên chat>.” không nút. Lỗi khác: hộp báo “Gửi không được, nháp vẫn giữ.” và trả lại nút; lỗi mạng hoặc 5xx còn làm lượt báo `down` |
| Thôi | `o:<id>:no` | trả lại tin nháp như ban đầu |
| Bỏ | `o:<id>:drop` | `POST /v1/outbox/<id>/reject`, sửa tin thành “Đã bỏ nháp.” |

- Mỗi nút đọc nháp trước (`GET /v1/outbox/<id>`). Nháp không còn ở `draft` (đã gửi, đã bỏ ở chỗ khác, 404) thì trả câu ngắn (“Nháp này đã gửi rồi.”, “Nháp này đã bỏ rồi.”, “Nháp này không còn.”) và bỏ nút.
- `callback_data` parse chặt: `^(t|e|o):(\d{1,18}):(…)$` đúng cặp, và `^r:(\d{1,40})$`; tối đa 64 byte.
- **Sửa:** chủ hộp thư trả lời (reply) tin nháp bằng chữ. Bot đọc `Mã nháp: N` trong tin được trả lời, gọi `PATCH /v1/outbox/N`, gửi tin nháp mới đủ nút (giữ lý do cũ) và gỡ nút ở tin cũ. Chữ dài hơn 2.000 ký tự thì bot xin rút gọn. Nháp không còn ở `draft` thì bot báo không sửa được và gỡ nút tin cũ. Reply vào tin không có mã nháp, hoặc chữ bắt đầu bằng `/`, thì xử lý như tin thường (câu hỏi, lệnh).
- Mọi nút, lệnh và reply chỉ nhận từ đúng `from.id` và chat của chủ hộp thư, như các nút khác của bot. Người lạ bấm nút nháp hay nút chọn bị bỏ, không gọi gateway, không trả lời.

### Giới hạn

- Tối đa 5 lần soạn mỗi lượt báo gấp; mỗi lượt bot làm một `/tl` (hoặc một lần chọn cuộc chat).
- Nháp ≤ 2.000 ký tự; nút Chép chỉ khi nháp ≤ 256 ký tự.
- Tin chủ hộp thư dùng để học xưng hô chỉ lấy trong 30 ngày. Chat lâu không nói chuyện thì nháp theo cách xưng hô mặc định.
- Nút Gửi đang tắt (xem trên).

### Log và Kuma

Chỉ số đếm. Bot: `drafts=` (nháp đã đăng), `draft_edits=` (nháp sửa bằng reply). Báo gấp: `drafts=`, `draft_skip=` (đã có nháp trong 6 giờ, hoặc không cần nháp), `draft_fail=` (Claude lỗi hoặc rỗng). Không ghi nháp, ý chủ hộp thư, nội dung tin, tên chat hay tên người.

## telegram-weekly

Tổng kết tuần gửi chat riêng của chủ hộp thư. Không gọi Claude, chỉ đếm và liệt kê. Chỉ ĐỌC gateway.

Theo từng mảng (`weekly_sections` của profile), mỗi mảng 4 phần, rồi (nếu có) một mục riêng "Việc anh tự thêm". Thread khử trùng theo id; thread mang nhãn của nhiều mảng chỉ hiện ở mảng đầu tiên. Ví dụ:

| Mảng | Nhãn |
|---|---|
| Nắng | `nang` |
| Bếp | `bep`, `bep-noibo`, `bep-dm` |
| Chat riêng | mọi chat riêng chưa thuộc hai mảng trên (nhãn khác hoặc không nhãn); không có phần “Group im”; bỏ hẳn khi cả ba phần trống |

| Phần | Lấy gì | Dòng | Tối đa |
|---|---|---|---|
| Việc còn tồn | việc `kind=task` đang `open` hoặc `snoozed` của thread trong mảng, cũ nhất trước | `<chữ> · <thread> · tồn k ngày` (k tính theo ngày lịch VN từ lúc tạo) | 20 |
| Đang chờ anh | thread riêng (`user`) có tin cuối KHÔNG phải của `OWNER_UID`, tin đó cũ hơn hoặc đúng 48 giờ và không quá 30 ngày; chờ lâu nhất trước | `<thread> · chờ k ngày` (k = số ngày tròn 24 giờ) | 15 |
| Group im quá 5 ngày | group có tin cuối cách đây từ 5 ngày đến 60 ngày (bỏ group chưa có tin và group chết hẳn); im lâu nhất trước | `<group> · im k ngày` | 15 |
| Lịch tuần tới | hẹn có `event_start` trong [bây giờ, bây giờ + 7 ngày]: `done` có `calendar_event_id` (đã tạo lịch) và `open` (chưa tạo); sớm nhất trước | `<T5, 17/12 09:00> · <chữ>`, hẹn chưa tạo lịch thêm ` (chưa tạo lịch)` | không cắt |

Mục **Việc anh tự thêm** (đặt sau các mảng; bỏ hẳn khi không có việc tồn lẫn hẹn tuần tới, để tin gọn) gồm việc `source=manual` do chủ hộp thư thêm bằng `/viec`: `Việc còn tồn (n)` (việc `kind=task` `open`/`snoozed`, cũ nhất trước, tối đa 20 dòng, dòng `<chữ> · tồn k ngày` — không ghi tên nguồn vì cả mục đã là "tự thêm") và `Lịch tuần tới (n)` (hẹn manual trong 7 ngày tới, cùng luật và dòng với các mảng). Việc manual không bao giờ lọt vào các mảng.

Quá giới hạn thì thêm dòng `+N việc nữa` (hay `cuộc chat`, `group`); tiêu đề phần luôn ghi tổng số. Phần rỗng ghi `Không có.`. Tin đầu là `Zalo · tổng kết tuần · T2, 14/12/2026`, plain text, tin dài tự tách ở ranh giới dòng như `telegram-digest`. Biên đều có test: 48 giờ, 30 ngày, 5 ngày, 60 ngày, 7 ngày.

Cuộc chat "đang chờ" cần đọc tin cuối của từng thread riêng nằm trong cửa sổ (một lần gọi gateway mỗi thread), nên lượt chạy dài theo số thread riêng; chạy mỗi tuần một lần nên chấp nhận.

### Env

| Biến | Ghi chú |
|---|---|
| `GATEWAY_URL` | dùng chung với các job khác |
| `WEEKLY_GATEWAY_API_KEY` | key riêng (`zg_…`), có quyền đọc việc; từ spec 2026-12-17 là key `--all --tasks-read` (job tự lọc group theo nhãn `scope_tags` của profile); job chỉ đọc |
| `TELEGRAM_BOT_TOKEN` | dùng chung |
| `DIGEST_TELEGRAM_CHAT_ID` | dùng chung: chat riêng của chủ hộp thư |
| `OWNER_UID` | dùng chung với `telegram-digest`: uid Zalo của chủ hộp thư (để nhận ra tin của chính chủ hộp thư) |
| `WEEKLY_KUMA_PUSH_URL` | không bắt buộc; URL push của monitor riêng job này |
| `NODE_OPTIONS` | dùng chung |

Mọi biến là secret của Coolify, không đưa vào git, không in ra log hay chat.

### Chạy tay

Trong container `zalo-gateway-jobs` (gửi tin Telegram thật cho chủ hộp thư):

```sh
node dist-consumers/consumers/telegram-weekly/main.js
```

### Lịch chạy

- Lệnh: `node dist-consumers/consumers/telegram-weekly/main.js`.
- Lịch: `15 0 * * 1` (UTC; thứ 2 lúc 07:15 giờ VN).
- Kuma: monitor push interval 8 ngày.

Chạy xong, job push Kuma `status=up` kèm `threads=… backlog=… waiting=… quiet=… upcoming=… manual=<việc tồn + hẹn của mục Việc anh tự thêm> msgs=…`. Lỗi (env sai, gateway, Telegram) thì push `status=down` kèm bước hỏng, thoát mã 1; lỗi gateway thì không gửi gì.

### Luật dữ liệu (NĐ 13/2023)

- Tin Telegram chỉ có tên cuộc chat, số ngày và chữ việc (do Claude diễn đạt lại từ trước, không nguyên văn tin). Job không gửi nội dung tin Zalo đi đâu.
- Log chỉ có số đếm: không ghi tên thread, chữ việc, nội dung tin, token, key.

## telegram-alert

Cứ 15 phút trong ngày gửi chủ hộp thư MỘT tin Telegram riêng nếu có tin Zalo cần xem ngay. Không có gì cần báo thì không gửi gì (vẫn push Kuma `up`).

Job không lưu trạng thái. Mỗi lần chạy xét đúng một ô 15 phút: `[mốc − 15 phút, mốc)` theo `ts` của tin, với mốc là giờ chạy làm tròn xuống 15 phút. Chạy lúc 10:07 thì xét 09:45–10:00. Tin đến trễ (listener vừa nối lại) có thể lọt khỏi ô; khi đó vẫn còn bản tin sáng của `telegram-digest`.

Đọc nhãn `scope_tags` của profile và MỌI chat riêng (spec 2026-12-17 §1). Chat riêng không nằm trong các nhãn trên: mỗi lượt đọc `GET /v1/threads?type=user` (không nhãn), rồi chỉ đọc tin ô 15 phút (`since`/`until`, `include=raw`) của chat có `last_message_at` từ đầu ô; lý do 3 đọc tin cuối như cũ. Có sáu lý do báo; một thread có nhiều lý do thì ra một dòng, các lý do nối bằng `;`:

| Lý do | Áp dụng | Điều kiện | Chữ trong tin |
|---|---|---|---|
| Nhắc tên chủ hộp thư | chỉ group | tin của người khác chủ hộp thư (chưa thu hồi) có chữ `@<tên>` với tên trong `OWNER_MENTION_NAMES`, hoặc (nếu key đọc được `raw`) trường `mentions` chứa `OWNER_UID`. `@all` không tính | `nhắc tên anh trong group` |
| Từ khoá gấp | group và chat riêng | tin của người khác chủ hộp thư khớp `gấp\|khẩn\|deadline\|hạn chót\|hôm nay\|ngay bây giờ\|sáng nay\|chiều nay\|tối nay\|asap\|urgent\|hủy\|huỷ\|sự cố` (không phân biệt hoa thường, giữ nguyên dấu). Claude xét mỗi thread một lần, kèm tối đa 20 tin trước đó trong 2 giờ làm ngữ cảnh | lý do Claude viết (≤ 120 ký tự), hoặc khi Claude trả `KHÔNG` thì không báo |
| Chờ trả lời | chỉ chat riêng | tin cuối của thread do người kia gửi, `ts` rơi vào `[mốc − 3h15m, mốc − 3h)`, chủ hộp thư chưa nhắn gì sau đó. Mỗi chat chỉ báo một lần. Tin cuối chỉ để xác nhận (xem dưới) thì không tính | `chờ anh trả lời hơn 3 giờ` |
| Tag tên chưa trả lời | chỉ group | tin của người khác chủ hộp thư tag tên chủ hộp thư (cách nhận như lý do "Nhắc tên chủ hộp thư"), `ts` rơi vào cùng ô chờ `[mốc − 3h15m, mốc − 3h)`, và trong cùng group chủ hộp thư không có tin nào sau tin đó. Mỗi group một dòng; tin đã báo ở ô 15 phút lúc đến vẫn được nhắc lại đúng một lần sau 3 giờ nếu chưa trả lời | `tag tên anh trong group, 3 giờ chưa thấy anh trả lời` |
| Gọi nhỡ | chỉ chat riêng | người kia gọi trong ô 15 phút mà không ai nghe, và sau đó chủ hộp thư chưa nhắn, chưa gọi lại, hai bên chưa nói chuyện. Gọi nhiều lần thì gộp | `gọi nhỡ`, `gọi nhỡ 3 lần, lần cuối 14:05` |
| Tin thoại | chỉ chat riêng | người kia gửi tin thoại trong ô 15 phút, chưa thu hồi, chủ hộp thư chưa trả lời sau đó (như trên) | `có tin thoại 12 giây`, `có 2 tin thoại, tổng 20 giây` |

Gọi nhỡ và tin thoại (`consumers/lib/contact.ts`) phát sự kiện `alert.waiting`, không soạn nháp lúc báo ngay; quá 3 giờ chưa trả lời thì vẫn được nhắc lần nữa theo lý do “Chờ trả lời”, có nháp như mọi tin khác. Cuộc gọi trong đêm (23:00–06:59) không báo ngay, xem ở bản tin sáng.

**Còn câu hỏi bỏ ngỏ thì vẫn báo** (`consumers/lib/waiting.ts`): tin cuối chỉ là xác nhận, nhưng trong 72 giờ trước đó người kia đã hỏi hay nhờ mà chủ hộp thư chưa nhắn lại và hai bên chưa nói chuyện điện thoại, thì chat đó vẫn tính là chờ.

**Tin chỉ để xác nhận** (`consumers/lib/ack.ts`, `isAckOnly`, dùng chung với `telegram-evening`): sticker, GIF và thẻ Zalo tự gửi như báo sinh nhật (`type` là `chat.sticker`, `chat.gif`, `chat.ecard`); chữ chỉ gồm từ xác nhận và từ đệm, không có dấu hỏi (“Dạ em cảm ơn ạ”, “dạaa”); cuộc gọi đã nói chuyện; tin chỉ có emoji; hoặc chữ (bỏ khoảng trắng, dấu câu, emoji ở hai đầu, chữ thường) ≤ 25 ký tự và khớp trọn một trong `ok, oke, okie, okay, okela, uh, uk, ừ, ừm, dạ, vâng, vâng ạ, dạ vâng, dạ ok, ok ạ, ok a, ok anh, ok em, ok e, thanks, thank you, tks, cảm ơn…, cám ơn…, camon…`. Tin thoại, ảnh, video, file, tin thu hồi và tin không có chữ vẫn tính là chờ trả lời.

Để có tin tag tên cũ tới 3 giờ, job đọc `/v1/messages` từ đầu ô chờ (`mốc − 3h15m`) thay vì từ đầu ô 15 phút; các lý do 1, 2 và báo giá vẫn chỉ xét tin trong ô 15 phút. Không thêm lời gọi gateway nào.

Claude phải trả đúng một dòng `BÁO: <lý do>` hoặc `KHÔNG`. Claude lỗi, hết thời gian, hoặc trả thứ không đọc được thì vẫn báo, với lý do cố định `có từ khoá gấp, anh mở Zalo xem` (thà báo thừa còn hơn sót).

Tin gửi dạng plain text, không `parse_mode`:

```
Zalo · cần anh xem ngay (09:45 – 10:00)
• <tên thread> (group|chat riêng) · HH:mm · <lý do>
```

`HH:mm` là giờ của tin gây ra lý do (giờ VN). Tên thread gộp về một dòng.

### Bắt yêu cầu báo giá

Sau tin báo gấp của ô, job xét thêm yêu cầu báo giá (spec 14/12/2026 mục 1; code ở `consumers/telegram-alert/quote.ts`):

- Ứng viên: tin trong ô, thread có nhãn `quote.tag` của profile, người gửi khác chủ hộp thư, chưa thu hồi, chữ khớp `báo giá|bảng giá|giá thuê|thuê|bao nhiêu tiền|giá bao nhiêu|chi phí|ngân sách|budget|combo|trọn gói|quote|xin giá|gửi giá` (không phân biệt hoa thường, giữ dấu). Gom theo thread; ngữ cảnh 2 giờ như lý do từ khoá gấp (thread đã tải cho lý do 2 thì dùng lại, không gọi gateway lần nữa).
- Claude (tuần tự, mỗi thread một lần) trả JSON `{"quote":true|false,"customer","need","date","place","items","budget"}`. `quote=false` khi chỉ là chuyện giá chung, chủ hộp thư hỏi giá người khác, hoặc công ty của chủ hộp thư đã gửi giá. Mỗi trường là chữ Claude diễn đạt lại, ≤ 120 ký tự; `items` ≤ 8. Claude lỗi hoặc JSON hỏng (kể cả thiếu `customer`/`need`): không báo, đếm `quote_fail`.
- `quote=true` ⇒ `POST /v1/tasks` việc `task` "Báo giá cho <customer>: <need>" (≤ 160 ký tự), `due_date` = hôm nay (VN), `fingerprint = sha256(thread_id, "quote", ngày VN)` cắt 32 hex: mỗi thread tối đa một việc mỗi ngày.
- CHỈ khi việc mới tạo (`created=true`) mới gửi một tin brief riêng (plain text, nút Xong / Mai của việc đó):

```
Khách hỏi giá · <tên cuộc chat>
Khách: …
Cần: …
Ngày: … · Nơi: …
Hạng mục:
- …
Ngân sách: …
<dòng quote.brief_note của profile, nếu có>
```

Dòng trống thì bỏ. Thứ tự trong một lượt: tin báo gấp trước, báo giá sau.

**Ảnh và PDF khi xét báo giá (spec 2026-12-17 §2).**

- Thêm ứng viên theo tên file: tin `share.file` người khác gửi trong ô, thread nhãn `quote.tag`, tên khớp `báo giá|bao gia|baogia|quote|hợp đồng|hop dong|đề nghị thanh toán` (so trên chữ đã bỏ dấu, gạch dưới, gạch nối). Thread đã là ứng viên theo chữ thì không thêm lần nữa. Số này cộng vào `quote=`.
- Mỗi ứng viên (theo chữ hay theo tên file) có ảnh hoặc PDF người khác gửi trong ô 15 phút thì lần hỏi Claude kèm các tệp đó, cùng luật chọn, giới hạn (ảnh ≤ 3,5 MB, PDF ≤ 10 MB, 3 tệp mỗi chat, 15 tệp mỗi lượt), cách tải và cách gọi Claude như bản tin sáng (mục "Ảnh và PDF trong cuộc chat" của `telegram-digest`). Prompt thêm đoạn liệt kê tệp và dặn tệp là dữ liệu.
- Tải hỏng ⇒ bỏ tệp, không còn tệp ⇒ hỏi bằng chữ như cũ. Lần kèm tệp lỗi ⇒ hỏi lại bằng chữ, không tính `quote_fail` nếu lần chữ đọc được.
- Định dạng tin brief không đổi. `createTasks` lỗi (vd 403 khi key chưa có quyền `tasks`) thì tin báo gấp vẫn đã gửi, job push Kuma `down` ("failed at tasks"). Giờ yên lặng không chạy báo giá.

**Key `ALERT_GATEWAY_API_KEY` phải có quyền `tasks`** (tạo key mới có `--tasks` cùng nhãn, thay env, thu hồi key cũ). Thiếu quyền thì mỗi lượt có ứng viên báo giá được Claude xác nhận sẽ báo down.

### Nhận ra tag tên chủ hộp thư

Gateway chỉ trả `raw` (có trường `mentions`) cho key phạm vi `all`, nên key `alert` theo nhãn không đọc được `mentions`. Zalo chèn `@<tên hiển thị>` vào chữ của tin khi tag, nên job dò chữ đó theo `OWNER_MENTION_NAMES` (chữ này khớp với trường `mentions`). Chủ hộp thư đổi tên hiển thị Zalo thì phải sửa biến này. Kuma msg vẫn ghi `raw=` để biết key có đọc được `raw` không.

### Env

App Coolify dùng chung env với `sheet-daily` và `telegram-digest`, nên biến riêng của job này có tiền tố `ALERT_`.

| Biến | Ghi chú |
|---|---|
| `GATEWAY_URL` | dùng chung với các job khác |
| `ALERT_GATEWAY_API_KEY` | key app alert (`zg_…`), **quyền `tasks`** (để tạo việc báo giá) và **`outbox`** (nháp trả lời, mục “Nháp trả lời”; thiếu thì lượt có nháp báo `down` ở bước `draft`, tin báo đã đi); từ spec 2026-12-17 là key `--all` (job tự lọc group theo nhãn `scope_tags` của profile); xem mục "Điều kiện về key" ở trên. Dùng chung với `zalo-link-probe` |
| `CLAUDE_CODE_OAUTH_TOKEN` | dùng chung |
| `TELEGRAM_BOT_TOKEN` | dùng chung với `telegram-digest` |
| `DIGEST_TELEGRAM_CHAT_ID` | dùng chung với `telegram-digest`: chat riêng của chủ hộp thư với bot |
| `OWNER_UID` | dùng chung: uid Zalo của chủ hộp thư |
| `OWNER_MENTION_NAMES` | tên hiển thị Zalo của chủ hộp thư, cách nhau bằng dấu phẩy |
| `ALERT_KUMA_PUSH_URL` | không bắt buộc; URL push của monitor riêng job này |
| `ALERT_DRAFTS_OFF` | không bắt buộc. `1` ⇒ không tự soạn nháp; tin báo và sự kiện vẫn như thường, msg của Kuma có thêm `auto_draft=off`. Không đặt hoặc `0` ⇒ tự soạn; giá trị khác ⇒ job dừng ở stage `env` |
| `ALERT_EVENTS_OFF` | không bắt buộc. `1` ⇒ không nhặt hẹn trong ngày, hẹn chỉ có ở bản tin sáng. Không đặt hoặc `0` ⇒ nhặt |
| `NODE_OPTIONS` | dùng chung, như ở `telegram-digest` (cờ IPv4 cho `api.telegram.org`) |

Mọi biến là secret của Coolify, không đưa vào git, không in ra log hay chat.

### Chạy tay

Trong container `zalo-gateway-jobs` (gửi tin Telegram thật nếu ô vừa rồi có gì cần báo):

```sh
node dist-consumers/consumers/telegram-alert/main.js
```

Trên máy dev: `pnpm build:consumers` rồi chạy cùng lệnh với env đặt sẵn.

### Lịch chạy

- Lệnh: `node dist-consumers/consumers/telegram-alert/main.js`.
- Lịch: `*/15 * * * *` (UTC, chạy cả ngày). Chỉ báo cho ô bắt đầu trong 07:00–22:59 giờ VN; ngoài giờ đó job chỉ push Kuma `up` với msg `quiet hours`, không gọi gateway hay Claude. Tin đêm nằm trong bản tin sáng.
- Kuma: monitor push interval 1.200 giây (lỡ một lượt vẫn chưa báo, lỡ hai lượt mới báo down).

Chạy xong, job push Kuma `status=up` kèm `alerts=<thread được báo> msgs=<tin trong ô> raw=<tin trong ô có raw> claude=<số lần gọi> claude_fail=<số lần lỗi> quote=<thread có tin khớp từ khoá báo giá hoặc file tên báo giá> quote_new=<việc báo giá mới tạo> quote_fail=<Claude lỗi hoặc JSON hỏng khi xét báo giá> mention_wait=<group có tag tên chưa trả lời 3 giờ> dm_reads=<chat riêng không nhãn được đọc tin trong ô> media_ok=<ảnh/PDF đã kèm khi xét báo giá> media_skip=<ảnh/PDF bị bỏ> drafts=<nháp đã đăng> draft_skip=<thread đã có nháp trong 6 giờ> draft_fail=<Claude lỗi hoặc rỗng khi soạn nháp>`. Monitor Kuma đặt interval 1.200 giây trong khung giờ chạy. Lỗi cả job (env sai, gateway, Telegram) thì push `status=down` kèm bước hỏng và thoát mã 1. Claude hỏng không tính là lỗi job.

### Luật dữ liệu (NĐ 13/2023)

- Chỉ đọc nhãn `scope_tags` của profile và mọi chat riêng (lọc trong code, không dựa vào phạm vi key `--all`).
- Telegram chỉ nhận tên thread, loại, giờ và lý do: câu cố định, hoặc câu Claude diễn đạt lại. Không có nguyên văn tin. Prompt dặn Claude không ghi số điện thoại, số tài khoản, mật khẩu, mã OTP.
- `raw` chỉ được đọc để lấy danh sách `mentions`; nó bị bỏ ngay sau đó, không vào prompt, log hay Telegram.
- Nội dung tin chỉ đi tới Claude (gói của chủ hộp thư), và chỉ với thread có tin khớp từ khoá: các tin khớp (tối đa 20) cùng tối đa 20 tin trước đó trong 2 giờ, mỗi tin cắt 500 ký tự, chạy không công cụ, không MCP, không lưu phiên.
- Brief báo giá là chữ Claude diễn đạt lại (không nguyên văn tin; prompt dặn không ghi số tài khoản, số điện thoại; code còn thay số điện thoại và dãy từ 9 chữ số bằng “(đã ẩn)”, trừ ngân sách viết liền), chỉ gửi vào chat riêng của chủ hộp thư; tên cuộc chat là phần duy nhất lấy trực tiếp từ dữ liệu. Chữ việc báo giá lưu ở gateway như việc từ digest.
- Ảnh/PDF của ứng viên báo giá chỉ đi tới Claude (qua stdin, không ghi đĩa); link tệp, tên tệp không vào log hay Telegram.
- Log chỉ có số đếm. Không ghi nội dung tin, tên người, tên thread, token, raw. Lỗi Telegram không chứa token hay URL gọi.
- Brief chỉ gửi khi việc mới tạo. Nếu gửi Telegram lỗi sau khi đã tạo việc, lượt sau không gửi lại brief (tránh gửi trùng); việc vẫn hiện ở bản tin sáng.

### Hẹn vừa chốt

Spec [2027-01-02](../docs/specs/2027-01-02-hen-trong-ngay.md), code ở `consumers/telegram-alert/appointment.ts`. Cuộc chat có tin ghi giờ trong ô, hoặc có lời đồng ý mà 2 giờ trước đó có tin ghi giờ, thì hỏi Claude xem hai bên đã chốt hẹn chưa (tối đa 5 cuộc chat mỗi lượt). Chốt rồi thì tạo việc `event` và gửi một tin:

```
Tạo lịch T7, 02/01/2027 15:00 – 16:00: Gặp chị Hoa ở quán · Chị Hoa?
[Tạo lịch] [Bỏ]
```

Cùng cuộc chat, cùng giờ bắt đầu thì chỉ báo một lần, kể cả sau khi bấm Bỏ; bản tin sáng cũng không nhắc lại. Kuma có thêm `appt=<hẹn mới> appt_fail=<Claude lỗi>`.

## telegram-evening

Chốt cuối ngày lúc 21:00 giờ VN: gửi chủ hộp thư MỘT tin Telegram riêng (chia phần như bản tin sáng nếu dài) gồm việc hạn hôm nay chưa xong, việc quá hạn và chat riêng đang chờ chủ hộp thư trả lời. Spec 15/12/2026 mục 3; code ở `consumers/telegram-evening/`. Không gọi Claude, không ghi gì vào gateway (chỉ đọc; nút Xong/Mai do `telegram-bot` xử lý như nút của bản tin sáng), không lưu trạng thái.

Dữ liệu:

- Việc: `GET /v1/tasks` với `status=open` và `status=snoozed`, `kind=task`.
- Chat riêng: MỌI thread `user` (spec 2026-12-17 §1, `GET /v1/threads?type=user`, có nhãn hay không), có tin cuối trong 72 giờ qua. Không đọc group. Với mỗi chat, job đọc tin cuối: chat tính là "chờ" khi người gửi khác `OWNER_UID` và tin đó không chỉ là xác nhận (`isAckOnly`, cùng luật với `telegram-alert`).

Tin gửi (plain text, không `parse_mode`; mục trống thì bỏ cả tiêu đề):

```
Chốt ngày T3, 15/12/2026
== Việc hạn hôm nay chưa xong ==
1. <việc> · <nguồn>
== Việc quá hạn ==
2. <việc> · <nguồn> · hạn 13/12
== Chat riêng chờ anh trả lời ==
- <tên chat> · từ 18:40            (hôm nay)
- <tên chat> · từ T2 14:05         (ngày trước)
Còn N việc chưa có hạn, xem ở bản tin sáng.
```

- "Hạn hôm nay": việc `open` có `due_date` là hôm nay (VN), hoặc `snoozed` có `snooze_until` là hôm nay. "Quá hạn": `due_date` hoặc `snooze_until` trước hôm nay, hạn cũ nhất trước; hạn khác năm hiện tại thì ghi cả năm (`hạn 30/12/2025`). Nguồn là tên thread, việc chủ hộp thư tự thêm là `Anh tự thêm`.
- Mỗi việc đánh số liền (hôm nay trước, quá hạn sau) và có nút Xong/Mai ở tin chứa nó, dùng lại `partitionDigest` và `buildKeyboard` của `telegram-digest`; `callback_data` cùng dạng `t:<id>:done|snooze`.
- Tối đa 20 việc mỗi mục, 15 chat chờ (chờ lâu nhất trước); vượt thì thêm dòng `… và N mục nữa`.
- Dòng `Còn N việc chưa có hạn` (việc `open` không có `due_date`, hoặc `snoozed` không có ngày nhắc lại) chỉ hiện khi N > 0.
- Cả ba mục đều trống ⇒ không gửi tin (vẫn push Kuma `up`, `parts=0`), kể cả khi còn việc chưa có hạn.

### Env

Dùng lại biến của `telegram-digest` (cùng key, quyền `tasks`; từ spec 2026-12-17 là key `--all`; cùng chat). Không cần `CLAUDE_CODE_OAUTH_TOKEN`.

| Biến | Ghi chú |
|---|---|
| `GATEWAY_URL` | dùng chung |
| `DIGEST_GATEWAY_API_KEY` | dùng chung với `telegram-digest` |
| `TELEGRAM_BOT_TOKEN` | dùng chung |
| `DIGEST_TELEGRAM_CHAT_ID` | dùng chung: chat riêng của chủ hộp thư với bot |
| `OWNER_UID` | dùng chung: uid Zalo của chủ hộp thư |
| `EVENING_KUMA_PUSH_URL` | không bắt buộc; URL push của monitor riêng job này |
| `NODE_OPTIONS` | dùng chung (cờ IPv4 cho `api.telegram.org`) |

Mọi biến là secret của Coolify, không đưa vào git, không in ra log hay chat.

### Chạy tay

Trong container `zalo-gateway-jobs` (gửi tin Telegram thật nếu có gì để chốt):

```sh
node dist-consumers/consumers/telegram-evening/main.js
```

Trên máy dev: `pnpm build:consumers` rồi chạy cùng lệnh với env đặt sẵn.

### Lịch chạy

- Lệnh: `node dist-consumers/consumers/telegram-evening/main.js`.
- Lịch: `0 14 * * *` (UTC, tức 21:00 giờ VN), `timeout` 300 giây.
- Kuma: monitor push interval 90.000 giây (một lượt mỗi ngày, chừa dư một lượt trễ).

Chạy xong, job push Kuma `status=up` kèm `tasks_today=<việc hạn hôm nay> tasks_overdue=<việc quá hạn> no_due=<việc chưa có hạn> waiting=<chat chờ> parts=<số tin đã gửi>` (số đếm trước khi cắt 20/15). Lỗi gateway hoặc Telegram (hoặc env sai) thì push `status=down` kèm bước hỏng (`failed at gateway: GatewayError`), log số đếm và thoát mã 1.

### Luật dữ liệu (NĐ 13/2023)

- Chỉ đọc chat riêng (mọi chat, lọc `type=user` trong code) và việc đã lưu ở gateway.
- Telegram chỉ nhận chữ việc (đã lưu ở gateway từ bản tin sáng hoặc việc chủ hộp thư tự thêm), tên thread, giờ và số đếm. Không có nội dung tin Zalo; tin cuối của chat chỉ được đọc để biết người gửi, kiểu tin và có phải xác nhận không.
- Log chỉ có số đếm. Không ghi chữ việc, tên chat, nội dung tin, token. Lỗi Telegram không chứa token hay URL gọi; lỗi gateway không chứa key hay thân phản hồi.

## zalo-link-probe

Đo link ảnh, file của Zalo sống được bao lâu (spec 2026-12-17 §3), để biết bản tin sáng và báo gấp còn tải được tệp cũ tới đâu. Mỗi ngày một lượt, chỉ ĐỌC gateway, không gọi Claude, không gửi Telegram, không ghi gì.

Với mỗi mốc tuổi `1, 3, 7, 14, 21, 30, 45, 60, 90, 120, 180` ngày:

- Lấy tối đa 5 tin `chat.photo` hoặc `share.file` chưa thu hồi, có `attachment.href` thuộc allowlist, nằm trong `[now − (tuổi+1) ngày, now − tuổi ngày)`. Cách lấy: `GET /v1/messages?since=<đầu khoảng>&limit=500` (không nhãn, mọi thread trong phạm vi key), đọc từng trang tới khi đủ 5 tin, gặp tin đã qua cuối khoảng, hết trang, hoặc đủ 4 trang. Không đổi API.
- Gọi `GET` link với `Range: bytes=0-0` qua `consumers/lib/zaloMedia.ts`: chỉ host `zdn.vn`, `zadn.vn`, `dlfl.vn`, `flchat.vn`, `dlmd.me` (và tên con), chặn IP trần, cổng lạ, `user:pass`; chuyển hướng tự theo (redirect manual) tối đa 5 lần, kiểm host MỖI lần; hạn 15 giây mỗi link; lỗi mạng thì thử lại đúng một lần. “Còn” = 200 hoặc 206. Thân phản hồi bị huỷ ngay, không tải.
- Gọi tuần tự, tối đa 55 link mỗi lượt. `main` ép IPv4 cho cả tiến trình (`dns.setDefaultResultOrder("ipv4first")`, `net.setDefaultAutoSelectFamily(false)`), như `zg`.

Log đúng MỘT dòng JSON: `{"level":"info",…,"msg":"zalo-link-probe","buckets":{"1":{"checked":5,"alive":5},"3":{…},…}}`. Không log link, nội dung, tên người hay tên chat.

`consumers/lib/zaloMedia.ts` có thêm `download(url, {maxBytes})` (tải cả tệp vào bộ nhớ, trả bytes và content-type, quá cỡ thì dừng) để bước đọc ảnh và PDF (§2) dùng lại.

### Env

| Biến | Ghi chú |
|---|---|
| `GATEWAY_URL` | dùng chung |
| `ALERT_GATEWAY_API_KEY` | dùng lại key báo gấp (`zg_…`). Key `--all` thì mẫu lấy từ mọi cuộc chat; key theo nhãn thì chỉ từ chat trong nhãn |
| `PROBE_KUMA_PUSH_URL` | không bắt buộc; URL push của monitor riêng job này |
| `NODE_OPTIONS` | dùng chung (job vẫn tự ép IPv4 trong `main`) |

Mọi biến là secret của Coolify, không đưa vào git, không in ra log hay chat.

### Chạy tay

Trong container `zalo-gateway-jobs` (chỉ đọc gateway và gọi link Zalo, không gửi gì):

```sh
node dist-consumers/consumers/zalo-link-probe/main.js
```

### Lịch chạy

- Lệnh: `node dist-consumers/consumers/zalo-link-probe/main.js`.
- Lịch: `10 20 * * *` (UTC, tức 03:10 giờ VN), `timeout` 600 giây.
- Kuma: monitor push interval 90.000 giây.

Chạy xong, job push Kuma `status=up` kèm `1d=<còn>/<đã kiểm> 3d=… … 180d=…`. Gateway lỗi hoặc env sai thì push `status=down` kèm bước hỏng (`failed at gateway: GatewayError`) và thoát mã 1. Link chết hay lỗi mạng khi gọi link chỉ là số đếm, không phải lỗi job.

### Luật dữ liệu (NĐ 13/2023)

- Chỉ đọc tin (loại, giờ, `attachment.href`) qua gateway và gọi link Zalo với `Range: bytes=0-0`; không tải nội dung, không ghi đĩa, không gửi đi đâu.
- Log và Kuma chỉ có số đếm theo mốc. Link Zalo có chữ ký nên coi như bí mật: không vào log, thông báo lỗi hay Kuma.
