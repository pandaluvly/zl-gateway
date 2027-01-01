// Chạy các job Telegram đúng giờ trong một container, cho bản cài bằng Docker Compose (docker-compose.jobs.yml).
// Coolify không dùng file này: ở đó Scheduled Task gọi từng job. Spec: docs/specs/2027-01-02-cai-nhanh-co-job.md.
// Mỗi job là một tiến trình node riêng, nên job treo hay hỏng không kéo các job khác theo. Một job không chạy chồng lên chính nó.
// Log chỉ có tên job và mã thoát.
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { logger } from "../../src/logger.js";
import { sendTelegram } from "../lib/telegram.js";
import { preferIpv4 } from "../lib/zaloMedia.js";
import { FailureCounter, failureText, gatewayReadsBot, jobsOf, minutesSince, parseScheduleEnv, vnMinute, type Job } from "./schedule.js";

const TICK_MS = 5_000;

export type Run = (job: Job) => Promise<boolean>;

/** Một nhịp: chạy các job tới giờ, trừ job còn đang chạy. Không chờ job xong. */
export function createScheduler(jobs: readonly Job[], run: Run, onFailing: (job: Job) => Promise<void>, startedAt: number) {
  const running = new Set<string>();
  const failures = new FailureCounter();
  let last = startedAt;

  async function start(job: Job): Promise<void> {
    running.add(job.name);
    try {
      const ok = await run(job).catch(() => false);
      if (failures.record(job, ok)) await onFailing(job);
    } catch {
      logger.warn("scheduler could not report a failing job", { job: job.name });
    } finally {
      running.delete(job.name);
    }
  }

  return (now: number): Promise<void>[] => {
    const minutes = minutesSince(last, now).map(vnMinute);
    last = Math.max(last, now);
    return jobs.filter((job) => !running.has(job.name) && minutes.some((minute) => job.due(minute))).map(start);
  };
}

async function main(): Promise<void> {
  preferIpv4();
  const env = parseScheduleEnv(process.env);
  const jobs = jobsOf(env);
  const children = new Set<ChildProcess>();
  const run: Run = (job) => new Promise((resolve) => {
    const path = fileURLToPath(new URL(`../${job.name}/main.js`, import.meta.url));
    const child = spawn(process.execPath, [path], { stdio: "inherit", timeout: job.timeoutMs, killSignal: "SIGKILL" });
    children.add(child);
    const finish = (ok: boolean, detail: Record<string, unknown>): void => {
      children.delete(child);
      if (!ok) logger.warn("job failed", { job: job.name, ...detail });
      resolve(ok);
    };
    child.on("error", () => { finish(false, { reason: "spawn" }); });
    child.on("close", (code, signal) => { finish(code === 0, { code, signal }); });
  });
  const { TELEGRAM_BOT_TOKEN: botToken, DIGEST_TELEGRAM_CHAT_ID: chatId } = process.env;
  const onFailing = async (job: Job): Promise<void> => {
    if (botToken && chatId) await sendTelegram({ botToken, chatId, text: failureText(job.name) });
  };

  const tick = createScheduler(jobs, run, onFailing, Date.now());
  const timer = setInterval(() => { tick(Date.now()); }, TICK_MS);
  logger.info("scheduler started", { jobs: jobs.map((job) => job.name) });
  if (gatewayReadsBot(env)) logger.warn("telegram-bot is off: the gateway reads the same Telegram bot for confirmations. Set CONFIRM_TELEGRAM_BOT_TOKEN to a second bot to use both");

  const stop = (): void => {
    clearInterval(timer);
    for (const child of children) child.kill("SIGTERM");
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
