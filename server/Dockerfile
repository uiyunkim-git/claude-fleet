# claude-fleet control plane. Build from the repository root:
#   docker build -f server/Dockerfile -t claude-fleet-server .
FROM node:22-bookworm-slim AS deps
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
COPY server/package.json ./
RUN npm install --omit=dev && npm cache clean --force

FROM node:22-bookworm-slim
ARG FLEET_BUILD_SHA=
ENV NODE_ENV=production FLEET_DATA=/data PORT=7800 FLEET_BUILD_SHA=${FLEET_BUILD_SHA}
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY server/package.json ./
COPY server/src ./src
COPY server/public ./public
COPY install.sh ./install.sh
COPY drive/mount-linux.sh ./drive-mount-linux.sh
LABEL org.opencontainers.image.source="https://github.com/uiyunkim-git/claude-fleet" \
      org.opencontainers.image.description="claude-fleet control plane" \
      org.opencontainers.image.licenses="MIT"
VOLUME ["/data"]
EXPOSE 7800
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:7800/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
USER node
CMD ["node", "src/index.js"]
