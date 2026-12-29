# Multi-stage Dockerfile for React Frontend
# Optimized for production with nginx

# Stage 1: Build
# Use Node base so the react-router build CLI (#!/usr/bin/env node) runs under
# real Node — the `oven/bun` image ships a `node` shim that proxies to bun,
# which then picks the `bun` export condition for react-dom/server and resolves
# to server.bun.js, which does not export renderToPipeableStream and breaks the
# react-router SSR/prerender pass.
FROM docker.io/oven/bun:1.3.8@sha256:371d30538b69303ced927bb5915697ac7e2fa8cb409ee332c66009de64de5aa3 AS bun-bin

FROM docker.io/library/node:24.18.0-bookworm-slim AS builder
WORKDIR /app

# Copy bun from a digest-pinned image stage (no curl|bash installer)
COPY --from=bun-bin /usr/local/bin/bun /usr/local/bin/bun

# Copy package files first for better caching
COPY clients/web/package.json clients/web/bun.lock ./

# Install dependencies
RUN bun install --frozen-lockfile

# Copy the required monorepo libs contracts (generated code is committed)
COPY libs/contracts /libs/contracts

# Copy React source code and configurations.
#
# tsconfig.json `references` every project config, and tsconfig.app.json now
# `extends` the repo-root tsconfig.strict.json, so react-router's config loader
# needs the whole chain resolvable or it fails with a bare "Tsconfig not found".
# /app/../.. is /, which is where the root config has to land.
COPY tsconfig.strict.json /tsconfig.strict.json
COPY clients/web/eslint.config.js clients/web/vite.config.ts clients/web/vite.offline.config.ts clients/web/react-router.config.ts clients/web/tsconfig.app.json clients/web/tsconfig.json clients/web/tsconfig.node.json clients/web/tsconfig.e2e.json ./
COPY clients/web/app ./app
COPY clients/web/public ./public

# Build arguments for environment variables.
# These are baked into the static build at image build-time.
ARG VITE_API_URL
ARG VITE_SITE_URL
ARG VITE_DEPLOYMENT_MODE

ENV VITE_API_URL=${VITE_API_URL} \
    VITE_SITE_URL=${VITE_SITE_URL} \
    VITE_DEPLOYMENT_MODE=${VITE_DEPLOYMENT_MODE}

# Build the application via node (not bun) so react-dom's `node` export
# condition is used and renderToPipeableStream resolves correctly.
RUN node ./node_modules/.bin/vite build --config vite.offline.config.ts \
    && node ./node_modules/.bin/react-router build

# Stage 2: Production server
FROM docker.io/library/nginx:1.29-alpine AS runner

# Pull in security upgrades and configure non-root nginx (uid/gid 101) to keep
# all runtime PID and temp files under /tmp so the root filesystem stays read-only.
RUN apk upgrade --no-cache \
    && rm -rf /usr/share/nginx/html/* /etc/nginx/conf.d/default.conf \
    && awk ' \
        /^[[:space:]]*user[[:space:]]+/ { next } \
        /^[[:space:]]*pid[[:space:]]+/ { print "pid        /tmp/nginx.pid;"; next } \
        { print } \
        /^[[:space:]]*http[[:space:]]*\{/ { \
            print "    client_body_temp_path /tmp/client_temp;"; \
            print "    proxy_temp_path       /tmp/proxy_temp;"; \
            print "    fastcgi_temp_path     /tmp/fastcgi_temp;"; \
            print "    uwsgi_temp_path       /tmp/uwsgi_temp;"; \
            print "    scgi_temp_path        /tmp/scgi_temp;"; \
        } \
    ' /etc/nginx/nginx.conf > /tmp/nginx.conf \
    && mv /tmp/nginx.conf /etc/nginx/nginx.conf \
    && chown -R 101:101 /var/cache/nginx /var/log/nginx /etc/nginx/conf.d /usr/share/nginx/html

# Copy the repo-owned nginx config
COPY --chown=101:101 clients/web/nginx.conf /etc/nginx/conf.d/default.conf

# Copy built assets from builder (React Router SPA output)
COPY --from=builder --chown=101:101 /app/build/client /usr/share/nginx/html

USER 101:101

# Expose port
EXPOSE 3020

# Health check
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
    CMD wget --no-verbose --tries=1 --spider http://127.0.0.1:3020/ || exit 1

# Bypass /docker-entrypoint.sh scripts that try to modify /etc/nginx on read-only rootfs.
ENTRYPOINT ["nginx"]
CMD ["-g", "daemon off;"]
