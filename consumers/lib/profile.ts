// Cấu hình chủ hộp thư của các job (spec 2026-12-17 §4): tên chủ, cách gọi, nhãn group, các phần bản tin, xét báo giá, giọng nháp.
// Đọc biến JOBS_PROFILE: chuỗi bắt đầu bằng `{` ⇒ JSON; còn lại ⇒ tên file `consumers/profiles/<tên>.json`.
// Không đặt, hoặc sai dạng ⇒ ném ProfileError (job dừng ở stage profile, mã thoát khác 0), không chạy với cấu hình nửa vời.
// Không log nội dung profile. Bản mẫu cho người mới: `profiles/mau.json`.
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";

/** Tên, cách gọi: một dòng, không ngoặc vuông, không thẻ, không ngoặc kép (đi thẳng vào prompt và nhãn `[<tên>]`). */
const word = (max: number) => z.string().trim().min(1).max(max).regex(/^[^[\]<>"\n\r\t]+$/u);
const tag = z.string().regex(/^[a-z0-9-]{1,40}$/);
const title = z.string().trim().min(1).max(60).regex(/^[^\n\r]+$/u);

const ownerSchema = z.strictObject({
  /** Tên chủ hộp thư trong prompt và nhãn `[<tên>]`. */
  name: word(40),
  /** Bot gọi chủ là gì ("anh", "chị"…). */
  call: word(20),
  /** Bot tự xưng là gì ("em"…). */
  self: word(20),
  /** Cách gọi đầy đủ, ghi trong ngoặc sau tên ở prompt soạn nháp (vd "anh Minh"); null ⇒ không ghi. */
  alias: word(60).nullable().default(null),
});

const quoteSchema = z.strictObject({
  /** Nhãn thread được xét báo giá. */
  tag,
  /** Tên công ty trong prompt ("khách hỏi <CÔNG TY> làm giá"). */
  company: word(60),
  /** Câu giới thiệu: "<tên chủ> là chủ hộp thư và là <business>." */
  business: z.string().trim().min(1).max(400).regex(/^[^\n\r]+$/u),
  /** Dòng cuối tin brief báo giá; null ⇒ không có dòng này. */
  brief_note: z.string().trim().min(1).max(300).regex(/^[^\n\r]+$/u).nullable().default(null),
  /** Từ khoá hỏi giá, thay cho danh sách có sẵn (QUOTE_RE); null ⇒ danh sách có sẵn. Không phân biệt hoa thường, giữ dấu. */
  keywords: z.array(z.string().trim().min(2).max(40).regex(/^[^\n\r]+$/u)).min(1).max(50).nullable().default(null),
});

const ALERT_DEFAULTS = { from_hour: 7, to_hour: 23, wait_hours: 3 } as const;

const alertSchema = z.strictObject({
  /** Chỉ báo từ giờ này (giờ VN)… */
  from_hour: z.number().int().min(0).max(23).default(ALERT_DEFAULTS.from_hour),
  /** …tới trước giờ này (24 = hết ngày). */
  to_hour: z.number().int().min(1).max(24).default(ALERT_DEFAULTS.to_hour),
  /** Bao nhiêu giờ chưa trả lời thì nhắc. */
  wait_hours: z.number().int().min(1).max(24).default(ALERT_DEFAULTS.wait_hours),
}).refine((value) => value.from_hour < value.to_hour, { path: ["to_hour"] });

const sheetDailySchema = z.strictObject({
  /** Nhãn group đưa vào báo cáo (mỗi group một dòng). */
  tags: z.array(tag).min(1).max(20),
  /** Tên tab duy nhất job được ghi; chưa có thì job tạo. */
  tab: title,
  /** Câu dặn Claude cách tóm tắt mỗi group; null ⇒ câu mặc định (DEFAULT_SHEET_SUMMARY). */
  summary: z.string().trim().min(1).max(1000).regex(/^[^\n\r]+$/u).nullable().default(null),
});

export const profileSchema = z.strictObject({
  owner: ownerSchema,
  /** Nhãn group các job được đọc (chat riêng thì đọc mọi chat). */
  scope_tags: z.array(tag).max(20),
  digest_sections: z.array(z.strictObject({ tag, title, types: z.array(z.enum(["group", "user"])).min(1).max(2) })).max(10),
  weekly_sections: z.array(z.strictObject({ title, tags: z.array(tag).min(1).max(20) })).max(10),
  /** null ⇒ tắt xét báo giá. */
  quote: quoteSchema.nullable(),
  /** Giờ báo và mốc chờ của telegram-alert; bỏ trống ⇒ 07:00 tới 23:00, chờ 3 giờ. */
  alert: alertSchema.default(ALERT_DEFAULTS),
  /** Giọng soạn nháp; null ⇒ giọng chung mặc định (DEFAULT_REPLY_STYLE). */
  reply_style: z.string().trim().min(1).max(8000).nullable(),
  /** Báo cáo hằng ngày vào Google Sheet (job sheet-daily); null hoặc bỏ trống ⇒ tắt. */
  sheet_daily: sheetDailySchema.nullable().default(null),
});

export type Profile = z.infer<typeof profileSchema>;
export type OwnerProfile = Profile["owner"];
export type AlertProfile = Profile["alert"];
export type QuoteProfile = NonNullable<Profile["quote"]>;
export type DigestSectionProfile = Profile["digest_sections"][number];
export type WeeklySectionProfile = Profile["weekly_sections"][number];
export type SheetDailyProfile = NonNullable<Profile["sheet_daily"]>;

/** Giọng chung khi profile không có `reply_style`: lịch sự, ngắn, đủ chữ, không hứa thay chủ. */
export const DEFAULT_REPLY_STYLE = `Giọng nhắn Zalo chung, lịch sự và rõ ràng. Bản nháp phải đọc như chủ hộp thư tự gõ.

Độ dài và nhịp
- Ngắn: 1 đến 3 câu. Không chào hỏi kiểu văn mẫu, không ký tên.
- Đi thẳng vào việc: xác nhận, hỏi lại một ý, hẹn thời gian, nhờ làm giúp.

Xưng hô
- Theo đúng cách chủ hộp thư đã gọi người đó trong các tin trước của cuộc chat.
- Chưa có tin nào để theo thì xưng hô lịch sự, có "dạ" ở đầu và "ạ" ở cuối khi nói với khách, đối tác.

Chữ viết
- Viết đủ chữ, đúng chính tả, không viết tắt, không tiếng lóng.
- Không emoji đồ hoạ, không biểu tượng cảm xúc.
- Tiền viết đủ, ví dụ "1.550.000đ".

Không làm
- Không hứa thay chủ hộp thư: giá, ngày giờ, số tài khoản, chiết khấu, cam kết mà ngữ cảnh không có thì để [...] kèm gợi ý ngắn trong ngoặc, ví dụ "[giá?]", "[ngày nào?]".`;

const PROFILE_NAME = /^[a-z0-9-]{1,40}$/;

export class ProfileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProfileError";
  }
}

/** Chữ hoa đầu câu ("em" ⇒ "Em"). */
export const capitalize = (value: string): string => value.charAt(0).toLocaleUpperCase("vi") + value.slice(1);

/** Các dạng chữ của chủ hộp thư dùng trong prompt và tin Telegram. */
export type OwnerWords = Readonly<{
  name: string;
  /** Tên viết hoa toàn bộ (nhấn mạnh trong prompt: "cần MINH xử lý"). */
  NAME: string;
  label: string;
  call: string;
  Call: string;
  CALL: string;
  self: string;
  Self: string;
  alias: string | null;
}>;

export function ownerWords(owner: OwnerProfile): OwnerWords {
  return {
    name: owner.name,
    NAME: owner.name.toLocaleUpperCase("vi"),
    label: `[${owner.name}]`,
    call: owner.call,
    Call: capitalize(owner.call),
    CALL: owner.call.toLocaleUpperCase("vi"),
    self: owner.self,
    Self: capitalize(owner.self),
    alias: owner.alias,
  };
}

/** Kiểm một object đã đọc từ JSON. Lỗi chỉ ghi đường dẫn trường, không ghi giá trị. */
export function parseProfile(value: unknown, source: string): Profile {
  const parsed = profileSchema.safeParse(value);
  if (!parsed.success) {
    const fields = [...new Set(parsed.error.issues.map((issue) => issue.path.join(".") || "(gốc)"))].slice(0, 10);
    throw new ProfileError(`JOBS_PROFILE ${source} sai dạng ở: ${fields.join(", ")}`);
  }
  return parsed.data;
}

function parseJson(text: string, source: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new ProfileError(`JOBS_PROFILE ${source} không phải JSON hợp lệ`);
  }
}

/**
 * Thư mục chứa `<tên>.json`. Chạy bằng tsx: consumers/profiles. Bản build: dist-consumers/consumers/profiles (Dockerfile chép vào),
 * không có thì thử consumers/profiles ở gốc repo (chạy bản build trên máy dev).
 */
function profileDirs(): string[] {
  return [new URL("../profiles/", import.meta.url), new URL("../../../consumers/profiles/", import.meta.url)].map((url) => fileURLToPath(url));
}

export type LoadProfileOptions = Readonly<{ dirs?: readonly string[] }>;

/** Đọc profile theo JOBS_PROFILE (xem đầu file). */
export function loadProfile(env: Record<string, string | undefined>, options: LoadProfileOptions = {}): Profile {
  const raw = (env.JOBS_PROFILE ?? "").trim();
  if (raw.startsWith("{")) return parseProfile(parseJson(raw, "(JSON)"), "(JSON)");
  if (raw === "") throw new ProfileError("Chưa đặt JOBS_PROFILE: đặt JSON profile, hoặc tên file trong consumers/profiles (mẫu: mau)");
  const name = raw;
  if (!PROFILE_NAME.test(name)) throw new ProfileError("JOBS_PROFILE phải là JSON hoặc tên profile dạng ^[a-z0-9-]{1,40}$");
  for (const dir of options.dirs ?? profileDirs()) {
    const file = `${dir.replace(/\/+$/, "")}/${name}.json`;
    if (!existsSync(file)) continue;
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      throw new ProfileError(`JOBS_PROFILE ${name}: không đọc được file`);
    }
    return parseProfile(parseJson(text, name), name);
  }
  throw new ProfileError(`JOBS_PROFILE ${name}: không có file profiles/${name}.json`);
}
