# SPEC: gửi tin thoại và video có khung xem

- **Ngày:** 29/12/2026 · Trạng thái: chủ tài khoản đã duyệt làm.
- **Rủi ro:** 🔴 khi lên thật: mở thêm ba lệnh của zca-js (`uploadAttachment`, `sendVoice`, `sendVideo`) và đổi một ràng buộc trong database.

## Vì sao
Gateway gửi file âm thanh và video như tệp đính kèm: người nhận phải tải về mới nghe, xem được. Hai loại nháp mới để file hiện thành tin thoại bấm nghe ngay, và video có ảnh bìa bấm xem ngay.

## Nháp
| | `voice` | `video` |
|---|---|---|
| File kèm | đúng một file `.m4a` hoặc `.aac` | đúng một `.mp4` và một ảnh bìa `.jpg` hoặc `.png` |
| Chữ | để rỗng | làm chú thích, được rỗng |
| `options` | không có | `duration` (giây), `width`, `height`, đều tuỳ chọn |

1. File thêm qua hai route có sẵn (`POST`, `PUT /v1/outbox/{id}/files`), thứ tự nào cũng được. Mỗi chỗ một file; muốn đổi thì xoá file cũ trước, không thì 409 `too_many_files`.
2. Loại file xét theo đuôi và byte đầu, không theo loại app khai. Sai thì 415. Không nhận mp3 vì chưa có bằng chứng Zalo phát được như tin thoại.
3. `width` và `height` phải đi cùng nhau. Không khai thì lấy cỡ ảnh bìa, vì zca-js mặc định 1280x720 và sẽ làm méo khung của video dọc.
4. Gửi khi thiếu file thì 409 `missing_file`, nháp giữ nguyên.

## Lúc gửi
Mọi chốt cũ của outbox giữ nguyên và chạy trước: `SEND_MODE=approve`, `confirm: true`, phạm vi key, có người khác nhắn trong 30 ngày (hoặc `SEND_QUIET_GROUPS`), trần 10 phút và 24 giờ. Qua hết thì:

1. **Tải lên.** Gateway tải file lên máy chủ Zalo cho đúng cuộc chat đó. Bước này chưa gửi gì. Thời gian chờ tính theo cỡ file như gửi tệp: 120 giây cộng thêm, tối đa 10 phút.
2. **Kiểm lại.** Link Zalo trả phải là https trên máy chủ file của Zalo (`src/zalo/mediaUrl.ts`). `SEND_MODE` phải còn `approve` và nháp chưa bị bỏ trong lúc tải lên.
3. **Gửi.** Gọi `sendVoice` hoặc `sendVideo` đúng một lần, chờ tối đa 30 giây, không thử lại.

Hai bước tách hẳn nhau: tải lên quá giờ thì lệnh gửi không bao giờ được gọi, kể cả khi Zalo báo tải xong muộn. File không bao giờ được đặt ở link công khai ngoài Zalo.

## Mã lỗi
Nháp hỏng thì thành `failed`. Cột `error` bắt đầu bằng `upload_` nghĩa là chắc chắn chưa gửi gì, và API trả 502 `upload_failed`:

| `error` | Nghĩa |
|---|---|
| `upload_timeout` | Zalo không báo tải xong kịp |
| `upload_network`, `upload_zalo_<số>`, `upload_failed` | mất mạng, Zalo từ chối, lỗi khác hoặc Zalo không trả link |
| `upload_unknown_host` | link Zalo trả không nằm trên máy chủ đã biết |
| `upload_unreadable` | đã tải lên nhưng zca-js không đọc lại được file để lấy cỡ |
| `upload_send_disabled` | `SEND_MODE` bị tắt trong lúc tải lên |

Mã khác (`zalo_<số>`, `network`, `send_failed`, `timeout_unknown`) là hỏng ở lệnh gửi, API trả 502 `send_failed` như cũ. Với `network` và `timeout_unknown`, tin có thể đã đi: mở Zalo xem trước khi soạn lại. Log chỉ có id nháp, trạng thái và mã lỗi.

## Database
Migration `0020` thêm `voice`, `video` vào ràng buộc của `outbox.kind`. Số `0019` để dành cho việc khác; bộ chạy migration so theo từng số nên thiếu số ở giữa hay thêm sau đều được.

## Chưa chắc, phải thử thật
- Host trong link Zalo trả sau khi tải lên. Danh sách hiện có lấy từ link của tin nhận về. Gặp `upload_unknown_host` thì phải xem host thật rồi mới thêm.
- Link tải lên có dùng thẳng cho `sendVoice`, `sendVideo` được không, nghe và xem được trên cả iPhone, Android và máy tính không.
- `.aac` có phát được như `.m4a` không: zca-js gửi cùng một link cho cả hai trường `voiceUrl` và `m4aUrl`.
- File `.m4a` có nhãn MP4 chung (`mp42`, `isom`) được nhận mà không xét bên trong có hình hay không. Codec cũng không kiểm, ví dụ video HEVC có thể không xem được trên máy cũ.
- Không khai `duration` thì Zalo hiện 0 giây hay tự đọc từ file.
- Chú thích của video dài tối đa bao nhiêu.
- Link có hết hạn sau một thời gian không.

## Kiểm
- Test với client Zalo giả: đường gửi đúng, thiếu file, sai loại, quyền và phạm vi, từng chốt gửi, link lạ, tải lên hỏng, treo, xong muộn, bị bỏ hay tắt gửi giữa chừng.
- `test/read-only-source.test.ts`: `uploadAttachment` chỉ được gọi trong `RealZaloClient.uploadMedia`; `sendVoice`, `sendVideo` chỉ trong `sendSpecial`; cả hai chỉ outbox được gọi.
