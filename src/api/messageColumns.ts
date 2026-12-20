/** Hình dạng một tin trả ra ngoài, dùng chung cho API và webhook. Bảng messages đặt bí danh `m`. */
export const messageColumns = (includeRaw = false): string =>
  `m.msg_id, m.thread_id, m.sender_uid, m.sender_name, m.ts, m.msg_type AS type, m.text, m.attachment, m.recalled_at${includeRaw ? ", m.raw" : ""}`;
