import Fastify, { type FastifyError, type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { errorCode, isConnectionError } from "../errors.js";
import { logger } from "../logger.js";
import { ApiError, errorBody } from "./errors.js";
import { v1Routes, type RouteDependencies } from "./routes.js";

export type ServerDependencies = RouteDependencies & Readonly<{ listenerStatus: () => string }>;

// Cắt cả `%3F`: query viết mã hoá vẫn có thể chứa từ khoá tìm kiếm.
const pathOf = (url: string): string => (url.split(/\?|#|%3f/i)[0] ?? "").slice(0, 300);

// Postgres không nhận ký tự NUL; để lọt thì một request chứa %00 sẽ không được ghi log.
const clean = (value: string | undefined): string | null => value === undefined ? null : value.replaceAll("\0", "").slice(0, 200);

async function recordAccess(pool: Pool, request: FastifyRequest, status: number): Promise<void> {
  const route = request.routeOptions?.url;
  const path = pathOf(request.url);
  if (!route?.startsWith("/v1") && !/^\/v1(\/|$)/.test(path)) return;
  const threadId = route?.startsWith("/v1/threads/:id") ? (request.params as { id?: string }).id : undefined;
  try {
    await pool.query(
      "INSERT INTO access_log (key_id,method,path,thread_id,status,rows_returned,ip) VALUES ($1,$2,$3,$4,$5,$6,$7)",
      [request.apiKey?.id ?? null, request.method, clean(path), clean(threadId), status, request.rowsReturned ?? null, request.ip?.split("%")[0] || null],
    );
  } catch (error) {
    logger.warn("could not write access log", { code: errorCode(error) ?? null });
  }
}

export function buildServer({ listenerStatus, ...dependencies }: ServerDependencies): FastifyInstance {
  const { pool } = dependencies;
  const server = Fastify({
    bodyLimit: 65_536,
    // Mặc định Fastify lẳng lặng bỏ tham số lạ: gõ sai `tags` thành bộ lọc rỗng, tức là rộng hơn ý người gọi.
    ajv: { customOptions: { removeAdditional: false } },
    // URL hỏng hoặc tham số quá dài không đi qua hook nào, phải ghi log ở đây.
    frameworkErrors: (error, request, reply) => {
      const status = error.statusCode ?? 400;
      void recordAccess(pool, request, status);
      void (reply as unknown as FastifyReply).code(status).send(errorBody("invalid_request", "Invalid request URL"));
    },
  });
  server.decorateRequest("apiKey", null);
  server.decorateRequest("rowsReturned", null);

  server.setErrorHandler((error: FastifyError, request, reply) => {
    if (error instanceof ApiError) return reply.code(error.statusCode).send(errorBody(error.code, error.message));
    if (error.validation) return reply.code(400).send(errorBody("invalid_request", error.message));
    if (error.statusCode && error.statusCode >= 400 && error.statusCode < 500) {
      return reply.code(error.statusCode).send(errorBody("invalid_request", "Invalid request"));
    }
    const code = errorCode(error);
    // Lớp 22 của Postgres là dữ liệu đầu vào không hợp lệ (vd ký tự NUL).
    if (code?.startsWith("22")) return reply.code(400).send(errorBody("invalid_request", "Invalid request"));
    // Không log message: Postgres có thể chép giá trị tham số vào đó.
    logger.error("API request failed", { route: request.routeOptions.url ?? null, name: error.name, code: code ?? null });
    if (isConnectionError(error)) return reply.code(503).send(errorBody("unavailable", "Service unavailable"));
    return reply.code(500).send(errorBody("internal", "Internal error"));
  });
  server.setNotFoundHandler((_request, reply) => reply.code(404).send(errorBody("not_found", "Not found")));
  server.addHook("onResponse", (request, reply) => recordAccess(pool, request, reply.statusCode));

  server.get("/healthz", async (_request, reply) => {
    try {
      const result = await pool.query<{ last_message_at: Date | null }>("SELECT max(last_message_at) AS last_message_at FROM threads");
      return { listener: listenerStatus(), last_message_at: result.rows[0]?.last_message_at ?? null, db: "ok" };
    } catch {
      return reply.code(503).send({ listener: listenerStatus(), last_message_at: null, db: "down" });
    }
  });

  void server.register(v1Routes(dependencies), { prefix: "/v1" });
  return server;
}

/** Mỗi lần gọi dựng server mới, để thử lại được khi cổng hoặc địa chỉ chưa sẵn sàng. */
export async function startServer(dependencies: ServerDependencies, host: string, port: number): Promise<FastifyInstance> {
  const server = buildServer(dependencies);
  try {
    await server.listen({ host, port });
  } catch (error) {
    await server.close();
    throw error;
  }
  logger.info("API listening", { host, port });
  return server;
}
