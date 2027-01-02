# Nối vào zl-gateway: sự kiện và webhook

Tài liệu cho bên muốn nhận thông báo từ gateway: Hermes, một chat khác, một app sau này. Thiết kế và lý do nằm ở [spec 17/12/2026](specs/2026-12-17-su-kien-webhook-cau-hinh-chu.md).

## Tóm tắt
- Job (báo gấp, bản tin, nháp trả lời) ghi **sự kiện** vào gateway. Bên ngoài nhận sự kiện theo hai cách:
  - **Kéo:** `GET /v1/events?after=<id>`. Không mất gì khi bên nhận tắt máy: mở lại thì đọc tiếp từ id cuối đã xử lý.
  - **Đẩy:** đăng ký webhook, gateway gửi ngay khi có sự kiện, ký HMAC.
- Nên dùng cả hai: webhook để nhanh, kéo để đọc bù. Gateway restart thì sự kiện đang chờ gửi webhook bị mất, nhưng vẫn nằm trong bảng `events` 30 ngày.
- Gateway nối lại thì tự lấy bù tin lỡ. Tin đó vào muộn nhưng `ts` vẫn là giờ gửi thật, và vẫn phát webhook `message.created`. App kéo tin theo `since` nên lùi lại vài phút so với lần đọc trước rồi bỏ trùng theo `msg_id`.
- Sự kiện chỉ có tóm tắt và mã tin. Cần đọc tin gốc thì gọi `/v1/threads/{id}/messages` hay `/v1/messages` bằng chính key của mình, nên chỉ thấy đúng phạm vi key đó.

## 1. Xin key
Chủ gateway tạo key trong container gateway, key chỉ hiện một lần:

```sh
node dist/cli.js key:create --name hermes --all --tasks-read --outbox --events-read
```

- `--events-read`: đọc sự kiện và đăng ký webhook sự kiện.
- `--tasks-read` chỉ đọc việc. Bên nào xử lý nút Xong/Mai hay thêm việc (như Hermes) thì cần `--tasks` để ghi.
- `--events`: phát sự kiện (chỉ job cần).
- `--outbox`: tạo nháp và bấm Gửi (Gửi chỉ chạy khi gateway đặt `SEND_MODE=approve`, mặc định tắt).
- Key cũ cần thêm quyền thì dùng `key:grant --name <tên> --events-read`, giá trị key không đổi.
- Key cất ở nơi giữ secret của bên nhận (Coolify env, keychain), không đưa vào git hay chat.

## 2. Loại sự kiện
| `event_type` | Ý nghĩa |
|---|---|
| `alert.urgent` | tin có từ khoá gấp |
| `alert.quote` | khách hỏi giá (Claude đã xét) |
| `alert.mention` | có người tag tên chủ hộp thư trong group, quá 3 giờ chưa trả lời |
| `alert.waiting` | chat riêng chờ trả lời quá 3 giờ; hoặc vừa có cuộc gọi nhỡ, tin thoại chưa trả lời |
| `alert.appointment` | vừa chốt một hẹn có giờ; `data.task_id` là id việc cho nút Tạo lịch, `data.start`, `data.end` là giờ hẹn. Không có khi `ALERT_EVENTS_OFF=1` |
| `reply.draft` | có nháp trả lời mới (`draft_id`); không có từ `telegram-alert` khi `ALERT_DRAFTS_OFF=1` |
| `digest.morning`, `digest.evening`, `digest.weekly` | bản tin 07:00, tin chốt 21:00, tổng kết tuần đã gửi. `digest.morning` có thêm `data` để dựng lại bản tin kèm nút, xem `consumers/README.md` mục telegram-digest |
| `message.created` | mỗi tin mới (chỉ qua webhook, không nằm trong `/v1/events`) |

Một sự kiện:

```json
{
  "id": "1042",
  "type": "alert.waiting",
  "created_at": "2026-12-17T03:15:02Z",
  "source": "telegram-alert",
  "severity": "warn",
  "thread_id": "1234567890",
  "title": "…",
  "summary": "…",
  "msg_ids": ["…"],
  "draft_id": "57",
  "data": {}
}
```

## 3. Kéo
```http
GET /v1/events?after=1041&types=alert.urgent,reply.draft&limit=50
Authorization: Bearer zg_…
```
Trả `{events, next_after}`, cũ tới mới. Lưu `next_after` rồi lần sau gửi lại qua `after`. Sự kiện không gắn chat nào (bản tin) chỉ hiện với key `--all`.

## 4. Đăng ký webhook
```http
POST /v1/webhooks
Authorization: Bearer zg_…
Content-Type: application/json

{"url": "http://hermes:8644/webhooks/zalo", "events": ["alert.urgent", "alert.quote", "alert.mention", "alert.waiting", "reply.draft"]}
```
- Phản hồi có `secret`, chỉ hiện một lần. Cất nó cùng chỗ với key.
- URL chỉ được trỏ vào mạng nội bộ: tailnet (`100.64.0.0/10`) hoặc mạng Docker/LAN (`10/8`, `172.16/12`, `192.168/16`). IP public, `localhost` bị từ chối.
- Xem và xoá: `GET /v1/webhooks`, `DELETE /v1/webhooks/{id}`.

## 5. Kiểm chữ ký
Mỗi lần gửi có các header:

| Header | Giá trị |
|---|---|
| `X-Webhook-Timestamp` | giây epoch lúc gửi |
| `X-Webhook-Signature-V2` | hex HMAC-SHA256(secret, `<timestamp>.<thân request>`) |
| `X-Request-ID` | `evt-<id>` hay `msg-<msg_id>`, dùng để bỏ trùng |
| `X-ZG-Signature`, `X-ZG-Timestamp` | kiểu cũ, chỉ ký thân; giữ cho bên nhận đời đầu |

Bên nhận phải:
- tính lại HMAC trên **đúng byte thân nhận được**, so bằng hàm so sánh hằng thời gian;
- từ chối khi timestamp lệch quá 300 giây;
- bỏ qua `X-Request-ID` đã xử lý (gateway thử lại sau 1, 5, 30 giây khi không nhận được 2xx).

Thân request: `{"event_type": "<loại>", "event": { …sự kiện như mục 2… }}`.

## 6. Mẫu cho Hermes
Hermes đọc chữ ký V2 sẵn (`signature: generic`) và lấy loại sự kiện từ trường `event_type`. Phác thảo route (tên khoá theo bản Hermes đã thử; bản Hermes khác có thể đổi tên khoá):

```yaml
platforms:
  webhook:
    extra:
      routes:
        zalo:
          secret: ${ZALO_GATEWAY_WEBHOOK_SECRET}
          signature: generic
          events: [alert.urgent, alert.quote, alert.mention, alert.waiting, reply.draft]
          prompt: |
            Gateway Zalo báo: {event_type} — {event.title}
            {event.summary}
            Thread {event.thread_id}, nháp {event.draft_id}. Đọc thêm tin bằng skill zalo nếu cần rồi đề xuất cách xử lý cho anh.
          deliver: telegram
          mirror_to_session: true
```

- Hermes và gateway phải chung một mạng Docker (trên Coolify là mạng `coolify`). Gateway gọi tới Hermes bằng alias trong mạng đó, Hermes gọi gateway ở `http://zl-gateway:8790`.
- Hermes không bao giờ tự gửi Zalo: chỉ tạo nháp (`POST /v1/outbox`), chủ hộp thư bấm Gửi.

## 7. Nhận và gửi file
Thiết kế ở [spec 18/12/2026](specs/2026-12-18-gui-nhan-file-hinh.md). Ví dụ dưới gọi gateway ở `http://zl-gateway:8790`, key để trong biến `ZG_KEY`.

### Tải file khách gửi
Mỗi tin trong `/v1/threads/{id}/messages`, `/v1/messages` và `/v1/search` có trường `file`. Tin ảnh hay tin file có thể tải thì `file` có dạng `{"kind": "image", "name": "…", "size": 482133, "ext": "jpg"}`; tin khác thì `null`. App không cần đọc `attachment` thô hay tự gọi máy chủ của Zalo:

```sh
curl -sS -H "Authorization: Bearer $ZG_KEY" -OJ \
  http://zl-gateway:8790/v1/messages/<msg_id>/file
```

- `-OJ` lưu file theo tên gateway trả trong `Content-Disposition`. curl chỉ đọc bản tên không dấu (`filename`), còn tên gốc có dấu nằm ở `filename*`. Ảnh thì tên là `<msg_id>.jpg`, video `<msg_id>.mp4`, tin thoại `<msg_id>.m4a` (hay `.aac`), gif `<msg_id>.gif`.
- Tải được: ảnh, file mọi đuôi, video, tin thoại, gif. Trường `file` của tin cho biết loại (`kind`), cỡ, và số giây (`duration`) của video, tin thoại.
- Key đọc thường là đủ. Tin ngoài phạm vi key trả 404 như tin không tồn tại.
- Gateway chuyển thẳng byte từ Zalo sang app, không giữ lại bản nào. Trần mặc định 2 GB (`MAX_DOWNLOAD_BYTES`), quá trần trả 413 `file_too_large`. Link Zalo hết hạn hay hỏng trả 502 `file_unavailable`. Zalo không gửi byte nào trong 30 giây thì 504 `file_timeout`, hay cắt giữa chừng nếu đang trả dở. File lớn tải lâu: app đặt thời gian chờ đủ dài.

### Gửi kèm hình, file
Gửi file là ba bước: tạo nháp, thêm file vào nháp, rồi **người** bấm Gửi.

```sh
# 1. Tạo nháp. Chữ được để rỗng nếu chỉ gửi file.
curl -sS -H "Authorization: Bearer $ZG_KEY" -H "Content-Type: application/json" \
  -d '{"thread_id": "<thread_id>", "text": "Dạ em gửi anh báo giá ạ", "source": "llm"}' \
  http://zl-gateway:8790/v1/outbox

# 2. Thêm file vào nháp vừa tạo (id lấy từ bước 1).
printf '{"filename": "bao-gia.pdf", "media_type": "application/pdf", "data_base64": "%s"}' \
  "$(base64 < bao-gia.pdf | tr -d '\n')" > /tmp/file.json
curl -sS -H "Authorization: Bearer $ZG_KEY" -H "Content-Type: application/json" \
  --data-binary @/tmp/file.json http://zl-gateway:8790/v1/outbox/<id>/files

# File lớn (trên 20 MB, như video): gửi byte thô, tên file trong query.
curl -sS -H "Authorization: Bearer $ZG_KEY" -H "Content-Type: video/mp4" \
  -T clip.mp4 "http://zl-gateway:8790/v1/outbox/<id>/files?filename=clip.mp4"
```

- Mỗi nháp nhận tối đa 5 file. Gateway có `OUTBOX_FILES_DIR` (cất file trên đĩa): 100 MB mỗi file và mỗi nháp. Không có: 20 MB mỗi file, 25 MB tổng. Route base64 luôn chỉ nhận tới 20 MB một file. Zalo còn có trần riêng cho tài khoản; gateway ghi trần đó vào log lúc đăng nhập và báo 413 khi file vượt.
- Loại được nhận: mọi đuôi, trừ chương trình, script và gói cài đặt (exe, msi, bat, ps1, js, jar, apk, ipa, dmg, pkg, sh, py, dll, html, svg…) và trừ đuôi Zalo cấm. Nội dung là chương trình thì bị từ chối dù đổi đuôi. Ảnh jpg, png, webp, gif, file pdf, Office, txt, csv, zip còn được kiểm chặt: nội dung phải đúng loại theo đuôi. Sai thì 415 `unsupported_media_type`. Trong nháp chữ, video mp4, mov gửi như tệp; muốn có khung xem thì dùng [nháp video](#tin-thoại-và-video-từ-29122026). Zip không được chứa chương trình, gói cài đặt hay file nén lồng bên trong.
- Bỏ một file khỏi nháp: `DELETE /v1/outbox/<id>/files/<file_id>`. Thêm hay bỏ file chỉ làm được khi nháp còn `draft`.
- `GET /v1/outbox/<id>` trả nháp kèm danh sách `files` (tên, loại, cỡ), không kèm nội dung file.

Gửi thật vẫn chỉ có một cửa: `POST /v1/outbox/<id>/send` với `{"confirm": true}`, và **luôn do người bấm**. Hermes hay app khác chỉ tạo nháp và thêm file, không bao giờ tự gọi `send`. Mọi chốt cũ vẫn giữ: gateway phải đặt `SEND_MODE=approve`, cuộc chat phải có tin của khách trong 30 ngày (trừ nhóm chủ tài khoản ghi trong `SEND_QUIET_GROUPS`, hoặc khi chủ tài khoản đặt `RECENT_INCOMING_CHECK=off`), tối đa 10 tin mỗi 10 phút và 50 tin mỗi ngày (mặc định; đổi bằng `SEND_MAX_PER_10_MIN`, `SEND_MAX_PER_DAY`). Một nháp có nhiều file vẫn chỉ tính là một lần gửi. Nháp không có chữ cũng không có file thì 400 `empty_message`.

Trên Zalo, khách sẽ thấy:
- nháp có đúng một ảnh (jpg, png, webp): chữ nằm làm chú thích dưới ảnh, tất cả là một tin;
- các trường hợp khác: chữ đi thành một tin riêng, sau đó mỗi file một tin, nhiều ảnh thì gom thành một album.

Gửi có file chờ Zalo tối đa 120 giây. Hỏng giữa chừng (chữ đã đi, file chưa đi) thì nháp thành `failed` và gateway không thử lại. Mở Zalo xem khách đã nhận gì trước khi soạn lại.

File đính kèm nằm trong gateway tới 7 ngày sau khi nháp đã gửi, đã bỏ hay bị lỗi; nháp bỏ quên thì tới 30 ngày. Sau đó gateway xoá nội dung file, chỉ giữ tên và cỡ.

## 8. Luật dữ liệu (NĐ 13/2023)
- Nội dung tin và tóm tắt chỉ đi tới Claude và kênh riêng của chủ hộp thư. Bên nhận không ghi tin vào log, vault hay repo.
- Không chuyển key, secret webhook hay dữ liệu cho người khác. Người khác dùng thì cài gateway riêng ([cài cho người mới](cai-dat-cho-nguoi-moi.md)).

## Đọc thêm từ Zalo (từ 22/12/2026)

Mỗi tin trong danh sách và kết quả tìm có thêm:
- `quote`: tin này trả lời tin nào (mã tin, người gửi, chữ của tin gốc);
- `mentions`: những người được nhắc tên @;
- `reactions`: ai thả cảm xúc gì (chỉ có từ lúc gateway bắt đầu ghi, 22/12/2026);
- `location`: toạ độ của tin vị trí;
- `poll`: mã bình chọn của tin bình chọn.

Gateway còn đọc thẳng từ Zalo những thứ không nằm trong tin: chi tiết bình chọn (`GET /v1/messages/<msg_id>/poll`), nhắc hẹn của cuộc chat (`GET /v1/threads/<id>/reminders`), bảng tin nhóm, người chờ duyệt, người bị chặn, link nhóm, bạn bè, nhãn và cài đặt hội thoại, sticker. Danh sách đủ ở `openapi.yaml`, nhóm `zalo`.

- Mỗi lần đọc xếp hàng chung với mọi lệnh Zalo khác, cách nhau ít nhất 3 giây, nên có thể chậm vài giây. Kết quả giữ đệm 60 giây.
- Kết quả là dạng Zalo trả, có thể đổi khi Zalo đổi. App nên đọc mềm, thiếu trường thì bỏ qua.
- Bạn bè, nhãn, cài đặt hội thoại chỉ cho key phạm vi “tất cả”. Còn lại theo phạm vi của key như mọi route.
- Listener chưa kết nối: 503 `zalo_unavailable`. Zalo từ chối: 502 `zalo_error`.

## Nháp dạng mới: trả lời, @tên, sticker, danh thiếp, link, chuyển tiếp (từ 22/12/2026)

Tạo nháp vẫn qua `POST /v1/outbox`, thêm hai trường `kind` và `options`. Bỏ trống thì là nháp chữ như cũ. Gửi vẫn chỉ một cửa, do người bấm, với mọi chốt cũ.

```json
{"thread_id": "<id nhóm>", "source": "llm", "text": "@An 9 giờ nhé",
 "options": {"quote_msg_id": "<msg_id>", "mentions": [{"uid": "<uid>", "pos": 0, "len": 3}], "urgency": 1}}
```

- **Trả lời trích dẫn** (`quote_msg_id`): tin phải cùng cuộc chat và không phải bình chọn. Tin gốc bị thu hồi trước lúc gửi thì gateway không gửi, báo 409 `quote_gone`, nháp giữ nguyên.
- **Nhắc tên @** (`mentions`): chỉ trong nhóm. `uid` là thành viên còn trong nhóm, hoặc `-1` để nhắc cả nhóm. `pos` và `len` đếm theo `String.length` của JavaScript, phải nằm trong chữ và không chồng nhau.
- **Định dạng** (`styles`): đậm `b`, nghiêng `i`, gạch dưới `u`, gạch ngang `s`, bốn màu, chữ nhỏ `f_13`, chữ lớn `f_18`, danh sách `lst_1` và `lst_2`.
- **Mức khẩn** (`urgency`): 0 thường, 1 quan trọng, 2 khẩn.
- Trích dẫn, @tên, định dạng và mức khẩn cần chữ không rỗng.
- **Sticker**: `"kind": "sticker"`, chữ rỗng, `sticker_id` và `cate_id` lấy từ `GET /v1/stickers/detail`.
- **Danh thiếp**: `"kind": "card"`, chữ rỗng, `user_id` là người key thấy được (có trong `GET /v1/people` của key đó). Không nhận số điện thoại.
- **Link**: `"kind": "link"`, `url` là http hoặc https, chữ là lời kèm.
- **Chuyển tiếp**: `"kind": "forward"`, `msg_id` là tin key đọc được. Gateway chép chữ của tin đó (tối đa 2000 ký tự) vào nháp và gửi vào chính cuộc chat của nháp. Trên Zalo, tin hiện như chữ của chủ tài khoản, không có dòng “chuyển tiếp từ ai”. Nháp chuyển tiếp không sửa chữ được; muốn khác thì bỏ nháp, tạo nháp chữ.

Sửa nháp (`PATCH`) không gửi `options` thì gateway giữ tham số cũ và kiểm lại theo chữ mới. Ví dụ chữ ngắn đi làm @tên lệch ra ngoài thì báo 400 `invalid_options`. Sai tham số luôn là 400 `invalid_options` kèm lý do. File chỉ thêm được vào nháp chữ, nháp tin thoại và nháp video.

Gửi xong, nháp có `zalo_msg_ids`: mã tin Zalo trả về, dùng sau này để thu hồi tin gateway đã gửi.

## Tin thoại và video (từ 29/12/2026)

File âm thanh trong nháp chữ tới người nhận như một tệp phải tải về. Dùng `"kind": "voice"` thì nó thành tin thoại bấm nghe ngay. `"kind": "video"` cũng vậy: video có ảnh bìa và bấm xem ngay.

```bash
# 1. Tạo nháp video. Chữ là chú thích, được để rỗng.
curl -s -H "Authorization: Bearer $ZG_KEY" -H 'content-type: application/json' \
  -d '{"thread_id": "<id>", "source": "llm", "kind": "video", "text": "Toàn cảnh sân khấu", "options": {"duration": 12}}' \
  http://zl-gateway:8790/v1/outbox
# 2. Thêm video và ảnh bìa, thứ tự nào cũng được.
curl -s -H "Authorization: Bearer $ZG_KEY" -H 'content-type: video/mp4' -T san-khau.mp4 'http://zl-gateway:8790/v1/outbox/<id>/files?filename=san-khau.mp4'
curl -s -H "Authorization: Bearer $ZG_KEY" -H 'content-type: image/jpeg' -T bia.jpg 'http://zl-gateway:8790/v1/outbox/<id>/files?filename=bia.jpg'
```

- **Tin thoại** cần đúng một file `.m4a` hoặc `.aac`, chữ rỗng, không có `options`. Mp3 chưa nhận, đổi sang m4a trước.
- **Video** cần đúng một file `.mp4` và một ảnh bìa `.jpg` hoặc `.png`. `options` có `duration` (giây), `width`, `height`, đều không bắt buộc. Không khai cỡ thì gateway lấy cỡ ảnh bìa, nên hãy dùng một khung hình cắt từ chính video.
- Đổi file thì xoá file cũ trước, không thì 409 `too_many_files`. Gửi khi thiếu file thì 409 `missing_file`, nháp giữ nguyên.
- Trần cỡ file, người bấm gửi và mọi chốt gửi giống nháp chữ. Mỗi nháp tính một lần gửi.

Lúc gửi, gateway tải file lên máy chủ Zalo rồi mới gửi tin, nên có thể mất vài phút với file lớn. App gọi `send` phải chờ được chừng đó. Hỏng thì xem mã lỗi:
- 502 `upload_failed` (cột `error` bắt đầu bằng `upload_`): chưa có gì tới người nhận, tạo nháp mới rồi gửi lại được.
- 502 `send_failed`: hỏng ở lệnh gửi. Nếu `error` là `timeout_unknown` hay `network` thì tin có thể đã đi, mở Zalo xem trước khi soạn lại.

## Thao tác thường trên Zalo: poll, nhắc hẹn, ghi chú, cảm xúc, thu hồi (từ 22/12/2026)

Những việc có đổi gì đó trên Zalo nhưng không phải gửi tin đi qua một hàng chờ riêng, giống outbox: app tạo nháp thao tác, **người** bấm chạy, gateway mới gọi Zalo. Cần key có `--outbox`. Gateway chỉ thấy key chứ không biết ai bấm, nên app phải tự bảo đảm lệnh `run` đi từ một lần bấm của người.

```bash
# 1. Tạo nháp: chưa có gì xảy ra trên Zalo.
curl -s -H "Authorization: Bearer $ZG_KEY" -H 'content-type: application/json' \
  -d '{"action": "poll.create", "thread_id": "<id nhóm>", "params": {"question": "Trưa nay ăn gì?", "options": ["Cơm", "Phở"]}}' \
  http://zl-gateway:8790/v1/actions
# 2. Người bấm chạy.
curl -s -H "Authorization: Bearer $ZG_KEY" -H 'content-type: application/json' \
  -d '{"confirm": true}' http://zl-gateway:8790/v1/actions/<id>/run
```

Các loại:
- **Bình chọn** (chỉ nhóm): `poll.create`, `poll.vote`, `poll.lock`, `poll.add_options`, `poll.share`. Ngoài `poll.create`, cần `poll_msg_id` là tin bình chọn trong nhóm đó.
- **Nhắc hẹn**: `reminder.create`, `reminder.edit`, `reminder.remove`. Mã nhắc hẹn lấy từ `GET /v1/threads/<id>/reminders`.
- **Ghi chú nhóm**: `note.create`, `note.edit` (chỉ nhóm).
- **Cảm xúc**: `reaction.add` với `icon` là heart, like, haha, wow, cry, angry, hoặc `none` để gỡ.
- **Thu hồi**: `message.undo` với `outbox_id` là nháp gateway đã gửi trong chính cuộc chat. Chỉ thu hồi được tin do gateway gửi; tin chủ tài khoản tự gõ thì dùng `message.recall` ở dưới. Vừa gửi xong mà báo 409 `target_gone` thì đợi vài giây cho tin quay về gateway rồi chạy lại.
- **Cuộc chat**: ghim, bỏ ghim, tắt thông báo (`duration`: 1h, 4h, until_8am, forever), bật lại, lưu trữ, bỏ lưu trữ, đánh dấu chưa đọc, đã đọc.
- **Nhãn** của nhóm: `label.add`, `label.remove` với `label_id` lấy từ `GET /v1/conversations/labels`. Chỉ key phạm vi “tất cả”, chưa hỗ trợ chat riêng, không tạo hay xoá nhãn. Nhóm đang ở nhãn khác thì báo 409 `has_other_label`; thêm `"replace": true` để chuyển sang nhãn mới.
- **Tin nhắn nhanh** của cả tài khoản: `quick_message.add`, `quick_message.update`, `quick_message.remove`. Không kèm `thread_id`, chỉ key phạm vi “tất cả”.

Tham số đủ của từng loại ở `openapi.yaml`, mục `ActionCreate`.

Mỗi thao tác trả về có trường `target`: chữ của tin, câu hỏi bình chọn, tên nhắc hẹn hay ghi chú sẽ bị đụng tới, do gateway tự tra. Hãy hiện trường này cho người bấm xem trước khi chạy. Riêng `quick_message.update` và `quick_message.remove` chưa tra được, `target` để trống.

Luật chạy:
- Gateway phải đặt `SEND_MODE=approve`. Mỗi thao tác chạy đúng một lần, không tự thử lại.
- Tối đa 30 thao tác mỗi 10 phút và 200 mỗi ngày, tính riêng với trần gửi tin.
- Thao tác mà người khác thấy (bình chọn, tạo hay sửa nhắc hẹn, ghi chú, cảm xúc) chỉ chạy khi cuộc chat có người khác nhắn trong 30 ngày, giống gửi tin (trừ khi `RECENT_INCOMING_CHECK=off`). Không có thì báo 409 `no_recent_incoming`. Khoá bình chọn, xoá nhắc hẹn và thu hồi không cần điều kiện này.
- Mỗi key giữ tối đa 100 nháp thao tác, quá thì báo 429 `too_many_drafts`.
- Sửa, xoá nhắc hẹn, sửa ghi chú, bỏ phiếu và thêm lựa chọn: gateway hỏi Zalo lúc tạo và hỏi lại lúc chạy, nên mỗi lần có thể mất vài giây. Mã phải nằm trong 50 mục đầu của chính cuộc chat. Mục đã đổi trên Zalo thì phải tạo nháp mới.
- Lúc chạy, gateway đọc lại thứ thao tác trỏ tới. Tin đã bị thu hồi chẳng hạn thì báo 409 `target_gone` và giữ nguyên nháp.
- Zalo từ chối: 502 `action_failed`, thao tác thành `failed`, cột `error` là mã ngắn.
- Hết 20 giây hay đứt mạng giữa chừng: 502 `result_unknown`. Zalo có thể đã làm rồi, nên phải mở Zalo xem trước khi tạo lại.
- Nhãn: Zalo chỉ cho ghi đè cả bộ nhãn. Gateway lưu bản cũ 30 ngày, đổi đúng một chỗ, rồi đọc lại để so. Lệch thì báo 502 `result_unknown`, không tự ghi lần nữa. Lần đổi trước còn treo ở Zalo thì báo 503 `labels_busy`, đợi rồi chạy lại. Đừng sửa nhãn trên điện thoại đúng lúc đang chạy.

## Việc nặng: chủ tài khoản phải đồng ý

Việc nặng là việc khó sửa lại hoặc ảnh hưởng nhiều người. App chỉ xin được, còn chủ tài khoản đồng ý ở một chỗ riêng mà app không giả được. Hiện gồm tạo và sửa [câu trả lời tự động](#câu-trả-lời-tự-động), [quản lý nhóm](#quản-lý-nhóm), [bạn bè](#bạn-bè), [hội thoại và hồ sơ](#hội-thoại-và-hồ-sơ), cùng một việc để thử là `confirm.test`, không đổi gì trên Zalo.

Chọn cách đồng ý bằng `CONFIRM_CHANNEL`:

| Giá trị | Cách đồng ý |
|---|---|
| `off` (mặc định) | không có, mọi việc nặng bị từ chối |
| `cli` | gõ `node dist/cli.js confirm` trong container để xem việc đang chờ, rồi `node dist/cli.js confirm <số việc>` để trả lời |
| `telegram` | bấm **Đồng ý** hoặc **Bỏ** trên tin của bot (`TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`) |
| `webhook` | bấm ở kênh bạn tự chọn (Discord, Slack, trang web…), qua một [app cầu nối](#xác-nhận-qua-kênh-bạn-tự-chọn) của bạn |

Mỗi lúc chỉ dùng một cách. Đổi cách thì yêu cầu đang chờ ở cách cũ tự hết hạn.

Với Telegram, tin xác nhận có tên nhóm Zalo và việc sắp làm. `TELEGRAM_CHAT_ID` đang là nhóm nhiều người thì đặt `CONFIRM_TELEGRAM_CHAT_ID` là chat riêng của bạn với bot, báo động vẫn vào nhóm như cũ.

Muốn nhận xác nhận trong nhóm thì phải đặt thêm `TELEGRAM_OWNER_ID` là mã Telegram của bạn. Người khác trong nhóm bấm thì không có gì xảy ra.

Thử một lượt, với key có `--manage` và gateway đặt `SEND_MODE=approve`:

```bash
curl -s -H "Authorization: Bearer $ZG_KEY" -H 'content-type: application/json' -d '{"action": "confirm.test"}' http://zl-gateway:8790/v1/actions
curl -s -H "Authorization: Bearer $ZG_KEY" -H 'content-type: application/json' -d '{"confirm": true}' http://zl-gateway:8790/v1/actions/<id>/run
# Trả 202, status là waiting_confirm. Đồng ý xong thì xem kết quả:
curl -s -H "Authorization: Bearer $ZG_KEY" http://zl-gateway:8790/v1/actions/<id>
```

Luật chạy:
- Yêu cầu hết hạn sau 10 phút. Tối đa 10 yêu cầu mỗi 24 giờ.
- Đồng ý xong, gateway kiểm lại key, phạm vi, nội dung và kết nối Zalo rồi chạy đúng một lần. Kiểm không qua thì thao tác quay về nháp, trường `error` ghi lý do.
- Bấm Bỏ, hết hạn, hoặc app rút lại bằng `reject` thì thao tác thành `rejected`.
- Nội dung quá dài để hiện hết trong một tin thì báo 409 `too_long_to_confirm`, vì bạn phải đọc được hết thứ mình đồng ý.
- Telegram hay app cầu nối không nhận được yêu cầu thì báo 503 `confirm_unavailable`. Gateway không tự chuyển sang cách khác.

### Bot đang có app khác đọc

Telegram chỉ cho một nơi đọc nút bấm của mỗi bot. Mặc định gateway tự đọc (`CONFIRM_TELEGRAM_RECEIVE=poll`). Bot đã có app khác đọc thì đặt `CONFIRM_TELEGRAM_RECEIVE=relay`. Gateway vẫn tự gửi tin có nút, còn app đó chuyển lượt bấm về:

1. Nhận `callback_query` có `data` bắt đầu bằng `zg:`.
2. Gọi `POST /v1/confirmations` bằng key có `--manage`:

```json
{"callback_query_id": "<callback_query.id>", "callback_data": "<callback_query.data>", "user_id": "<callback_query.from.id>", "chat_id": "<callback_query.message.chat.id>"}
```

3. Không gọi `answerCallbackQuery` cho nút này. Gateway tự gọi để kiểm lượt bấm có thật, rồi tự sửa tin thành kết quả.

App phải chuyển đúng mã người bấm mà Telegram đưa, không tự điền: gateway tin app ở chỗ này. Ai chiếm được cả app đang đọc bot lẫn key có `--manage` thì đồng ý thay bạn được. Đừng ghi `callback_data` của nút `zg:` hay mã lượt bấm (`callback_query.id`) của **bất kỳ** nút nào trên bot này vào log, và đừng đưa cho mô hình AI đọc.

Đừng để `poll` khi bot đã có app khác đọc: hai bên giành nhau, app kia có thể mất tin. Chế độ `poll` cũng làm bot chỉ còn nhận lượt bấm nút, app nào đọc sau phải tự khai lại `allowed_updates`.

### Xác nhận qua kênh bạn tự chọn

Gateway không biết Discord hay Slack. Nó gửi câu hỏi tới một app nhỏ của bạn, app đó hiện câu hỏi ở kênh bạn muốn rồi gửi câu trả lời về. Đặt trong `.env`:

```bash
CONFIRM_CHANNEL=webhook
CONFIRM_WEBHOOK_URL=http://confirm-bridge:3000/zalo   # https, hoặc http trong mạng nội bộ
CONFIRM_WEBHOOK_SECRET=…                              # openssl rand -hex 32, app cầu nối giữ cùng khoá này
```

**1. Gateway hỏi.** App nhận `POST` có `X-Webhook-Timestamp` và `X-Webhook-Signature-V2`, [kiểm chữ ký](#5-kiểm-chữ-ký) bằng `CONFIRM_WEBHOOK_SECRET`, rồi trả 2xx trong 10 giây. Không trả kịp thì thao tác quay về nháp, gateway không gửi lại.

```json
{"event_type": "confirmation.requested", "confirmation": {"id": "12", "action_id": "27", "text": "Cần xác nhận việc số 27\n\n…", "code": "<mã dùng một lần>", "expires_at": "2026-12-28T07:09:31.319Z"}}
```

**2. App hiện `text` kèm hai nút Đồng ý và Bỏ.** `text` dài tới khoảng 3.500 ký tự. Phải hiện đủ, kênh giới hạn ngắn hơn (Discord 2.000) thì chia nhiều tin.

**3. App trả lời.** Không cần API key. `signature` là hex HMAC-SHA256 của `<timestamp>.<code>.<answer>`:

```js
import { createHmac } from "node:crypto";

async function answer(code, choice) { // choice: "approve" hoặc "decline"
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", process.env.CONFIRM_WEBHOOK_SECRET).update(`${timestamp}.${code}.${choice}`).digest("hex");
  const response = await fetch("http://zl-gateway:8790/v1/confirmations/answer", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, answer: choice, timestamp, signature }),
  });
  return response.json(); // {"result": "accepted" | "declined" | "expired", "message": "câu để hiện cho bạn"}
}
```

**4. Gateway báo kết quả** vào cùng địa chỉ, cùng cách ký. App dùng `id` để tìm lại câu hỏi và bỏ hai nút:

```json
{"event_type": "confirmation.closed", "confirmation": {"id": "12", "action_id": "27", "status": "finished", "action_status": "done", "text": "Đã làm xong."}}
```

`status` là `finished`, `declined`, `expired` hoặc `cancelled` (app xin việc đã rút). `finished` chưa chắc là thành công: xem `action_status` và `text`. App không trả 2xx thì gateway gửi lại, giãn dần, tối đa 8 lần, nên có thể nhận trùng.

App cầu nối thay bạn nói “đồng ý”, nên phải giữ mấy điều này:
- Kiểm người bấm đúng là bạn, bằng mã người dùng mà kênh đó đưa. Gateway không biết ai đã bấm.
- Tách khỏi app xin việc. Bot hay AI đang giữ API key mà đọc được `CONFIRM_WEBHOOK_SECRET` thì tự đồng ý được.
- Không ghi `code` hay khoá vào log, không đưa câu hỏi cho mô hình AI trả lời thay.
- Hiện `text` dạng chữ thuần. Trong đó có tên nhóm và tin do người lạ viết. Trang web thì dùng `textContent`, không chèn vào HTML, nếu không người lạ cài được script tự bấm Đồng ý. Discord, Slack thì tắt định dạng và tắt nhắc tên (`@everyone`).
- `text` có tên người và trích tin Zalo, nên nó đi tới đâu là bạn quyết.

## Câu trả lời tự động

Luật trả lời nằm trên máy chủ Zalo. Tới giờ đã đặt, Zalo tự nhắn cho người gửi tới, gateway không đứng giữa. Vì vậy:
- Đồng ý một luật là đồng ý mọi tin nó gửi về sau, không ai duyệt từng tin.
- Tắt gateway hay đặt `SEND_MODE=off` không dừng được luật đang bật. Muốn dừng thì chạy `auto_reply.disable`, hoặc tắt trong app Zalo. Khi `SEND_MODE` không phải `approve`, gateway từ chối cả lệnh tắt, nên chỉ còn cách tắt trong app Zalo.
- Trần gửi tin của gateway không áp vào các tin này.

Xem luật đang có ở `GET /v1/auto-replies`. Bốn thao tác, đều cần key phạm vi “tất cả”:

| Thao tác | Tham số | Chủ tài khoản phải đồng ý |
|---|---|---|
| `auto_reply.create` | `text`, `from`, `to`, `audience`, `thread_ids` | có |
| `auto_reply.update` | `rule_id`, `enabled`, và các trường trên; bỏ trường nào thì giữ như cũ | có |
| `auto_reply.disable` | `rule_id` | không |
| `auto_reply.delete` | `rule_id` | không |

- `audience`: `strangers` là người lạ, `only` là chỉ những người trong `thread_ids`, `except` là bạn bè trừ những người đó, `everyone` là tất cả. Mỗi mã trong `thread_ids` phải là chat riêng gateway đã biết.
- `from`, `to` là giờ Việt Nam trong cùng một ngày. Luật chạy hằng ngày.
- Luật mới luôn tắt. Bật là một lần `auto_reply.update` riêng với `"enabled": true`, để chủ tài khoản đọc lại trước khi nó bắt đầu nhắn.
- Chỉ một luật `everyone` được bật cùng lúc, luật thứ hai báo 409 `everyone_rule_on`.
- Lúc chạy, gateway đọc lại từ Zalo. Luật đã bị sửa hay xoá sau khi tạo nháp thì báo `target_gone`. Riêng `disable` vẫn tắt và giữ nội dung mới nhất.
- `disable` và `delete` không bị tính trần 30 và 200 thao tác, và vẫn chạy khi một lần sửa trước còn treo ở Zalo. Lúc đó gateway gửi lệnh nhưng báo chưa rõ kết quả (`auto_reply_unverified`), vì lần sửa kia có thể tới sau và bật lại luật. Vài phút sau xem lại luật, còn bật thì tắt lần nữa.
- Luật đặt trong app Zalo mà không lặp hằng ngày thì gateway chỉ xoá được, không sửa hay tắt được. Luật có ký tự ẩn thì phải gửi kèm `text` mới khi sửa.
- Đừng sửa luật trong app Zalo đúng lúc gateway đang ghi: giữa lúc đọc và lúc ghi có một khoảng ngắn, thay đổi trên điện thoại lúc đó có thể bị ghi đè.
- Ghi xong, gateway đọc lại để so. Lệch thì báo chưa rõ kết quả, không tự ghi lần nữa.
- Bản cũ của luật nằm ở `target.before` của thao tác, dùng để dựng lại khi cần.

```bash
curl -s -H "Authorization: Bearer $ZG_KEY" -H 'content-type: application/json' \
  -d '{"action": "auto_reply.create", "params": {"text": "Dạ em nhận tin rồi, em trả lời sau nhé.", "from": "12:00", "to": "13:30", "audience": "strangers"}}' \
  http://zl-gateway:8790/v1/actions
```

## Quản lý nhóm

Mọi thao tác `group.*` là việc nặng: cần key có quyền `manage`, và chủ tài khoản đồng ý từng lần. Trần là 10 yêu cầu xác nhận trong 24 giờ, tính chung với các việc nặng khác.

| Thao tác | Tham số |
|---|---|
| `group.create` | `name`, `uids`; không kèm `thread_id` |
| `group.rename` | `name` |
| `group.settings` | một hay nhiều mục, `true` hoặc `false`: `lock_name`, `highlight_admin`, `history_for_new`, `approve_members`, `lock_notes`, `lock_polls`, `lock_messages`, `hide_members` |
| `group.add_members`, `group.remove_members` | `uids` |
| `group.invite` | `uid` |
| `group.review_pending` | `uids`, `approve` |
| `group.add_deputies`, `group.remove_deputies` | `uids` |
| `group.block_members`, `group.unblock_members` | `uids` |
| `group.enable_link`, `group.disable_link` | không có |
| `group.transfer_owner` | `uid`; không lùi lại được |
| `group.leave` | `silent`, mặc định `false`; không lùi lại được |
| `group.disperse`, `group.upgrade_community` | không có; không lùi lại được |

- Mỗi lần tối đa 10 người. Người được thêm hay mời phải là người gateway đã biết. Tạo nhóm, thêm người, mời người và bật tắt link chỉ dành cho key phạm vi “tất cả”.
- Gateway đọc nhóm từ Zalo lúc tạo nháp, lúc gửi tin xác nhận và ngay trước khi chạy. Tên nhóm, vai trò của chủ tài khoản hay người trong yêu cầu đã đổi thì không chạy, báo `target_gone`.
- Sau khi ghi, gateway đọc lại để so. Lệch hay không đọc được thì báo chưa rõ kết quả (`group_mismatch`, `group_unverified`), không tự làm lại. Với `group.settings`, `result.different` ghi mục nào lệch.
- Zalo chỉ nhận một số người thì thao tác là `failed` với mã `partial`. `result.done` và `result.not_done` ghi từng người.
- `group.invite` không có cách đọc lại. Chạy xong thì `result.verified` là `false`.
- Zalo ghi đè cả bộ cài đặt nhóm mỗi lần đổi. Gateway gửi lại nguyên các mục không được yêu cầu, và từ chối nhóm đang chặn người (`not_supported`), vì lần ghi đó có thể xoá danh sách chặn.
- Giao chủ nhóm, giải tán và lên cộng đồng chỉ chủ nhóm làm được. Chủ nhóm muốn rời thì phải giao chủ trước, bằng một lần xác nhận riêng. Rời hay giải tán nhóm không xoá tin đã lưu ở gateway.
- Link mời không nằm trong tin xác nhận hay kết quả. Đọc nó bằng `GET /v1/threads/<id>/link`.
- Một lần đổi còn treo ở Zalo thì mọi việc nặng khác trên cùng nhóm phải đợi, báo `earlier_write_pending`. Nếu báo mãi thì xem nhóm trong app Zalo trước rồi mới khởi động lại gateway.

## Bạn bè

Các thao tác `friend.*` là của cả tài khoản: không kèm `thread_id`, chỉ key phạm vi “tất cả”. Mọi việc đều cần chủ tài khoản đồng ý, trừ biệt danh, vì chỉ chủ tài khoản thấy biệt danh.

| Thao tác | Tham số | Cần đồng ý |
|---|---|---|
| `friend.request` | `uid`, `text` (tối đa 150 ký tự) | có |
| `friend.cancel_request` | `uid` | có |
| `friend.accept`, `friend.reject` | `uid` | có |
| `friend.remove` | `uid` | có |
| `friend.block`, `friend.unblock` | `uid` | có |
| `friend.hide_feed`, `friend.show_feed` | `uid` | có |
| `friend.set_alias` | `uid`, `alias` | không |
| `friend.remove_alias` | `uid` | không |

- `uid` phải là người gateway đã biết. Gateway không tìm người theo số điện thoại. Riêng nhận và từ chối thì `uid` là người đang gửi lời mời, xem ở `GET /v1/friends/received-requests`.
- Người kia đã gửi lời mời trước thì `friend.request` báo 409 `not_allowed`: dùng `friend.accept`.
- Từ chối lời mời và xoá bạn không lùi lại được. Muốn làm bạn lại thì một bên phải mời lại.
- Gateway đọc lại từ Zalo sau khi ghi. Lệch hay không đọc được thì báo chưa rõ kết quả (`friend_mismatch`, `friend_unverified`).
- Chặn, bỏ chặn, `friend.hide_feed` và `friend.show_feed` không có cách đọc lại chắc chắn, nên `result.verified` là `false`. Lệnh lỗi giữa chừng thì báo `friend_unverified`, không báo xong.
- `friend.request` mà hai bên đã thành bạn (người kia mời trước) thì báo `friend_mismatch` với `result.friend` là `true`.
- Không xoá hay chặn người mà gateway không biết tên: 409 `not_supported`.

## Hội thoại và hồ sơ

Mọi thao tác ở đây đều cần chủ tài khoản đồng ý. `message.*` và `conversation.*` kèm `thread_id` trong phạm vi của key. `profile.*` là của cả tài khoản: không kèm `thread_id`, chỉ key phạm vi “tất cả”.

| Thao tác | Tham số |
|---|---|
| `message.recall` | `msg_ids`: 1 đến 20 tin của chính tài khoản này |
| `message.delete_for_me` | `msg_ids`: 1 đến 20 tin, của ai cũng được |
| `message.delete_for_all` | `msg_ids`: 1 đến 20 tin của người khác, chỉ trong nhóm |
| `conversation.delete` | không có |
| `conversation.auto_delete` | `after`: `off`, `1d`, `7d`, `14d` |
| `profile.update` | `name`, `birthday` (`yyyy-MM-dd`), `gender` (`male`, `female`), ít nhất một |
| `profile.bio` | `text`, một dòng, tối đa 200 ký tự, được để rỗng |
| `profile.show_online` | `show`: `true` hoặc `false` |

- `message.recall` thu hồi tin của mình, mọi người không còn thấy. `message.delete_for_me` chỉ xoá ở phía chủ tài khoản, người khác vẫn thấy. `message.delete_for_all` xoá tin của người khác cho cả nhóm, cần là trưởng hay phó nhóm; phó nhóm không xoá được tin của trưởng nhóm. Chat 1-1 không có cách xoá tin của người kia ở phía họ. Cả ba không lùi lại được.
- Các tin phải cùng một cuộc chat. Một tin sai (của người khác, đã thu hồi, thiếu mã) thì cả yêu cầu bị từ chối, chưa làm gì.
- Zalo không nhận tin nào thì gateway vẫn làm tiếp tin sau. Zalo không trả lời thì dừng. `result` ghi từng tin theo số thứ tự: `ok`, `refused`, `unknown`, `skipped`. Có tin chưa rõ hay chưa thử thì báo `messages_unverified`.
- `result.verified` là `true` khi gateway đã thấy Zalo báo mọi tin bị thu hồi. `message.delete_for_me` không đọc lại được nên luôn `false`.
- `conversation.delete` chỉ xoá ở phía chủ tài khoản và không lùi lại được. Gateway xoá tới tin cuối lúc xin xác nhận; tin tới sau đó thì còn. Zalo không cho đọc lại, nên `result.verified` là `false`.
- `conversation.auto_delete` áp cho mọi người trong cuộc chat.
- `message.*` và `conversation.*` không xoá tin đã lưu ở gateway. Tin đã thu hồi thì được đánh dấu `recalled_at`, và bản chữ của tin thoại bị xoá.
- Zalo ghi đè cả tên, ngày sinh và giới tính mỗi lần đổi hồ sơ. Gateway đọc bản hiện tại rồi chỉ thay mục được yêu cầu. Không đọc được đủ ba mục, hoặc không chắc đây là tài khoản cá nhân, thì từ chối (`not_supported`).
- Gateway đọc lại sau khi ghi. Lệch thì báo `conversation_mismatch`, `profile_mismatch`; không đọc được thì báo `conversation_unverified`, `profile_unverified`. `conversation.delete` không đọc lại được nên chỉ có thể báo `conversation_unverified`.
- `target` của `profile.*` có ngày sinh, tiểu sử của chủ tài khoản: key không có quyền `manage` chỉ thấy `{"kind": "profile"}`, và `params` rỗng.

## Đổi ảnh đại diện, ảnh nhóm

`profile.avatar` (cả tài khoản) và `group.avatar` (kèm `thread_id`) không có tham số. Tạo nháp, tải ảnh lên, rồi xin chạy:

```bash
curl -s -X PUT -H "Authorization: Bearer $ZG_KEY" -H 'content-type: image/jpeg' --data-binary @anh.jpg http://zl-gateway:8790/v1/actions/<id>/image
curl -s -H "Authorization: Bearer $ZG_KEY" -H 'content-type: application/json' -d '{"confirm": true}' http://zl-gateway:8790/v1/actions/<id>/run
```

- Chỉ JPEG, tối đa 5 MB, mỗi cạnh 100 đến 5000 điểm ảnh, cạnh dài không quá 2 lần cạnh ngắn. Chỉ key đã tạo nháp tải được ảnh.
- Chủ tài khoản thấy ảnh trên Telegram ngay trước câu hỏi. Xin rồi thì không đổi ảnh được nữa. Kênh `cli` và `webhook` không hiện được ảnh, nên báo 409 `confirm_no_image`.
- Gateway không gỡ thông tin ẩn trong ảnh (như nơi chụp). Gỡ trước khi tải lên.
- Ảnh cũ không được giữ lại. Muốn quay về thì tải ảnh cũ lên lại.
- Đọc lại mà Zalo vẫn hiện ảnh cũ thì báo chưa rõ kết quả (`profile_mismatch`, `group_mismatch`).

## Ngân hàng

Đóng cho tới khi người cài khai `BANK_ACCOUNTS`. App gửi mã tài khoản, không gửi được số tài khoản. `GET /v1/bank-accounts` cho biết mã nào dùng được và Zalo đang lưu gì, số chỉ hiện 4 số cuối.

| Thao tác | Tham số |
|---|---|
| `bank_card.send`, kèm `thread_id` | `account` |
| `bank_account.create` | `account` |
| `bank_account.update` | `bank_account_id`, `account` |
| `bank_account.delete` | `bank_account_id` |

- Tin xác nhận gửi chủ tài khoản ghi đủ ngân hàng, số tài khoản và tên.
- `bank_card.send` cần có người khác nhắn trong 30 ngày (trừ khi `RECENT_INCOMING_CHECK=off`), và không thu hồi được qua gateway. Zalo không trả mã tin, nên gateway chờ tối đa 20 giây để thấy thẻ quay về; không thấy thì báo `bank_unverified`. Mở Zalo xem trước khi gửi lại.
