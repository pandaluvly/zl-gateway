-- Rollback: DROP TABLE message_reactions; DELETE FROM schema_migrations WHERE version = '0011';
-- Cảm xúc thả vào tin (spec 2026-12-22 §3 B1): mỗi người một cảm xúc mỗi tin, thả mới thì thay, bỏ (icon rỗng) thì xoá dòng.
-- Không khoá ngoại tới messages: có thể thả vào tin cũ hơn lúc gateway bắt đầu lưu.

CREATE TABLE message_reactions (
  msg_id text NOT NULL,
  thread_id text NOT NULL,
  reactor_uid text NOT NULL,
  icon text NOT NULL CHECK (char_length(icon) BETWEEN 1 AND 50),
  ts timestamptz NOT NULL,
  PRIMARY KEY (msg_id, reactor_uid)
);

CREATE INDEX message_reactions_thread_id_idx ON message_reactions (thread_id);
