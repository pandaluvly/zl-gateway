// Nhãn hội thoại. Zalo không có lệnh sửa lẻ: `updateLabels` ghi đè CẢ bộ nhãn, gửi thiếu là mất. Nên luôn đọc bản mới nhất,
// đổi đúng một mã chat, giữ nguyên mọi trường khác (kể cả trường gateway không hiểu), rồi đọc lại để so.
export type LabelSet = Readonly<{ labelData: readonly Record<string, unknown>[]; version: number }>;
export type LabelTarget = { kind: "label"; label: string; current_label: string | null };
export type LabelPlan = Readonly<{ target: LabelTarget; before: LabelSet; after: LabelSet | null; otherLabel: boolean }>;

const conversations = (label: Record<string, unknown>): string[] => label.conversations as string[];
const name = (label: Record<string, unknown>): string => typeof label.text === "string" ? label.text.slice(0, 200) : "";

/** null: hình dạng lạ. Không hiểu bộ nhãn thì không bao giờ ghi. */
export function parseLabels(value: unknown): LabelSet | null {
  const { labelData, version } = (value ?? {}) as { labelData?: unknown; version?: unknown };
  if (!Array.isArray(labelData) || !Number.isSafeInteger(version)) return null;
  const ids = new Set<unknown>();
  for (const label of labelData as unknown[]) {
    if (label === null || typeof label !== "object" || Array.isArray(label)) return null;
    const { id, conversations: chats } = label as Record<string, unknown>;
    if (!Number.isSafeInteger(id) || ids.has(id) || !Array.isArray(chats) || chats.some((chat) => typeof chat !== "string")) return null;
    ids.add(id);
  }
  return { labelData: labelData as Record<string, unknown>[], version: version as number };
}

/** Mã nhóm trong bộ nhãn có `g` đứng trước. Mã chat riêng chưa biết Zalo viết thế nào nên chưa hỗ trợ. */
const groupKey = (groupId: string): string => `g${groupId}`;

/** null: không có nhãn đó. `after` null: đã đúng trạng thái, không cần ghi. */
export function planLabels(before: LabelSet, action: "label.add" | "label.remove", groupId: string, labelId: number): LabelPlan | null {
  const wanted = before.labelData.find((label) => label.id === labelId);
  if (!wanted) return null;
  const key = groupKey(groupId);
  const holders = before.labelData.filter((label) => conversations(label).includes(key));
  const others = holders.filter((label) => label !== wanted);
  const has = holders.includes(wanted);
  const target: LabelTarget = { kind: "label", label: name(wanted), current_label: holders.length > 0 ? holders.map(name).join(", ") : null };
  const adding = action === "label.add";
  const done = adding ? has && others.length === 0 : !has;
  const labelData = before.labelData.map((label) => {
    const chats = conversations(label);
    if (label === wanted && adding) return chats.includes(key) ? label : { ...label, conversations: [...chats, key] };
    // Thêm (có replace) thì gỡ khỏi nhãn khác; gỡ thì chỉ đụng đúng nhãn được chỉ định.
    return (adding || label === wanted) && chats.includes(key) ? { ...label, conversations: chats.filter((chat) => chat !== key) } : label;
  });
  return { target, before, after: done ? null : { labelData, version: before.version }, otherLabel: adding && others.length > 0 };
}

/** So nội dung hai bộ nhãn, không kể số phiên bản và thứ tự. */
export function sameLabels(a: LabelSet, b: LabelSet): boolean {
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical);
    if (value === null || typeof value !== "object") return value;
    return Object.fromEntries(Object.entries(value).sort(([x], [y]) => x < y ? -1 : 1).map(([key, item]) => [key, canonical(item)]));
  };
  const text = (set: LabelSet) => JSON.stringify([...set.labelData].sort((x, y) => Number(x.id) - Number(y.id))
    .map((label) => canonical({ ...label, conversations: [...conversations(label)].sort() })));
  return text(a) === text(b);
}
