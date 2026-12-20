# SPEC: hỏi tin Zalo ngay trên Telegram

- **Ngày:** 14/12/2026 · Claude (điều phối)
- **Trạng thái:** đã duyệt 14/12/2026 (tính năng 3 của spec 13/12; phạm vi chốt 13/12 là chỉ trả lời trên Telegram, không gửi gì lên Zalo).
- **Rủi ro:** 🟡
  - Bot đọc tin qua `/v1/search` và trả lời trong chat riêng của chủ hộp thư.
  - Không ghi gì vào Zalo; `SEND_MODE` giữ `off`.
  - Không đổi schema.

## 1. Cách dùng
- Chủ hộp thư nhắn bot một câu bất kỳ trong chat riêng. Ví dụ: "báo giá ALPHA tuần trước chốt bao nhiêu", "anh Tâm dặn gì về festival".
- Bot trả lời ngay "Em đang tìm…", rồi gửi câu trả lời sau khoảng 10–60 giây.
- Gõ `/help` thì bot trả lời cách dùng.
- Các lệnh khác bắt đầu bằng `/` thì bot báo là chưa hỗ trợ.

## 2. Luồng xử lý (trong job `telegram-bot`)
1. Chỉ nhận `message` có `from.id` và `chat.id` đều là của chủ hộp thư, có text dài 2–500 ký tự. Mọi update khác bị bỏ, như với nút.
2. **Xác nhận offset ngay** (`getUpdates(offset, 0)`) rồi mới xử lý câu hỏi. Lý do: câu hỏi chạy lâu sẽ chồng lượt, mà một câu hỏi không được trả lời hai lần.
3. **Claude lần 1:** từ câu hỏi và ngày hôm nay, Claude trả JSON `{"queries":[1–3 cụm từ khoá 2–60 ký tự], "from":"YYYY-MM-DD"|null, "to":"YYYY-MM-DD"|null}`. JSON hỏng thì dùng chính câu hỏi làm một truy vấn.
4. **Tìm tin:** gọi `/v1/search?q=…&limit=40` cho từng truy vấn, kèm `from`/`to` nếu có. Gộp kết quả, bỏ trùng theo `msg_id`, giữ tối đa 80 tin mới nhất. Mỗi tin cắt còn 400 ký tự.
5. **Claude lần 2:** nhận câu hỏi và các tin tìm được. Mỗi tin có tên cuộc chat, ngày giờ và người gửi; tin của chủ hộp thư ghi `[<tên chủ>]` (vd `[Minh]`). Tin được đặt trong khối dữ liệu, chặn tin tự đóng khối như ở digest.
   - Claude trả lời tiếng Việt, tối đa 1.200 ký tự, diễn đạt lại.
   - Cuối câu trả lời có mục "Xem ở:", mỗi dòng ghi tên cuộc chat và ngày, tối đa 5 dòng.
   - Không đủ thông tin thì nói thẳng là không tìm thấy, không đoán.
   - Không ghi số tài khoản, mật khẩu, OTP.
6. Gửi câu trả lời. Không tìm thấy tin nào thì bỏ qua Claude lần 2 và trả lời "Em không tìm thấy tin nào khớp."
7. Claude lỗi thì trả lời "Em chưa trả lời được, anh hỏi lại sau", và monitor nhịp vẫn nhận `up`. Gateway hoặc Telegram lỗi thì monitor nhận `down`, như các lỗi khác của bot.

## 3. Giới hạn
- Mỗi lượt chạy xử lý tối đa 1 câu hỏi. Câu hỏi còn lại chờ lượt sau. Bỏ qua câu hỏi đã nằm chờ hơn 10 phút, kèm trả lời "Câu này em nhận trễ, anh hỏi lại giúp em".
- Mỗi lần gọi Claude có timeout 60 giây. Scheduled Task của bot đổi `timeout` lên 180 giây. Chồng lượt vẫn an toàn: 409 thì dừng êm, câu hỏi đã được xác nhận nên không chạy hai lần.
- Key của bot (vd `ask`): nhãn `nang,bep,bep-noibo,bep-dm`, có quyền `tasks` (nút vẫn dùng được).

## 4. Luật dữ liệu
- Câu hỏi và câu trả lời chỉ đi giữa chủ hộp thư, bot và Claude.
- Log chỉ ghi số đếm: không ghi câu hỏi, không ghi kết quả.

## 5. Kiểm
- Người lạ hoặc chat lạ: bỏ.
- Offset được xác nhận trước khi gọi Claude.
- Parse JSON lần 1 (hỏng thì dùng câu hỏi gốc).
- Gộp kết quả, bỏ trùng, giới hạn số tin.
- Không có kết quả thì không gọi Claude lần 2.
- Claude lỗi.
- Câu hỏi quá 10 phút.
- `/help`.
- Log không chứa câu hỏi hay nội dung tin.
- Các nút cũ vẫn chạy.
