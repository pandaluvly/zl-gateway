/** Phạm vi thread của một API key; bộ lọc `tag` và thread_filter của webhook cũng dùng hình dạng này. */
export type ThreadScope = Readonly<{
  all: boolean;
  tags: readonly string[];
  threadIds: readonly string[];
}>;

export const tagScope = (tag: string): ThreadScope => ({ all: false, tags: [tag], threadIds: [] });

/**
 * Nơi DUY NHẤT định nghĩa "thread này nằm trong phạm vi": mọi thread, hoặc có nhãn thuộc `tags`,
 * hoặc id thuộc `threadIds`. Đẩy tham số vào `params` và trả điều kiện SQL.
 *
 * `column` bắt buộc có tên bảng: `thread_id` trần sẽ bị câu con hiểu là cột của thread_tags,
 * làm điều kiện luôn đúng.
 */
export function inScope(scope: ThreadScope, column: `${string}.${string}`, params: unknown[]): string {
  if (scope.all) return "TRUE";
  const ids = `$${params.push(scope.threadIds)}::text[]`;
  const tags = `$${params.push(scope.tags)}::text[]`;
  return `(${column} = ANY(${ids}) OR EXISTS (SELECT 1 FROM thread_tags scope_tt WHERE scope_tt.thread_id = ${column} AND scope_tt.tag = ANY(${tags})))`;
}
