# App Coolify `zalo-gateway-jobs` (build context = gốc repo): chỉ chứa job trong consumers/, không có DATABASE_URL/SESSION_ENC_KEY.
FROM node:22-bookworm-slim AS build

WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY tsconfig.json tsconfig.consumers.json ./
COPY src/logger.ts ./src/logger.ts
COPY consumers ./consumers
RUN pnpm build:consumers && pnpm prune --prod

FROM node:22-bookworm-slim AS runtime

WORKDIR /app
ENV NODE_ENV=production
# Ghim phiên bản CLI: đổi phiên bản là việc có chủ ý (cờ --tools, --setting-sources phụ thuộc phiên bản).
# npm bỏ qua gói native (optionalDependencies) khi cài -g trong image ⇒ cài tay gói đúng kiến trúc máy rồi chạy lại postinstall.
# `claude --version` ở cuối: cài hỏng thì build đỏ ngay, không đợi tới 07:30.
RUN case "$(dpkg --print-architecture)" in amd64) arch=x64 ;; arm64) arch=arm64 ;; *) echo "chưa hỗ trợ kiến trúc này" >&2; exit 1 ;; esac \
  && npm install -g @anthropic-ai/claude-code@2.1.337 \
  && cd "$(npm root -g)/@anthropic-ai/claude-code" \
  && npm install --no-save --omit=dev "@anthropic-ai/claude-code-linux-$arch@2.1.337" \
  && node install.cjs \
  && claude --version \
  && npm cache clean --force
COPY --from=build --chown=node:node /app/package.json ./
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist-consumers ./dist-consumers
# Profile chủ hộp thư (JOBS_PROFILE=<tên>): tsc không chép JSON, consumers/lib/profile.js tìm ở dist-consumers/consumers/profiles.
COPY --from=build --chown=node:node /app/consumers/profiles ./dist-consumers/consumers/profiles
USER node
# Không có tiến trình chính: Coolify Scheduled Task chạy các lệnh `node dist-consumers/consumers/<job>/main.js` trong container này.
# Cài bằng Docker Compose thì docker-compose.jobs.yml thay lệnh này bằng scheduler (consumers/scheduler).
CMD ["sleep", "infinity"]
