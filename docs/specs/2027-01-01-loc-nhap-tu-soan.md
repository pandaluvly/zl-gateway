# SPEC: lọc nháp máy tự soạn

- **Ngày:** 01/01/2027 · Trạng thái: chủ tài khoản yêu cầu làm.
- **Rủi ro:** 🟢. Chỉ sửa job `telegram-alert`, không đổi API, database hay quyền gửi.
- Bổ sung cho spec 2026-12-17 §5.2, §5.3 (khi nào có nháp, luật cho nháp).

## Vì sao
Từ 17/12 tới 31/12 máy tự soạn khoảng 200 nháp, chỉ 2 nháp được bấm gửi. Nhiều nháp trả lời lời cảm ơn, thẻ sinh nhật, quảng cáo, cuộc gọi nhỡ; nhiều nháp còn chỗ trống `[…]` nên không gửi được ngay; có nháp tự hứa việc mà chủ tài khoản chưa nói.

## Hành vi
1. Chỉ áp cho nháp máy **tự** soạn (chờ trả lời 3 giờ, tag tên 3 giờ). `/tl` và nháp soạn theo lời nhờ giữ nguyên, kể cả chỗ trống `[…]`.
2. Không có nháp thì tin báo "chờ trả lời" vẫn gửi. Tin báo và danh sách cuối ngày bỏ qua lời cảm ơn và thẻ sinh nhật, trừ khi trước đó (72 giờ) còn câu hỏi hay lời nhờ chưa trả lời. Tính lại từ 14/12: 289 lần chờ còn 227, trong đó 2 lần trước đây bị bỏ sót.
3. Trước khi hỏi Claude, xét các tin từ sau lần cuối chủ tài khoản nhắn (hay hai bên nói chuyện điện thoại). Không soạn khi trong đó chỉ có: lời xác nhận, cảm ơn (kể cả "Dạ em cảm ơn ạ", "dạaa", "uki"), sticker, thẻ của Zalo (`chat.ecard`), gọi nhỡ, ảnh hay video không chữ, tin thoại chưa nghe được, tin đã thu hồi.
4. Claude trả `KHÔNG` hoặc `NHÁP: <chữ>`. `KHÔNG` khi chuyện đã xong, quảng cáo, cần điều chỉ chủ tài khoản biết hay quyết, hoặc phải xem ảnh, file mới trả lời được. Câu nhận tin ngắn thì được, nhưng không hứa và không kể việc đã làm.
5. Nháp còn `[…]` thì bỏ. Trả sai dạng, hay có dòng trống (thường là lẫn lời giải thích) thì coi là lỗi, không tạo nháp.
6. Bị lọc thì đếm vào `draft_skip`, lỗi thì vào `draft_fail`. Lọc ở bước 3 không tính vào trần 5 lần hỏi Claude mỗi lượt.

## Đo ngày 01/01/2027
Chạy lại trên 197 nháp cũ, không tạo nháp: 65 bị bỏ ở bước 3. Lấy mẫu 35 trong 132 còn lại: 13 có nháp, 22 `KHÔNG`. Ước chừng còn một phần tư số nháp cũ. Hai nháp từng được gửi đều còn. Claude không trả giống hệt nhau mỗi lần, nên con số chỉ là ước chừng.

## Tắt hẳn
`ALERT_DRAFTS_OFF=1`: job không soạn nháp nữa, chỉ báo và phát sự kiện. Dành cho người có trợ lý riêng, xem [chia việc](../gateway-va-tro-ly.md).
