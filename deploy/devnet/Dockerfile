# One image for every backend service; SERVICE picks which one runs (backend/src/main.ts).
# Build from the repo root: docker build -f deploy/devnet/Dockerfile -t tradrbot-sol-backend .
FROM node:24-bookworm-slim

ENV NODE_ENV=production COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable && corepack prepare pnpm@10.30.1 --activate

WORKDIR /app
# The generated program client is linked into the backend (link:../clients/js): install it first.
COPY clients/js/package.json clients/js/pnpm-lock.yaml clients/js/
RUN cd clients/js && pnpm install --frozen-lockfile --prod=false
COPY backend/package.json backend/pnpm-lock.yaml backend/
RUN cd backend && pnpm install --frozen-lockfile --prod=false

COPY clients/js clients/js
COPY backend backend
# The program IDL (anchor build output) the backend decodes events with.
COPY target/idl target/idl
RUN chown -R node:node /app
USER node
WORKDIR /app/backend
CMD ["pnpm", "exec", "tsx", "src/main.ts"]
