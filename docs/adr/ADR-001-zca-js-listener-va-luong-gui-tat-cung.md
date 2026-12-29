# ADR-001: Dùng zca-js nghe Zalo cá nhân, lưu Postgres riêng, luồng gửi dựng sẵn nhưng tắt cứng

- **Ngày:** 07/12/2026 · **Trạng thái:** đã duyệt 07/12/2026 (cùng spec v1)
- **Spec:** `docs/specs/2026-12-07-zl-gateway-v1.md`

## Bối cảnh
Dữ liệu cần đọc nằm trong Zalo **cá nhân** của chủ hộp thư (group đối tác của Bếp, chat gia đình). Zalo OA/Bot chính thức chỉ thấy tin gửi tới OA, không đọc được group cá nhân. Thử ngày 07/12: zca-js 2.4.0 nghe được tin mới; lịch sử cũ thì không lấy được (getCloudMessage bị lọc, getGroupChatHistory trả 404).

## Quyết định
1. Dùng **zca-js ghim đúng 2.4.0** (thư viện không chính thức, giả lập web client). Nâng phiên bản phải có review riêng vì thư viện này đổi theo Zalo.
2. **Một tiến trình listener, một tài khoản**, chạy 24/7 trên máy chủ (Coolify). Zalo chỉ cho một phiên web listener trên mỗi tài khoản.
3. **Postgres riêng** (`zalo_gateway`, role riêng), không chung DB với app prod nào. Mọi app đọc qua API có scope theo **nhãn**, không theo tên group.
4. **Gửi tin:** dựng khung `outbox` + `SEND_MODE=off|approve|auto`, mặc định `off`. Khi `off` thì không gọi `sendMessage`; có test chặn điều này. Chuyển sang `approve` hay `auto` là quyết định 🔴 riêng. (Từ 17/12/2026 có route gửi nhưng nó từ chối khi `off`, xem mục 6.)
5. **API chỉ trong tailnet** (`<IP tailnet>:8790`), không qua Traefik/Cloudflare.
6. **Mã gửi đã có, chạy chỉ khi `SEND_MODE=approve`** (bổ sung 17/12/2026, spec `docs/specs/2026-12-17-tra-loi-tin-doc-file-mo-rong-chat-rieng.md` §4.2):
   - API `/v1/outbox` (quyền `can_draft`, CLI `key:create --outbox`) tạo, sửa, bỏ nháp. `POST /v1/outbox/{id}/send` cần `{"confirm": true}`.
   - `SEND_MODE` đọc lúc bấm gửi; khác `approve` (kể cả `auto`, chưa có luồng tự gửi) ⇒ 409 `send_disabled`, nháp giữ nguyên, không gọi Zalo. Mặc định vẫn `off`.
   - Chặn trước khi gửi: chỉ nháp `draft`; thread phải có tin của người khác trong 30 ngày (không nhắn lạnh; từ 29/12/2026 trừ các nhóm quen chủ hộp thư ghi rõ id trong `SEND_QUIET_GROUPS`, và chủ hộp thư tắt được cả chốt bằng `RECENT_INCOMING_CHECK=off`); trần 10 tin/10 phút, 50 tin/24 giờ (từ 28/12/2026 đặt được bằng `SEND_MAX_PER_10_MIN`, tối đa 30, và `SEND_MAX_PER_DAY`, tối đa 100); listener phải đang kết nối (dùng lại phiên của listener, không đăng nhập mới).
   - Gọi Zalo đúng một lần, không tự thử lại. Lỗi ⇒ `failed` + mã ngắn. Log chỉ id, trạng thái, mã lỗi, không log chữ.
   - Đường gửi duy nhất: `src/outbox/index.ts` → `ZaloClient.sendMessage` → `this.api.sendMessage` trong `RealZaloClient.sendMessage` (`src/zalo/client.ts`, có kiểm `SEND_MODE` lần hai). `test/read-only-source.test.ts` chặn `.sendMessage(` ở mọi file khác.
   - **Đổi `SEND_MODE` sang `approve` là việc 🔴: chủ hộp thư duyệt từng lần, kèm restart gateway.** Đổi lại `off` để tắt ngay sau lần restart kế.

## Phương án đã loại
- **Zalo OA / Bot chính thức:** không đọc được group cá nhân.
- **Một agent đọc app Zalo trên Mac bằng computer use:** lấy được lịch sử cũ nhưng chậm, chỉ chạy khi Mac bật, dễ bấm nhầm. Giữ làm việc phụ một lần để lấy lịch sử, không làm đường chính.
- **Cho mỗi app tự nghe Zalo:** không được vì mỗi tài khoản chỉ có một phiên listener.
- **Chưa dựng luồng gửi:** chủ hộp thư yêu cầu mở sẵn (07/12). Dựng khung tắt cứng rẻ hơn làm lại schema về sau.

## Hệ quả
- Nguy cơ khoá tài khoản cá nhân của chủ hộp thư. Giảm bằng: gọi API chậm (≤ 1 getGroupInfo / 3 giây), không gửi tin ở v1, đăng nhập QR mới trên máy chủ thay vì mang cookie từ Mac sang IP khác.
- Mở Zalo web (chat.zalo.me) sẽ đá listener. Chủ hộp thư dùng app Zalo PC/điện thoại thay vì web.
- Dữ liệu cá nhân của người ngoài (NĐ 13) nằm trên hạ tầng của chủ hộp thư; bản backup mã hoá nằm ở kho sao lưu của chủ hộp thư.
- Zalo đổi giao thức ⇒ listener chết cho tới khi zca-js cập nhật. Monitor nhịp báo trong 5 phút.
