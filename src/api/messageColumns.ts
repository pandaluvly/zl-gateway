const TRANSCRIPT_SQL = "CASE WHEN m.recalled_at IS NULL THEN (SELECT x.text FROM message_transcripts x WHERE x.msg_id = m.msg_id AND x.status = 'done') END";

/**
 * Hình dạng một tin trả ra ngoài, dùng chung cho API và webhook. Bảng messages đặt bí danh `m`.
 * Thêm từ 22/12/2026 (spec Phần B, B1), đọc từ dữ liệu thô đã lưu, không gọi Zalo:
 * - `quote`: tin này trả lời tin nào (msg_id, người gửi, chữ của tin gốc, lúc gửi); null nếu không trả lời;
 * - `mentions`: những người được nhắc tên @ (uid, vị trí và độ dài trong chữ); rỗng nếu không có;
 * - `transcript`: chữ máy nghe được từ tin thoại (rỗng: không có lời nào); null nếu chưa nghe, không phải tin thoại, hay đã thu hồi;
 * - `reactions`: ai thả cảm xúc gì (uid, mã cảm xúc của Zalo, lúc thả); rỗng nếu chưa ai thả.
 */
export const messageColumns = (includeRaw = false): string =>
  `m.msg_id, m.thread_id, m.sender_uid, m.sender_name, m.ts, m.msg_type AS type, m.text, m.attachment, m.recalled_at, ${TRANSCRIPT_SQL} AS transcript,
  CASE WHEN jsonb_typeof(m.raw->'quote') = 'object' THEN jsonb_build_object(
    'msg_id', nullif(m.raw->'quote'->>'globalMsgId', ''),
    'sender_uid', nullif(m.raw->'quote'->>'ownerId', ''),
    'sender_name', nullif(m.raw->'quote'->>'fromD', ''),
    'text', nullif(m.raw->'quote'->>'msg', ''),
    -- Chỉ mili giây dạng 10–13 chữ số (khoảng năm 2001–2286): số lạ (1e30, âm) không được làm hỏng cả danh sách tin.
    'ts', CASE WHEN (m.raw->'quote'->>'ts') ~ '^\\d{10,13}$'
      THEN to_char(to_timestamp((m.raw->'quote'->>'ts')::numeric / 1000) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END
  ) END AS quote,
  coalesce((SELECT jsonb_agg(jsonb_build_object('uid', e->>'uid', 'pos', (e->>'pos')::int, 'len', (e->>'len')::int))
    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(m.raw->'mentions') = 'array' THEN m.raw->'mentions' ELSE '[]'::jsonb END) e
    WHERE (e->>'pos') ~ '^\\d{1,6}$' AND (e->>'len') ~ '^\\d{1,6}$'), '[]'::jsonb) AS mentions,
  coalesce((SELECT jsonb_agg(jsonb_build_object('uid', r.reactor_uid, 'icon', r.icon, 'ts', r.ts) ORDER BY r.ts)
    FROM message_reactions r WHERE r.msg_id = m.msg_id AND r.thread_id = m.thread_id), '[]'::jsonb) AS reactions${includeRaw ? ", m.raw" : ""}`;
