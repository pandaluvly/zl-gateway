# SPEC: sự kiện chung, webhook ký V2, cấu hình chủ hộp thư

- **Ngày:** 17/12/2026 · Trạng thái: đã duyệt.
- **Quyết định:**
  - Tách thông báo Telegram thành sự kiện qua API. Chat khác, agent khác và nơi nhận sau này nối vào mà không phải sửa job.
  - Đưa các chỗ gắn cứng theo chủ hộp thư hiện tại ra cấu hình, để sau này chuyển giao cho người khác cho dễ.
  - Viết tài liệu cho bên ngoài biết cách nối (§5).
- **Rủi ro:** 🔴 ở §2 (gateway: migration, API mới, restart một lần). Phần jobs (§3, §4) 🟡.
  - `SEND_MODE` giữ `off`. Không đổi cách gửi Zalo.
  - NĐ 13: sự kiện chỉ chứa tóm tắt do Claude rút và mã tin, không chép nguyên tin. Webhook chỉ tới mạng nội bộ (danh sách sẵn có ở `src/api/ssrf.ts`: tailnet `100.64/10`, `10/8`, `172.16/12`, `192.168/16`).

## 1. Hình dạng
```
job (báo gấp, bản tin, nháp…) ──► POST /v1/events ──► bảng events (giữ 30 ngày)
                                                       ├─► GET /v1/events?after=<id>   (kéo, đọc bù sau khi mất kết nối)
                                                       └─► webhook đăng ký theo loại sự kiện, ký V2 (đẩy)
```
- Gateway đã có webhook `message.created` (bảng `webhooks`, `src/api/webhooks.ts`, hàng đợi trong bộ nhớ, thử lại 1s/5s/30s, chặn SSRF). Đợt này **mở rộng** cái có sẵn, không làm hệ thứ hai.
- Telegram vẫn do job gửi như cũ ở đợt này. Về sau, khi một agent nhận webhook giữ token bot, job thôi gửi Telegram; agent đó nhận sự kiện và tự gửi. Bước đó không nằm trong đợt này.

## 2. Gateway (🔴, một lần restart)
### 2.1 Migration `0008_events.sql`
- `api_keys`: thêm `can_emit_events boolean NOT NULL DEFAULT false`, `can_read_events boolean NOT NULL DEFAULT false`.
- Bảng `events` (**đặt tên `api_events`** khi code, 18/12: tên `events` đã có từ 0001 cho sự kiện nhóm Zalo do listener ghi):
  - `id bigserial PK`, `type text NOT NULL`, `created_at timestamptz NOT NULL DEFAULT now()`;
  - `source text NOT NULL` (tên job, `^[a-z0-9-]{1,40}$`), `key_id bigint REFERENCES api_keys(id)`;
  - `thread_id text REFERENCES threads(id)` (có thể null: bản tin sáng không thuộc một chat);
  - `severity text NOT NULL CHECK (severity IN ('info','warn','urgent'))`;
  - `title text NOT NULL` (≤ 200), `summary text` (≤ 4000), `msg_ids text[] NOT NULL DEFAULT '{}'` (≤ 50), `draft_id bigint REFERENCES outbox(id)`, `data jsonb NOT NULL DEFAULT '{}'` (≤ 8 KB khi chuỗi hoá);
  - `dedupe_key text` + `UNIQUE (key_id, source, dedupe_key)`: job chạy lại không tạo trùng, xét trong từng key;
  - chỉ mục `(created_at)`, `(thread_id, id DESC)`.
- `webhooks`: thêm `events text[] NOT NULL DEFAULT '{message.created}'`. Webhook cũ giữ hành vi cũ.
- Dòng Rollback ở đầu file như các migration trước.

### 2.2 Loại sự kiện (danh sách đóng, kiểm trong code)
| type | Ai phát | Khi nào |
|---|---|---|
| `alert.urgent` | telegram-alert | tin có từ khoá gấp |
| `alert.quote` | telegram-alert | Claude xác nhận khách hỏi giá |
| `alert.appointment` | telegram-alert | vừa chốt một hẹn có giờ (thêm 02/01/2027) |
| `alert.mention` | telegram-alert | tag tên chủ hộp thư trong group, quá 3 giờ chưa trả lời |
| `alert.waiting` | telegram-alert | chat riêng chờ trả lời quá 3 giờ |
| `reply.draft` | telegram-alert, telegram-bot | có nháp mới trong outbox (`draft_id`) |
| `digest.morning` | telegram-digest | bản tin 07:00 đã gửi |
| `digest.evening` | telegram-evening | tin chốt 21:00 đã gửi |
| `digest.weekly` | telegram-weekly | tổng kết tuần đã gửi |
| `message.created` | gateway | như cũ, chỉ để đăng ký webhook, không ghi vào `events` |
Thêm loại mới = sửa danh sách này và hằng trong code.

### 2.3 API
- `POST /v1/events` (cần `can_emit_events`, không có ⇒ 403):
  - body `{type, source, severity, title, summary?, thread_id?, msg_ids?, draft_id?, data?, dedupe_key?}`, JSON Schema chặt (`additionalProperties: false`).
  - `thread_id` có ⇒ phải nằm trong phạm vi key, ngoài phạm vi ⇒ 404 như route khác. `draft_id` phải là nháp của đúng `thread_id`.
  - Trùng `(key, source, dedupe_key)` ⇒ 200 trả sự kiện cũ, không phát lại. Mới ⇒ 201 `{id, created_at}`.
  - Sau khi ghi: đẩy cho webhook đăng ký loại đó (không chặn phản hồi).
  - Mỗi lần ghi, nếu lần dọn gần nhất quá 1 giờ: xoá sự kiện cũ hơn 30 ngày.
- `GET /v1/events?after=<id>&types=a,b&limit=` (cần `can_read_events`): sự kiện `id > after`, cũ tới mới, `limit` ≤ 200 (mặc định 50). Sự kiện có `thread_id` chỉ hiện khi thread trong phạm vi key; sự kiện không có `thread_id` chỉ hiện cho key `scope_all`. Trả `{events, next_after}`.
- `GET /v1/events/{id}`: cùng luật phạm vi, không thấy ⇒ 404.
- `POST /v1/webhooks`: thêm trường `events` (mảng loại ở §2.2, mặc định `["message.created"]`). Đăng ký loại khác `message.created` cần `can_read_events`.
- `GET /v1/webhooks` trả thêm `events`.
- `openapi.yaml`, `client/src/index.ts`: thêm các route trên.

### 2.4 Gửi webhook
- Thân gửi: `{"event_type": "<type>", "event": {...}}` cho sự kiện; `{"event_type": "message.created", "event": "message.created", "message": {...}}` cho tin (giữ trường `event` cũ cho bên nhận đang dùng).
- Header ký, gửi **cả hai bộ**:
  - cũ: `x-zg-signature: sha256=<hex HMAC(secret, body)>`, `x-zg-timestamp`;
  - mới, dạng “generic V2”: `X-Webhook-Timestamp: <giây epoch>`, `X-Webhook-Signature-V2: <hex HMAC-SHA256(secret, "<timestamp>.<body>")>`. Bên nhận theo dạng này từ chối chữ ký chỉ-body (V1) và lệch giờ quá 300 giây.
  - `X-Request-ID: evt-<id>` (tin: `msg-<msg_id>`).
- Thời điểm ký = lúc gửi từng lần thử (lần thử lại có timestamp mới).
- Phạm vi: webhook chỉ nhận sự kiện thread trong phạm vi key của nó và khớp `thread_filter`; sự kiện không có thread chỉ tới webhook của key `scope_all`.
- Hàng đợi vẫn trong bộ nhớ như cũ. Gateway restart thì sự kiện đang chờ mất webhook, bên nhận đọc bù bằng `GET /v1/events?after=`.

### 2.5 Quản trị key
- `key:create` thêm cờ `--events` (phát), `--events-read` (đọc + đăng ký webhook sự kiện). `--all` không tự bật hai cờ này.
- Lệnh mới `key:grant <name> [--events] [--events-read] [--tasks] [--tasks-read] [--outbox]`: bật thêm quyền cho key đang dùng, không đổi giá trị key, không tắt quyền nào. Key đã thu hồi ⇒ lỗi.
- `key:list` hiện thêm `events=emit|read|both|no`.

## 3. Jobs phát sự kiện (🟡)
- `consumers/lib/gateway.ts`: `emitEvent(input)` và `listEvents(after, types?)`.
- Mỗi job, **sau khi** gửi Telegram thành công, phát sự kiện tương ứng ở §2.2. Lỗi phát sự kiện không làm hỏng job: đếm `event_ok=`, `event_fail=` trong dòng log cuối. Riêng 403 (key chưa có quyền) đếm `event_off=` và chỉ cảnh báo một lần mỗi lượt.
- `dedupe_key`: báo gấp `"<type>:<thread_id>:<msg_id đầu>"`, nháp `"draft:<draft_id>"`, bản tin `"<type>:<ngày VN>"`.
- `summary` là chữ đã gửi Telegram (đã qua Claude), cắt 4000. Không thêm nguyên văn tin.

## 4. Cấu hình chủ hộp thư (🟡)
- File `consumers/lib/profile.ts`: đọc biến `JOBS_PROFILE`:
  - chuỗi bắt đầu bằng `{` ⇒ JSON;
  - còn lại ⇒ tên file trong `consumers/profiles/<tên>.json` (`^[a-z0-9-]{1,40}$`);
  - không đặt ⇒ profile của chủ hộp thư hiện tại, để bản đang chạy không đổi hành vi. (Bản sau bỏ mặc định này: phải đặt `JOBS_PROFILE`.)
  - Sai dạng ⇒ job dừng với lỗi rõ ràng, không chạy với cấu hình nửa vời.
- Hình dạng (zod):
  ```json
  {
    "owner": { "name": "Minh", "call": "anh", "self": "em" },
    "scope_tags": ["nang", "bep", "bep-noibo", "bep-dm"],
    "digest_sections": [{ "tag": "nang", "title": "Nắng", "types": ["group", "user"] }, { "tag": "bep-dm", "title": "Bếp · chat riêng", "types": ["user"] }],
    "weekly_sections": [{ "title": "Nắng", "tags": ["nang"] }, { "title": "Bếp", "tags": ["bep", "bep-noibo", "bep-dm"] }],
    "quote": { "tag": "nang", "business": "chủ công ty Nắng (tổ chức sự kiện: …)" },
    "reply_style": "…"
  }
  ```
  - `quote` null ⇒ tắt xét báo giá. `reply_style` null ⇒ dùng giọng chung mặc định (lịch sự, ngắn, không chữ tắt).
  - Profile của chủ hộp thư hiện tại chứa đúng các giá trị đang gắn cứng hôm nay (gồm `REPLY_STYLE` hiện có). `consumers/profiles/mau.json` là bản mẫu trống cho người mới.
- Thay chỗ gắn cứng:
  - `ALERT_TAGS`, `BOT_TAGS` ⇒ `scope_tags`;
  - `DIGEST` sections, `weekly` sections ⇒ profile;
  - `QUOTE_TAG` và câu giới thiệu công ty trong `quote.ts` ⇒ `quote`;
  - Tên chủ hộp thư, “anh”, “em” trong mọi prompt và chữ gửi Telegram ⇒ `owner`. Nhãn `[<tên chủ hộp thư>]` trong prompt ⇒ `[<owner.name>]`.
  - `REPLY_STYLE` ⇒ `reply_style`.
- Với profile của chủ hộp thư hiện tại, mọi prompt và tin gửi ra phải **y hệt** hôm nay: test cũ giữ nguyên kỳ vọng, thêm test cho profile khác.
- Không đổi ở đợt này: job `sheet-daily` (ghi báo cáo ra Google Sheets), `OWNER_UID`, `OWNER_MENTION_NAMES`, `DIGEST_TELEGRAM_CHAT_ID` (đã là biến môi trường).

## 5. Tài liệu
- `docs/tich-hop-su-kien.md`: cách một bên ngoài (agent nhận webhook, chat khác) nối vào: xin key, kéo `GET /v1/events`, đăng ký webhook, kiểm chữ ký V2, mẫu cấu hình bên nhận.
- `docs/cai-dat-cho-nguoi-moi.md`: cài gateway cho một người khác. Dữ liệu tin, phiên Zalo, key **không** chuyển giao (NĐ 13); tài khoản Zalo mới, DB trống, profile mới.

## 6. Kiểm
- Gateway: test DB cho migration, quyền, phạm vi, dedupe, dọn 30 ngày, webhook theo loại, chữ ký V2 (tính lại bằng HMAC trong test), webhook cũ vẫn nhận `message.created` như trước.
- Jobs: test phát sự kiện (thành công, 403, lỗi mạng), profile (profile hiện tại y hệt, profile khác đổi tên trong prompt, JSON hỏng ⇒ dừng).
- Toàn bộ: typecheck, lint, vitest, `build:consumers`. Review độc lập.
- Sau deploy: tạo key thử `--events --events-read`, phát một sự kiện, đọc lại, thu hồi key. Cấp `--events` cho 4 key job bằng `key:grant` (không đổi giá trị key, không đụng env).
