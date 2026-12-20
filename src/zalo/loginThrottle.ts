/** Giãn mọi lần đăng nhập Zalo trong một tiến trình, cách nhau ít nhất `minGapMs`. */
export class LoginThrottle {
  private nextAllowed = Number.NEGATIVE_INFINITY;

  constructor(private readonly minGapMs = 60_000) {}

  async wait(): Promise<void> {
    const now = Date.now();
    const slot = Math.max(now, this.nextAllowed);
    this.nextAllowed = slot + this.minGapMs;
    if (slot > now) await new Promise<void>((resolve) => setTimeout(resolve, slot - now));
  }
}

export const processLoginThrottle = new LoginThrottle();
