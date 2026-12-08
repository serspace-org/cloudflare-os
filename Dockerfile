# Local evaluation image; uses the same workerd/Wrangler stack as pnpm run-local.
FROM node:24-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates git python3 make g++ procps chromium \
    && rm -rf /var/lib/apt/lists/* \
    && corepack enable \
    && mkdir -p /app /data && chown node:node /app /data

WORKDIR /app
COPY --chown=node:node . .
USER node
ENV CI=true WRANGLER_SEND_METRICS=false
RUN pnpm install --frozen-lockfile
RUN pnpm exec vp run @gadgets/typed-storage#build \
    && pnpm exec vp run @gadgets/workshop-frontend#build:assets
RUN VP_RUN_CONCURRENCY_LIMIT=2 node scripts/run-dev-server.ts --prepare-only --serve-frontend-assets

ENV CFOS_DEV_IP=0.0.0.0 CFOS_DEV_PERSIST_TO=/data
EXPOSE 8787
CMD ["node", "scripts/run-dev-server.ts", "--serve-frontend-assets", "--prebuilt"]
