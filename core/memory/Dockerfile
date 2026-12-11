# gedo-memory：Gedo Memory 引擎的独立服务（真内核 core/kernel + 记忆 core/memory + 单机宿主）。
#
# 构建上下文是仓库根，镜像里保持仓库的布局：/app/core/kernel、/app/core/memory、/app/specs/gmp——
# 记忆经相对路径 ../kernel 用内核，GMP 的 JSON Schema 由 src/gmp/schemas.mjs 在装载期按 ../../../../specs/gmp 读（fs 读，不是 import）。
# Dockerfile.dockerignore 只放这三个目录进来（不带测试）：
#   docker build -f core/memory/Dockerfile -t gedo-memory .
# 起：见同目录 docker-compose.yml（cd core/memory && GEDO_MEMORY_ADMIN_TOKEN=… docker compose up -d --build）。
#
# 数据（账号、令牌哈希、设置、连接偏好、外部会话、记忆）都在 /data（GEDO_DATA_DIR），挂卷即可跨重启 / 重建保留。
# 缺省零遥测：不配模型钥匙就不建任何模型提供方、不出网；镜像里不跑 npm（构建时关了 audit / fund / 更新提示）。
FROM node:22-alpine

ENV NODE_ENV=production \
    NPM_CONFIG_UPDATE_NOTIFIER=false \
    NPM_CONFIG_FUND=false \
    NPM_CONFIG_AUDIT=false

WORKDIR /app

# 依赖先装（两个包各用自己的 lockfile；--workspaces=false 与仓库 CI、其余 Dockerfile 同构；依赖都是纯 JS，不跑安装脚本）
COPY core/kernel/package.json core/kernel/package-lock.json core/kernel/
COPY core/memory/package.json core/memory/package-lock.json core/memory/
RUN cd core/kernel && npm ci --omit=dev --workspaces=false --ignore-scripts \
 && cd ../memory && npm ci --omit=dev --workspaces=false --ignore-scripts \
 && npm cache clean --force

COPY specs/gmp specs/gmp
COPY core/kernel core/kernel
COPY core/memory core/memory

RUN mkdir -p /data && chown node:node /data
USER node

# GEDO_MEMORY_JOBS=on：记忆的定时任务与队列（来源入库要它）；不要就在 compose 里设 off
ENV GEDO_DATA_DIR=/data \
    GEDO_MEMORY_HOST=0.0.0.0 \
    GEDO_MEMORY_PORT=8790 \
    GEDO_MEMORY_JOBS=on \
    VAULT_MODE=off

VOLUME ["/data"]
EXPOSE 8790

HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.GEDO_MEMORY_PORT||8790)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"

CMD ["node", "core/memory/scripts/serve.mjs"]
