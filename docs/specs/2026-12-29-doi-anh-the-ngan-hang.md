# SPEC: đổi ảnh đại diện, ảnh nhóm và thẻ ngân hàng

- **Ngày:** 29/12/2026 · Trạng thái: chủ tài khoản yêu cầu làm.
- **Rủi ro:** 🔴. Đổi hồ sơ, đổi nhóm, gửi thông tin nhận tiền. Mọi thao tác ở đây cần chủ tài khoản đồng ý từng lần. Migration 0019 chỉ thêm bảng `action_files`.

## Ảnh
1. `profile.avatar`, `group.avatar`: tạo nháp, tải ảnh lên bằng `PUT /v1/actions/{id}/image`, rồi xin chạy.
2. Chỉ JPEG, tối đa 5 MB, vì zca-js luôn khai ảnh là JPEG.
3. Gateway gửi ảnh vào chat Telegram của chủ tài khoản trước, rồi gửi câu hỏi trả lời vào đúng ảnh đó. Gửi ảnh hỏng thì không hỏi.
4. Băm của ảnh nằm trong thứ chủ tài khoản đồng ý. Ảnh khác đi sau lúc hỏi thì không chạy.
5. Kênh `cli` và `webhook` không hiện được ảnh nên không đổi được ảnh qua hai kênh này.
6. Ảnh nhóm theo cùng khoá với tên nhóm: nhóm khoá thì chỉ quản trị đổi được.
7. Xong thì đọc lại: ảnh ở Zalo phải khác trước, không thì báo chưa rõ kết quả.
8. Ảnh bị xoá khỏi gateway 1 ngày sau khi thao tác ngã ngũ; nháp bỏ quên thì 30 ngày.

## Ngân hàng
1. `BANK_ACCOUNTS` là danh sách tài khoản khai sẵn. Trống hay sai thì cả phần này đóng, phần còn lại của gateway vẫn chạy.
2. App chỉ gửi mã tài khoản. Không có chỗ nào nhận số tài khoản từ app.
3. Tên chủ tài khoản phải khai chữ hoa không dấu: đúng dạng gửi lên Zalo, nên tin xác nhận khớp thứ người nhận thấy.
4. Tin xác nhận ghi đủ số tài khoản. API và log thì không: API chỉ trả 4 số cuối.
5. Lúc chạy đọc lại `BANK_ACCOUNTS`. Số, ngân hàng hay tên khác lúc xin thì không chạy.
6. Gửi thẻ xong, gateway chờ tối đa 20 giây để thấy một tin thẻ mới của chính mình trong cuộc chat (`zinstant.bankcard`). Tin thẻ chỉ có link, không có số tài khoản để so. Vì vậy nếu lệnh gửi không tới mà đúng lúc đó chủ tài khoản tự gửi một thẻ khác vào cùng cuộc chat, gateway sẽ tính nhầm là đã gửi. Không thấy thì báo chưa rõ.

## Chưa chắc, phải thử thật
- Địa chỉ ảnh có đổi ngay sau khi đổi ảnh không. Không đổi thì gateway báo chưa rõ dù đã xong.
- Tin thẻ quay về có chứa số tài khoản không: đã thử 30/12/2026, không. Tin chỉ có link tới trang thẻ; trang đó mở được không cần đăng nhập và có số đầy đủ.
- `getListBankAccount` có trả đủ số tài khoản không, hay bị che bớt.
- Tài khoản này có được Zalo cho dùng các lệnh ngân hàng không.
