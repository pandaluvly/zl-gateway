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

const DEFAULT_SEND_PER_DAY = 50;
const MAX_SEND_PER_DAY = 100;
const DEFAULT_SEND_PER_10_MIN = 10;
const MAX_SEND_PER_10_MIN = 30;

const environmentSchema = z.object({
  DATABASE_URL: z.url(),
  SESSION_ENC_KEY: sessionEncryptionKey,
  API_HOST: z.string().min(1).default("127.0.0.1"),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(8790),
  SEND_MODE: z.enum(["off", "approve", "auto"]).default("off"),
  /** Trần tin gửi đi trong 24 giờ. Cao hơn mặc định thì tài khoản dễ bị Zalo khoá hơn; không cho quá 100. */
  SEND_MAX_PER_DAY: z.coerce.number().int().min(1).max(MAX_SEND_PER_DAY).default(DEFAULT_SEND_PER_DAY),
  /** Trần tin gửi đi trong 10 phút, cho đợt gửi nhiều nơi. Gửi dồn thì dễ bị Zalo khoá hơn; không cho quá 30. */
  SEND_MAX_PER_10_MIN: z.coerce.number().int().min(1).max(MAX_SEND_PER_10_MIN).default(DEFAULT_SEND_PER_10_MIN),
  KUMA_PUSH_URL: z.url().optional(),
  ZALO_CREDENTIALS_FILE: z.string().min(1).optional(),
  TELEGRAM_BOT_TOKEN: z.string().min(1).optional(),
  TELEGRAM_CHAT_ID: z.string().min(1).optional(),
  /** Cách chủ tài khoản đồng ý việc nặng. off: việc nặng bị từ chối. */
  CONFIRM_CHANNEL: z.enum(["off", "cli", "telegram"]).default("off"),
  /** poll: gateway tự đọc nút bấm. relay: app đang đọc bot chuyển lượt bấm về POST /v1/confirmations. */
  CONFIRM_TELEGRAM_RECEIVE: z.enum(["poll", "relay"]).default("poll"),
  /** Bot riêng cho xác nhận; không đặt thì dùng TELEGRAM_BOT_TOKEN. */
  CONFIRM_TELEGRAM_BOT_TOKEN: z.string().min(1).optional(),
  /** Chat nhận tin xác nhận; không đặt thì dùng TELEGRAM_CHAT_ID. Tách ra khi báo động đang gửi vào nhóm nhiều người. */
  CONFIRM_TELEGRAM_CHAT_ID: z.string().min(1).optional(),
  /** Mã Telegram của chủ tài khoản. Bắt buộc khi chat nhận tin xác nhận là nhóm. */
  TELEGRAM_OWNER_ID: z.string().regex(/^[1-9]\d*$/).optional(),
  LOG_LEVEL: z.string().default("info"),
  /** Trần tải hộ file khách gửi, byte. Mặc định 2 GB (src/api/messageFile.ts). */
  MAX_DOWNLOAD_BYTES: z.coerce.number().int().min(1024 * 1024).max(8 * 1024 * 1024 * 1024).optional(),
  /** Thư mục (đường dẫn tuyệt đối, trên volume) cất byte tệp kèm của nháp. Không đặt ⇒ byte nằm trong Postgres, trần 20/25 MB như cũ. */
  OUTBOX_FILES_DIR: z.string().regex(/^\//, "must be an absolute path").optional()
}).superRefine((value, context) => {
  if (value.CONFIRM_CHANNEL !== "telegram") return;
  const missing = (name: string, message: string) => context.addIssue({ code: "custom", path: [name], message });
  if (!value.CONFIRM_TELEGRAM_BOT_TOKEN && !value.TELEGRAM_BOT_TOKEN) missing("TELEGRAM_BOT_TOKEN", "is required when CONFIRM_CHANNEL=telegram");
  const chatId = value.CONFIRM_TELEGRAM_CHAT_ID ?? value.TELEGRAM_CHAT_ID ?? "";
  if (!/^-?[1-9]\d*$/.test(chatId)) missing(value.CONFIRM_TELEGRAM_CHAT_ID ? "CONFIRM_TELEGRAM_CHAT_ID" : "TELEGRAM_CHAT_ID", "must be a numeric chat id when CONFIRM_CHANNEL=telegram");
  else if (chatId.startsWith("-") && !value.TELEGRAM_OWNER_ID) missing("TELEGRAM_OWNER_ID", "is required when the confirmation chat is a group");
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

/** Đọc riêng trần gửi mỗi ngày tại thời điểm cần. Giá trị lạ hay để trống thì về mặc định, không bao giờ nới. */
export function readSendMaxPerDay(environment: NodeJS.ProcessEnv = process.env): number {
  const parsed = environmentSchema.shape.SEND_MAX_PER_DAY.safeParse(environment.SEND_MAX_PER_DAY);
  return parsed.success ? parsed.data : DEFAULT_SEND_PER_DAY;
}

/** Như trên, cho trần 10 phút. */
export function readSendMaxPer10Min(environment: NodeJS.ProcessEnv = process.env): number {
  const parsed = environmentSchema.shape.SEND_MAX_PER_10_MIN.safeParse(environment.SEND_MAX_PER_10_MIN);
  return parsed.success ? parsed.data : DEFAULT_SEND_PER_10_MIN;
}
