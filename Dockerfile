# syntax=docker/dockerfile:1

# ---- 安裝正式相依套件 ----
FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# ---- 執行映像 ----
FROM node:22-alpine AS runtime
ENV NODE_ENV=production \
    APP_MODE=home \
    HOST=0.0.0.0 \
    PORT=3000 \
    DB_PATH=/app/data/bingo.db
WORKDIR /app

COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY *.js ./
COPY public ./public

# SQLite（WAL）資料目錄，交由非 root 的 node 使用者持有
RUN mkdir -p /app/data && chown -R node:node /app/data
USER node

EXPOSE 3000
VOLUME ["/app/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/api/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "server.js"]
