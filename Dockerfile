FROM ghcr.io/convex/convex-backend@sha256:b5e131149f29ab48a6d7a6f0d0c8faf4f72dda35ea6401cb774cd3803d47dabd AS convex

FROM oven/bun:1.5.0@sha256:01967713f1169462f5d7a800801b3371a1061262bb44b9425a9049cee5d8eed8 AS runtime
WORKDIR /build
COPY package.json bun.lock ./
RUN bun install --production --frozen-lockfile

FROM runtime AS web
COPY shared /build/shared
WORKDIR /build/web
COPY web/package.json web/bun.lock ./
RUN bun install --frozen-lockfile
COPY web ./
RUN bun run build

# Same base as the Convex image, so its generate_key binary and node run unchanged.
FROM ubuntu:noble@sha256:b70dd3c4c01054b2d52f59986b17a9b070612a0a8eee1bc8a8dde885bd120e18
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl && rm -rf /var/lib/apt/lists/*
COPY --from=web /usr/local/bin/bun /usr/local/bin/bun
COPY --from=convex /convex/generate_key /usr/local/bin/generate_key
COPY --from=convex /usr/bin/node /usr/bin/node
COPY --from=convex /usr/lib/node_modules/npm /usr/lib/node_modules/npm
RUN ln -s /usr/lib/node_modules/npm/bin/npm-cli.js /usr/bin/npm && npm install -g convex@1.52.0 && npm cache clean --force

# Convex's own ready-built dashboard, served by the panel so it can sign you in to any instance.
ARG CONVEX_DASHBOARD_URL=https://github.com/convex/convex-backend/releases/download/precompiled-2026-12-17-eff3605/dashboard.zip
RUN apt-get update && apt-get install -y --no-install-recommends unzip && rm -rf /var/lib/apt/lists/* \
    && curl -fsSL -o /tmp/dashboard.zip "$CONVEX_DASHBOARD_URL" && echo '6de6bbfbad2400607d4eb1be9b6c6005772fade427cc2aca0850b50efbaa9487  /tmp/dashboard.zip' | sha256sum -c - && mkdir -p /app/dashboard && unzip -q /tmp/dashboard.zip -d /app/dashboard && rm /tmp/dashboard.zip

LABEL org.opencontainers.image.title=Camberdock org.opencontainers.image.licenses=Apache-2.0

WORKDIR /app
COPY --from=runtime /build/node_modules ./node_modules
COPY server ./server
COPY licenses ./licenses
COPY THIRD_PARTY.md ./
COPY shared ./shared
COPY server.ts sizing.ts storage.ts docker-compose.yaml compose.*.yaml install.sh package.json CHANGELOG.md LICENSE ./
COPY --from=web /build/public ./public
ENV HOME=/data DATA_DIR=/data PORT=3000
RUN chmod 0755 /usr/local/bin/generate_key && mkdir -p /data /run/sandbox /sandbox /run/builder /work && chown 1000:1000 /data /run/sandbox /sandbox /run/builder && chmod 0770 /run/builder && chown 65532:65532 /work
USER 1000:1000
VOLUME /data
EXPOSE 3000 3001
HEALTHCHECK --interval=15s --timeout=3s --start-period=10s CMD curl -fsS http://127.0.0.1:3000/health || exit 1
CMD ["bun", "server.ts"]
