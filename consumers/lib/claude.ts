// Nơi DUY NHẤT gọi Claude (Q3 spec): CLI `claude -p` bằng gói của chủ hộp thư, không công cụ, không MCP,
// không lưu phiên, không đọc settings; chạy trong thư mục tạm rỗng. Không log prompt hay kết quả.
import { spawn as nodeSpawn } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { logger } from "../../src/logger.js";

export const CLAUDE_ARGS: readonly string[] = [
  "-p",
  "--model", "sonnet",
  "--output-format", "json",
  "--tools", "",
  "--strict-mcp-config",
  "--no-session-persistence",
  "--setting-sources", "",
];

export type ChildLike = {
  stdin: Writable | null;
  stdout: Readable | null;
  stderr: Readable | null;
  kill(signal?: NodeJS.Signals): boolean;
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
};

export type SpawnFn = (
  command: string,
  args: readonly string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; stdio: ["pipe", "pipe", "pipe"] },
) => ChildLike;

export type ClaudeOptions = Readonly<{
  oauthToken: string;
  spawn?: SpawnFn;
  command?: string;
  timeoutMs?: number;
  /** Thư mục cha để tạo thư mục tạm; mặc định os.tmpdir(). */
  tmpRoot?: string;
  path?: string;
}>;

/**
 * Cờ khi gửi kèm ảnh/PDF (spec 2026-12-17 §2): stdin là MỘT dòng JSON (tin user có khối image/document/text), stdout là nhiều
 * dòng JSON. Cờ an toàn giữ nguyên như CLAUDE_ARGS.
 */
export const CLAUDE_ATTACHMENT_ARGS: readonly string[] = [
  "-p",
  "--model", "sonnet",
  "--input-format", "stream-json",
  "--output-format", "stream-json",
  "--verbose",
  "--tools", "",
  "--strict-mcp-config",
  "--no-session-persistence",
  "--setting-sources", "",
];

const MAX_OUTPUT_BYTES = 2_000_000;
/** stream-json --verbose in thêm dòng system/assistant: nới trần nhưng vẫn có trần. */
const MAX_STREAM_OUTPUT_BYTES = 8_000_000;
export const ATTACHMENT_TIMEOUT_MS = 180_000;

type Outcome = { ok: true; stdout: string } | { ok: false; reason: string; code?: number | null };

type ProcessSpec = Readonly<{ args: readonly string[]; input: string; maxOutputBytes: number }>;

function runProcess(spawn: SpawnFn, command: string, spec: ProcessSpec, cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<Outcome> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (outcome: Outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };
    let child: ChildLike;
    try {
      child = spawn(command, spec.args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    } catch {
      resolve({ ok: false, reason: "spawn" });
      return;
    }
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({ ok: false, reason: "timeout" });
    }, timeoutMs);
    const chunks: Buffer[] = [];
    let size = 0;
    child.stdout?.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > spec.maxOutputBytes) {
        child.kill("SIGKILL");
        finish({ ok: false, reason: "output_too_large" });
        return;
      }
      chunks.push(chunk);
    });
    // stderr có thể chứa trích đoạn nội dung: đọc bỏ, không giữ, không log.
    child.stderr?.resume();
    child.on("error", () => finish({ ok: false, reason: "spawn" }));
    child.on("close", (code) => {
      if (code !== 0) finish({ ok: false, reason: "exit", code });
      else finish({ ok: true, stdout: Buffer.concat(chunks).toString("utf8") });
    });
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(spec.input, "utf8");
  });
}

function parseResult(stdout: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object") return null;
  const { result, is_error: isError } = parsed as { result?: unknown; is_error?: unknown };
  if (isError !== false) return null;
  if (typeof result !== "string" || result.trim() === "") return null;
  return result.trim();
}

/** Chạy CLI trong thư mục tạm rỗng với env tối thiểu; trả stdout hoặc null (đã log lý do ngắn). Luôn dọn thư mục tạm. */
async function runIsolated(spec: ProcessSpec, options: ClaudeOptions, defaultTimeoutMs: number): Promise<string | null> {
  const base = await mkdtemp(join(options.tmpRoot ?? tmpdir(), "zg-claude-"));
  try {
    const work = join(base, "work");
    const home = join(base, "home");
    await mkdir(work);
    await mkdir(home);
    const env: NodeJS.ProcessEnv = {
      PATH: options.path ?? process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: home,
      CLAUDE_CODE_OAUTH_TOKEN: options.oauthToken,
    };
    const outcome = await runProcess(options.spawn ?? (nodeSpawn as unknown as SpawnFn), options.command ?? "claude", spec, work, env, options.timeoutMs ?? defaultTimeoutMs);
    if (!outcome.ok) {
      logger.warn("claude call failed", { reason: outcome.reason, exitCode: outcome.code ?? null });
      return null;
    }
    return outcome.stdout;
  } finally {
    await rm(base, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Gửi `prompt` qua stdin; trả `result` hoặc null khi lỗi, timeout, is_error, JSON hỏng. */
export async function runClaude(prompt: string, options: ClaudeOptions): Promise<string | null> {
  const stdout = await runIsolated({ args: CLAUDE_ARGS, input: prompt, maxOutputBytes: MAX_OUTPUT_BYTES }, options, 120_000);
  if (stdout === null) return null;
  const result = parseResult(stdout);
  if (result === null) logger.warn("claude call failed", { reason: "bad_result" });
  return result;
}

export type AttachmentKind = "image" | "pdf";
export type ImageMediaType = "image/jpeg" | "image/png" | "image/gif" | "image/webp";
export type Attachment = Readonly<
  | { kind: "image"; mediaType: ImageMediaType; bytes: Buffer }
  | { kind: "pdf"; mediaType: "application/pdf"; bytes: Buffer }
>;

/** Một dòng JSON (kết thúc "\n") cho `--input-format stream-json`: các khối tệp theo thứ tự, rồi khối chữ. */
export function buildAttachmentInput(text: string, attachments: readonly Attachment[]): string {
  const content = [
    ...attachments.map((file) => ({
      type: file.kind === "pdf" ? "document" : "image",
      source: { type: "base64", media_type: file.mediaType, data: file.bytes.toString("base64") },
    })),
    { type: "text", text },
  ];
  return `${JSON.stringify({ type: "user", message: { role: "user", content } })}\n`;
}

/** Dòng `{"type":"result"}` CUỐI trong stdout stream-json (bỏ qua dòng khác và dòng hỏng); không có ⇒ null. */
export function parseStreamResult(stdout: string): string | null {
  let last: string | null = null;
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(trimmed) as { type?: unknown } | null;
      if (parsed !== null && typeof parsed === "object" && parsed.type === "result") last = trimmed;
    } catch {
      // dòng hỏng: bỏ
    }
  }
  return last === null ? null : parseResult(last);
}

/**
 * Như runClaude nhưng kèm ảnh/PDF (chỉ giữ trong bộ nhớ, đi qua stdin, không ghi đĩa). Trả `result` hoặc null khi lỗi, timeout,
 * is_error, không có dòng result. Không log prompt, tên hay nội dung tệp.
 */
export async function runClaudeWithAttachments(text: string, attachments: readonly Attachment[], options: ClaudeOptions): Promise<string | null> {
  const input = buildAttachmentInput(text, attachments);
  const stdout = await runIsolated({ args: CLAUDE_ATTACHMENT_ARGS, input, maxOutputBytes: MAX_STREAM_OUTPUT_BYTES }, options, ATTACHMENT_TIMEOUT_MS);
  if (stdout === null) return null;
  const result = parseStreamResult(stdout);
  if (result === null) logger.warn("claude call failed", { reason: "bad_result", attachments: attachments.length });
  return result;
}
