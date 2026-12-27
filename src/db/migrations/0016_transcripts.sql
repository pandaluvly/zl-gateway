-- Rollback: DROP TABLE message_transcripts; ALTER TABLE api_keys DROP COLUMN can_transcribe; DELETE FROM schema_migrations WHERE version = '0016';
-- Chữ máy nghe được từ tin thoại (spec 2026-12-27 tin thoại thành chữ). App nhận giọng nói ghi qua API; gateway không tự nghe.
-- Không khoá ngoại tới messages, như message_reactions; API chỉ ghi cho tin có thật.
-- `text` rỗng: nghe xong nhưng không có lời nào. `attempts`: số lần hỏng, tối đa 3 rồi thôi.

ALTER TABLE api_keys ADD COLUMN can_transcribe boolean NOT NULL DEFAULT false;

CREATE TABLE message_transcripts (
  msg_id text PRIMARY KEY,
  status text NOT NULL CHECK (status IN ('done', 'failed')),
  text text,
  error text,
  attempts integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  search tsvector GENERATED ALWAYS AS (to_tsvector('simple', f_unaccent(coalesce(text, '')))) STORED,
  CHECK ((status = 'done') = (text IS NOT NULL))
);

CREATE INDEX message_transcripts_search_idx ON message_transcripts USING gin (search);
