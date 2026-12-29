# SPEC: lấy bù tin lỡ khi gateway nối lại

- **Ngày:** 29/12/2026 · Trạng thái: chủ tài khoản yêu cầu làm.
- **Rủi ro:** 🟡. Chỉ đọc từ Zalo. Migration 0018 thêm một cột cho phép trống. Nằm trên đường nối của listener.

## Vì sao
Gateway chỉ nghe tin mới. Tin tới trong lúc khởi động lại hay rớt mạng thì mất, không ai biết.

## Hành vi
1. Trước khi mở kết nối, gateway ghi mốc vào `accounts.missed_since`: giờ tin cuối đã lưu, hoặc mốc cũ nếu lần trước chưa lấy bù xong. Mốc nằm trong database nên khởi động lại giữa chừng không mất. Database hỏng nên chưa ghi được mốc thì tin mới nằm chờ trong bộ nhớ, ghi được mốc rồi mới lưu.
2. Nối xong và có khoá giải mã, gateway hỏi Zalo qua websocket đang mở: chat riêng trước, nhóm sau. Mỗi loại hỏi "sau tin này có gì", tính từ tin cuối đã lưu trước mốc. Không gọi API theo từng nhóm.
3. Zalo trả từng trang (50 tin ở lần chạy thật), đọc tới. Hỏi tiếp từ tin mới nhất vừa nhận, cách nhau 1 giây, tới khi trang rỗng hoặc gặp tin gửi sau lúc nối lại, tối đa 100 trang mỗi loại. Gom đủ rồi mới lưu, từ cũ tới mới.
4. Chỉ lưu tin chưa có (theo `msg_id`), tính từ 2 phút trước mốc, không quá 7 ngày. Tin lấy bù đi đúng đường của tin mới, gồm cả webhook `message.created`.
5. Tin gốc đã lưu mà bị thu hồi trong lúc lỡ thì được đánh dấu.
6. Zalo không trả lời, lặp trang cũ, chỉ trả tin cũ hơn mốc, hay database hỏng: giữ mốc, thử lại sau 1, 5, 15 phút, rồi chờ lần nối sau. Loại chat đã đọc xong thì lượt thử lại không hỏi lại.
7. Xoá mốc khi cả hai loại đã đọc tới hiện tại (`reached`). Những trường hợp hỏi lại cũng chỉ được chừng đó cũng xoá, và log ghi cảnh báo: Zalo bỏ qua một đoạn ngay sau mốc (`gap`), chạm 100 trang (`page_limit`), trả rỗng bốn lần trong một kết nối dù phải có tin (`empty`; lần không trả lời không tính).
8. Loại chat chưa từng có tin nào thì không lấy gì: gateway không kéo lịch sử cũ về.
9. Log `missed messages checked` có lý do dừng, số tin nhận, khoảng giờ Zalo trả về. Không có nội dung tin.

## Đã biết từ lần chạy thật đầu tiên (29/12/2026)
Bản đầu hỏi không kèm mốc. Zalo trả 50 tin nhóm liền nhau, bắt đầu từ khoảng 23 giờ trước; hỏi lại sau 5 phút thì điểm bắt đầu cũng dịch tới. Chat riêng trả rỗng. Vậy đây là hàng đợi đọc tới, không phải "tin mới nhất trước". Hàm `requestOldMessages` của zca-js luôn gửi `first: true` nên gateway tự gửi khung `first: false` kèm `lastId`.

## Còn phải xem lúc chạy thật
- `lastId` với `first: false` có cho đúng các tin sau mốc không: log phải là `reached`, `newest` gần giờ hiện tại.
- Zalo có vẻ chỉ giữ khoảng một ngày. Gateway tắt lâu hơn thì phần quá hạn không lấy được, log ghi `gap`.

## Không làm
- Lấy bù cảm xúc, sự kiện nhóm (vào, rời, đổi tên). Danh bạ nhóm vẫn được đồng bộ lúc khởi động.
- Lấy lịch sử cũ theo yêu cầu.
