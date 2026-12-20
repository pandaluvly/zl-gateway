#!/usr/bin/env bash
# Chạy toàn bộ test trên một Postgres 16 tạm (container, cổng ngẫu nhiên), xoá container khi xong.
# Dùng trên máy dev (cần Docker đang chạy); CI dùng service postgres riêng.
set -Eeuo pipefail
name="zg-test-pg-$$"
cleanup() { docker rm -f "$name" >/dev/null 2>&1 || true; }
trap cleanup EXIT
docker run -d --rm --name "$name" -e POSTGRES_PASSWORD=test -p 127.0.0.1::5432 postgres:16 >/dev/null
port=$(docker port "$name" 5432/tcp | head -1 | sed 's/.*://')
for _ in $(seq 1 60); do docker exec "$name" pg_isready -U postgres >/dev/null 2>&1 && break; sleep 1; done
sleep 1
export TEST_DATABASE_URL="postgresql://postgres:test@127.0.0.1:${port}/postgres"
# Máy dev bận: bước tạo DB + migration cần thời gian chờ dài hơn mặc định 10s.
# Bỏ .worktrees: bản test thứ hai chạy song song trên cùng database sẽ DROP SCHEMA / giành advisory lock của nhau.
pnpm vitest run --hookTimeout=60000 --testTimeout=30000 --exclude '.worktrees/**' "$@"
