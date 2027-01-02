// Phần thuần của việc rút việc/hẹn/đã-xong từ trả lời của Claude: parse chặt JSON, fingerprint, giờ hẹn.
// Luật NĐ 13: chỉ chữ Claude diễn đạt lại đi vào DB/Telegram; ở đây không có nguyên văn tin.
import { createHash } from "node:crypto";
import { z } from "zod";
import { isValidIsoDay, parseVnLocal, toVnIso } from "../lib/vnTime.js";
import { truncateCodePoints } from "../lib/format.js";
import type { GatewayTask } from "../lib/gateway.js";

export const MAX_TASKS = 5;
export const MAX_EVENTS = 3;
export const TASK_LINE_LIMIT = 160;
export const EVENT_TITLE_LIMIT = 120;
export const DEFAULT_EVENT_MS = 60 * 60 * 1000;

export type ExtractedTask = Readonly<{ text: string; dueDate: string | null }>;
export type ExtractedEvent = Readonly<{ title: string; start: Date; end: Date }>;
export type Extraction = Readonly<{
  tasks: readonly ExtractedTask[];
  events: readonly ExtractedEvent[];
  /** Id Claude cho là xong. Chưa kiểm là id đã đưa cho Claude: người gọi phải lọc. */
  done: readonly string[];
}>;

// Cấu trúc sai kiểu ⇒ cả khối bị bỏ (parse chặt). Quá số lượng, quá dài, hạn/giờ hỏng ⇒ chỉnh từng phần tử.
const eventsSchema = z.array(z.object({ title: z.string(), start: z.string(), end: z.string().nullable().optional() }));
const extractionSchema = z.object({
  tasks: z.array(z.object({ text: z.string(), due_date: z.string().nullable().optional() })),
  events: eventsSchema,
  done: z.array(z.string()),
});

const FENCE = /^```[A-Za-z0-9_-]*[ \t]*\r?\n([\s\S]*?)\r?\n?```$/;

const collapse = (value: string): string => value.replace(/\s+/g, " ").trim();

/** Bỏ rào ```json … ``` nếu cả trả lời là một khối rào; còn lại giữ nguyên. */
export function unfence(result: string): string {
  const trimmed = result.trim();
  const match = FENCE.exec(trimmed);
  return (match?.[1] ?? trimmed).trim();
}

/**
 * Trả lời của Claude ⇒ Extraction, hoặc null khi không đọc được (null, rác, không phải JSON, thiếu khoá, sai kiểu).
 * Mỗi việc ≤ 160 ký tự, tối đa 5 việc; mỗi hẹn ≤ 120 ký tự, tối đa 3 hẹn. Hẹn có `start` hỏng bị bỏ;
 * `end` thiếu/hỏng/không sau `start` ⇒ start + 1 giờ. `due_date` hỏng ⇒ không có hạn.
 */
export function parseExtraction(result: string | null): Extraction | null {
  if (result === null) return null;
  let json: unknown;
  try {
    json = JSON.parse(unfence(result));
  } catch {
    return null;
  }
  const parsed = extractionSchema.safeParse(json);
  if (!parsed.success) return null;

  const seenText = new Set<string>();
  const tasks: ExtractedTask[] = [];
  for (const item of parsed.data.tasks) {
    const text = truncateCodePoints(collapse(item.text), TASK_LINE_LIMIT).trimEnd();
    const key = normalizeForFingerprint(text);
    if (text === "" || seenText.has(key)) continue;
    seenText.add(key);
    const due = item.due_date?.trim();
    tasks.push({ text, dueDate: due && isValidIsoDay(due) ? due : null });
    if (tasks.length === MAX_TASKS) break;
  }

  return { tasks, events: cleanEvents(parsed.data.events), done: [...new Set(parsed.data.done.map((id) => id.trim()).filter((id) => id !== ""))] };
}

function cleanEvents(items: z.infer<typeof eventsSchema>): ExtractedEvent[] {
  const events: ExtractedEvent[] = [];
  for (const item of items) {
    const start = parseVnLocal(item.start);
    const title = truncateCodePoints(collapse(item.title), EVENT_TITLE_LIMIT).trimEnd();
    if (start === null || title === "") continue;
    const parsedEnd = item.end ? parseVnLocal(item.end) : null;
    const end = parsedEnd !== null && parsedEnd.getTime() > start.getTime() ? parsedEnd : new Date(start.getTime() + DEFAULT_EVENT_MS);
    events.push({ title, start, end });
    if (events.length === MAX_EVENTS) break;
  }

  return events;
}

/** `{"events":[…]}` ⇒ các hẹn, cùng luật với parseExtraction; không đọc được ⇒ null. */
export function parseEvents(result: string | null): ExtractedEvent[] | null {
  if (result === null) return null;
  try {
    const parsed = z.object({ events: eventsSchema }).safeParse(JSON.parse(unfence(result)));
    return parsed.success ? cleanEvents(parsed.data.events) : null;
  } catch {
    return null;
  }
}

/**
 * Hẹn này đã có chưa: cùng cuộc chat, cùng giờ bắt đầu, dù tên viết khác (mỗi lần Claude đặt tên một kiểu) và dù đã bỏ.
 * `exceptSameText`: hẹn trùng cả chữ thì để `createTasks` tự nhận ra bằng fingerprint.
 */
export function isKnownEvent(known: readonly Pick<GatewayTask, "thread_id" | "event_start" | "text">[], threadId: string, event: ExtractedEvent, exceptSameText = false): boolean {
  return known.some((task) => task.thread_id === threadId && task.event_start !== null && Date.parse(task.event_start) === event.start.getTime()
    && !(exceptSameText && normalizeForFingerprint(task.text) === normalizeForFingerprint(event.title)));
}

/** NFC, chữ thường, gộp khoảng trắng, bỏ dấu câu và khoảng trắng ở cuối. */
export function normalizeForFingerprint(text: string): string {
  return text.normalize("NFC").toLowerCase().replace(/\s+/g, " ").trim().replace(/[\s.,;:!?…]+$/u, "");
}

/**
 * sha256(thread_id, kind, chữ chuẩn hoá [, giờ bắt đầu theo VN với hẹn]) cắt 32 hex.
 * Trường ngăn bằng "\n" (tên thread không chứa xuống dòng) để hai chuỗi khác nhau không nối ra cùng một đầu vào.
 */
export function taskFingerprint(threadId: string, kind: "task" | "event", text: string, start?: Date): string {
  const parts = [threadId, kind, normalizeForFingerprint(text)];
  if (kind === "event") {
    if (!start) throw new RangeError("event fingerprint needs a start");
    parts.push(toVnIso(start));
  }
  return createHash("sha256").update(parts.join("\n")).digest("hex").slice(0, 32);
}

/** Hẹn đã qua (bắt đầu ≤ now) thì không tạo, không đề xuất. */
export const isUpcoming = (event: ExtractedEvent, now: Date): boolean => event.start.getTime() > now.getTime();
