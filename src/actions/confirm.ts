// Luồng xác nhận việc nặng (spec 2026-12-23): xin → chủ tài khoản trả lời → kiểm lại → chạy đúng một lần. Mọi kênh đi qua đây;
// kênh chỉ chuyển câu hỏi và câu trả lời. Không kênh nào, hay kênh hỏng, thì việc nặng không chạy.
import type { Pool } from "pg";
import { ApiError } from "../api/errors.js";
import { keyById, type ApiKey } from "../api/keys.js";
import { inScope } from "../api/scope.js";
import type { ZaloReads } from "../api/zaloReads.js";
import { readSendMode } from "../config.js";
import type { ConfirmSettings } from "../confirm/settings.js";
import {
  answerConfirmation, cancelConfirmations, claimApproved, CONFIRM_LIMITS, expireConfirmations, hashNonce, markSettled, markUndelivered, newNonce, openConfirmation,
  PARAMS_HASH_SQL, pendingConfirmations, saveMessageId, saveOutcome, takeEnded, type Confirmation,
} from "../confirm/store.js";
import { outcomeText, UNKNOWN_TEXT } from "../confirm/outcome.js";
import { parseButton, TelegramConfirmChannel, TelegramConfirmError } from "../confirm/telegram.js";
import { WebhookConfirmChannel, WebhookConfirmError, type Answer, type Closing } from "../confirm/webhook.js";
import { errorCode } from "../errors.js";
import { logger } from "../logger.js";
import type { ZaloClient } from "../zalo/client.js";
import { ALL_SCOPE_ACTIONS } from "./groups.js";
import { isHeavy, summarize } from "./heavy.js";
import { isImageAction, loadImage, sameImage } from "./images.js";
import {
  ActionAutoRepliesBusyError, ActionDisabledError, ActionEarlierWriteError, ActionEveryoneRuleError, ActionFailedError, ActionImageMissingError, ActionNoRecentIncomingError, ActionRateLimitError, ActionStateError, ActionTargetError, ActionUnavailableError, type ActionItem, type ActionService,
} from "./index.js";

export class ConfirmOffError extends Error {
  override readonly name = "ConfirmOffError";
  constructor() { super("This action needs the account owner to confirm, and no confirmation channel is set (CONFIRM_CHANNEL)"); }
}
/** Kênh này không hiện được ảnh, nên chủ tài khoản không biết mình duyệt ảnh nào. */
export class ConfirmNoImageError extends Error {
  override readonly name = "ConfirmNoImageError";
  constructor() { super("This confirmation channel cannot show a picture; only CONFIRM_CHANNEL=telegram can"); }
}
export class ConfirmLimitError extends Error {
  override readonly name = "ConfirmLimitError";
  constructor() { super(`At most ${CONFIRM_LIMITS.perDay} actions that need confirmation in 24 hours`); }
}
export class ConfirmUndeliveredError extends Error {
  override readonly name = "ConfirmUndeliveredError";
  constructor() { super("The confirmation request could not reach the account owner; the action is a draft again"); }
}

export type PressResult = "accepted" | "declined" | "expired" | "not_owner" | "not_ours" | "unverified";
export const PRESS_TEXT: Readonly<Record<PressResult, string>> = {
  accepted: "Đã đồng ý, đang chạy.", declined: "Đã bỏ, không chạy.", expired: "Yêu cầu này đã hết hạn hoặc đã được trả lời.",
  not_owner: "Chỉ chủ tài khoản bấm được.", not_ours: "", unverified: "Chưa kiểm được lượt bấm này với Telegram. Bấm lại.",
};

const TICK_MS = 3_000;
const POLL_SECONDS = 25;
const CONFLICT_WAIT_MS = 60_000;

/** Mã ngắn và câu cho chủ tài khoản khi đã đồng ý mà kiểm lại không qua. Không có gì tới Zalo. */
function notRun(error: unknown): { code: string; text: string } {
  if (error instanceof ActionDisabledError) return { code: "send_disabled", text: "gateway đang tắt gửi (SEND_MODE)" };
  if (error instanceof ActionUnavailableError) return { code: "zalo_unavailable", text: "gateway chưa kết nối Zalo" };
  if (error instanceof ActionRateLimitError) return { code: "rate_limited", text: "đã quá số thao tác cho phép" };
  if (error instanceof ActionNoRecentIncomingError) return { code: "no_recent_incoming", text: "30 ngày qua không ai nhắn trong cuộc chat này" };
  if (error instanceof ActionEveryoneRuleError) return { code: "everyone_rule_on", text: "đang có một luật khác nhắn tất cả mọi người" };
  if (error instanceof ActionAutoRepliesBusyError) return { code: "auto_replies_busy", text: "lần sửa trả lời tự động trước còn treo ở Zalo" };
  if (error instanceof ActionEarlierWriteError) return { code: "earlier_write_pending", text: "lần đổi trước ở cùng nhóm, người, cuộc chat hay hồ sơ còn treo ở Zalo" };
  if (error instanceof ActionImageMissingError) return { code: "image_required", text: "ảnh không còn ở gateway" };
  if (error instanceof ActionTargetError) return { code: "target_gone", text: "nội dung hoặc nơi nhận đã đổi sau lúc xin" };
  if (error instanceof KeyGoneError) return { code: "key_gone", text: "key xin việc này đã bị thu hồi hoặc mất quyền" };
  if (error instanceof ApiError) return { code: error.code, text: "không đọc lại được từ Zalo" };
  return { code: "not_run", text: "gateway gặp lỗi" };
}

class KeyGoneError extends Error {
  override readonly name = "KeyGoneError";
}

export class ConfirmationFlow {
  private readonly telegram: TelegramConfirmChannel | null;
  private readonly webhook: WebhookConfirmChannel | null;
  private work: Promise<void> = Promise.resolve();
  private readonly abort = new AbortController();
  private timer: NodeJS.Timeout | undefined;
  private polling: Promise<void> | null = null;
  private pollAfter = 0;
  /** Tin đang được đổi thành “đang chạy”, theo mã yêu cầu: kết quả phải ghi sau, không bị đè. */
  private readonly showing = new Map<string, Promise<unknown>>();

  constructor(private readonly pool: Pool, private readonly service: ActionService, private readonly settings: ConfirmSettings, private readonly reads: ZaloReads,
    private readonly zaloClient: () => ZaloClient | null, request: typeof fetch = fetch) {
    this.telegram = settings.channel === "telegram" ? new TelegramConfirmChannel(settings.telegram, request) : null;
    this.webhook = settings.channel === "webhook" ? new WebhookConfirmChannel(settings.webhook, request) : null;
  }

  get channel(): ConfirmSettings["channel"] { return this.settings.channel; }
  get relays(): boolean { return this.settings.channel === "telegram" && this.settings.telegram.receive === "relay"; }

  /** Gửi yêu cầu cho chủ tài khoản. Chưa gọi Zalo. */
  async request(id: string, key: ApiKey): Promise<Confirmation> {
    if (this.settings.channel === "off") throw new ConfirmOffError();
    if (!this.telegram && isImageAction((await this.pool.query<{ action: string }>("SELECT action FROM zalo_actions WHERE id = $1", [id])).rows[0]?.action ?? "")) throw new ConfirmNoImageError();
    // Biết chắc không chạy được thì đừng làm phiền chủ tài khoản. Lúc chạy kiểm lại đủ.
    if (readSendMode() !== "approve") throw new ActionDisabledError();
    if (!this.zaloClient()) throw new ActionUnavailableError();
    await this.service.refreshTarget(id, (call) => this.reads(key, call, { fresh: true }), key.scope.all);
    const found = await this.pool.query<ActionItem & { target: unknown; thread_name: string | null; thread_type: string | null; params_hash: string }>(
      `SELECT a.id::text AS id, a.action, a.params, a.target, a.thread_id, t.name AS thread_name, t.type AS thread_type, ${PARAMS_HASH_SQL} AS params_hash FROM zalo_actions a LEFT JOIN threads t ON t.id = a.thread_id WHERE a.id = $1`, [id]);
    const item = found.rows[0];
    if (!item || !isHeavy(item.action)) throw new ActionStateError(id, "run");
    const nonce = this.telegram || this.webhook ? newNonce() : null;
    const opened = await openConfirmation(this.pool, { actionId: id, keyId: key.id, channel: this.settings.channel, nonceHash: nonce === null ? null : hashNonce(nonce), shownHash: item.params_hash,
      summary: summarize({ ...item, action: item.action }, key.name, CONFIRM_LIMITS.minutes) });
    if (!opened.ok) throw opened.reason === "daily_limit" ? new ConfirmLimitError() : new ActionStateError(id, "run");
    const { confirmation } = opened;
    if (nonce !== null) {
      try {
        if (this.telegram) {
          let photoId: number | null = null;
          if (isImageAction(item.action)) {
            // Đã rời khỏi nháp nên ảnh không đổi được nữa: ảnh gửi đi đúng là ảnh có băm trong `target`.
            const image = await loadImage(this.pool, id);
            if (!image || !sameImage((item.target as { image?: unknown } | null)?.image, image)) throw new ActionTargetError("The picture is gone");
            photoId = await this.telegram.showPhoto(image.data, `Ảnh của việc số ${id}`);
          }
          await saveMessageId(this.pool, confirmation.id, await this.telegram.ask(confirmation.summary, nonce, photoId));
        }
        else await this.webhook?.ask(confirmation, nonce);
      } catch (error) {
        if (await markUndelivered(this.pool, confirmation.id)) {
          if (!(error instanceof TelegramConfirmError || error instanceof WebhookConfirmError)) throw error;
          throw new ConfirmUndeliveredError();
        }
      }
      // Tới đây là app cầu nối đã có câu hỏi (kể cả khi chỉ câu trả lời của nó bị mất): từ giờ mới báo kết quả cho nó.
      if (this.webhook) await saveMessageId(this.pool, confirmation.id, confirmation.id);
    }
    logger.info("confirmation requested", { id, action: item.action, channel: this.settings.channel });
    return confirmation;
  }

  /** Một lượt bấm nút, từ getUpdates hoặc do app chuyển tới. Người lạ bấm thì không đổi gì. */
  async press(data: string, userId: string, chatId: string): Promise<PressResult> {
    const button = parseButton(data);
    if (!button || this.settings.channel !== "telegram") return "not_ours";
    const { ownerId, chatId: expected } = this.settings.telegram;
    if (userId !== ownerId || chatId !== expected) {
      logger.warn("confirmation pressed by someone else");
      return "not_owner";
    }
    const answered = await answerConfirmation(this.pool, { channel: "telegram", nonce: button.nonce }, button.approve);
    if (!answered) return "expired";
    logger.info("confirmation answered", { id: answered.action_id, approve: button.approve });
    if (button.approve) {
      this.showRunning(answered);
      void this.drain();
    }
    else void this.settleEnded();
    return button.approve ? "accepted" : "declined";
  }

  /**
   * Lượt bấm do app khác chuyển tới. Trước khi tin, gateway tự trả lời lượt bấm với Telegram: mã lượt bấm giả thì Telegram từ chối.
   * Nên biết `callback_data` và có key vẫn chưa đủ; phải là app thật sự đang nhận cập nhật của bot.
   */
  async relayed(callbackId: string, data: string, userId: string, chatId: string): Promise<PressResult> {
    if (!this.telegram || this.settings.channel !== "telegram" || !parseButton(data)) return "not_ours";
    const { ownerId, chatId: expected } = this.settings.telegram;
    const owner = userId === ownerId && chatId === expected;
    if (!await this.telegram.acknowledge(callbackId, owner ? "Đã nhận, kết quả hiện ngay trong tin." : PRESS_TEXT.not_owner)) return "unverified";
    return this.press(data, userId, chatId);
  }

  /** Câu trả lời do app cầu nối ký. `forbidden`: chữ ký sai hoặc cũ; `closed`: không dùng kênh webhook. */
  async answered(answer: Answer): Promise<"accepted" | "declined" | "expired" | "forbidden" | "closed"> {
    if (!this.webhook) return "closed";
    if (!this.webhook.verify(answer)) {
      logger.warn("confirmation answer with a bad signature");
      return "forbidden";
    }
    const approve = answer.answer === "approve";
    const found = await answerConfirmation(this.pool, { channel: "webhook", nonce: answer.code }, approve);
    if (!found) return "expired";
    logger.info("confirmation answered", { id: found.action_id, approve });
    if (approve) void this.drain();
    else void this.settleEnded();
    return approve ? "accepted" : "declined";
  }

  /** Bỏ nút ngay khi chủ tài khoản đồng ý, để không phải đoán là đã bấm hay chưa. Hỏng thì thôi: tin kết quả vẫn tới sau. */
  private showRunning(confirmation: Confirmation): void {
    if (!this.telegram || confirmation.message_id === null) return;
    const shown = this.telegram.settle(confirmation.message_id, confirmation.summary, "Đã đồng ý, đang chạy…").catch(() => false).then(() => { this.showing.delete(confirmation.id); });
    this.showing.set(confirmation.id, shown);
  }

  /** App rút thao tác đang chờ. */
  async cancelled(actionId: string): Promise<void> {
    await cancelConfirmations(this.pool, actionId);
    void this.settleEnded();
  }

  /** Chạy mọi yêu cầu đã được đồng ý, dọn yêu cầu hết hạn. Lần lượt, không chồng nhau. Không ném. */
  drain(): Promise<void> {
    this.work = this.work.then(async () => {
      try {
        const { channel } = this.settings;
        if (channel !== "off") {
          for (let next = await claimApproved(this.pool, channel); next; next = await claimApproved(this.pool, channel)) await this.execute(next);
        }
        await expireConfirmations(this.pool);
        await this.settleEnded();
      } catch (error) {
        logger.warn("could not process confirmations", { code: errorCode(error) ?? null });
      }
    });
    return this.work;
  }

  start(): void {
    // Kênh tắt vẫn dọn: yêu cầu treo từ trước lúc tắt phải hết hạn chứ không treo mãi.
    this.timer = setInterval(() => this.tick(), this.settings.channel === "off" ? 60_000 : TICK_MS);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.abort.abort();
    await this.polling;
    await this.work;
  }

  private tick(): void {
    void this.drain();
    if (this.settings.channel === "telegram" && this.settings.telegram.receive === "poll" && !this.polling && Date.now() >= this.pollAfter) {
      this.polling = this.poll().finally(() => { this.polling = null; });
    }
  }

  /** Chỉ hỏi Telegram khi có yêu cầu đang chờ. */
  async poll(seconds = POLL_SECONDS): Promise<void> {
    if (!this.telegram) return;
    try {
      while (!this.abort.signal.aborted && (await pendingConfirmations(this.pool, "telegram")).length > 0) {
        await this.readPresses(seconds);
      }
      // Báo Telegram là đã đọc hết, để đợt sau không nhận lại.
      if (!this.abort.signal.aborted) await this.readPresses(0);
    } catch (error) {
      if (this.abort.signal.aborted) return;
      this.pollAfter = Date.now() + (error instanceof TelegramConfirmError && error.status === 409 ? CONFLICT_WAIT_MS : 5_000);
      if (error instanceof TelegramConfirmError && error.status === 409) {
        logger.warn("another app is reading this Telegram bot; set CONFIRM_TELEGRAM_RECEIVE=relay and let that app forward button presses to POST /v1/confirmations");
      } else if (!(error instanceof TelegramConfirmError)) {
        logger.warn("could not read confirmation presses", { code: errorCode(error) ?? null });
      }
    } finally {
      this.telegram.forgetOffset();
    }
  }

  private async readPresses(seconds: number): Promise<void> {
    if (!this.telegram) return;
    for (const press of await this.telegram.presses(seconds, this.abort.signal)) {
      const result = await this.press(press.data, press.userId, press.chatId);
      if (result !== "not_ours") await this.telegram.acknowledge(press.callbackId, PRESS_TEXT[result]);
    }
  }

  private async execute(confirmation: Confirmation): Promise<void> {
    const id = confirmation.action_id;
    let text: string;
    try {
      const key = await this.keyStillAllowed(confirmation);
      const item = await this.service.run(id, `confirm:${confirmation.channel}`, (call) => this.reads(key, call, { fresh: true }), { paramsHash: confirmation.params_hash });
      text = outcomeText(item);
    } catch (error) {
      if (error instanceof ActionFailedError) {
        text = outcomeText(error.item);
      } else if (error instanceof ActionStateError) {
        text = "Yêu cầu đã bị rút, không chạy.";
      } else {
        const reason = notRun(error);
        // Còn `waiting_confirm` nghĩa là chưa gọi Zalo: trả về nháp để app xin lại. Không còn thì không dám nói là chưa chạy.
        const back = await this.pool.query("UPDATE zalo_actions SET status = 'draft', error = $2 WHERE id = $1 AND status = 'waiting_confirm' RETURNING id", [id, reason.code]);
        text = back.rows.length > 0 ? `Chưa chạy: ${reason.text}. Không có gì thay đổi trên Zalo.` : UNKNOWN_TEXT;
        logger.warn("confirmed action did not run", { id, code: reason.code, name: error instanceof Error ? error.name : null });
      }
    }
    await saveOutcome(this.pool, confirmation.id, text);
  }

  /** Key xin việc có thể đã bị thu hồi, hay cuộc chat ra khỏi phạm vi, trong lúc chờ. */
  private async keyStillAllowed(confirmation: Confirmation): Promise<ApiKey> {
    const key = await keyById(this.pool, confirmation.key_id);
    if (!key?.canManage || !key.canDraft) throw new KeyGoneError();
    if (!key.scope.all) {
      const params: unknown[] = [confirmation.action_id, ALL_SCOPE_ACTIONS];
      const seen = await this.pool.query(`SELECT 1 FROM zalo_actions a WHERE a.id = $1 AND a.thread_id IS NOT NULL AND a.action <> ALL($2::text[]) AND ${inScope(key.scope, "a.thread_id", params)}`, params);
      if (seen.rows.length === 0) throw new KeyGoneError();
    }
    return key;
  }

  /** Đổi tin của mọi yêu cầu đã ngã ngũ thành kết quả, kể cả yêu cầu dở dang từ lần chạy trước. Không ném. */
  private async settleEnded(): Promise<void> {
    if (this.settings.channel !== "telegram" && this.settings.channel !== "webhook") return;
    try {
      for (const ended of await takeEnded(this.pool, this.settings.channel)) {
        const text = ended.confirmation_status === "declined" ? "Đã bỏ, không chạy."
          : ended.confirmation_status === "expired" ? "Đã hết hạn, không chạy."
          : ended.confirmation_status === "cancelled" ? "App đã rút yêu cầu, không chạy."
          : ended.outcome ?? outcomeText(ended);
        await this.showing.get(ended.id);
        const status = ended.confirmation_status === "used" ? "finished" : ended.confirmation_status as Closing["status"];
        const shown = this.telegram ? await this.telegram.settle(ended.message_id, ended.summary, text)
          : await this.webhook?.close({ id: ended.id, action_id: ended.action_id, status, action_status: ended.status, text });
        if (shown) await markSettled(this.pool, ended.id);
      }
    } catch (error) {
      logger.warn("could not update the confirmation message", { code: errorCode(error) ?? null });
    }
  }
}
