# Hẹn nhặt ngay trong ngày

Ngày 02/01/2027. Trước đây hẹn chỉ được nhặt ở bản tin 07:00, nên hẹn chốt trong ngày tới sáng hôm sau mới báo.

## Gateway (`telegram-alert`, mỗi 15 phút, trong giờ báo)
- **Ứng viên:** cuộc chat trong phạm vi job có tin trong ô ghi giờ (15h, 3 giờ chiều, 14:30), hoặc có tin chỉ để đồng ý ("ok e") mà 2 giờ trước đó có tin ghi giờ. Tính cả tin của chủ hộp thư. Tối đa 5 cuộc chat mỗi lượt.
- **Claude xét:** chỉ lấy hẹn hai bên đã chốt ngày giờ và chủ hộp thư cần có mặt. Mới hỏi ý, chưa ai đồng ý thì chưa lấy.
- **Báo:** tạo việc loại `event`, gửi một tin kèm nút [Tạo lịch] [Bỏ], phát `alert.appointment`. Không tự ghi lịch.
- **Không báo trùng:** cùng cuộc chat, cùng giờ bắt đầu thì là một hẹn, kể cả hẹn đã bỏ. Bản tin sáng dùng chung luật này.
- **Dời giờ:** hẹn mới cùng ngày với một hẹn cũ của cuộc chat đó thì tin ghi thêm giờ hẹn cũ. Lịch cũ do chủ hộp thư tự xoá.
- Tắt: `ALERT_EVENTS_OFF=1`. `JOBS_NO_CLAUDE=1` cũng không nhặt hẹn. Claude lỗi thì bản tin sáng nhặt lại.

## Nút [Tạo lịch]: nơi nào đọc bot thì nơi đó xử lý
| Ai | Kết quả |
|---|---|
| Không nối gì thêm | `telegram-bot` gửi file `lich-hen.ics`, bấm để mở bằng Apple Calendar, Google Calendar hay Outlook |
| Đặt đủ biến Google Calendar | `telegram-bot` tạo thẳng vào Google Calendar, như trước |
| Có trợ lý đọc bot (Hermes) | trợ lý nhận nút `e:<id>:create`, tự tạo lịch và tự kiểm trùng giờ |

Không đổi schema.
