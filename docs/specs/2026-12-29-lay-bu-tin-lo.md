# SPEC: lấy bù tin lỡ khi gateway nối lại

- **Ngày:** 29/12/2026 · Trạng thái: chủ tài khoản yêu cầu làm.
- **Rủi ro:** 🟡. Chỉ đọc từ Zalo. Migration 0018 thêm một cột cho phép trống. Nằm trên đường nối của listener.

## Vì sao
Gateway chỉ nghe tin mới. Tin tới trong lúc khởi động lại hay rớt mạng thì mất, không ai biết.

## Hành vi
1. Trước khi mở kết nối, gateway ghi mốc vào `accounts.missed_since`: giờ tin cuối đã lưu, hoặc mốc cũ nếu lần trước chưa lấy bù xong. Mốc nằm trong database nên khởi động lại giữa chừng không mất.
2. Nối xong và có khoá giải mã, gateway xin tin gần đây qua websocket đang mở (`requestOldMessages` của zca-js): chat riêng trước, nhóm sau. Không gọi API theo từng nhóm.
3. Trang đầu chưa lùi tới mốc thì xin tiếp trang cũ hơn, cách nhau 1 giây, tối đa 10 trang mỗi loại. Gom đủ rồi mới lưu, từ cũ tới mới.
4. Chỉ lưu tin chưa có (theo `msg_id`), tính từ 2 phút trước mốc, không quá 7 ngày. Tin lấy bù đi đúng đường của tin mới, gồm cả webhook `message.created`.
5. Tin gốc đã lưu mà bị thu hồi trong lúc lỡ thì được đánh dấu.
6. Zalo không trả lời, trả rỗng, trả sai thứ tự, hay database hỏng: giữ mốc, thử lại sau 1, 5, 15 phút, rồi chờ lần nối sau.
7. Xoá mốc khi thấy tin cũ hơn mốc. Zalo hết tin cũ (`no_more`) hay chạm 10 trang (`page_limit`) cũng xoá, vì hỏi lại chỉ được chừng đó; log ghi cảnh báo.
8. Máy mới cài, chưa có tin nào thì không lấy gì: gateway không kéo lịch sử cũ về.
9. Log `missed messages checked` có lý do dừng, số tin nhận, khoảng giờ Zalo trả về. Không có nội dung tin.

## Chưa chắc, phải xem lúc chạy thật
zca-js không ghi rõ Zalo trả bao nhiêu tin và theo thứ tự nào. Lần chạy đầu phải so `newest`, `oldest` trong log với giờ thật.

## Không làm
- Lấy bù cảm xúc, sự kiện nhóm (vào, rời, đổi tên). Danh bạ nhóm vẫn được đồng bộ lúc khởi động.
- Lấy lịch sử cũ theo yêu cầu.
