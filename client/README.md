# @pandaluvly/zl-gateway-client

Client TypeScript nhỏ để đọc API `/v1` của zl-gateway. Không có phụ thuộc nào ngoài `fetch` của Node 22. Hợp đồng đầy đủ nằm ở `openapi.yaml` ở gốc repo.

Gói này `private`, chưa phát hành lên npm. Trong repo, import thẳng từ `client/src/index.ts`.

## Dùng

```ts
import { createClient, ZaloGatewayError } from "./client/src/index.js";

const gateway = createClient({
  baseUrl: "http://zl-gateway:8790",
  apiKey: process.env.ZALO_GATEWAY_KEY ?? "",
  timeoutMs: 20_000, // mặc định 30000
});

const { data: threads } = await gateway.threads({ tag: "khach-hang", limit: 200 });
const thread = await gateway.thread(threads[0]!.id);
const found = await gateway.search({ q: "cong viec", tag: "khach-hang", limit: 20 });
```

Hàm có sẵn: `healthz`, `threads`, `thread`, `threadMessages`, `messages`, `messagePages`, `search`, `downloadFile` (tải file, hình của một tin có `file`), `people`, `person`, `createWebhook`, `listWebhooks`, `deleteWebhook`; key có quyền `tasks`: `tasks`, `createTasks`, `updateTask`; key có quyền `outbox`: `createDraft`, `listDrafts`, `getDraft`, `updateDraft`, `rejectDraft`, `addDraftFile`, `removeDraftFile`, `sendDraft`; key có quyền sự kiện: `emitEvent`, `listEvents`, `getEvent`. Tham số thời gian nhận chuỗi ISO hoặc `Date`.

## Đọc hết tin theo cursor

`messagePages` đọc từng trang của `GET /v1/messages` cho đến khi hết. Mỗi trang có `last_cursor`: lưu lại, lần sau truyền vào `cursor` để đọc tiếp từ chỗ dừng, không sót và không trùng.

```ts
let last: string | undefined;
for await (const page of gateway.messagePages({ tag: "khach-hang", since: "2026-12-01T00:00:00Z", limit: 500 })) {
  for (const message of page.data) handle(message);
  last = page.last_cursor ?? last;
}
```

## Lỗi

Mọi lỗi là `ZaloGatewayError` có `status` và `code`.

- Gateway trả lỗi HTTP: `status` là mã HTTP, `code` lấy từ body (`unauthorized`, `not_found`, `invalid_request`…). Không đọc được body thì `code` là `http_error`.
- Mạng lỗi hoặc quá hạn: không có `status`, `code` là `network_error` hoặc `timeout`.
- Phản hồi 200 không phải JSON, hoặc server lặp cursor: `code` là `invalid_response`.

```ts
try {
  await gateway.thread("g-khong-co");
} catch (error) {
  if (error instanceof ZaloGatewayError && error.status === 404) return null;
  throw error;
}
```

Thông báo lỗi chỉ có phương thức và đường dẫn, không có query và không có `apiKey`.

## Kiểm

```bash
pnpm vitest run client
```
