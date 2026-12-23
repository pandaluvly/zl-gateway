import { z } from "zod";

const sessionEncryptionKey = z.string().superRefine((value, context) => {
  const normalized = value.replace(/\s/g, "");
  const isCanonicalBase64 = /^[A-Za-z0-9+/]*={0,2}$/.test(normalized)
    && normalized.length % 4 === 0;

  if (!isCanonicalBase64 || Buffer.from(normalized, "base64").length !== 32) {
    context.addIssue({
      code: "custom",
      message: "must be base64 that decodes to exactly 32 bytes"
    });
  } else if (Buffer.from(normalized, "base64").every((byte) => byte === 0)) {
    // Khoá mẫu ở .env.example: ai cũng biết, dùng thật thì phiên Zalo coi như không mã hoá.
    context.addIssue({ code: "custom", message: "is the public example key; generate one with: openssl rand -base64 32" });
  }
});

const environmentSchema = z.object({
  DATABASE_URL: z.url(),
  SESSION_ENC_KEY: sessionEncryptionKey,
  API_HOST: z.string().min(1).default("127.0.0.1"),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(8790),
  SEND_MODE: z.enum(["off", "approve", "auto"]).default("off"),
  KUMA_PUSH_URL: z.url().optional(),
  ZALO_CREDENTIALS_FILE: z.string().min(1).optional(),
  TELEGRAM_BOT_TOKEN: z.string().min(1).optional(),
  TELEGRAM_CHAT_ID: z.string().min(1).optional(),
  LOG_LEVEL: z.string().default("info"),
  /** Trần tải hộ file khách gửi, byte. Mặc định 2 GB (src/api/messageFile.ts). */
  MAX_DOWNLOAD_BYTES: z.coerce.number().int().min(1024 * 1024).max(8 * 1024 * 1024 * 1024).optional(),
  /** Thư mục (đường dẫn tuyệt đối, trên volume) cất byte tệp kèm của nháp. Không đặt ⇒ byte nằm trong Postgres, trần 20/25 MB như cũ. */
  OUTBOX_FILES_DIR: z.string().regex(/^\//, "must be an absolute path").optional()
});

export type Config = z.infer<typeof environmentSchema>;

export function loadConfig(environment: NodeJS.ProcessEnv = process.env): Config {
  const parsed = environmentSchema.safeParse(environment);

  if (parsed.success) {
    return parsed.data;
  }

  const variableNames = [...new Set(parsed.error.issues.map((issue) => String(issue.path[0])))];
  throw new Error(`Invalid configuration for: ${variableNames.join(", ")}`);
}

/** Đọc riêng SEND_MODE tại thời điểm cần. Giá trị lạ tính là `off`: không chắc thì không gửi. */
export function readSendMode(environment: NodeJS.ProcessEnv = process.env): Config["SEND_MODE"] {
  const parsed = environmentSchema.shape.SEND_MODE.safeParse(environment.SEND_MODE);
  return parsed.success ? parsed.data : "off";
}
