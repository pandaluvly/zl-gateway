// Thẻ và tài khoản ngân hàng (spec 2026-12-29 đổi ảnh, thẻ ngân hàng). Đều là việc nặng. App chỉ gửi mã tài khoản khai sẵn trong BANK_ACCOUNTS,
// không gửi được số tài khoản: app lỗi hay key lộ cũng không đưa được số lạ vào. Không log số tài khoản.
import { z } from "zod";
import { logger } from "../logger.js";
import { BinBankCard } from "../zalo/zcaTypes.js";
import type { Chat } from "./account.js";
import { PlanError, record, settle, type Checked, type CheckedPlan, type PlanRead } from "./plan.js";

export const BANK_ACTIONS = ["bank_card.send", "bank_account.create", "bank_account.update", "bank_account.delete"] as const;
export type BankActionName = (typeof BANK_ACTIONS)[number];
export const isBankAction = (action: string): action is BankActionName => (BANK_ACTIONS as readonly string[]).includes(action);

const binOf = (bank: string): number | null => {
  const bin = Object.hasOwn(BinBankCard, bank) ? (BinBankCard as unknown as Record<string, unknown>)[bank] : undefined;
  return typeof bin === "number" ? bin : null;
};
const nameOfBin = (bin: number): string => (BinBankCard as unknown as Record<number, string>)[bin] ?? `mã ${bin}`;

const accountsSchema = z.array(z.strictObject({
  id: z.string().regex(/^[a-z0-9_-]{1,30}$/),
  bank: z.string().refine((bank) => binOf(bank) !== null),
  number: z.string().regex(/^\d{4,24}$/),
  // Đúng dạng zca-js gửi đi: chữ hoa, không dấu. Nhờ vậy tin xác nhận khớp thứ người nhận thấy.
  holder: z.string().regex(/^[A-Z0-9]+( [A-Z0-9]+)*$/).min(5).max(50),
})).min(1).max(20).refine((items) => new Set(items.map(({ id }) => id)).size === items.length);
export type BankAccount = Readonly<{ id: string; bank: string; number: string; holder: string }>;

/** null: chưa khai, hoặc khai sai. Đọc lại ở mỗi lần dùng. */
export function bankAccounts(environment: NodeJS.ProcessEnv): readonly BankAccount[] | null {
  const raw = environment.BANK_ACCOUNTS?.trim();
  if (!raw) return null;
  try { return accountsSchema.parse(JSON.parse(raw)); } catch { return null; }
}
/** Khai sai thì chỉ phần ngân hàng đóng; không ghi nội dung biến. */
export function warnBankAccounts(environment: NodeJS.ProcessEnv): void {
  if (environment.BANK_ACCOUNTS?.trim() && !bankAccounts(environment)) logger.warn("BANK_ACCOUNTS is not valid; bank actions are off");
}

type Details = { bank: string; number: string; holder: string };
export type BankTarget = { kind: "bank"; before: (Details & { bank_account_id: number }) | null; after: Details | null };
export type BankResult = { changed: boolean; verified?: boolean };
export type SavedAccount = Readonly<{ id: number; bin: number; number: string; holder: string; isDefault: boolean }>;
/** Mã các tin thẻ ngân hàng của chính tài khoản trong cuộc chat, từ `since`. Tin thẻ chỉ có link, không có số tài khoản để so. */
export type OwnCards = (threadId: string, since: Date) => Promise<readonly string[]>;

const PAGE_SIZE = 20, PAGES = 5;
/** Tài khoản đã lưu ở Zalo. null: hình dạng lạ, hoặc quá dài để đọc hết. */
export async function readSaved(read: PlanRead): Promise<SavedAccount[] | null> {
  const saved: SavedAccount[] = [];
  for (let page = 0; page < PAGES; page += 1) {
    const answer = record(await read({ name: "getListBankAccount", page, count: PAGE_SIZE }));
    if (!Array.isArray(answer.myBanks)) return null;
    for (const item of answer.myBanks.map(record)) {
      if (typeof item.account_id !== "number" || typeof item.bin !== "number" || typeof item.bank_number !== "string" || typeof item.holder_name !== "string") return null;
      saved.push({ id: item.account_id, bin: item.bin, number: item.bank_number, holder: item.holder_name, isDefault: item.is_default === true });
    }
    if (!answer.hasMore) return saved;
  }
  return null;
}

export const lastFour = (number: string): string => `…${number.slice(-4)}`;
export const presentSaved = (item: SavedAccount) => ({ bank_account_id: item.id, bank: nameOfBin(item.bin), number: lastFour(item.number), holder: item.holder, is_default: item.isDefault });
export const presentDeclared = ({ id, bank, number, holder }: BankAccount) => ({ account: id, bank, number: lastFour(number), holder });
/** API không trả số đầy đủ: số đủ chỉ có trong tin xác nhận gửi chủ tài khoản. */
export function maskTarget(target: Record<string, unknown>): Record<string, unknown> {
  const mask = (value: unknown) => value === null ? null : { ...record(value), number: lastFour(String(record(value).number)) };
  return { ...target, before: mask(target.before), after: mask(target.after) };
}

export async function planBank(action: BankActionName, params: Record<string, unknown>, chat: Chat | null,
  deps: Readonly<{ read: PlanRead; writeKey: string; accounts: readonly BankAccount[] | null; ownCards: OwnCards; running?: boolean; recheckMs?: number; cardWaitMs?: number }>): Promise<CheckedPlan<BankTarget, BankResult>> {
  const { read, writeKey, accounts, running = false, recheckMs = 5_000, cardWaitMs = 20_000 } = deps;
  // Khai trống thì đóng cả việc xoá: một công tắc cho toàn phần ngân hàng.
  if (!accounts) throw new PlanError("not_supported", "Bank actions are off: BANK_ACCOUNTS is not set or not valid");
  const declared = (): BankAccount & { bin: number } => {
    const found = accounts.find(({ id }) => id === params.account);
    if (!found) throw new PlanError("invalid_params", "account is not one of the accounts declared in BANK_ACCOUNTS");
    return { ...found, bin: binOf(found.bank)! };
  };
  const details = ({ bank, number, holder }: BankAccount): Details => ({ bank, number, holder });

  if (action === "bank_card.send") {
    if (!chat) throw new PlanError("invalid_params", "This action needs a chat");
    const account = declared();
    const startedAt = new Date(Date.now() - 5_000);
    // Thẻ đã có trước lúc gửi thì không phải thẻ của lần này.
    const earlier = new Set(await deps.ownCards(chat.id, startedAt));
    return { target: { kind: "bank", before: null, after: details(account) }, writeKey,
      call: { name: "sendBankCard", threadId: chat.id, kind: chat.type, bin: account.bin, number: account.number, holder: account.holder },
      // Zalo trả rỗng, không có mã tin: chỉ tin là đã gửi khi listener thấy tin quay về.
      check: async (): Promise<Checked<BankResult>> => {
        const until = Date.now() + cardWaitMs;
        for (;;) {
          const cards = await deps.ownCards(chat.id, startedAt).catch(() => []);
          if (cards.some((id) => !earlier.has(id))) return { error: null, result: { changed: true } };
          if (Date.now() >= until) return { error: "bank_unverified", result: { changed: true } };
          await new Promise((resolve) => setTimeout(resolve, Math.min(1_000, cardWaitMs)));
        }
      } };
  }

  const saved = await readSaved(read);
  if (!saved) throw new PlanError("not_supported", "Zalo did not list the saved bank accounts in a form the gateway understands");
  const has = (list: readonly SavedAccount[], account: BankAccount & { bin: number }, id?: number) =>
    list.some((item) => item.bin === account.bin && item.number === account.number && item.holder === account.holder && (id === undefined || item.id === id));
  const plan = (target: Omit<BankTarget, "kind">, call: CheckedPlan<BankTarget>["call"], good: (list: readonly SavedAccount[]) => boolean): CheckedPlan<BankTarget, BankResult> => {
    const done = good(saved);
    if (done && !running) throw new PlanError("nothing_to_do", "Zalo already has it this way");
    return { target: { kind: "bank", ...target }, writeKey, call: done ? null : call,
      check: async () => {
        const now = await settle(() => readSaved(read), good, recheckMs);
        return { error: now === null ? "bank_unverified" : good(now) ? null : "bank_mismatch", result: { changed: true } };
      } };
  };
  if (action === "bank_account.create") {
    const account = declared();
    return plan({ before: null, after: details(account) }, { name: "createBankAccount", bin: account.bin, number: account.number, holder: account.holder }, (list) => has(list, account));
  }
  const id = params.bank_account_id as number;
  const old = saved.find((item) => item.id === id);
  if (action === "bank_account.delete") {
    if (!old && !running) throw new PlanError("invalid_params", "Zalo does not list this bank_account_id");
    return plan({ before: old ? { bank_account_id: id, bank: nameOfBin(old.bin), number: old.number, holder: old.holder } : null, after: null },
      { name: "deleteBankAccount", accountId: id, isDefault: old?.isDefault ?? false }, (list) => !list.some((item) => item.id === id));
  }
  if (!old) throw new PlanError("invalid_params", "Zalo does not list this bank_account_id");
  const account = declared();
  return plan({ before: { bank_account_id: id, bank: nameOfBin(old.bin), number: old.number, holder: old.holder }, after: details(account) },
    { name: "updateBankAccount", accountId: id, bin: account.bin, number: account.number, holder: account.holder }, (list) => has(list, account, id));
}

export function sameBankTarget(stored: unknown, current: BankTarget): boolean {
  const key = (value: unknown) => {
    if (value === null || value === undefined) return null;
    const { bank_account_id: id, bank, number, holder } = record(value);
    return [id ?? null, bank, number, holder];
  };
  const old = record(stored);
  return old.kind === "bank" && JSON.stringify([key(old.before), key(old.after)]) === JSON.stringify([key(current.before), key(current.after)]);
}

/** Các dòng cho tin xác nhận: luôn đủ số tài khoản. */
export function describeBank(action: BankActionName, target: BankTarget): string[] {
  const lines = (value: Details) => [`Ngân hàng: ${value.bank}`, `Số tài khoản: ${value.number}`, `Chủ tài khoản: ${value.holder}`];
  switch (action) {
    case "bank_card.send": return ["GỬI THẺ NGÂN HÀNG vào cuộc chat này.", ...lines(target.after!)];
    case "bank_account.create": return ["Lưu tài khoản ngân hàng vào Zalo.", ...lines(target.after!)];
    case "bank_account.update": return ["Đổi tài khoản ngân hàng đã lưu ở Zalo.", "Đang là:", ...lines(target.before!), "Đổi thành:", ...lines(target.after!)];
    case "bank_account.delete": return ["XOÁ tài khoản ngân hàng đã lưu ở Zalo.", ...lines(target.before!)];
  }
}
