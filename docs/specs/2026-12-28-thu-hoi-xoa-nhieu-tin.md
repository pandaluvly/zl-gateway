# SPEC: thu hồi và xoá nhiều tin

- **Ngày:** 28/12/2026 · Trạng thái: chủ tài khoản đã duyệt làm.
- **Rủi ro:** 🔴. Lệnh ghi trên Zalo thật, không lùi lại được. Không đổi schema.

## Ba việc khác nhau

| Thao tác | Tin của ai | Ai không còn thấy |
|---|---|---|
| `message.recall` | của mình | mọi người |
| `message.delete_for_me` | của ai cũng được, nhóm hay chat 1-1 | chỉ mình |
| `message.delete_for_all` | của người khác, chỉ trong nhóm mình là trưởng hay phó | mọi người trong nhóm |

Zalo không cho xoá tin của người kia ở phía họ trong chat 1-1.

## Hành vi
1. Tham số `msg_ids`: 1 đến 20 tin khác nhau, cùng một cuộc chat. `msg_id` cũ không còn nhận.
2. Cả ba luôn là việc nặng. `message.delete_for_me` trước đây chạy ngay, nay cũng phải hỏi.
3. Tin xác nhận ghi loại việc, ai không còn thấy, rồi từng tin: của ai, giờ gửi, nội dung. Càng nhiều tin thì mỗi tin hiện càng ngắn; bị cắt thì có dấu “…”.
4. Một tin sai là từ chối cả yêu cầu. Kiểm lúc tạo nháp, lúc xin và lúc chạy, gồm cả vai trò trong nhóm.
5. Phó nhóm không xoá tin của trưởng nhóm.
6. Lúc chạy gọi Zalo từng tin, cách nhau 0,4 giây. Bị từ chối thì làm tiếp tin sau; hết giờ hay đứt mạng thì dừng.
7. Kết quả ghi từng tin: được, Zalo không nhận, chưa rõ, chưa thử.

## Không làm
- Xoá theo khoảng thời gian hay cả cuộc chat (đã có `conversation.delete`).
- Tự đoán hạn thu hồi của Zalo.
