// Profile giả cho test: một chủ hộp thư tên Minh, công ty sự kiện "Nắng" (nhãn `nang`) và quán "Bếp" (nhãn `bep`, `bep-noibo`, `bep-dm`).
// Đủ mọi khối (báo giá, giọng riêng, báo cáo Sheet) để test chạy hết các nhánh. Các hằng chữ bên dưới dựng từ profile này,
// đúng như job dựng lúc chạy, để test so sánh. Chỉ cho test.
import { draftTexts, fallbackReason } from "../lib/draftMessage.js";
import { parseProfile, type Profile } from "../lib/profile.js";
import { alertReasons } from "../telegram-alert/alert.js";
import { botTexts } from "../telegram-bot/ask.js";
import { buttonAnswers } from "../telegram-bot/main.js";
import { intentLine, replyTexts } from "../telegram-bot/reply.js";
import { digestTexts } from "../telegram-digest/digest.js";
import { waitingTitle } from "../telegram-evening/evening.js";
import { manualTitle } from "../telegram-weekly/weekly.js";

/** Giọng riêng giả: đủ dài để phân biệt với DEFAULT_REPLY_STYLE trong prompt. */
export const TEST_REPLY_STYLE = `Giọng nhắn Zalo của anh Minh. Bản nháp phải đọc như chính anh gõ.

Độ dài và nhịp
- Ngắn, 1 đến 2 câu. Không chào hỏi mở đầu, không ký tên.

Xưng hô
- Với khách: xưng "em", gọi "anh" hoặc "chị", có "dạ" và "ạ".
- Với nhân viên: xưng "anh", gọi "em".

Không làm
- Không hứa thay anh: giá, ngày giờ, số tài khoản mà ngữ cảnh không có thì để [...] kèm gợi ý ngắn, ví dụ "[giá?]".`;

export const TEST_PROFILE: Profile = parseProfile({
  owner: { name: "Minh", call: "anh", self: "em", alias: "anh Minh" },
  scope_tags: ["nang", "bep", "bep-noibo", "bep-dm"],
  digest_sections: [
    { tag: "nang", title: "Nắng", types: ["group", "user"] },
    { tag: "bep-dm", title: "Bếp · chat riêng", types: ["user"] },
  ],
  weekly_sections: [
    { title: "Nắng", tags: ["nang"] },
    { title: "Bếp", tags: ["bep", "bep-noibo", "bep-dm"] },
  ],
  quote: {
    tag: "nang",
    company: "Nắng",
    business: "chủ công ty Nắng (cho thuê đồ và làm sự kiện nhỏ)",
    brief_note: "(Anh dán khối này vào Claude để dựng báo giá.)",
  },
  reply_style: TEST_REPLY_STYLE,
  sheet_daily: { tags: ["bep", "bep-noibo"], tab: "Báo cáo Zalo", summary: null },
}, "test");

/** JOBS_PROFILE dạng JSON cho test chạy cả job. */
export const TEST_PROFILE_ENV = JSON.stringify(TEST_PROFILE);

export const TEST_OWNER = TEST_PROFILE.owner;
export const TEST_QUOTE = TEST_PROFILE.quote!;
export const TEST_SHEET = TEST_PROFILE.sheet_daily!;
export const ALERT_TAGS: readonly string[] = TEST_PROFILE.scope_tags;
export const BOT_TAGS: readonly string[] = TEST_PROFILE.scope_tags;
export const QUOTE_TAG = TEST_QUOTE.tag;
export const DIGEST_SECTIONS = TEST_PROFILE.digest_sections;
export const WEEKLY_SECTIONS = TEST_PROFILE.weekly_sections;

export const TEST_REASONS = alertReasons(TEST_OWNER);
export const MENTION_REASON = TEST_REASONS.mention;
export const WAITING_REASON = TEST_REASONS.waiting;
export const MENTION_WAITING_REASON = TEST_REASONS.mentionWaiting;
export const KEYWORD_FALLBACK_REASON = TEST_REASONS.keywordFallback;

export const FALLBACK_REASON = fallbackReason(TEST_OWNER);
export const DRAFT_TEXT = draftTexts(TEST_OWNER);
export const REPLY = botTexts(TEST_OWNER);
export const INTENT_LINE = intentLine(TEST_OWNER);
export const REPLY_TEXT = replyTexts(TEST_OWNER);
export const ANSWER = buttonAnswers(TEST_OWNER);
export const DIGEST_TEXTS = digestTexts(TEST_OWNER, DIGEST_SECTIONS);
export const TASKS_FAILED = DIGEST_TEXTS.tasksFailed;
export const AWAITING_FLAG = DIGEST_TEXTS.awaitingFlag;
export const MANUAL_SOURCE_NAME = DIGEST_TEXTS.manualSource;
export const MANUAL_TITLE = manualTitle(TEST_OWNER);
export const WAITING_TITLE = waitingTitle(TEST_OWNER);
