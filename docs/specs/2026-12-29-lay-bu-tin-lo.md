# SPEC: lấy bù tin lỡ khi gateway nối lại

- **Ngày:** 29/12/2026 · Trạng thái: chủ tài khoản yêu cầu làm.
- **Rủi ro:** 🟡. Chỉ đọc từ Zalo, không đổi schema, nhưng nằm trên đường nối của listener.

## Vì sao
Gateway chỉ nghe tin mới. Tin tới trong lúc khởi động lại hay rớt mạng thì mất, không ai biết.

## Hành vi
1. Trước khi mở kết nối, gateway ghi nhớ giờ của tin cuối đã lưu.
2. Nối xong và có khoá giải mã, gateway xin tin gần đây qua websocket đang mở (`requestOldMessages` của zca-js): chat riêng trước, nhóm sau. Không gọi API theo từng nhóm.
3. Trang đầu chưa lùi tới mốc thì xin tiếp trang cũ hơn, cách nhau 1 giây, tối đa 10 trang mỗi loại.
4. Chỉ lưu tin chưa có (theo `msg_id`), tính từ 2 phút trước mốc, không quá 7 ngày. Tin lấy bù đi đúng đường của tin mới, gồm cả webhook `message.created`.
5. Tin gốc đã lưu mà bị thu hồi trong lúc lỡ thì được đánh dấu, đúng một lần.
6. Zalo không trả lời trong 15 giây, hay database hỏng, thì giữ mốc cũ. Lần nối sau lấy lại từ mốc đó, kể cả khi đã có tin mới hơn.
7. Máy mới cài, chưa có tin nào thì không lấy gì: gateway không kéo lịch sử cũ về.
8. Log `missed messages checked` có số tin nhận, số tin lấy bù, khoảng giờ Zalo trả về. Không có nội dung tin.

## Chưa chắc, phải xem lúc chạy thật
zca-js không ghi rõ Zalo trả bao nhiêu tin và theo thứ tự nào. Lần chạy đầu phải so `newest`, `oldest` trong log với giờ thật.

## Không làm
- Lấy bù cảm xúc, sự kiện nhóm (vào, rời, đổi tên). Danh bạ nhóm vẫn được đồng bộ lúc khởi động.
- Lấy lịch sử cũ theo yêu cầu.
