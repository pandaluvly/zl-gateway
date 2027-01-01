// Phần thuần của scheduler: job nào chạy lúc nào (giờ Việt Nam), job nào bị bỏ, khi nào báo job hỏng. Không gọi mạng, không đọc đồng hồ.
import { z } from "zod";

const MINUTE_MS = 60_000;
const VN_OFFSET_MS = 7 * 60 * MINUTE_MS;

export type JobName = "telegram-alert" | "telegram-bot" | "telegram-digest" | "telegram-evening" | "telegram-weekly";

export type Job = Readonly<{
  name: JobName;
  due: (minute: VnMinute) => boolean;
  timeoutMs: number;
  /** Hỏng bao nhiêu lượt liền thì nhắn chủ hộp thư. */
  failLimit: number;
}>;

export type VnMinute = Readonly<{ weekday: number; hour: number; minute: number }>;

/** Giờ VN cố định UTC+7, không có giờ mùa hè. `weekday`: 0 là chủ nhật. */
export function vnMinute(ms: number): VnMinute {
  const date = new Date(ms + VN_OFFSET_MS);
  return { weekday: date.getUTCDay(), hour: date.getUTCHours(), minute: date.getUTCMinutes() };
}

const clock = (fallback: string) => z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).default(fallback)
  .transform((value) => ({ hour: Number(value.slice(0, 2)), minute: Number(value.slice(3)) }));

export const scheduleEnvSchema = z.object({
  JOBS_DIGEST_AT: clock("07:00"),
  JOBS_EVENING_AT: clock("21:00"),
  /** Giờ tổng kết tuần, sáng thứ hai. */
  JOBS_WEEKLY_AT: clock("07:15"),
  /** Job không chạy, cách nhau dấu phẩy. */
  JOBS_OFF: z.string().default("").transform((value) => value.split(",").map((name) => name.trim()).filter((name) => name !== ""))
    .pipe(z.array(z.enum(["telegram-alert", "telegram-bot", "telegram-digest", "telegram-evening", "telegram-weekly"]))),
  // Ba biến của gateway, để biết gateway có đang tự đọc bot này không.
  CONFIRM_CHANNEL: z.string().default("off"),
  CONFIRM_TELEGRAM_RECEIVE: z.string().default("poll"),
  /** Khác rỗng ⇒ gateway dùng bot riêng cho xác nhận. Chỉ là cờ, không phải token. */
  CONFIRM_OWN_BOT: z.string().default(""),
});
export type ScheduleEnv = z.infer<typeof scheduleEnvSchema>;

/** Biến rỗng (compose điền `${X:-}`) coi như không đặt. Lỗi chỉ ghi tên biến. */
export function parseScheduleEnv(raw: Record<string, string | undefined>): ScheduleEnv {
  const parsed = scheduleEnvSchema.safeParse(Object.fromEntries(Object.entries(raw).map(([key, value]) => [key, value === "" ? undefined : value])));
  if (!parsed.success) throw new Error(`Biến sai dạng: ${[...new Set(parsed.error.issues.map((issue) => String(issue.path[0] ?? "?")))].join(", ")}`);
  return parsed.data;
}

/** Gateway đang tự đọc đúng bot này: hai nơi cùng đọc thì giành nhau lượt bấm nút. */
export const gatewayReadsBot = (env: ScheduleEnv): boolean =>
  env.CONFIRM_CHANNEL === "telegram" && env.CONFIRM_TELEGRAM_RECEIVE === "poll" && env.CONFIRM_OWN_BOT === "";

export function jobsOf(env: ScheduleEnv): Job[] {
  const at = (time: { hour: number; minute: number }) => (now: VnMinute): boolean => now.hour === time.hour && now.minute === time.minute;
  const jobs: Job[] = [
    { name: "telegram-alert", due: (now) => now.minute % 15 === 0, timeoutMs: 14 * MINUTE_MS, failLimit: 3 },
    { name: "telegram-bot", due: () => true, timeoutMs: 3 * MINUTE_MS, failLimit: 15 },
    { name: "telegram-digest", due: at(env.JOBS_DIGEST_AT), timeoutMs: 60 * MINUTE_MS, failLimit: 1 },
    { name: "telegram-evening", due: at(env.JOBS_EVENING_AT), timeoutMs: 5 * MINUTE_MS, failLimit: 1 },
    { name: "telegram-weekly", due: (now) => now.weekday === 1 && at(env.JOBS_WEEKLY_AT)(now), timeoutMs: 5 * MINUTE_MS, failLimit: 1 },
  ];
  return jobs.filter((job) => !env.JOBS_OFF.includes(job.name) && !(job.name === "telegram-bot" && gatewayReadsBot(env)));
}

/** Số phút tối đa được xét lại khi nhịp bị trễ. Trễ hơn nữa (máy ngủ, đổi giờ) thì bỏ, không chạy bù. */
export const MAX_LATE_MINUTES = 3;

/** Các mốc phút trong `(last, now]`, để nhịp trễ vài giây không làm sót phút nào. */
export function minutesSince(last: number, now: number): number[] {
  const current = Math.floor(now / MINUTE_MS);
  const from = Math.max(Math.floor(last / MINUTE_MS) + 1, current - MAX_LATE_MINUTES + 1);
  const out: number[] = [];
  for (let minute = from; minute <= current; minute += 1) out.push(minute * MINUTE_MS);
  return out;
}

/** Đếm lượt hỏng liền nhau; trả true đúng một lần khi chạm `failLimit`, chạy được thì đếm lại từ đầu. */
export class FailureCounter {
  private readonly counts = new Map<JobName, number>();

  record(job: Pick<Job, "name" | "failLimit">, ok: boolean): boolean {
    const count = ok ? 0 : (this.counts.get(job.name) ?? 0) + 1;
    this.counts.set(job.name, count);
    return count === job.failLimit;
  }
}

export const failureText = (name: JobName): string =>
  `zl-gateway: ${name} đang lỗi, có thể bạn không nhận được tin của nó. Xem lý do trên máy chạy gateway: docker compose logs --tail 50 jobs`;
