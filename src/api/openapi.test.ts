import { readFileSync } from "node:fs";
import type { RouteOptions } from "fastify";
import { parse } from "yaml";
import { describe, expect, it, vi } from "vitest";
import { buildServer } from "./server.js";

// Ghi lại mọi route ngay khi Fastify đăng ký, kể cả route ở gốc (/healthz) mà hook gắn sau buildServer sẽ bỏ sót.
const registered = vi.hoisted(() => [] as unknown[]);
vi.mock("fastify", async (importOriginal) => {
  const actual = await importOriginal<typeof import("fastify")>();
  const wrapped = ((options?: object) => {
    const app = (actual.default as unknown as (options?: object) => import("fastify").FastifyInstance)(options);
    app.addHook("onRoute", (route) => { registered.push(route); });
    return app;
  }) as unknown as typeof actual.default;
  return { ...actual, default: wrapped };
});

type Json = Record<string, unknown>;
type Parameter = { name: string; in: string; required?: boolean; schema: Json };
type Operation = { operationId: string; parameters?: Parameter[]; requestBody?: { content: Record<string, { schema: Json }> }; security?: unknown[] };

const document = parse(readFileSync(new URL("../../openapi.yaml", import.meta.url), "utf8")) as Json & { paths: Record<string, Record<string, Operation>>; security: unknown[] };
const METHODS = ["get", "post", "put", "patch", "delete"] as const;

const deref = <T>(node: T): T => {
  let current: unknown = node;
  while (current && typeof current === "object" && "$ref" in current) {
    const pointer = (current as { $ref: string }).$ref;
    expect(pointer).toMatch(/^#\//);
    current = pointer.slice(2).split("/").reduce<unknown>((value, part) => (value as Json | undefined)?.[part], document);
    expect(current, `$ref ${pointer} must resolve`).toBeDefined();
  }
  return current as T;
};

/** `/v1/threads/:id` → `/v1/threads/{id}` */
const toOpenApiPath = (url: string): string => url.replace(/:(\w+)/g, "{$1}");
const keyOf = (method: string, path: string): string => `${method.toUpperCase()} ${path}`;

const spec = (): Map<string, Operation> => {
  const found = new Map<string, Operation>();
  for (const [path, item] of Object.entries(document.paths)) {
    for (const method of METHODS) if (item[method]) found.set(keyOf(method, path), item[method]);
  }
  return found;
};

// Fastify tự thêm HEAD cho mỗi GET; hợp đồng không liệt kê chúng.
const routes = (): Map<string, RouteOptions> => {
  const list = registered as RouteOptions[];
  const found = new Map<string, RouteOptions>();
  for (const route of list) {
    for (const method of [route.method].flat()) {
      if (method === "HEAD" && list.some((other) => other !== route && other.url === route.url && [other.method].flat().includes("GET"))) continue;
      found.set(keyOf(method, toOpenApiPath(route.url)), route);
    }
  }
  return found;
};

const encryptionKey = Buffer.alloc(32, 7);
// Pool giả: không có DB thật. Request không key bị chặn trước khi chạm DB; access_log ghi vào pool giả.
// Route của /v1 nằm trong plugin nên chỉ đăng ký xong sau ready().
const build = async () => {
  registered.length = 0;
  const pool = { query: vi.fn(async () => ({ rows: [] })) };
  const server = buildServer({ pool: pool as never, encryptionKey, listenerStatus: () => "connected" });
  await server.ready();
  return server;
};

// Chỉ giữ từ khoá kiểm tra giá trị: so được giữa JSON Schema của Fastify và schema trong YAML.
const CONSTRAINTS = ["type", "minimum", "maximum", "default", "enum", "minLength", "maxLength", "format", "pattern"] as const;
const constraintsOf = (schema: Json): Json => Object.fromEntries(CONSTRAINTS.filter((name) => name in schema).map((name) => [name, schema[name]]));

describe("openapi.yaml", () => {
  it("is OpenAPI 3.1 with Bearer auth, and the only way to send is POST /v1/outbox/{id}/send", () => {
    expect(document.openapi).toMatch(/^3\.1\./);
    const scheme = deref((document.components as Json & { securitySchemes: Record<string, Json> }).securitySchemes.bearerAuth);
    expect(scheme).toMatchObject({ type: "http", scheme: "bearer" });
    expect(document.security).toEqual([{ bearerAuth: [] }]);
    // Đường gửi duy nhất (chỉ chạy khi SEND_MODE=approve); câu trả lời tự động có route riêng chỉ để ĐỌC, sửa thì qua hàng chờ /v1/actions.
    expect([...spec().keys()].filter((key) => /send|reply|replies|auto/i.test(key)).sort()).toEqual(["GET /v1/auto-replies", "POST /v1/outbox/{id}/send"]);
  });

  it("has unique operationIds and only resolvable $refs", () => {
    const ids = [...spec().values()].map((operation) => operation.operationId);
    expect(new Set(ids).size).toBe(ids.length);
    const walk = (node: unknown): void => {
      if (Array.isArray(node)) node.forEach(walk);
      else if (node && typeof node === "object") {
        if ("$ref" in node) deref(node);
        Object.values(node).forEach(walk);
      }
    };
    walk(document);
  });

  it("lists exactly the routes Fastify registers (methods and paths)", async () => {
    await (await build()).close();
    expect([...spec().keys()].sort()).toEqual([...routes().keys()].sort());
  });

  it("declares path parameters that match the route URL", async () => {
    await (await build()).close();
    for (const [key, route] of routes()) {
      const declared = (spec().get(key)?.parameters ?? []).map(deref).filter((parameter) => parameter.in === "path");
      const inUrl = [...route.url.matchAll(/:(\w+)/g)].map((match) => match[1]);
      expect(declared.map((parameter) => parameter.name).sort(), key).toEqual(inUrl.sort());
      expect(declared.every((parameter) => parameter.required === true), key).toBe(true);
    }
  });

  it("declares the same query parameters as each route's schema, with the same limits", async () => {
    await (await build()).close();
    for (const [key, route] of routes()) {
      const declared = (spec().get(key)?.parameters ?? []).map(deref).filter((parameter) => parameter.in === "query");
      const schema = ((route.schema as { querystring?: Json } | undefined)?.querystring ?? { properties: {}, required: [] }) as {
        properties?: Record<string, Json>; required?: string[]; additionalProperties?: boolean;
      };
      const properties = schema.properties ?? {};
      expect(declared.map((parameter) => parameter.name).sort(), `${key} query names`).toEqual(Object.keys(properties).sort());
      expect(declared.filter((parameter) => parameter.required).map((parameter) => parameter.name).sort(), `${key} required`).toEqual([...(schema.required ?? [])].sort());
      for (const parameter of declared) {
        expect(constraintsOf(deref(parameter.schema)), `${key} ?${parameter.name}`).toEqual(constraintsOf(properties[parameter.name] ?? {}));
      }
      // Tham số lạ phải bị từ chối chứ không bị bỏ qua; DELETE /webhooks/:id là route duy nhất chưa khai querystring.
      if (route.schema && (route.schema as { querystring?: unknown }).querystring) expect(schema.additionalProperties, key).toBe(false);
    }
  });

  it("describes the POST /v1/webhooks body the way the route validates it", async () => {
    await (await build()).close();
    const route = routes().get("POST /v1/webhooks");
    const body = (route?.schema as { body: { required: string[]; properties: Record<string, Json> } }).body;
    const content = spec().get("POST /v1/webhooks")?.requestBody?.content["application/json"]?.schema;
    const declared = deref(content as Json) as { required: string[]; additionalProperties: boolean; properties: Record<string, Json> };
    expect(declared.additionalProperties).toBe(false);
    expect(declared.required).toEqual(body.required);
    expect(Object.keys(declared.properties).sort()).toEqual(Object.keys(body.properties).sort());
    expect(constraintsOf(declared.properties.url as Json)).toEqual(constraintsOf(body.properties.url as Json));
    const filter = deref(declared.properties.thread_filter as Json) as { properties: Record<string, Json> };
    const codeFilter = body.properties.thread_filter as { properties: Record<string, Json> };
    expect(Object.keys(filter.properties).sort()).toEqual(Object.keys(codeFilter.properties).sort());
    for (const name of Object.keys(codeFilter.properties)) {
      const list = deref(filter.properties[name] as Json) as { minItems: number; maxItems: number; items: Json };
      const codeList = codeFilter.properties[name] as { minItems: number; maxItems: number; items: Json };
      expect({ min: list.minItems, max: list.maxItems, items: constraintsOf(deref(list.items)) }).toEqual({ min: codeList.minItems, max: codeList.maxItems, items: constraintsOf(codeList.items) });
    }
    const events = deref(declared.properties.events as Json) as { minItems: number; maxItems: number; uniqueItems: boolean; items: Json };
    const codeEvents = body.properties.events as { minItems: number; maxItems: number; uniqueItems: boolean; items: Json };
    expect({ min: events.minItems, max: events.maxItems, unique: events.uniqueItems, items: constraintsOf(deref(events.items)) })
      .toEqual({ min: codeEvents.minItems, max: codeEvents.maxItems, unique: codeEvents.uniqueItems, items: constraintsOf(codeEvents.items) });
  });

  it("describes the /v1/tasks, /v1/outbox (and its files) and /v1/events bodies the way the routes validate them", async () => {
    await (await build()).close();
    // So cả cây: thuộc tính, required, giới hạn và mảng lồng nhau, sau khi gỡ $ref.
    const shape = (schema: Json): Json => {
      const node = deref(schema);
      const out: Json = { ...constraintsOf(node) };
      for (const name of ["required", "minItems", "maxItems", "minProperties", "additionalProperties"]) if (name in node) out[name] = name === "required" ? [...(node[name] as string[])].sort() : node[name];
      if (node.properties) out.properties = Object.fromEntries(Object.entries(node.properties as Record<string, Json>).map(([key, value]) => [key, shape(value)]));
      if (node.items) out.items = shape(node.items as Json);
      return out;
    };
    for (const key of ["POST /v1/tasks", "PATCH /v1/tasks/{id}", "POST /v1/outbox", "PATCH /v1/outbox/{id}", "POST /v1/outbox/{id}/send", "POST /v1/outbox/{id}/files", "POST /v1/events", "POST /v1/confirmations", "POST /v1/confirmations/answer"]) {
      const body = (routes().get(key)?.schema as { body: Json }).body;
      const declared = spec().get(key)?.requestBody?.content["application/json"]?.schema as Json;
      expect(shape(declared), key).toEqual(shape(body));
    }
  });

  it("requires a key on every /v1 route except the signed one, and none on /healthz, as the code does", async () => {
    const server = await build();
    for (const [key, operation] of spec()) {
      const [method = "", path = ""] = key.split(" ");
      const url = path.replace(/\{\w+\}/g, "1");
      const response = await server.inject({ method: method as "GET", url });
      if (key === "POST /v1/confirmations/answer") {
        // Đường duy nhất trong /v1 không cần key: câu trả lời có chữ ký riêng (src/api/confirmWebhook.test.ts).
        expect(operation.security, key).toEqual([]);
        expect(response.statusCode, key).toBe(400);
      } else if (path.startsWith("/v1/")) {
        expect(operation.security, key).toBeUndefined();
        expect(response.statusCode, key).toBe(401);
        expect(response.json(), key).toEqual({ error: { code: "unauthorized", message: "Missing or invalid API key" } });
      } else {
        expect(operation.security, key).toEqual([]);
        expect(response.statusCode, key).toBe(200);
      }
    }
    await server.close();
  });
});
