# syntax=docker/dockerfile:1

# Run install & TypeScript compilation natively on the build host (avoids slow QEMU emulation for arm64)
FROM --platform=$BUILDPLATFORM node:24-slim AS base
WORKDIR /app
ENV PNPM_STORE_DIR=/pnpm/store
RUN --mount=type=cache,id=npm-cache,target=/root/.npm \
    npm install -g pnpm@12.3.4

# Shared manifest-only layer so builder and prod-deps reuse the exact same cache key
FROM base AS manifests
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY packages/app/package.json packages/app/package.json
COPY packages/core/package.json packages/core/package.json
COPY packages/http/package.json packages/http/package.json
COPY packages/smtp/package.json packages/smtp/package.json
COPY packages/sql-sqlite/package.json packages/sql-sqlite/package.json
COPY packages/web/package.json packages/web/package.json

FROM manifests AS builder
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile --prefer-offline
COPY tsconfig.base.json tsconfig.json tsconfig.build.json ./
COPY packages ./packages
RUN pnpm build

FROM manifests AS prod-deps
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --prod --frozen-lockfile --prefer-offline --ignore-scripts && \
    mkdir -p /data

# Target-architecture minimal runtime image (pure JS + Node built-in node:sqlite)
# No RUN instructions here, so cross-platform builds (e.g. linux/arm64 on amd64) need no QEMU emulation
FROM node:24-slim AS runtime
WORKDIR /app

# Keep image defaults on the fallback keys so existing deployments can override them.
ENV NODE_ENV=production \
    ATOMIZE_ENV=production \
    ATOMIZE_HTTP_HOST=0.0.0.0 \
    ATOMIZE_HTTP_PORT=3000 \
    ATOMIZE_SMTP_HOST=0.0.0.0 \
    ATOMIZE_SMTP_PORT=2525 \
    ATOMIZE_DATA_DIR=/data

# Least-frequently changing layers first
COPY --chown=node:node --from=prod-deps /data /data

COPY --chown=node:node --from=prod-deps /app/package.json /app/pnpm-workspace.yaml ./
COPY --chown=node:node --from=prod-deps /app/node_modules ./node_modules
COPY --chown=node:node --from=prod-deps /app/packages ./packages

# Most-frequently changing compiled outputs last
COPY --chown=node:node --from=builder /app/packages/app/dist ./packages/app/dist
COPY --chown=node:node --from=builder /app/packages/core/dist ./packages/core/dist
COPY --chown=node:node --from=builder /app/packages/http/dist ./packages/http/dist
COPY --chown=node:node --from=builder /app/packages/smtp/dist ./packages/smtp/dist
COPY --chown=node:node --from=builder /app/packages/sql-sqlite/dist ./packages/sql-sqlite/dist
COPY --chown=node:node --from=builder /app/packages/web/dist ./packages/web/dist

USER node
EXPOSE 3000 2525
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.LETTERCHUTE_HTTP_PORT ?? process.env.ATOMIZE_HTTP_PORT ?? 3000) + '/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "packages/app/dist/main.js"]
