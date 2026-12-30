import type { ZaloClient, ZaloGroupInfo, ZaloReadCall } from "./client.js";
import type { ProfileInfo } from "./zcaTypes.js";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class ZaloRateLimit {
  private tail = Promise.resolve();
  private lastStarted = 0;

  constructor(private readonly client: ZaloClient, private readonly now = () => Date.now()) {}

  private async waitForSlot(): Promise<void> {
    const wait = Math.max(0, 3000 - (this.now() - this.lastStarted));
    if (wait) await sleep(wait);
    this.lastStarted = this.now();
  }

  private async runAttempt<T>(operation: () => Promise<T>): Promise<T> {
    await this.waitForSlot();
    const command = operation();
    let timeout: NodeJS.Timeout | undefined;
    let timedOut = false;

    try {
      return await Promise.race([
        command,
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => {
            timedOut = true;
            reject(new Error("Zalo command timed out"));
          }, 20_000);
        }),
      ]);
    } catch (error) {
      if (timedOut) {
        // zca-js cannot cancel an in-flight request. After timeout, wait up to
        // another 20s for it to settle before marking it abandoned and retrying,
        // so the limiter remains sequential unless that request is abandoned.
        await new Promise<void>((resolve) => {
          const grace = setTimeout(resolve, 20_000);
          void command.then(
            () => { clearTimeout(grace); resolve(); },
            () => { clearTimeout(grace); resolve(); },
          );
        });
      }
      throw error;
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = async (): Promise<T> => {
      let failure: unknown;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          return await this.runAttempt(operation);
        } catch (error) {
          failure = error;
          if (attempt < 2) await sleep(5000);
        }
      }
      throw failure;
    };
    const result = this.tail.then(run, run);
    this.tail = result.then(() => undefined, () => undefined);
    return result;
  }

  getAllGroups(): Promise<Record<string, unknown>> { return this.enqueue(() => this.client.getAllGroups()); }

  /**
   * Đọc thêm cho API (B1): xếp cùng hàng, cách nhau ≥ 3 giây như mọi lệnh khác, cắt ở 20 giây.
   * Chỉ thử MỘT lần (người gọi API đang chờ): lỗi thì báo ngay, không thử lại sau 5 giây.
   */
  read(call: ZaloReadCall): Promise<unknown> {
    const run = () => this.runAttempt(() => this.client.read(call));
    const result = this.tail.then(run, run);
    this.tail = result.then(() => undefined, () => undefined);
    return result;
  }

  async getGroupInfo(ids: string[]): Promise<Record<string, ZaloGroupInfo>> {
    const result: Record<string, ZaloGroupInfo> = {};
    for (let i = 0; i < ids.length; i += 20) {
      Object.assign(result, (await this.enqueue(() => this.client.getGroupInfo(ids.slice(i, i + 20)))).gridInfoMap ?? {});
    }
    return result;
  }

  /** Hồ sơ của tối đa 20 người, MỘT lần: bị chặn vì hỏi nhiều thì thử lại ngay chỉ tốn thêm lượt. */
  async getProfiles(ids: string[]): Promise<Record<string, ProfileInfo>> {
    const run = () => this.runAttempt(() => this.client.getUserInfo(ids));
    const result = this.tail.then(run, run);
    this.tail = result.then(() => undefined, () => undefined);
    return (await result).changed_profiles ?? {};
  }

  async getUserInfo(ids: string[]): Promise<Record<string, ProfileInfo>> {
    const result: Record<string, ProfileInfo> = {};
    for (let i = 0; i < ids.length; i += 20) {
      Object.assign(result, (await this.enqueue(() => this.client.getUserInfo(ids.slice(i, i + 20)))).changed_profiles ?? {});
    }
    return result;
  }
}
