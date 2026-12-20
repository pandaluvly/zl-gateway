# SPEC: zl-gateway v1, kho tin Zalo chung cho mọi app

- **Project:** zl-gateway
- **Ngày:** 07/12/2026 · Claude (điều phối)
- **Trạng thái:** đã duyệt 07/12/2026 (quyết định ở §12). Các bước deploy 🔴 vẫn duyệt từng bước.
- **Rủi ro:** 🔴 (dữ liệu cá nhân của người ngoài, DB mới trên máy chủ prod, mở cổng tailnet, thư viện không chính thức có thể làm khoá tài khoản Zalo)
- **ADR đi kèm:** `docs/adr/ADR-001-zca-js-listener-va-luong-gui-tat-cung.md`

## 1. Business goal
Công ty Bếp có vài chục group đối tác trên Zalo cá nhân của chủ hộp thư. Hiện không ai biết group nào đang im, ai chờ ai. Zalo không cho kéo lịch sử cũ (đã thử ngày 07/12), nên mỗi ngày chưa lưu là mất thêm một ngày dữ liệu. Gateway lưu mọi tin từ lúc chạy trở đi, rồi cho từng app đọc phần được phép qua API. App đầu tiên là báo cáo sáng cho Bếp.

## 2. User story
**Personas**
- P1 Chủ hộp thư: chủ tài khoản Zalo, xem được mọi thứ, là người quét QR khi phiên chết.
- P2 App báo cáo của Bếp (job sáng): chỉ thấy group của Bếp, ghi ra Google Sheet CRM.
- P3 App khác sau này (một agent khác, app nội bộ...): mỗi app một key, phạm vi hẹp.

**Stories**
- **US1** Là chủ hộp thư, tôi muốn mọi tin Zalo mới được lưu liên tục, để không mất dữ liệu khi bận.
  - AC1.1 Tin mới trong group và chat 1-1 vào bảng `messages` trong vòng 10 giây, không trùng (unique theo msg id).
  - AC1.2 Listener rớt (mạng, Zalo đóng 1006) thì tự nối lại với backoff 5s → 10s → … tối đa 5 phút.
  - AC1.3 Phiên hết hạn (đăng nhập bị từ chối) ⇒ trạng thái `need_qr`, báo chủ hộp thư, không thử đăng nhập lại. Bị phiên khác đá (Zalo báo trùng kết nối, vd mở chat.zalo.me) 3 lần trong 10 phút ⇒ dừng thử lại (`stopped`) và báo chủ hộp thư. Mất kết nối vì mạng/server thì không tính vào ngưỡng này, cứ nối lại theo AC1.2. *(Chốt 07/12/2026 sau review phase 2: luật cũ đếm mọi lần đóng làm mạng chập chờn cũng dừng hẳn gateway.)*
- **US2** Là chủ hộp thư, tôi muốn đăng nhập lại bằng QR mà không phải SSH vào máy chủ.
  - AC2.1 Khi cần QR: gateway sinh ảnh QR, chủ hộp thư nhận được trong ≤ 1 phút (kênh: câu hỏi Q1).
  - AC2.2 Phiên mới được mã hoá AES-256-GCM rồi lưu vào `accounts`; không xuất hiện trong log, repo, biến môi trường in ra.
- **US3** Là app báo cáo của Bếp, tôi muốn đọc tin của các group mang nhãn `bep`, và chỉ những group đó.
  - AC3.1 Gọi `/threads` bằng key của app này chỉ trả thread khớp phạm vi; gọi thread ngoài phạm vi trả 404 (không lộ là có tồn tại).
  - AC3.2 Mọi lượt gọi, kể cả bị từ chối, có một dòng `access_log`.
- **US4** Là chủ hộp thư, mỗi sáng tôi muốn thấy group nào của Bếp có tin mới, nói gì, group nào im quá 7 ngày.
  - AC4.1 07:30 (giờ VN) job ghi vào tab "Zalo hằng ngày" của Sheet có id `SHEET_DAILY_ID`; không đụng tab khác (job chỉ được ghi vào đúng range của tab này).
  - AC4.2 Chạy lại cùng ngày thì ghi đè dòng của ngày đó, không nhân đôi.

## 3. Scope
1. **Listener** (Node 22, zca-js ghim đúng `2.4.0`): một tiến trình, một tài khoản. Lưu tin, sự kiện group (thêm/rời/đổi tên), cập nhật thread khi có sự kiện.
2. **Đồng bộ danh bạ lần đầu**: `getAllGroups` → `getGroupInfo` 20 id/lần, nghỉ 3 giây giữa các lần, timeout 20s, thử lại tối đa 2 lần; `getUserInfo` cho người tạo/phó nhóm cũng 20 id/lần. Sau đó chỉ làm mới một thread khi có sự kiện đổi tên/thành viên, và quét lại toàn bộ tối đa 1 lần/tuần.
3. **Bảng** (Postgres, database `zalo_gateway`, role `zalo_gateway` riêng, chỉ có quyền trên DB này):
   - `accounts` (id, zalo_uid, tên hiển thị, session_ciphertext, session_iv, trạng thái `active|need_qr|stopped`, last_connected_at)
   - `threads` (id Zalo, account_id, type `group|user`, tên, creator_uid, created_at Zalo, member_count, updated_at)
   - `members` (thread_id, uid, tên hiển thị, vai `creator|admin|member`, joined_at, left_at)
   - `messages` (msg_id UNIQUE, cli_msg_id, thread_id, sender_uid, sender_name, ts, type, text, attachment jsonb (tên, cỡ, mime, url Zalo; KHÔNG tải file về ở v1), raw jsonb, received_at)
   - `events` (id, thread_id, loại, actor_uid, target_uids, payload jsonb, ts)
   - `api_keys` (id, tên app, key_hash sha256, scope: `all` | danh sách nhãn | danh sách thread_id, revoked_at, created_at)
   - `access_log` (ts, key_id, method, path, thread_id, status, số dòng trả về, ip). Không ghi nội dung tin.
   - `webhooks` (id, key_id, url, thread_filter, secret ký HMAC, active)
   - Full-text: cột `tsvector` dùng cấu hình `simple` + `unaccent` để tìm tiếng Việt có/không dấu.
4. **API** (Fastify), chỉ nghe trên IP tailnet `<IP tailnet>:8790` và mạng docker nội bộ, Bearer key:
   - `GET /threads` · `GET /threads/:id/messages?since=&limit=` (limit ≤ 500, phân trang theo ts+msg_id) · `GET /search?q=&thread=` · `POST /webhooks` · `DELETE /webhooks/:id`
   - `GET /healthz` (không cần key): `{listener: connected|reconnecting|need_qr, last_message_at}`
   - Webhook chỉ gửi tới URL trong tailnet hoặc mạng docker (chặn IP public, chống SSRF), body ký HMAC-SHA256.
5. **Cấp key**: lệnh CLI trong container `node dist/cli.js key:create --name bao-cao --tags bep`; nhãn gắn bằng `tag:add`, `tag:rule` (§3b). Key in ra một lần duy nhất, DB chỉ giữ hash. `key:list`, `key:revoke`.
6. **Theo dõi**: listener đẩy nhịp lên monitor nhịp (push monitor) mỗi 60s khi đang nối; vắng nhịp 5 phút thì monitor báo qua kênh cảnh báo máy chủ hiện có. Trạng thái `need_qr` thì ngừng đẩy nhịp và gửi thêm tin báo riêng.
7. **Backup**: thêm container Postgres này vào danh sách DB của script backup máy chủ. Script đó đã dump hằng ngày, mã hoá `age` (khoá riêng không nằm trên máy chủ), đẩy ra kho lưu trữ ngoài, có diễn tập khôi phục.
8. **Job báo cáo sáng** (thư mục `consumers/sheet-daily/` trong cùng repo, chạy như Coolify Scheduled Task): đọc API bằng key `bao-cao`, ghi Sheet bằng service account riêng (không dùng tài khoản quản trị chung). Mỗi group một dòng gồm ngày, tên group, số tin mới 24h, người gửi, tin cuối (giờ, người, 200 ký tự đầu), số ngày im, cờ "IM > 7 NGÀY", và một câu tóm tắt do Claude viết (§12 Q3).
9. **Luồng gửi tin / tự trả lời: dựng sẵn khung, TẮT CỨNG** (yêu cầu ngày 07/12, xem ADR-001 và Q4):
   - Bảng `outbox` (id, thread_id, text, nguồn `manual|auto_rule|llm`, trạng thái `draft|approved|sent|rejected|failed`, người duyệt, approved_at, sent_at, lỗi).
   - Bảng `auto_reply_rules` (thread/regex, điều kiện, mẫu trả lời, active) để sau này bật.
   - Biến `SEND_MODE=off|approve|auto`, mặc định `off`. Khi `off`: không đăng ký route gửi, không có code path nào gọi `api.sendMessage`; có test chặn điều này. `approve`: mọi tin vào `outbox` ở trạng thái `draft`, chỉ khi chủ hộp thư duyệt mới gửi. `auto`: chỉ cho thread có trong whitelist, giới hạn tốc độ, mọi tin vẫn ghi `outbox`.
   - Bật mode khác `off` là việc 🔴 riêng, mỗi lần đổi phải được duyệt.

## 3b. Lưu ở đâu, tra cứu thế nào
Yêu cầu: các project khác phải tra cứu được, nên phần này làm kỹ.

**Nơi lưu duy nhất:** Postgres `zalo_gateway` trên máy chủ chạy gateway. Không project nào chép tin sang DB riêng của mình làm nguồn thật; app nào cần thì đọc qua API (cache được, nhưng gateway là gốc).

**Thiết kế để tra cứu bền:**
- **ID ổn định:** mọi thứ khoá theo id Zalo (`thread_id`, `uid`, `msg_id`), không theo tên. Tên group đổi thì `threads.name` cập nhật, lịch sử tên nằm trong `events`.
- **Nhãn dự án (`thread_tags`)** thay cho việc lọc theo tên: mỗi thread gắn một hoặc nhiều nhãn (`bep`, `bep-noibo`, `gia-dinh`, `quan-ca-phe`, `cong-ty`...). Nhãn gắn tự động bằng luật theo tên lúc thread mới xuất hiện (vd tên có "Bếp" ⇒ `bep`), chủ hộp thư sửa tay bằng CLI. Scope của key là danh sách nhãn (vd key `bao-cao` = `bep`) ⇒ group đổi tên không làm app mất hay thấy thừa dữ liệu. Regex tên chỉ còn là luật gợi ý nhãn.
- **Danh bạ người (`people`)**: một dòng mỗi `uid` (tên hiển thị, tên Zalo, lần đầu/cuối thấy), cộng `people_aliases` để chủ hộp thư ghi "đây là anh X, chủ quán Y" và liên kết sang CRM sau này. Bảng `members` nối người với thread.
- **Tìm kiếm:** full-text tiếng Việt có/không dấu (`unaccent` + `simple`), lọc theo nhãn, thread, người gửi, khoảng ngày.
- **Một luồng đọc theo thời gian cho mọi app:** `GET /v1/messages?tag=bep&since=<cursor>` trả tin mới qua mọi thread trong phạm vi, cursor ổn định (ts + msg_id) ⇒ job hằng ngày, bot, báo cáo đều đọc tiếp từ chỗ dừng mà không sót, không trùng.

**API v1 đầy đủ** (thay danh sách ở §3.4; mọi đường có tiền tố `/v1`, đổi phá vỡ thì ra `/v2`, giữ `/v1` ít nhất 3 tháng):
- `GET /v1/threads?tag=&type=&q=` · `GET /v1/threads/:id` (kèm thành viên, nhãn)
- `GET /v1/threads/:id/messages?since=&until=&limit=`
- `GET /v1/messages?tag=&since=&limit=` (luồng theo thời gian, nhiều thread)
- `GET /v1/search?q=&tag=&thread=&from=&to=&sender=`
- `GET /v1/people?q=` · `GET /v1/people/:uid` (chỉ trả người có mặt trong thread thuộc phạm vi key)
- `POST /v1/webhooks` · `DELETE /v1/webhooks/:id`
- `GET /healthz`
- Hợp đồng viết bằng **OpenAPI** (`openapi.yaml` trong repo, test đối chiếu tự động với code) + gói client TypeScript nhỏ (thư mục `client/`) dùng chung, để project nào cũng gọi cùng một cách.

**Agent của chủ hộp thư tra cứu trực tiếp:** thêm role Postgres chỉ đọc `zalo_gateway_ro` cho MCP Postgres đã có, để agent ở bất kỳ project nào hỏi được "tuần trước group X bàn gì" mà không cần cấp key. Role này thấy tất cả như key scope `all`, nên chỉ cấp cho MCP trên máy của chủ hộp thư (Q6).

**Tài liệu chung:** một trang hướng dẫn: gateway là gì, URL nội bộ, cách xin key, bảng nhãn hiện có, ví dụ gọi bằng `curl` và bằng client TS, luật dữ liệu (NĐ 13, không gửi nội dung ra dịch vụ ngoài khi chưa duyệt). Thêm một dòng vào danh mục connector để agent ở project khác tìm ra.

## 4. Non-scope (v1)
- Gửi tin thật, dù ở mode nào (chỉ dựng khung và test).
- Tải ảnh/file đính kèm về lưu (chỉ giữ metadata + URL Zalo; URL có thể hết hạn).
- Kéo lịch sử cũ (Zalo đã gỡ API). Muốn có thì làm riêng bằng một agent đọc app Zalo trên Mac (brief cũ `prototype/codex-task.md`, thư mục đã xoá 10/12, xem lại trong lịch sử git).
- Nhiều tài khoản Zalo (schema có `account_id` sẵn, code chỉ chạy một).
- Giao diện web.

## 5. Acceptance xuyên suốt
- [ ] Không chuỗi phiên/cookie/key nào trong log (test grep log khi chạy giả lập đăng nhập).
- [ ] Cổng 8790 không tới được từ IP public (kiểm từ ngoài), tới được từ Mac qua tailnet.
- [ ] Tốc độ gọi Zalo: không quá 1 lệnh `getGroupInfo` mỗi 3 giây; không có vòng lặp nào gọi Zalo theo từng tin nhắn.
- [ ] `SEND_MODE=off` thì không có route gửi, grep `sendMessage` chỉ thấy trong module outbox có cổng chặn.
- [ ] Backup ngày đầu có dump `zalo_gateway`, khôi phục thử được vào Postgres sạch.
- [ ] Lint, typecheck, test hẹp xanh; CI xanh trên HEAD.

## 6. Edge cases
- Chủ hộp thư mở chat.zalo.me trên trình duyệt: listener bị đá (1006). Đếm là một lần rớt, nối lại; nếu Zalo cứ đá thì sau 3 lần/10 phút báo "đang có phiên web khác". Ghi vào docs: không mở Zalo web khi gateway chạy (app Zalo PC/điện thoại thì không sao).
- Đổi IP rồi dùng cookie cũ dễ bị khoá ⇒ trên máy chủ không nạp cookie từ Mac, luôn QR mới.
- Tin bị thu hồi (undo): giữ tin gốc, ghi `events` loại `undo` và cờ `recalled_at` trên message.
- Tin sửa, reaction: ghi `events`, không sửa `text` gốc.
- Tin đến khi DB chết: đệm trong bộ nhớ tối đa 10.000 tin, healthz báo `db_down`; quá thì báo động (chấp nhận mất, không đệm ra đĩa ở v1).
- Thread mới chưa có trong `threads`: tạo dòng tối thiểu từ tin, xếp hàng lấy info sau (theo nhịp giới hạn).
- Regex của key lỗi: từ chối lúc tạo key.

## 7. Tác động
- **Data:** DB mới, dữ liệu cá nhân của người ngoài (NĐ 13/2023). Không rời hạ tầng của chủ hộp thư: máy chủ và kho sao lưu (bản mã hoá). Ngoại lệ chủ hộp thư đã yêu cầu: Google Sheet của Bếp nhận đoạn trích tin cuối của các group Bếp.
- **Auth:** API key theo app, hash trong DB. Key của chủ hộp thư có scope `all`.
- **Bên ngoài:** zca-js giả lập web client Zalo, có thể làm tài khoản cá nhân của chủ hộp thư bị khoá. Tailscale ACL thêm `tcp:8790`.

## 8. Risk & Rollback
- 🔴. Rollback: dừng app trên Coolify (listener ngừng, dữ liệu còn nguyên). Prototype trên Mac đã xoá 10/12 cùng phiên đăng nhập của nó; muốn nghe lại thì chạy gateway ở nơi khác và quét QR. Gỡ cổng khỏi ACL. DB giữ nguyên cho tới khi chủ hộp thư bảo xoá.
- Tài khoản bị khoá: dừng gateway ngay, không thử lại tự động.

## 9. Kế hoạch làm (mỗi phase giao một lần, verify riêng)
| Phase | Nội dung | Verify | Cần chủ hộp thư |
|---|---|---|---|
| 0 | Repo, TS, lint, test, CI GitHub Actions, Dockerfile | `pnpm lint && pnpm typecheck && pnpm test`, CI xanh | Tạo repo GitHub private `<owner>/zl-gateway` |
| 1 | Migration schema + role | test migration trên Postgres tạm (docker test ở CI) | Duyệt schema |
| 2 | Listener + lưu tin + reconnect + đồng bộ danh bạ (zca-js mock trong test) | test đơn vị + chạy thử trên Mac 10 phút với phiên đăng nhập sẵn có (đọc, không gửi) | — |
| 3 | QR login + mã hoá phiên + báo chủ hộp thư | test mã hoá, giả lập sự kiện QR | Chọn kênh Q1 |
| 4 | API + scope + access_log + webhooks | test scope, SSRF, 404 ngoài phạm vi | — |
| 5 | Khung outbox tắt cứng | test "off thì không route, không gọi send" | — |
| 6 | Deploy: tạo DB, app Coolify, cổng 8790, ACL, monitor nhịp, backup | healthz, quét QR, tin thật vào DB | 🔴 duyệt từng bước |
| 7 | Job báo cáo sáng + Sheet | chạy tay một lần, kiểm tab | Duyệt service account + mẫu cột |
| 8 | Tắt listener trên Mac, viết trang "cách app gọi zl-gateway" | — | — |

Review: một phiên Claude Opus mới review sau phase 1, 3, 4 và trước deploy; đây là việc 🔴 nên có thêm một lượt review bằng engine khác.

## 10. Manual test plan
1. Gửi tin vào một group thử từ điện thoại: có trong `messages` < 10s.
2. Mở chat.zalo.me 1 phút rồi tắt: listener bị đá, tự nối lại; nếu bị đá ≥ 3 lần trong 10 phút thì dừng và Telegram báo. Ngắt mạng máy chủ 1 phút: tự nối lại, không dừng.
3. Xoá phiên trong DB: nhận QR, quét, chạy lại.
4. Key `bao-cao` gọi thread gia đình: 404. Có dòng access_log.
5. `curl` từ IP public vào 8790: không kết nối được.
6. Chạy job báo cáo sáng 2 lần trong ngày: tab chỉ có một bộ dòng cho ngày đó.

## 11. Câu hỏi cần chốt trước khi làm
- **Q1 Kênh gửi QR.** (a) Trang `/admin/qr` chỉ mở trong tailnet, monitor báo "cần quét QR" kèm đường dẫn; mở trên Mac rồi quét bằng điện thoại. Không thêm bên thứ ba. *(phương án đề xuất)* (b) Bot Telegram gửi thẳng ảnh QR: tiện khi không ngồi máy, nhưng ảnh đi qua Telegram và cần chọn bot.
- **Q2 Key `bao-cao`** có thấy các group nội bộ có chữ "Bếp" (các group nội bộ của công ty) không? Prototype đang loại bốn group này.
- **Q3 Tóm tắt sáng:** v1 chỉ thống kê + trích tin cuối, không LLM. Muốn tóm tắt bằng model thì chọn model nào (gửi nội dung tin đối tác ra ngoài).
- **Q4 Tự trả lời:** có yêu cầu mở sẵn luồng tự trả lời, ban đầu chưa bật. Điều này đổi quyết định "chỉ đọc" ngày 07/12. Đề xuất làm khung `SEND_MODE` như §3.9, mặc định `off`, và khi bật thì đi bước `approve` (chủ hộp thư duyệt từng tin) trước `auto`. Lưu ý: gửi tin qua zca-js làm tăng nguy cơ khoá tài khoản cá nhân hơn chỉ nghe, và người nhận sẽ tưởng chính chủ hộp thư trả lời.
- **Q5 Lưu vô thời hạn cả chat gia đình:** đã chốt. Câu hỏi thêm: có cần lệnh xoá dữ liệu theo người/thread khi có người yêu cầu (quyền xoá theo NĐ 13) không? Đề xuất có lệnh CLI `purge --thread` ở v1.
- **Q6 Agent đọc thẳng DB:** có cho MCP Postgres một role chỉ đọc `zalo_gateway_ro` (thấy mọi tin, kể cả chat gia đình) không? Nếu không, agent cũng phải đi qua API bằng key như app.

## 12. Quyết định (07/12/2026)
- **Q1:** gửi QR qua **bot Telegram riêng** cho nhanh. Ảnh QR đi qua Telegram, nội dung tin Zalo thì không. Bot tạo mới bằng BotFather, token để trong kho bí mật, đưa vào Coolify làm secret. Cùng bot báo "phiên chết / bị đá liên tục"; monitor nhịp vẫn canh như §3.6.
- **Q2:** key `bao-cao` **thấy cả** 4 group nội bộ ⇒ key này = nhãn `bep` + `bep-noibo`.
- **Q3:** tóm tắt bằng **gói Claude của chủ hộp thư**, gọi CLI: `claude -p --model sonnet --output-format json --tools "" --strict-mcp-config --no-session-persistence --setting-sources ""`, chạy trong thư mục tạm rỗng, token `CLAUDE_CODE_OAUTH_TOKEN` lấy từ `claude setup-token` (token riêng cho zl-gateway, secret Coolify, không vào git/log). Chỉ gửi tin của group nhãn `bep`/`bep-noibo` có tin mới. Claude hỏng thì vẫn ghi dòng thống kê, cột tóm tắt để "(chưa tóm tắt được)".
- **Q4:** tự trả lời **tính sau**. Giữ khung `outbox` + `SEND_MODE=off` như §3.9, chưa làm luật bật.
- **Q5:** không cần lệnh xoá theo người/thread.
- **Q6:** cho phép role chỉ đọc `zalo_gateway_ro` cho MCP Postgres.
- **Q7:** tạo repo GitHub private `<owner>/zl-gateway`.
