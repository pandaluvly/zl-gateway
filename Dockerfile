FROM node:22-bookworm-slim AS build

WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm build && pnpm prune --prod

FROM node:22-bookworm-slim AS runtime

WORKDIR /app
ENV NODE_ENV=production
# Trong container API phải nghe mọi interface; cổng chỉ được bind ra IP tailnet ở Coolify (ví dụ `<IP tailnet>:8790`).
ENV API_HOST=0.0.0.0
COPY --from=build --chown=node:node /app/package.json ./
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
# Thư mục file chờ gửi (OUTBOX_FILES_DIR=/data/outbox-files) trên volume. Tạo sẵn và cho user node sở hữu: volume mới
# của Docker lấy quyền của thư mục trong image, không thì là root và gateway không ghi được.
RUN mkdir -p /data/outbox-files && chown -R node:node /data && chmod 700 /data/outbox-files
USER node
# Migration chạy trước mỗi lần khởi động (khoá advisory, mỗi file một transaction); lỗi thì container không lên.
CMD ["sh", "-c", "node dist/db/migrate.js && exec node dist/main.js"]
HEALTHCHECK --interval=60s --timeout=5s --start-period=120s CMD node -e "fetch('http://127.0.0.1:'+(process.env.API_PORT||8790)+'/healthz').then(r=>process.exit(r.status<500?0:1)).catch(()=>process.exit(1))"
