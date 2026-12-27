// Phần thuần của job telegram-weekly: từ thread, việc và tin cuối ⇒ bản tổng kết tuần plain text
// (các mảng theo `weekly_sections` của profile, rồi mục riêng "Việc anh tự thêm" cho việc `manual` không gắn cuộc chat).
// Không gọi Claude, chỉ đếm và liệt kê. Luật NĐ 13: tin chỉ có tên thread, số ngày và chữ việc (Claude đã diễn đạt lại), không nguyên văn tin.
import { callKind } from "../lib/contact.js";
import type { GatewayMessage, GatewayTask, GatewayThread } from "../lib/gateway.js";
import { dayDiff, isoDayVN } from "../lib/vnTime.js";
import { formatTimeVN } from "../lib/format.js";
import { ownerWords, type OwnerProfile } from "../lib/profile.js";
import { formatDateHeader } from "../telegram-digest/digest.js";

export const DAY_MS = 24 * 60 * 60 * 1000;
/** Tin cuối của người kia phải cũ hơn mức này mới tính "đang chờ anh". */
export const WAITING_AFTER_MS = 2 * DAY_MS;
/** Quá mốc này thì coi là chat đã bỏ, không nhắc nữa. */
export const WAITING_MAX_MS = 30 * DAY_MS;
/** Group im từ mức này. */
export const QUIET_AFTER_MS = 5 * DAY_MS;
/** Group im quá mốc này thì coi là chết hẳn, không nhắc. */
export const QUIET_MAX_MS = 60 * DAY_MS;
export const UPCOMING_MS = 7 * DAY_MS;

export const MAX_BACKLOG = 20;
export const MAX_WAITING = 15;
export const MAX_QUIET = 15;

export const UNNAMED = "(chưa đặt tên)";
export const EMPTY = "Không có.";

export type WeeklySection = Readonly<{ title: string; tags: readonly string[] }>;


/** Mảng cuối (spec 2026-12-17 §1): mọi chat riêng chưa thuộc mảng trước (nhãn khác hoặc không nhãn). Không có group nên không có phần "Group im". */
export const DIRECT_TITLE = "Chat riêng";

const clean = (value: string | null | undefined): string => (value ?? "").replace(/\s+/g, " ").trim();
export const threadName = (thread: GatewayThread): string => clean(thread.name) || UNNAMED;

/** Số ngày tròn (24 giờ) từ `at` tới `now`. */
export const wholeDays = (at: number, now: Date): number => Math.floor((now.getTime() - at) / DAY_MS);

const idOrder = (a: string, b: string): number => (a.length !== b.length ? a.length - b.length : a < b ? -1 : a > b ? 1 : 0);

// ---------- (1) Việc còn tồn ----------

/** Việc `task` đang `open` hoặc `snoozed` của các thread trong mảng; cũ nhất trước. */
export function buildBacklogLines(tasks: readonly GatewayTask[], threadIds: ReadonlySet<string>, now: Date): string[] {
  const today = isoDayVN(now);
  const seen = new Set<string>();
  const items: { line: string; age: number; created: number; id: string }[] = [];
  for (const task of tasks) {
    if (task.kind !== "task" || (task.status !== "open" && task.status !== "snoozed") || task.thread_id === null || !threadIds.has(task.thread_id) || seen.has(task.id)) continue;
    const created = Date.parse(task.created_at);
    if (Number.isNaN(created)) continue;
    seen.add(task.id);
    const age = Math.max(0, dayDiff(isoDayVN(new Date(created)), today));
    items.push({ line: `${clean(task.text)} · ${clean(task.thread_name) || UNNAMED} · tồn ${age} ngày`, age, created, id: task.id });
  }
  items.sort((a, b) => b.age - a.age || a.created - b.created || idOrder(a.id, b.id));
  return items.map((item) => item.line);
}

// ---------- (2) Đang chờ anh ----------

/** Thread user có tin cuối từ người khác, trong cửa sổ [now − 30 ngày, now − 48 giờ]: để đọc tin cuối cần gọi gateway. */
export function waitingCandidates(threads: readonly GatewayThread[], now: Date): GatewayThread[] {
  return threads.filter((thread) => {
    if (thread.type !== "user" || !thread.last_message_at) return false;
    const at = Date.parse(thread.last_message_at);
    return !Number.isNaN(at) && at <= now.getTime() - WAITING_AFTER_MS && at >= now.getTime() - WAITING_MAX_MS;
  });
}

/** Tin cuối của người kia (không phải chủ hộp thư) trong cửa sổ ⇒ "<thread> · chờ k ngày". */
export function waitingEntry(thread: GatewayThread, last: GatewayMessage | null, ownerUid: string, now: Date): { line: string; days: number } | null {
  if (!last || last.sender_uid === ownerUid || callKind(last) === "answered") return null;
  const at = Date.parse(last.ts);
  if (Number.isNaN(at) || at > now.getTime() - WAITING_AFTER_MS || at < now.getTime() - WAITING_MAX_MS) return null;
  const days = wholeDays(at, now);
  return { line: `${threadName(thread)} · chờ ${days} ngày`, days };
}

// ---------- (3) Group im ----------

export function buildQuietLines(threads: readonly GatewayThread[], now: Date): string[] {
  const items: { name: string; line: string; days: number }[] = [];
  for (const thread of threads) {
    if (thread.type !== "group" || !thread.last_message_at) continue;
    const at = Date.parse(thread.last_message_at);
    if (Number.isNaN(at) || at > now.getTime() - QUIET_AFTER_MS || at < now.getTime() - QUIET_MAX_MS) continue;
    const days = wholeDays(at, now);
    items.push({ name: threadName(thread), line: `${threadName(thread)} · im ${days} ngày`, days });
  }
  items.sort((a, b) => b.days - a.days || a.name.localeCompare(b.name, "vi"));
  return items.map((item) => item.line);
}

// ---------- (4) Lịch tuần tới ----------

/** `T5, 18/12` (không năm). */
const shortDate = (date: Date): string => formatDateHeader(date).replace(/\/\d{4}$/, "");

/**
 * Hẹn trong [now, now + 7 ngày]: đã tạo lịch (`done` có calendar_event_id) ghi thường,
 * còn `open` ghi "(chưa tạo lịch)". Sớm nhất trước.
 */
export function buildUpcomingLines(events: readonly GatewayTask[], threadIds: ReadonlySet<string>, now: Date): string[] {
  return upcomingLines(events, (event) => event.thread_id !== null && threadIds.has(event.thread_id), now);
}

function upcomingLines(events: readonly GatewayTask[], accept: (event: GatewayTask) => boolean, now: Date): string[] {
  const items: { at: number; line: string; id: string }[] = [];
  for (const event of events) {
    if (event.kind !== "event" || !accept(event) || !event.event_start) continue;
    const created = event.status === "done" && event.calendar_event_id !== null && event.calendar_event_id !== "";
    if (!created && event.status !== "open") continue;
    const at = Date.parse(event.event_start);
    if (Number.isNaN(at) || at < now.getTime() || at > now.getTime() + UPCOMING_MS) continue;
    const when = new Date(at);
    items.push({ at, line: `${shortDate(when)} ${formatTimeVN(when)} · ${clean(event.text)}${created ? "" : " (chưa tạo lịch)"}`, id: event.id });
  }
  items.sort((a, b) => a.at - b.at || idOrder(a.id, b.id));
  return items.map((item) => item.line);
}

// ---------- Việc anh tự thêm (source manual, không gắn cuộc chat) ----------

export const manualTitle = (owner: OwnerProfile): string => `Việc ${ownerWords(owner).call} tự thêm`;

const isManual = (task: GatewayTask): boolean => task.source === "manual" && task.thread_id === null;

/** Việc `task` manual đang `open` hoặc `snoozed`, cũ nhất trước: "<chữ> · tồn k ngày" (cùng cách tính tuổi với việc còn tồn; không ghi tên nguồn vì cả mục là "tự thêm"). */
export function buildManualBacklogLines(tasks: readonly GatewayTask[], now: Date): string[] {
  const today = isoDayVN(now);
  const seen = new Set<string>();
  const items: { line: string; age: number; created: number; id: string }[] = [];
  for (const task of tasks) {
    if (task.kind !== "task" || !isManual(task) || (task.status !== "open" && task.status !== "snoozed") || seen.has(task.id)) continue;
    const created = Date.parse(task.created_at);
    if (Number.isNaN(created)) continue;
    seen.add(task.id);
    const age = Math.max(0, dayDiff(isoDayVN(new Date(created)), today));
    items.push({ line: `${clean(task.text)} · tồn ${age} ngày`, age, created, id: task.id });
  }
  items.sort((a, b) => b.age - a.age || a.created - b.created || idOrder(a.id, b.id));
  return items.map((item) => item.line);
}

/** Hẹn manual trong [now, now + 7 ngày], cùng luật và dòng với "Lịch tuần tới" của các mảng. */
export function buildManualUpcomingLines(events: readonly GatewayTask[], now: Date): string[] {
  return upcomingLines(events, isManual, now);
}

// ---------- Ghép bản tin ----------

export type ManualLines = Readonly<{ backlog: readonly string[]; upcoming: readonly string[] }>;

/** `quiet: null` ⇒ mảng không có group (mảng chat riêng): bỏ phần "Group im". */
export type SectionLines = Readonly<{ title: string; backlog: readonly string[]; waiting: readonly string[]; quiet: readonly string[] | null; upcoming: readonly string[] }>;

function block(title: string, lines: readonly string[], max: number, noun: string): string[] {
  const out = [`${title} (${lines.length})`];
  if (lines.length === 0) return [...out, EMPTY];
  out.push(...lines.slice(0, max).map((line) => `• ${line}`));
  if (lines.length > max) out.push(`+${lines.length - max} ${noun} nữa`);
  return out;
}

/** Mục "Việc anh tự thêm" chỉ hiện khi có việc tồn hoặc hẹn tuần tới (giữ tin gọn); đặt sau các mảng. */
export function buildWeekly(sections: readonly SectionLines[], now: Date, manual: ManualLines = { backlog: [], upcoming: [] }, owner: OwnerProfile): string {
  const call = ownerWords(owner).call;
  const out = [`Zalo · tổng kết tuần · ${formatDateHeader(now)}`];
  for (const section of sections) {
    out.push("", `== ${section.title} ==`);
    out.push(...block("Việc còn tồn", section.backlog, MAX_BACKLOG, "việc"));
    out.push("", ...block(`Đang chờ ${call}`, section.waiting, MAX_WAITING, "cuộc chat"));
    if (section.quiet !== null) out.push("", ...block("Group im quá 5 ngày", section.quiet, MAX_QUIET, "group"));
    out.push("", ...block("Lịch tuần tới", section.upcoming, Number.POSITIVE_INFINITY, "hẹn"));
  }
  if (manual.backlog.length > 0 || manual.upcoming.length > 0) {
    out.push("", `== ${manualTitle(owner)} ==`);
    out.push(...block("Việc còn tồn", manual.backlog, MAX_BACKLOG, "việc"));
    out.push("", ...block("Lịch tuần tới", manual.upcoming, Number.POSITIVE_INFINITY, "hẹn"));
  }
  return out.join("\n");
}

/** Chờ lâu nhất trước, rồi theo tên cho ổn định. */
export function sortWaiting(entries: readonly { line: string; days: number }[]): string[] {
  return [...entries].sort((a, b) => b.days - a.days || a.line.localeCompare(b.line, "vi")).map((entry) => entry.line);
}
