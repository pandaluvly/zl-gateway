// Câu trả lời tự động (spec 2026-12-23 trả lời tự động). Luật nằm trên máy chủ Zalo: bật rồi thì Zalo tự nhắn, không ai duyệt từng tin,
// tắt gateway cũng không dừng. Nên luôn đọc danh sách mới nhất, đổi đúng một luật, rồi đọc lại để so. Hình dạng lạ thì không ghi.
import type { ZaloActionCall } from "../zalo/client.js";

export const AUTO_REPLY_ACTIONS = ["auto_reply.create", "auto_reply.update", "auto_reply.disable", "auto_reply.delete"] as const;
export type AutoReplyActionName = (typeof AUTO_REPLY_ACTIONS)[number];
/** Tên ở API ↔ `scope` của Zalo (AutoReplyScope của zca-js 2.4.0). */
export const AUDIENCES = { everyone: 0, strangers: 1, only: 2, except: 3 } as const;
export type Audience = keyof typeof AUDIENCES;

type Rule = Readonly<{ id: number; enabled: boolean; modified: number; start: number; end: number; text: string; audience: Audience; uids: readonly string[]; daily: boolean }>;
/** Dạng cho người đọc, lưu ở `target`. `before` còn là bản lưu để dựng lại luật cũ. */
export type RuleView = Readonly<{ enabled: boolean; text: string; from: string; to: string; audience: Audience; people: { id: string; name: string | null }[] }>;
export type AutoReplyTarget = { kind: "auto_reply"; rule_id: number | null; modified: number | null; before: RuleView | null; after: RuleView | null };
type Wanted = Readonly<{ enabled: boolean; start: number; end: number; text: string; audience: Audience; uids: readonly string[] }>;
export type AutoReplyPlan = Readonly<{ target: AutoReplyTarget; call: ZaloActionCall | null; ruleId: number | null; knownIds: readonly number[]; wanted: Wanted | null; otherEveryone: boolean; stop: boolean }>;
export type NamesOf = (uids: readonly string[]) => Promise<ReadonlyMap<string, string | null>>;

const VN_OFFSET_MS = 7 * 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
const DAILY = "RRULE:FREQ=DAILY;";

/** Giờ Việt Nam trong ngày của một mốc mili giây. */
export const clock = (at: number): string => new Date(at + VN_OFFSET_MS).toISOString().slice(11, 16);
/** Mốc mili giây của `HH:mm` giờ Việt Nam trong ngày chứa `now`. Luật lặp hằng ngày nên chỉ giờ có nghĩa. */
export const atClock = (time: string, now: number): number => {
  const midnight = Math.floor((now + VN_OFFSET_MS) / DAY_MS) * DAY_MS - VN_OFFSET_MS;
  return midnight + (Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5))) * 60_000;
};

/** Tắt và xoá là đường dừng khẩn cấp: không bị luật khác, trần thao tác hay lần ghi còn treo chặn lại. */
export const isStop = (action: string): boolean => action === "auto_reply.disable" || action === "auto_reply.delete";

/** Chữ có ký tự chủ tài khoản không nhìn thấy, hoặc đảo chiều chữ. Emoji ghép (ZWJ giữa hai emoji, FE0F) thì được. */
export const hasHiddenText = (value: string): boolean => /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]/u.test(
  value.replace(/\n/g, "").replace(/(?<=[\p{Extended_Pictographic}\p{Emoji_Modifier}]\uFE0F?)\u200D(?=\p{Extended_Pictographic})/gu, "").replace(/(?<=\p{Emoji})\uFE0F/gu, ""));

/** null: hình dạng lạ. Có `onlyId` thì bỏ qua mọi luật khác, dù chúng lạ. */
export function parseAutoReplies(value: unknown, onlyId?: number): Rule[] | null {
  const items = (value as { item?: unknown } | null | undefined)?.item;
  if (!Array.isArray(items)) return null;
  const rules: Rule[] = [];
  for (const item of items as unknown[]) {
    if (onlyId !== undefined && (item as { id?: unknown } | null)?.id !== onlyId) continue;
    if (item === null || typeof item !== "object") return null;
    const { id, enable, modifiedTime, startTime, endTime, content, scope, uids, recurrence } = item as Record<string, unknown>;
    const audience = (Object.keys(AUDIENCES) as Audience[]).find((name) => AUDIENCES[name] === scope);
    const people = uids ?? [];
    if (!Number.isSafeInteger(id) || typeof enable !== "boolean" || typeof content !== "string" || !audience || rules.some((rule) => rule.id === id)
      || ![modifiedTime, startTime, endTime].every((time) => typeof time === "number" && Number.isFinite(time) && Math.abs(time) < 8e15)
      || !Array.isArray(people) || people.some((uid) => typeof uid !== "string" && typeof uid !== "number")) return null;
    rules.push({ id: id as number, enabled: enable, modified: modifiedTime as number, start: startTime as number, end: endTime as number, text: content, audience,
      // Zalo chỉ dùng danh sách người với `only` và `except`; zca-js cũng gửi rỗng cho hai loại kia.
      uids: audience === "only" || audience === "except" ? people.map(String) : [], daily: Array.isArray(recurrence) && recurrence.length === 1 && recurrence[0] === DAILY });
  }
  return rules;
}

/** null: không có luật đó, hoặc danh sách lạ, hoặc chữ có ký tự ẩn, hoặc luật lặp kiểu gateway không giữ được (zca-js luôn ghi "hằng ngày"). */
export async function planAutoReply(action: AutoReplyActionName, params: Record<string, unknown>, list: unknown, namesOf: NamesOf, options: Readonly<{ now?: number; force?: boolean }> = {}): Promise<AutoReplyPlan | null> {
  const now = options.now ?? Date.now();
  const rules = parseAutoReplies(list, isStop(action) ? params.rule_id as number : undefined);
  if (!rules) return null;
  const old = action === "auto_reply.create" ? null : rules.find((rule) => rule.id === params.rule_id);
  if (old === undefined || (old && !old.daily && action !== "auto_reply.delete")) return null;

  let wanted: Wanted | null = null;
  if (action === "auto_reply.disable") wanted = { ...old!, enabled: false };
  else if (action !== "auto_reply.delete") {
    const given = params as { text?: string; from?: string; to?: string; audience?: Audience; thread_ids?: string[]; enabled?: boolean };
    const text = given.text ?? old?.text;
    const start = given.from === undefined ? old?.start : atClock(given.from, now);
    const end = given.to === undefined ? old?.end : atClock(given.to, now);
    const audience = given.audience ?? old?.audience;
    if (text === undefined || start === undefined || end === undefined || audience === undefined) return null;
    // Chữ cũ đặt trong app Zalo cũng phải hiện đúng ở tin xác nhận.
    if (hasHiddenText(text)) return null;
    // Luật mới luôn tắt: bật là một lần sửa riêng, có xác nhận riêng.
    wanted = { enabled: old ? given.enabled ?? old.enabled : false, text, start, end, audience, uids: given.audience === undefined ? old!.uids : given.thread_ids ?? [] };
  }

  const names = await namesOf([...new Set([...(old?.uids ?? []), ...(wanted?.uids ?? [])])]);
  const view = (rule: Wanted): RuleView => ({ enabled: rule.enabled, text: rule.text, from: clock(rule.start), to: clock(rule.end), audience: rule.audience,
    people: rule.uids.map((id) => ({ id, name: names.get(id) ?? null })) });
  const target: AutoReplyTarget = { kind: "auto_reply", rule_id: old?.id ?? null, modified: old?.modified ?? null, before: old ? view(old) : null, after: wanted ? view(wanted) : null };
  // `force`: còn lần ghi treo thì danh sách chưa đáng tin, luôn gửi.
  const same = !options.force && old && wanted && matches(old, wanted);
  const fields = wanted && { content: wanted.text, enabled: wanted.enabled, startTime: wanted.start, endTime: wanted.end, scope: AUDIENCES[wanted.audience], uids: wanted.uids };
  const call: ZaloActionCall | null = same ? null
    : !fields ? { name: "deleteAutoReply", ruleId: old!.id }
    : old ? { name: "updateAutoReply", ruleId: old.id, ...fields } : { name: "createAutoReply", ...fields };
  return { target, call, stop: isStop(action), ruleId: old?.id ?? null, knownIds: rules.map((rule) => rule.id), wanted,
    // Panda chốt: nhiều nhất một luật nhắn tất cả mọi người được bật cùng lúc.
    otherEveryone: wanted?.enabled === true && wanted.audience === "everyone" && rules.some((rule) => rule.enabled && rule.audience === "everyone" && rule.id !== old?.id) };
}

/** Luật lúc tạo nháp và luật vừa đọc có như nhau không; không so tên người vì tên do gateway tra. */
export function sameRule(stored: unknown, current: RuleView | null): boolean {
  const key = (value: unknown): string => {
    const view = value as RuleView | null | undefined;
    return JSON.stringify(view ? [view.enabled, view.text, view.from, view.to, view.audience, view.people.map((person) => person.id).sort()] : null);
  };
  return key(stored) === key(current);
}

const matches = (rule: Rule, wanted: Wanted): boolean =>
  rule.daily && rule.enabled === wanted.enabled && rule.text === wanted.text && rule.audience === wanted.audience
  && clock(rule.start) === clock(wanted.start) && clock(rule.end) === clock(wanted.end)
  && [...rule.uids].sort().join() === [...wanted.uids].sort().join();

/** Đọc lại sau khi ghi. Trả mã luật khi đúng như đã gửi; null khi lệch. */
export function checkAutoReply(plan: AutoReplyPlan, list: unknown): { ruleId: number } | "unreadable" | null {
  const { wanted, ruleId } = plan;
  const rules = parseAutoReplies(list, plan.stop ? ruleId! : undefined);
  if (!rules) return "unreadable";
  if (!wanted) return rules.some((rule) => rule.id === ruleId) ? null : { ruleId: ruleId! };
  const found = rules.find((rule) => (ruleId === null ? !plan.knownIds.includes(rule.id) : rule.id === ruleId) && matches(rule, wanted));
  return found ? { ruleId: found.id } : null;
}

const WHO: Readonly<Record<Audience, string>> = {
  everyone: "TẤT CẢ mọi người nhắn tới, gồm cả khách quen và người nhà", strangers: "người lạ, chưa kết bạn", only: "chỉ những người này", except: "bạn bè, trừ những người này",
};

/** Các dòng cho tin xác nhận: luật sẽ thành thế nào, đủ nội dung và người nhận. */
export function describeAutoReply(target: AutoReplyTarget): string[] {
  const { before, after } = target;
  if (!after) return [];
  const state = !before ? "Tạo câu trả lời tự động. Luật mới đang TẮT, chưa nhắn ai."
    : !after.enabled ? `Sửa câu trả lời tự động số ${target.rule_id}. Sau khi sửa, luật TẮT, không nhắn ai.`
    : before.enabled ? `Sửa câu trả lời tự động số ${target.rule_id}. Luật đang BẬT, sửa xong có hiệu lực ngay.`
    : `BẬT câu trả lời tự động số ${target.rule_id}. Zalo sẽ tự nhắn, không ai duyệt từng tin.`;
  return [
    state,
    `Giờ: ${after.from} – ${after.to} mỗi ngày`,
    `Nhắn cho: ${WHO[after.audience]}`,
    ...after.people.map((person) => `- ${(person.name ?? "không rõ tên").slice(0, 60)} (mã …${person.id.slice(-6)})`),
    "Nội dung:",
    // Dấu > ở đầu mỗi dòng: nội dung không giả được thành một dòng của tin xác nhận.
    ...after.text.split("\n").map((line) => `> ${line}`),
    ...(after.enabled ? ["Muốn dừng thì tắt luật này. Tắt gateway không dừng được."] : []),
  ];
}
