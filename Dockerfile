# syntax=docker/dockerfile:1

FROM node:24-bookworm-slim AS base
WORKDIR /app

# ---------------------------------------------------------------------------
# rds-ca: Amazon's certificate authorities for RDS. Node does not trust them by
# default, so without this bundle a verified TLS connection to RDS fails.
# ---------------------------------------------------------------------------
FROM scratch AS rds-ca
ADD --chmod=644 https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem /global-bundle.pem

# ---------------------------------------------------------------------------
# deps: install all dependencies and generate the Prisma client.
# ---------------------------------------------------------------------------
FROM base AS deps
# The Prisma CLI's schema engine (used by `migrate deploy`) detects OpenSSL,
# which the slim image lacks. The runtime stage doesn't need it: with a driver
# adapter, queries run through Prisma's bundled WASM compiler.
RUN apt-get update \
    && apt-get install -y --no-install-recommends openssl \
    && rm -rf /var/lib/apt/lists/*
# prisma.config.ts resolves DIRECT_URL even for `prisma generate` (run by the
# postinstall hook and the build script), which never connects to a database.
# This placeholder only satisfies that lookup; the real URL is supplied at
# runtime and nothing from this stage's environment reaches the runtime image.
ENV DIRECT_URL=postgresql://build:build@localhost:5432/build
COPY package.json package-lock.json prisma.config.ts ./
COPY prisma ./prisma
RUN npm ci
COPY tsconfig.json ./

# ---------------------------------------------------------------------------
# dev (compose.yaml): runs the TypeScript source and restarts when it changes.
# ---------------------------------------------------------------------------
FROM deps AS dev
COPY src ./src
# `docker compose watch` copies edited files in as this user.
RUN chown -R node:node src
USER node
CMD ["node_modules/.bin/nodemon", "src/server.ts"]

# ---------------------------------------------------------------------------
# build: compile TypeScript.
# ---------------------------------------------------------------------------
FROM deps AS build
COPY src ./src
RUN npm run build

# ---------------------------------------------------------------------------
# migrate (compose.prod.yaml): one-shot job that applies prisma/migrations.
# Based on deps because the Prisma CLI is a devDependency.
# ---------------------------------------------------------------------------
FROM deps AS migrate
COPY --from=rds-ca /global-bundle.pem /etc/ssl/rds/global-bundle.pem
USER node
CMD ["npx", "prisma", "migrate", "deploy"]

# ---------------------------------------------------------------------------
# runtime (compose.prod.yaml): production dependencies + compiled output only.
# ---------------------------------------------------------------------------
FROM base AS runtime
ENV NODE_ENV=production
# Trusted in addition to Node's built-in certificate authorities.
COPY --from=rds-ca /global-bundle.pem /etc/ssl/rds/global-bundle.pem
ENV NODE_EXTRA_CA_CERTS=/etc/ssl/rds/global-bundle.pem
COPY package.json package-lock.json ./
# --ignore-scripts skips the postinstall `prisma generate`; the generated client
# ships inside dist/ instead (the build script copies src/generated into
# dist/src/generated). Note: npm still installs the Prisma CLI here because
# @prisma/client declares it as a peer dependency.
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY --from=build /app/dist ./dist
USER node
EXPOSE 3000
CMD ["node", "dist/src/server.js"]
