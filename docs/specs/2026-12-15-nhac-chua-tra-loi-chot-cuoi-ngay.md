# SPEC: nhắc tin chưa trả lời, chốt cuối ngày 21:00, dọn lỗi nhỏ

- **Ngày:** 15/12/2026 · Trạng thái: đã duyệt (làm cả bốn việc, mục tiêu là sót ít việc nhất).
- **Rủi ro:** 🟡. Chỉ sửa `consumers/` (job chạy theo lịch), không đổi schema, không đổi API gateway, không restart listener.
  - Không ghi gì vào Zalo; `SEND_MODE` giữ `off`.
  - Nội dung chỉ đi giữa gateway, Claude và chat Telegram riêng của chủ hộp thư (như các job đã duyệt). Việc 2 và 3 không gọi Claude.
  - Thêm một Scheduled Task trên app jobs (21:00 VN). Không tạo key mới: job tối dùng lại key của bản tin sáng.

## 1. Kiểm hệ thật trước khi làm (chỉ đọc)
- Bản tin sáng chạy xong, có tạo việc và hẹn.
- Báo gấp chạy đều. Tin khớp từ khoá báo giá được Claude xét lại, không báo nhầm.
- Bot thỉnh thoảng lỗi `getUpdates failed: network`. Lượt sau nhận lại, không mất lệnh.

## 2. Nhắc tin chưa trả lời (bổ sung cho job `telegram-alert`)
Đã có: chat riêng có tin cuối của người khác, quá 3 giờ không có tin mới ⇒ báo một lần (`WAITING_REASON`). Bổ sung:

1. **Bỏ qua tin chỉ để xác nhận.** Chat riêng không tính là “chờ trả lời” khi tin cuối là:
   - `msg_type` là `chat.sticker` hoặc `chat.gif`;
   - hoặc chữ (đã bỏ khoảng trắng, dấu câu, emoji ở hai đầu, chữ thường) ≤ 25 ký tự và khớp trọn
     `^(ok|oke|okie|okay|okela|uh|uk|ừ|ừm|dạ|vâng|vâng ạ|dạ vâng|dạ ok|ok ạ|ok a|ok anh|ok em|ok e|thanks|thank you|tks|cảm ơn.*|cám ơn.*|camon.*)$`.
   - Tin chỉ có emoji (sau khi bỏ hết emoji thì rỗng) cũng là xác nhận.
   - Tin thoại (`chat.voice`), ảnh, file: vẫn tính là chờ trả lời.
   Hàm dùng chung đặt ở `consumers/lib/ack.ts` (`isAckOnly(message)`) vì việc 3 cũng dùng.
2. **Tag tên trong group mà 3 giờ chưa trả lời.** Tin group có `mentioned=true` (raw hoặc `@tên`), người gửi không phải chủ hộp thư,
   thời điểm nằm trong ô chờ (`waitWindowOf(window)`, cùng ô với chat riêng), và trong cùng group **không có tin nào của chủ hộp thư sau tin đó**
   ⇒ báo với lý do `MENTION_WAITING_REASON = "tag tên anh trong group, 3 giờ chưa thấy anh trả lời"`. Mỗi group một dòng.
   - Lấy dữ liệu: `listMessagesWithRaw(tag, since)` đổi `since` từ đầu ô sang đầu ô chờ (`waitWindowOf(window).start`).
     Các lý do cũ vẫn lọc đúng ô 15 phút như hiện nay (`windowMessages`). Không thêm lời gọi gateway.
   - Tin tag tên đã báo ở ô 15 phút lúc đến (lý do 1) vẫn được nhắc lại đúng một lần sau 3 giờ nếu chưa trả lời.
3. Ô ngoài giờ (23:00–06:59) giữ như cũ: không báo. Phần chờ qua đêm đã có cờ “CHỜ ANH TRẢ LỜI” ở bản tin 07:00 và mục chờ trả lời ở tin 21:00 (mục 3).
4. Log và Kuma thêm số đếm `mention_wait=`. Không log nội dung.

## 3. Chốt cuối ngày 21:00 (job mới `telegram-evening`)
- Scheduled Task `0 14 * * *` UTC (21:00 VN), lệnh `node dist-consumers/consumers/telegram-evening/main.js`, timeout 300 giây.
- Env: dùng lại `GATEWAY_URL`, `DIGEST_GATEWAY_API_KEY` (key của bản tin sáng: nhãn `nang`, `bep-dm`, quyền tasks), `TELEGRAM_BOT_TOKEN`,
  `DIGEST_TELEGRAM_CHAT_ID`, `OWNER_UID`; thêm `EVENING_KUMA_PUSH_URL` (tuỳ chọn). Không gọi Claude.
- Dữ liệu:
  - Việc: `listTasks({status:"open", kind:"task"})` + `listTasks({status:"snoozed", kind:"task"})`.
  - Chat riêng: `listThreads(tag)` cho `nang` và `bep-dm`, gộp bỏ trùng, chỉ `type="user"`, `last_message_at` trong 72 giờ qua;
    với mỗi chat, `latestMessage` ⇒ chờ trả lời khi người gửi khác chủ hộp thư và `!isAckOnly`.
- Tin gửi (một tin, chia phần như bản tin sáng nếu dài; nút Xong/Mai đánh số như bản tin sáng, dùng lại `buildKeyboard`, `partitionDigest`):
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
  - “Hạn hôm nay”: `open` có `due_date` = hôm nay VN, hoặc `snoozed` có `snooze_until` = hôm nay. “Quá hạn”: `open` có `due_date` < hôm nay,
    hoặc `snoozed` có `snooze_until` < hôm nay. Nguồn: tên thread, việc tự thêm thì “Anh tự thêm”.
  - Tối đa 20 việc mỗi mục (quá hạn: cũ nhất trước), tối đa 15 chat chờ (chờ lâu nhất trước). Vượt thì thêm dòng “… và N mục nữa”.
  - Mục trống thì bỏ cả tiêu đề. Dòng “Còn N việc chưa có hạn” chỉ khi N > 0.
  - Cả ba mục đều trống: **không gửi tin** (chỉ push Kuma up).
  - Chữ việc và tên chat không cần qua `neutralizeTags` (không vào prompt), nhưng gửi Telegram ở dạng chữ thường (không parse_mode), như bản tin sáng.
- Lỗi gateway hoặc Telegram ⇒ exit 1, Kuma down, log chỉ số đếm (`tasks_today`, `tasks_overdue`, `waiting`, `parts`).

## 4. Dọn lỗi nhỏ
1. **Bot: lỗi mạng khi `getUpdates`.** Lỗi mạng hoặc hết giờ (không phải 409, không phải HTTP 4xx) ⇒ kết thúc lượt êm: exit 0,
   log `warn` với số đếm, **không** push Kuma (lượt tới sẽ push; mạng hỏng kéo dài thì Kuma tự báo vì quá 300 giây không có push).
   Offset chưa xác nhận nên lượt sau nhận lại đủ lệnh. Lỗi khác giữ như cũ.
2. **Alert: nhãn stage.** Lỗi gateway khi tải ngữ cảnh báo giá (`contextFor`) đang ghi stage `quote`; đổi thành `gateway`.
3. Để sau (cần đổi API gateway, phải restart listener): nút “Mai” đọc cả danh sách việc để kiểm việc còn mở; tổng kết tuần đọc mọi hẹn đã xong.

## 5. Kiểm
- Test đơn vị cho `isAckOnly` (sticker, gif, emoji, “Ok ạ!”, “Dạ vâng”, “cảm ơn anh nhiều”, “ok mai gửi nhé” ⇒ không phải xác nhận, tin thoại).
- Alert: chat riêng tin cuối “ok” ⇒ không báo; tag tên 3 giờ trước, chủ hộp thư chưa nhắn ⇒ báo; chủ hộp thư đã nhắn sau đó ⇒ không báo; tag tên ngoài ô chờ ⇒ không báo.
- Evening: chia mục đúng (hôm nay, quá hạn, snoozed tới hạn, không hạn), trống ⇒ không gửi, nút đúng id, chat chờ lọc xác nhận và lọc 72 giờ.
- Bot: getUpdates lỗi mạng ⇒ ok, không push Kuma; 409 như cũ; HTTP 401 vẫn lỗi.
- `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm build:consumers`. Review độc lập trước khi push.
