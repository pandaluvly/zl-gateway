-- Rollback: ALTER TABLE outbox DROP COLUMN zalo_msg_ids, DROP COLUMN options, DROP COLUMN kind;
--           DELETE FROM schema_migrations WHERE version = '0012';
-- Nháp dạng mới (spec 2026-12-22 Phần B, B2). Chỉ thêm cột; nháp cũ là `message` với `options` rỗng.
-- `kind`: message (chữ, file như cũ), sticker, card (danh thiếp), link, forward (chuyển tiếp chữ một tin).
-- `options`: trả lời trích dẫn, nhắc tên, định dạng chữ, mức khẩn (message); tham số của loại khác. Kiểm trong code.
-- `zalo_msg_ids`: mã tin Zalo trả về khi gửi xong, để thu hồi (B3).

ALTER TABLE outbox ADD COLUMN kind text NOT NULL DEFAULT 'message'
  CHECK (kind IN ('message', 'sticker', 'card', 'link', 'forward'));
ALTER TABLE outbox ADD COLUMN options jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(options) = 'object');
ALTER TABLE outbox ADD COLUMN zalo_msg_ids text[] NOT NULL DEFAULT '{}';
