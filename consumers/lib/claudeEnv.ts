// Biến Claude dùng chung của telegram-alert và telegram-digest. Chạy không có Claude là việc phải chọn rõ (JOBS_NO_CLAUDE=1):
// thiếu token mà không chọn thì job dừng và báo lỗi, để mất token không thành im lặng.
import { z } from "zod";

export const claudeEnv = {
  CLAUDE_CODE_OAUTH_TOKEN: z.string().min(1).optional(),
  /** "1" ⇒ chạy không có Claude: không tóm tắt, không soạn nháp, không xét báo giá; các tin báo theo luật cố định vẫn đủ. */
  JOBS_NO_CLAUDE: z.enum(["0", "1"]).optional(),
};

type ClaudeEnv = Readonly<{ CLAUDE_CODE_OAUTH_TOKEN?: string | undefined; JOBS_NO_CLAUDE?: "0" | "1" | undefined }>;

export function requireClaude(env: ClaudeEnv, context: z.core.$RefinementCtx): void {
  if (env.JOBS_NO_CLAUDE === "1" || env.CLAUDE_CODE_OAUTH_TOKEN) return;
  context.addIssue({ code: "custom", path: ["CLAUDE_CODE_OAUTH_TOKEN"], message: "required" });
}

/** Token đã được requireClaude kiểm. Chạy không có Claude thì không ai được gọi hàm này. */
export function claudeToken(env: ClaudeEnv): string {
  if (!env.CLAUDE_CODE_OAUTH_TOKEN || env.JOBS_NO_CLAUDE === "1") throw new Error("Claude is off");
  return env.CLAUDE_CODE_OAUTH_TOKEN;
}
