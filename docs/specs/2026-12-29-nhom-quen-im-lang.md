# SPEC: gửi được vào nhóm quen đã im lâu

- **Ngày:** 29/12/2026 · Trạng thái: chủ tài khoản yêu cầu làm.
- **Rủi ro:** 🟡. Nới một chốt chống nhắn lạnh, mặc định tắt. Không đổi schema.

## Vì sao
Gateway từ chối gửi vào cuộc chat mà 30 ngày qua không có tin của người khác. Có nhóm công việc chỉ một bên gửi, bên kia nhận rồi làm, không trả lời. Gateway mới cài cũng chưa có tin cũ nào. Cả hai trường hợp đều bị chặn dù là nhóm quen.

## Hành vi
1. `SEND_QUIET_GROUPS` là danh sách id nhóm, cách nhau dấu phẩy. Không đặt thì mọi thứ như cũ.
2. Nháp gửi vào nhóm có trong danh sách thì bỏ qua đúng một chốt "có người khác nhắn trong 30 ngày". `SEND_MODE`, phạm vi key, trần gửi và phiên Zalo vẫn kiểm như thường.
3. Chỉ áp cho nhóm. Id của chat riêng có ghi vào cũng không có tác dụng.
4. Chỉ áp cho gửi tin. Thao tác khác (bình chọn, ghim, nhắc hẹn) vẫn cần có người nhắn trong 30 ngày.
5. Không có ký hiệu mở cho mọi nhóm. Danh sách sai định dạng thì gateway không khởi động.

## Kiểm
- Test: nhóm trong danh sách gửi được; nhóm ngoài danh sách, chat riêng trong danh sách và `SEND_MODE=off` đều bị từ chối; trần gửi vẫn chặn.
