// Luật tự trả lời (spec §3.9): mới có kiểu và hàm đọc. Chưa ai gọi, chưa có bộ máy chạy luật (spec §12 Q4).
import type { Pool } from "pg";

export type AutoReplyRule = Readonly<{
  id: string;
  thread_id: string | null;
  name_regex: string | null;
  condition: unknown;
  reply_template: string | null;
  active: boolean;
  created_at: Date;
}>;

export async function readActiveAutoReplyRules(database: Pool): Promise<AutoReplyRule[]> {
  const result = await database.query<AutoReplyRule>("SELECT * FROM auto_reply_rules WHERE active ORDER BY id");
  return result.rows;
}
