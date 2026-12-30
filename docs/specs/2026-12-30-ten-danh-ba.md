# SPEC: đồng bộ tên người, và tên chủ tài khoản lưu

- **Ngày:** 30/12/2026 · Trạng thái: chủ tài khoản yêu cầu làm.
- **Rủi ro:** 🟡. Chỉ đọc từ Zalo. Migration 0021 thêm hai cột cho phép trống. Có tên riêng tư, phải theo phạm vi key.

## Vì sao
1. Đồng bộ danh bạ hỏi hồ sơ mọi thành viên nhóm trong một mạch, xong hết mới lưu. Tài khoản có nhiều nhóm thì Zalo chặn ("Vượt quá số request cho phép") sau khoảng 70 lượt, mất cả phần đã lấy, lần sau hỏng y như vậy.
2. Tên chủ tài khoản lưu ("Anh Phúc") chỉ có ở chat riêng. Danh sách người chỉ có tên Zalo ("Phuc"), tìm theo tên lưu không ra.

## Hành vi
1. Đồng bộ danh bạ chỉ còn nhóm và thành viên, vẫn 7 ngày một lần.
2. Tên người hỏi riêng, mỗi lượt 20 người, lưu ngay từng lượt. Mỗi giờ chạy một lần, tối đa 40 lượt hỏi, lượt bị từ chối cũng tính. Khởi động lại giữa giờ thì trừ đi số người đã hỏi được (đếm từ database); lượt bị từ chối và lô nhỏ không trừ đủ, nên khởi động lại nhiều lần có thể vượt 40.
3. Thứ tự: chưa hỏi lần nào, người có chat riêng, người chưa có tên, người ở nhóm có tin trong 30 ngày. Mỗi người hỏi lại sau 7 ngày. Người đã rời hết nhóm và không có chat riêng thì không hỏi.
4. `people.contact_name`: tên chủ tài khoản lưu trong máy hay đặt gợi nhớ, trống khi giống tên Zalo. `display_name`, `zalo_name` trong database là tên Zalo.
5. API: `display_name` của `/v1/people` và `name` của thành viên nhóm ưu tiên tên chủ tài khoản lưu, tìm bằng tên nào cũng ra.
6. Tên chủ tài khoản lưu là chuyện riêng ("Chú Ba chủ nhà"). Chỉ key phạm vi tất cả đọc và tìm được. Key khác chỉ thấy tên Zalo, và tìm theo tên lưu thì không ra.
7. Bản cũ từng ghi tên lưu vào `display_name`: migration 0021 chuyển sang `contact_name`.
8. Tên của chat riêng (`threads.name`) vẫn là tên lưu, như trước. Key hẹp được cấp một chat riêng thì thấy tên đó; đừng gắn nhãn chat riêng cho app ngoài nếu ngại, và nhớ luật thành viên cũng tự gắn nhãn cho chat riêng.
9. Zalo từ chối một lô thì hỏi thử tối đa hai người trong lô, từng người một. Có người trả lời: chỉ lô đó hỏng, đi tiếp lô khác, lần sau hỏi những người đó theo lô 5 rồi từng người. Không ai trả lời, hay trả lời rỗng: dừng, giờ sau chạy tiếp. Ai hỏi riêng vẫn bị từ chối thì xếp sau cùng. Ba lượt liền không được gì thì báo chủ tài khoản một lần. Chưa nối Zalo thì không hỏi.
10. Log chỉ có số người và mã lỗi, không có tên.

## Đo thật ngày 30/12/2026
- Đồng bộ kiểu cũ hỏng ba lần, lần nào cũng sau đúng 402 giây. Bản đầu của spec này bị từ chối ngay lô đầu (toàn người có chat riêng), hai giờ liền, dù trước đó không hỏi tên lô nào; sáng cùng ngày hỏi từng người thì được.
- Vì vậy mã 221 ("Vượt quá số request cho phép") có vẻ tuỳ lô có ai, không hẳn vì hỏi nhiều. Chưa biết loại người nào làm Zalo từ chối.

## Không làm
- `sender_name` của từng tin giữ nguyên tên Zalo lúc gửi.
- Đổi tên gợi nhớ thì danh sách người thấy tên mới chậm nhất sau khoảng 7 ngày.
