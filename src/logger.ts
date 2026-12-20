// Logger JSON một dòng, tự che mọi khoá có vẻ là bí mật (phiên Zalo, cookie, token, mật khẩu, URL DB).

const SENSITIVE_FRAGMENTS = [
  "sessionenckey",
  "session",
  "cookie",
  "imei",
  "secret",
  "token",
  "password",
  "passwd",
  "authorization",
  "apikey",
  "databaseurl",
  "credential",
  "zpw"
];

function isSensitiveKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "");
  return SENSITIVE_FRAGMENTS.some((fragment) => normalized.includes(fragment));
}

export function redact(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === "string") {
    return value.replace(/(postgres(?:ql)?:\/\/[^:\s/]+:)[^@\s/]+@/gi, "$1***@");
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) return "[Circular]";
    seen.add(value);
    return value.map((item) => redact(item, seen));
  }

  if (value instanceof Error) {
    return { name: value.name, message: redact(value.message, seen), stack: redact(value.stack, seen) };
  }
  if (value !== null && typeof value === "object") {
    if (seen.has(value)) return "[Circular]";
    seen.add(value);
    return Object.fromEntries(
      Object.entries(value).map(([key, nestedValue]) => [
        key, isSensitiveKey(key) ? "[REDACTED]" : redact(nestedValue, seen)
      ])
    );
  }

  return value;
}

type Level = "debug" | "info" | "warn" | "error";

function write(level: Level, message: string, context: Record<string, unknown>): void {
  const line = JSON.stringify(redact({ level, time: new Date().toISOString(), msg: message, ...context }));
  // eslint-disable-next-line no-console
  (level === "error" || level === "warn" ? console.error : console.log)(line);
}

export const logger = {
  debug: (message: string, context: Record<string, unknown> = {}) => write("debug", message, context),
  info: (message: string, context: Record<string, unknown> = {}) => write("info", message, context),
  warn: (message: string, context: Record<string, unknown> = {}) => write("warn", message, context),
  error: (message: string, context: Record<string, unknown> = {}) => write("error", message, context)
};
