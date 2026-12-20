-- Rollback: DROP TABLE outbox_files; DELETE FROM schema_migrations WHERE version = '0009';
-- Tệp kèm (hình, file) của nháp trả lời (spec 2026-12-18 §3.1). Byte nằm ở `data` tới khi bị dọn (§3.5: đặt NULL,
-- giữ metadata). API không bao giờ trả `data`. Loại file là danh sách đóng kiểm trong code (src/api/fileTypes.ts).
-- `outbox.text` vẫn NOT NULL nhưng được là chuỗi rỗng (nháp chỉ có file): cột đó vốn không có CHECK nên không cần đổi.

CREATE TABLE outbox_files (
  id bigserial PRIMARY KEY,
  outbox_id bigint NOT NULL REFERENCES outbox(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('image', 'file')),
  -- 1–200 ký tự, không `/`, `\`, ký tự điều khiển.
  filename text NOT NULL CHECK (char_length(filename) BETWEEN 1 AND 200 AND filename !~ '[[:cntrl:]/\\]'),
  media_type text NOT NULL,
  size integer NOT NULL CHECK (size > 0),
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  -- Chỉ ảnh có cỡ.
  width integer CHECK (width > 0),
  height integer CHECK (height > 0),
  data bytea,
  created_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind = 'image') = (width IS NOT NULL AND height IS NOT NULL)),
  CHECK (data IS NULL OR octet_length(data) = size)
);

CREATE INDEX outbox_files_outbox_id_idx ON outbox_files (outbox_id);
