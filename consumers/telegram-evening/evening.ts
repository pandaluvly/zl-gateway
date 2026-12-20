// Phần thuần của job telegram-evening (chốt cuối ngày 21:00): chia việc theo hạn (hôm nay, quá hạn), lọc chat riêng chờ chủ hộp thư trả lời,
// rồi dựng bản tin Telegram plain text kèm nút Xong/Mai (dùng lại partitionDigest + buildKeyboard của telegram-digest).
// Không gọi Claude. Luật NĐ 13: tin chỉ có chữ việc (đã lưu ở gateway), tên thread và giờ; không có nội dung tin Zalo.
import { isAckOnly } from "../lib/ack.js";
import { isTaskId } from "../lib/callbackData.js";
import type { GatewayMessage, GatewayTask, GatewayThread } from "../lib/gateway.js";
import { isoDayVN, isValidIsoDay } from "../lib/vnTime.js";
import { formatDayVN, formatTimeVN, mergeThreads } from "../lib/format.js";
import { ownerWords, type OwnerProfile } from "../lib/profile.js";
import { formatDateHeader, threadName, UNNAMED_THREAD, weekdayVN, type DigestLine } from "../telegram-digest/digest.js";

/** Chỉ xét chat riêng có tin cuối trong chừng này giờ qua. */
export const WAITING_LOOKBACK_MS = 72 * 60 * 60 * 1000;
/** Tối đa số việc mỗi mục (hôm nay, quá hạn). */
export const MAX_TASKS_PER_SECTION = 20;
/** Tối đa số chat chờ. */
export const MAX_WAITING_CHATS = 15;

export const TODAY_TITLE = "== Việc hạn hôm nay chưa xong ==";
export const OVERDUE_TITLE = "== Việc quá hạn ==";
/** Tiêu đề mục chat chờ, theo cách gọi chủ hộp thư. */
export const waitingTitle = (owner: OwnerProfile): string => `== Chat riêng chờ ${ownerWords(owner).call} trả lời ==`;

const idOrder = (a: string, b: string): number => (a.length !== b.length ? a.length - b.length : a < b ? -1 : a > b ? 1 : 0);

/** Một việc để hiện: `day` là ngày hạn (open) hoặc ngày hẹn nhắc lại (snoozed), `YYYY-MM-DD`. */
export type EveningTask = Readonly<{ id: string; text: string; source: string; day: string; createdAt: number }>;

export type Classified = Readonly<{
  /** Việc có hạn hôm nay, cũ nhất (theo ngày tạo) trước. */
  today: readonly EveningTask[];
  /** Việc quá hạn, hạn cũ nhất trước. */
  overdue: readonly EveningTask[];
  /** Số việc `open` không có hạn (và `snoozed` không có ngày nhắc lại): chỉ đếm, bản tin sáng đã liệt kê. */
  noDue: number;
}>;

/**
 * Chia việc `task` theo `today` (`YYYY-MM-DD` giờ VN). `open` xét theo `due_date`, `snoozed` xét theo `snooze_until`:
 * bằng hôm nay ⇒ "hôm nay", nhỏ hơn ⇒ "quá hạn", rỗng ⇒ "chưa có hạn", lớn hơn (hạn tương lai) ⇒ bỏ.
 * Bỏ việc đã xong/đã bỏ, hẹn (`event`), id không hợp lệ và id trùng.
 */
export function classifyTasks(tasks: readonly GatewayTask[], today: string, manualSource: string): Classified {
  const seen = new Set<string>();
  const dueToday: EveningTask[] = [];
  const overdue: EveningTask[] = [];
  let noDue = 0;
  for (const task of tasks) {
    if (task.kind !== "task" || (task.status !== "open" && task.status !== "snoozed") || !isTaskId(task.id) || seen.has(task.id)) continue;
    seen.add(task.id);
    const raw = task.status === "open" ? task.due_date : task.snooze_until;
    const day = raw !== null && isValidIsoDay(raw) ? raw : null;
    if (day === null) {
      noDue += 1;
      continue;
    }
    if (day > today) continue;
    const created = Date.parse(task.created_at);
    const item: EveningTask = {
      id: task.id,
      text: task.text.replace(/\s+/g, " ").trim(),
      source: task.thread_id === null ? manualSource : task.thread_name?.replace(/\s+/g, " ").trim() || UNNAMED_THREAD,
      day,
      createdAt: Number.isNaN(created) ? 0 : created,
    };
    (day === today ? dueToday : overdue).push(item);
  }
  dueToday.sort((a, b) => a.createdAt - b.createdAt || idOrder(a.id, b.id));
  overdue.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0) || a.createdAt - b.createdAt || idOrder(a.id, b.id));
  return { today: dueToday, overdue, noDue };
}

/** Chat riêng (`user`) có tin cuối trong 72 giờ qua; gộp các nhãn, bỏ trùng theo id. */
export function recentPrivateThreads(lists: readonly (readonly GatewayThread[])[], now: Date): GatewayThread[] {
  const since = now.getTime() - WAITING_LOOKBACK_MS;
  return mergeThreads(lists).filter((thread) => {
    if (thread.type !== "user" || !thread.last_message_at) return false;
    const at = Date.parse(thread.last_message_at);
    return !Number.isNaN(at) && at >= since && at <= now.getTime();
  });
}

/** Tin cuối của chat riêng do người khác chủ hộp thư gửi và không chỉ là xác nhận ⇒ đang chờ chủ hộp thư trả lời. */
export function isWaitingChat(last: GatewayMessage | null, ownerUid: string): boolean {
  return last !== null && last.sender_uid !== ownerUid && !isAckOnly(last);
}

/** Một chat chờ: `at` là giờ tin cuối của người kia. */
export type WaitingChat = Readonly<{ thread: GatewayThread; at: number }>;

/** Chờ lâu nhất trước; cùng giờ thì theo tên rồi id cho ổn định. */
export function sortWaiting(chats: readonly WaitingChat[]): WaitingChat[] {
  return [...chats].sort((a, b) =>
    a.at - b.at || threadName(a.thread).localeCompare(threadName(b.thread), "vi") || (a.thread.id < b.thread.id ? -1 : a.thread.id > b.thread.id ? 1 : 0));
}

export type EveningInput = Readonly<{
  today: readonly EveningTask[];
  overdue: readonly EveningTask[];
  noDue: number;
  waiting: readonly WaitingChat[];
}>;

const dm = (iso: string, withYear: boolean): string => {
  const [year, month, day] = iso.split("-") as [string, string, string];
  return withYear ? `${day}/${month}/${year}` : `${day}/${month}`;
};

/** "từ 18:40" nếu cùng ngày VN với `now`, ngược lại "từ T2 14:05". */
function sinceLabel(at: number, now: Date): string {
  const date = new Date(at);
  return formatDayVN(date) === formatDayVN(now) ? `từ ${formatTimeVN(date)}` : `từ ${weekdayVN(date)} ${formatTimeVN(date)}`;
}

/**
 * Bản tin chốt ngày theo dòng (cùng kiểu DigestLine với bản tin sáng ⇒ dùng lại partitionDigest và buildKeyboard).
 * Việc đánh số liền (hôm nay trước, quá hạn sau); mỗi mục tối đa 20 việc / 15 chat, vượt thì thêm dòng "… và N mục nữa".
 * Mục trống bỏ cả tiêu đề. Cả ba mục trống ⇒ mảng rỗng (không gửi gì), dù còn việc chưa có hạn.
 */
export function buildEvening(input: EveningInput, now: Date, owner: OwnerProfile): DigestLine[] {
  if (input.today.length === 0 && input.overdue.length === 0 && input.waiting.length === 0) return [];
  const lines: DigestLine[] = [{ text: `Chốt ngày ${formatDateHeader(now)}` }];
  let counter = 0;
  const thisYear = isoDayVN(now).slice(0, 4);
  const taskSection = (title: string, tasks: readonly EveningTask[], withDue: boolean): void => {
    if (tasks.length === 0) return;
    lines.push({ text: title });
    for (const task of tasks.slice(0, MAX_TASKS_PER_SECTION)) {
      counter += 1;
      const due = withDue ? ` · hạn ${dm(task.day, task.day.slice(0, 4) !== thisYear)}` : "";
      lines.push({ text: `${counter}. ${task.text} · ${task.source}${due}`, item: { n: counter, id: task.id } });
    }
    if (tasks.length > MAX_TASKS_PER_SECTION) lines.push({ text: `… và ${tasks.length - MAX_TASKS_PER_SECTION} mục nữa` });
  };
  taskSection(TODAY_TITLE, input.today, false);
  taskSection(OVERDUE_TITLE, input.overdue, true);
  if (input.waiting.length > 0) {
    lines.push({ text: waitingTitle(owner) });
    for (const chat of input.waiting.slice(0, MAX_WAITING_CHATS)) lines.push({ text: `- ${threadName(chat.thread)} · ${sinceLabel(chat.at, now)}` });
    if (input.waiting.length > MAX_WAITING_CHATS) lines.push({ text: `… và ${input.waiting.length - MAX_WAITING_CHATS} mục nữa` });
  }
  if (input.noDue > 0) lines.push({ text: `Còn ${input.noDue} việc chưa có hạn, xem ở bản tin sáng.` });
  return lines;
}
