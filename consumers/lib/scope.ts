// Phạm vi thread của các job đọc Zalo (spec 2026-12-17 §1): MỌI chat riêng (type=user) bất kể nhãn, còn group chỉ khi mang
// nhãn của job. Key của job là `--all` nên KHÔNG dựa vào phạm vi key: mọi danh sách thread/tin đều lọc lại ở đây theo nhãn và loại.
// Không log, không giữ nội dung.
import type { GatewayClient, GatewayMessage, GatewayRawMessage, GatewayThread } from "./gateway.js";

/** Thread job được xét: chat riêng (mọi nhãn), hoặc thread (group hay user) mang một trong `tags`. Group không có nhãn của job ⇒ false. */
export function inJobScope(thread: Pick<GatewayThread, "type" | "tags">, tags: readonly string[]): boolean {
  return thread.type === "user" || thread.tags.some((tag) => tags.includes(tag));
}

/** Thread nhãn `tag` (có thể lọc loại). Lọc lại ở client: chỉ giữ thread thật sự mang nhãn đó, đúng loại. */
export async function listTaggedThreads(gateway: Pick<GatewayClient, "listThreads">, tag: string, type?: "group" | "user"): Promise<GatewayThread[]> {
  return (await gateway.listThreads(tag, type)).filter((thread) => thread.tags.includes(tag) && (type === undefined || thread.type === type));
}

/** Mọi chat riêng trong phạm vi key (một lượt phân trang). Lọc lại `type === "user"` ở client. */
export async function listDirectThreads(gateway: Pick<GatewayClient, "listThreads">): Promise<GatewayThread[]> {
  return (await gateway.listThreads(undefined, "user")).filter((thread) => thread.type === "user");
}

/** Chat riêng có tin cuối (`last_message_at`) từ `sinceMs` trở đi: chỉ những chat này mới có thể có tin trong khoảng cần đọc. */
export function activeDirectThreads(threads: readonly GatewayThread[], sinceMs: number): GatewayThread[] {
  return threads.filter((thread) => {
    if (thread.type !== "user" || !thread.last_message_at) return false;
    const at = Date.parse(thread.last_message_at);
    return !Number.isNaN(at) && at >= sinceMs;
  });
}

/** Tin `[since, until)` của từng chat riêng (tuần tự, mỗi chat một lượt phân trang). Thread không phải chat riêng bị bỏ, không gọi. */
export async function loadDirectMessages(
  gateway: Pick<GatewayClient, "listThreadMessages">,
  threads: readonly GatewayThread[],
  since: string,
  until?: string,
): Promise<GatewayMessage[]> {
  const out: GatewayMessage[] = [];
  for (const thread of threads) {
    if (thread.type !== "user") continue;
    out.push(...(await gateway.listThreadMessages(thread.id, since, until)));
  }
  return out;
}

/** Như loadDirectMessages nhưng kèm `raw` (khi key đọc được). */
export async function loadDirectMessagesWithRaw(
  gateway: Pick<GatewayClient, "listThreadMessagesWithRaw">,
  threads: readonly GatewayThread[],
  since: string,
  until?: string,
): Promise<GatewayRawMessage[]> {
  const out: GatewayRawMessage[] = [];
  for (const thread of threads) {
    if (thread.type !== "user") continue;
    out.push(...(await gateway.listThreadMessagesWithRaw(thread.id, since, until)));
  }
  return out;
}

/**
 * Bản đồ thread được phép của job: thread mang nhãn trong `tags` (mỗi nhãn một lượt) + mọi chat riêng.
 * Dùng để lọc kết quả của các route không theo nhãn (/v1/search, /v1/messages?sender=…) khi key là `--all`.
 */
export async function loadScopedThreads(gateway: Pick<GatewayClient, "listThreads">, tags: readonly string[]): Promise<Map<string, GatewayThread>> {
  const byId = new Map<string, GatewayThread>();
  for (const tag of tags) for (const thread of await listTaggedThreads(gateway, tag)) if (!byId.has(thread.id)) byId.set(thread.id, thread);
  for (const thread of await listDirectThreads(gateway)) if (!byId.has(thread.id)) byId.set(thread.id, thread);
  return byId;
}
