# SPEC: đồng bộ tên người, và tên chủ tài khoản lưu

- **Ngày:** 30/12/2026 · Trạng thái: chủ tài khoản yêu cầu làm.
- **Rủi ro:** 🟡. Chỉ đọc từ Zalo. Migration 0021 thêm hai cột cho phép trống. Có tên riêng tư, phải theo phạm vi key.

## Vì sao
1. Đồng bộ danh bạ hỏi hồ sơ mọi thành viên nhóm trong một mạch, xong hết mới lưu. Tài khoản có nhiều nhóm thì Zalo chặn ("Vượt quá số request cho phép") sau khoảng 70 lượt, mất cả phần đã lấy, lần sau hỏng y như vậy.
2. Tên chủ tài khoản lưu ("Anh Phúc") chỉ có ở chat riêng. Danh sách người chỉ có tên Zalo ("Phuc"), tìm theo tên lưu không ra.

## Hành vi
1. Đồng bộ danh bạ chỉ còn nhóm và thành viên, vẫn 7 ngày một lần.
2. Bạn bè: lấy cả danh sách trong một lần hỏi, mỗi ngày một lần và mỗi lần khởi động lại, có tên Zalo và tên chủ tài khoản lưu. Chưa lấy được thì giờ sau lấy lại, lượt đó không hỏi gì thêm. Người có chat riêng mà không phải bạn bè: hỏi theo lô 20 người, lưu ngay từng lô, mỗi giờ một lượt, tối đa 40 lần hỏi mỗi lượt, lần bị từ chối cũng tính.
3. Thứ tự: chưa hỏi lần nào, rồi người chưa có tên. Mỗi người hỏi lại sau 7 ngày. Thành viên nhóm không phải bạn bè và không có chat riêng thì KHÔNG hỏi: ai nhắn thì tin đã kèm tên Zalo, ai chưa nhắn thì danh sách thành viên không có tên.
4. `people.contact_name`: tên chủ tài khoản lưu trong máy hay đặt gợi nhớ, trống khi giống tên Zalo. `display_name`, `zalo_name` trong database là tên Zalo.
5. API: `display_name` của `/v1/people` và `name` của thành viên nhóm ưu tiên tên chủ tài khoản lưu, tìm bằng tên nào cũng ra. Key phạm vi tất cả thấy cả bạn bè chưa có chat hay nhóm chung; key khác thì không.
6. Tên chủ tài khoản lưu là chuyện riêng ("Chú Ba chủ nhà"). Chỉ key phạm vi tất cả đọc và tìm được. Key khác chỉ thấy tên Zalo, và tìm theo tên lưu thì không ra.
7. Bản cũ từng ghi tên lưu vào `display_name`: migration 0021 chuyển sang `contact_name`.
8. Tên của chat riêng (`threads.name`) vẫn là tên lưu, như trước. Key hẹp được cấp một chat riêng thì thấy tên đó; đừng gắn nhãn chat riêng cho app ngoài nếu ngại, và nhớ luật thành viên cũng tự gắn nhãn cho chat riêng.
9. Zalo từ chối một lô thì hỏi thử tối đa hai người trong lô, từng người một. Có người trả lời: chỉ lô đó hỏng, đi tiếp lô khác, lần sau hỏi những người đó theo lô 5 rồi từng người. Không ai trả lời, hay trả lời rỗng: dừng, giờ sau chạy tiếp. Ai hỏi riêng vẫn bị từ chối thì xếp sau cùng. Những lần từ chối này chỉ ghi log. Ba lượt liền không lấy được danh sách bạn bè (hay database hỏng) thì mới báo chủ tài khoản, một lần. Chưa nối Zalo thì không hỏi.
10. Log chỉ có số người và mã lỗi, không có tên.

## Đo thật ngày 30/12/2026
- Đồng bộ kiểu cũ hỏng ba lần, lần nào cũng sau đúng 402 giây. Bản đầu của spec này bị từ chối ngay lô đầu (toàn người có chat riêng), hai giờ liền, dù trước đó không hỏi tên lô nào; sáng cùng ngày hỏi từng người thì được.
- Bản hỏi thử từng người (PR #32) được 24 người sau 13 lượt, 8 lượt bị từ chối; hỏi riêng một người cũng có lúc bị từ chối. Danh sách bạn bè thì lấy được: ít nhất 1.400 người, ai cũng có tên. Chia trang hỏi liền nhau thì sau hai, ba lần bị lỗi, giãn 20 giây thì không.
- Mã 221 ("Vượt quá số request cho phép") có vẻ tuỳ lô có ai, không hẳn vì hỏi nhiều. Chưa biết quy luật. Vì vậy chuyển sang lấy danh sách bạn bè, thôi hỏi thành viên nhóm.

## Không làm
- `sender_name` của từng tin giữ nguyên tên Zalo lúc gửi.
- Đổi tên gợi nhớ thì danh sách người thấy tên mới chậm nhất sau khoảng 7 ngày.
