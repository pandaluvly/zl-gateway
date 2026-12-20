# SPEC: tự gắn nhãn chat riêng theo thành viên group, và báo gấp qua Telegram

- **Ngày:** 13/12/2026 · Claude (điều phối)
- **Trạng thái:** đã duyệt 13/12/2026 cả hai việc.
- **Rủi ro:** 🟡 có migration thêm bảng và mở rộng CHECK, không xoá dữ liệu; job mới chỉ đọc API và gửi Telegram riêng cho chủ hộp thư.

## 1. Vì sao
- Nhãn chat riêng `nang`, `bep-dm` đang gắn tay (13/12). Người mới nhắn riêng cho chủ hộp thư sẽ không vào bản tin 07:00.
- Bản tin 07:00 chỉ gom tin của hôm trước. Tin gấp lúc 9 giờ sáng thì 7 giờ sáng hôm sau chủ hộp thư mới thấy.

## 2. Việc 1: luật nhãn theo thành viên
- Bảng mới `membership_tag_rules (id, group_tag, dm_tag, active, created_at)`, unique `(group_tag, dm_tag)`.
- Luật nghĩa là: chat riêng (thread `user`) với người đang là thành viên (`members.left_at IS NULL`) của ít nhất một group mang nhãn `group_tag` thì được gắn `dm_tag`. Nhãn này có `source='membership'`, nên CHECK của `thread_tags.source` phải thêm giá trị đó.
- Thời điểm áp luật:
  - Khi listener tạo thread `user` mới.
  - Sau mỗi lần `syncDirectory`.
  - Định kỳ 15 phút trong daemon.
  - Khi chạy CLI `tag:apply-rules`.
- Luật chỉ thêm nhãn, không tự gỡ. Người rời group vẫn giữ nhãn; muốn gỡ thì chủ hộp thư dùng `tag:remove`.
- CLI mới:
  - `tag:member-rule:add --group-tag <t> --dm-tag <t>`
  - `tag:member-rule:list`
  - `tag:member-rule:remove --group-tag <t> --dm-tag <t>`
- Luật cài lúc triển khai:
  - `nang → nang`.
  - `bep → bep-dm` và `bep-noibo → bep-dm`. Nhãn `bep-dm` tách riêng để key `bao-cao` (ghi Sheet của team) không đọc được chat riêng.

## 3. Việc 2: job `telegram-alert`
- Chạy bằng Coolify Scheduled Task mỗi 15 phút, cả ngày (`*/15 * * * *`). Chỉ báo cho ô bắt đầu trong 07:00–22:59 giờ VN; ngoài giờ đó job chỉ đẩy nhịp `up` lên monitor, để monitor bắt được job hỏng trong khoảng 30 phút. Tin đêm sẽ có trong bản tin sáng. *(Sửa 13/12/2026 sau review: bản đầu chỉ chạy ban ngày nên monitor phải để interval 9 giờ.)*
- Không lưu trạng thái. Mỗi lần chạy xét đúng một ô 15 phút: `[mốc 15 phút gần nhất − 15 phút, mốc đó)` theo `ts` của tin. Tin đến trễ (listener vừa nối lại) có thể lọt; khi đó vẫn còn bản tin sáng.
- Key riêng `alert`, đọc các nhãn `nang`, `bep`, `bep-noibo`, `bep-dm`.
- Có 3 lý do báo:
  1. **Nhắc tên chủ hộp thư trong group:** tin có chữ `@<tên hiển thị của chủ hộp thư>` (env `OWNER_MENTION_NAMES`), hoặc `mentions` chứa `OWNER_UID` nếu key đọc được `raw`. Tin `@all` và tin đã thu hồi không tính. *(Sửa 13/12/2026 sau review: API chỉ trả `raw` cho key phạm vi `all`, nên key `alert` theo nhãn không đọc được `mentions`. Không mở rộng quyền API, chuyển sang dò chữ `@tên`; đối chiếu trên DB thật, các tin có chữ này khớp với `mentions`.)*
  2. **Từ khoá gấp** trong group hoặc chat riêng, tin không phải của chủ hộp thư: `gấp|khẩn|deadline|hạn chót|hôm nay|ngay bây giờ|sáng nay|chiều nay|tối nay|asap|urgent|hủy|huỷ|sự cố`, không phân biệt hoa thường. Tin khớp từ khoá được hỏi Claude, mỗi thread một lần: "có thật cần chủ hộp thư xử lý trong vài giờ tới không", trả `BÁO: <lý do ≤ 120 ký tự>` hoặc `KHÔNG`. Claude lỗi thì vẫn báo, ghi lý do "có từ khoá gấp" (thà báo thừa còn hơn sót).
  3. **Chờ trả lời quá 3 giờ:** chat riêng mà tin cuối là của người kia, `ts` rơi vào ô `[mốc − 3h15m, mốc − 3h)`, và sau đó chủ hộp thư chưa nhắn gì. Cứ thế mỗi chat chỉ báo một lần.
- Mỗi lần chạy gom lại thành một tin Telegram plain text, gửi vào chat riêng của chủ hộp thư. Mỗi dòng có tên thread, loại, lý do và giờ (`HH:mm`). Không có gì để báo thì không gửi.
- Luật NĐ 13: không chép nguyên văn tin. Lý do do Claude viết lại, hoặc là câu cố định.
- Monitor nhịp: đẩy `up` sau mỗi lần chạy (monitor riêng, interval 1.200 giây trong khung giờ chạy). Lỗi thì đẩy `down` và thoát mã 1.

## 4. Kiểm
- Test unit và test DB cho luật nhãn: thêm đúng, không trùng, không gắn cho group, người đã rời không làm gắn mới, CLI.
- Test job: tính ô thời gian, mention, `@all`, từ khoá kèm Claude BÁO/KHÔNG/lỗi, chờ 3 giờ (có hoặc không có tin của chủ hộp thư sau đó), gom tin, log không có nội dung, Telegram lỗi thì monitor nhận `down`.
