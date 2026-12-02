# KL Entrance Exam portal (Node 22, Express, SQLite). Production dependencies only; runs as "node" on port 8080.
# The database lives on a volume at /data; the root file system can be read-only.
#   docker build -f deploy/docker/app.Dockerfile -t klquiz .
FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

FROM node:22-alpine
# Latest Alpine security fixes; npm/corepack are not needed at run time (the app starts with node), so they are removed
# and their bundled packages cannot fail the image scan.
RUN apk upgrade --no-cache && apk add --no-cache tini \
  && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /opt/yarn* /usr/local/bin/yarn /usr/local/bin/yarnpkg
ENV NODE_ENV=production PORT=8080 HOST=0.0.0.0 DATA_DIR=/data
WORKDIR /app
COPY --from=deps --chown=node:node /app/node_modules node_modules
COPY --chown=node:node package.json ./
COPY --chown=node:node server server
COPY --chown=node:node public public
COPY --chown=node:node scripts scripts
# Live proctoring monitor (same image, started with node live/server.js in its own pod).
COPY --chown=node:node live live
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://127.0.0.1:8080/api/health || exit 1
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "server/index.js"]
