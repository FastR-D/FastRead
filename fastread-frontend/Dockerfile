# === 前端构建阶段 ===
# pnpm 11 需要 Node 22+；alpine 构建使用 lockfile 对应的 musl 原生依赖。
ARG NODE_BASE_IMAGE=mirror.gcr.io/library/node:22.22.2-alpine
ARG NGINX_BASE_IMAGE=mirror.gcr.io/library/nginx:1.25-alpine
FROM ${NODE_BASE_IMAGE} AS builder

# 与项目 packageManager 保持一致。
RUN npm install --global pnpm@11.25.0

WORKDIR /app

# 先复制 lockfile 利用依赖层缓存
COPY ./fastread-frontend/package.json ./fastread-frontend/pnpm-lock.yaml ./fastread-frontend/pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

# 再复制源代码并构建
COPY ./fastread-frontend/ ./
RUN pnpm run build

# --- 阶段2：使用 nginx 作为静态服务器 ---
FROM ${NGINX_BASE_IMAGE}

RUN rm -rf /etc/nginx/conf.d/default.conf
COPY ./fastread-frontend/deploy/default.conf /etc/nginx/conf.d/default.conf

# 拷贝构建产物
COPY --from=builder /app/dist /usr/share/nginx/html
