// Lệnh `confirm`: kênh xác nhận cho người không dùng Telegram. Chỉ ghi câu trả lời vào database; gateway đang chạy mới là bên thực hiện.
/* eslint-disable no-console */
import { createInterface } from "node:readline/promises";
import type { Pool } from "pg";
import { loadConfig } from "../config.js";
import { createPool } from "../db/pool.js";
import { answerConfirmation, pendingConfirmations } from "./store.js";

type Io = Readonly<{ print: (line: string) => void; ask: (question: string) => Promise<string>; sleep: (ms: number) => Promise<void> }>;

const OUTCOME: Readonly<Record<string, string>> = {
  done: "Đã làm xong.",
  draft: "Chưa chạy, không có gì thay đổi trên Zalo. App có thể xin lại.",
  rejected: "Không chạy: yêu cầu đã bị rút hoặc hết hạn.",
};
const UNKNOWN = ["timeout_unknown", "network", "labels_mismatch", "labels_unverified", "interrupted_unknown"];

/** Trả mã thoát. */
export async function confirmInTerminal(pool: Pool, actionId: string | undefined, io: Io): Promise<number> {
  const waiting = await pendingConfirmations(pool, "cli");
  if (actionId === undefined) {
    if (waiting.length === 0) io.print("Không có việc nào đang chờ.");
    for (const item of waiting) io.print(`${item.summary}\n→ node dist/cli.js confirm ${item.action_id}\n`);
    return 0;
  }
  const item = waiting.find((candidate) => candidate.action_id === actionId);
  if (!item) {
    io.print(`Không có việc số ${actionId} đang chờ, hoặc đã hết hạn.`);
    return 1;
  }
  io.print(item.summary);
  const typed = (await io.ask("Gõ “dong y” để chạy, gõ “bo” để bỏ: ")).trim().toLowerCase();
  if (typed !== "dong y" && typed !== "bo") {
    io.print("Chưa trả lời gì, việc vẫn đang chờ.");
    return 1;
  }
  if (!await answerConfirmation(pool, { actionId }, typed === "dong y")) {
    io.print("Yêu cầu vừa hết hạn hoặc đã được trả lời.");
    return 1;
  }
  if (typed === "bo") {
    io.print("Đã bỏ, không chạy.");
    return 0;
  }
  io.print("Đã đồng ý, đợi gateway chạy.");
  for (let waited = 0; waited < 60; waited += 1) {
    await io.sleep(1000);
    const row = (await pool.query<{ status: string; error: string | null }>("SELECT status, error FROM zalo_actions WHERE id = $1", [actionId])).rows[0];
    if (!row || row.status === "waiting_confirm" || row.status === "approved") continue;
    if (row.status === "failed") io.print(UNKNOWN.includes(row.error ?? "") ? "Chưa rõ kết quả. Mở Zalo xem trước khi làm lại." : `Zalo không nhận, chưa làm được (${row.error ?? "?"}).`);
    else io.print(`${OUTCOME[row.status] ?? row.status}${row.status === "draft" && row.error ? ` Lý do: ${row.error}.` : ""}`);
    return row.status === "done" ? 0 : 1;
  }
  io.print("Gateway chưa chạy xong. Nếu gateway đang tắt thì việc này sẽ hết hạn và không chạy.");
  return 1;
}

export async function runConfirmCommand(args: string[]): Promise<void> {
  const config = loadConfig();
  if (config.CONFIRM_CHANNEL !== "cli") {
    console.error("Lệnh này chỉ dùng khi CONFIRM_CHANNEL=cli.");
    process.exitCode = 1;
    return;
  }
  if (args.length > 1 || (args[0] !== undefined && !/^\d{1,18}$/.test(args[0]))) {
    console.error("Cách dùng: confirm [<số việc>]");
    process.exitCode = 1;
    return;
  }
  const pool = createPool(config.DATABASE_URL);
  try {
    process.exitCode = await confirmInTerminal(pool, args[0], {
      print: (line) => { console.log(line); },
      ask: async (question) => {
        const terminal = createInterface({ input: process.stdin, output: process.stdout });
        try { return await terminal.question(question); } finally { terminal.close(); }
      },
      sleep: (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }),
    });
  } finally {
    await pool.end();
  }
}
