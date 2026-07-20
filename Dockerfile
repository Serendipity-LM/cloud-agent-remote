FROM docker.m.daocloud.io/library/node:22-bookworm AS web-builder
WORKDIR /src/web
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web/ ./
RUN npm run build

FROM docker.m.daocloud.io/library/node:22-bookworm AS server-builder
WORKDIR /src/server
COPY server/package.json server/package-lock.json ./
RUN npm ci
COPY server/ ./
RUN npm run build && npm prune --omit=dev

FROM docker.m.daocloud.io/library/node:22-bookworm-slim
RUN sed -i 's|http://deb.debian.org|http://mirrors.aliyun.com|g' /etc/apt/sources.list.d/debian.sources
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl ffmpeg git openssh-client ripgrep tesseract-ocr tesseract-ocr-eng tesseract-ocr-chi-sim \
    && rm -rf /var/lib/apt/lists/* \
    && npm install --global @openai/codex@latest opencode-ai@latest

ENV CODEX_HOME=/data/codex
ENV XDG_DATA_HOME=/data
ENV XDG_STATE_HOME=/data
ENV XDG_CACHE_HOME=/data
WORKDIR /app
COPY --from=server-builder /src/server/package.json /src/server/package-lock.json /app/server/
COPY --from=server-builder /src/server/node_modules /app/server/node_modules
COPY --from=server-builder /src/server/dist /app/server/dist
COPY --from=web-builder /src/web/dist /app/web
COPY deploy/AGENTS.global.md /app/AGENTS.global.md
COPY --chmod=0755 deploy/entrypoint.sh /usr/local/bin/cloud-agent-remote-entrypoint
COPY --chmod=0644 deploy/configure-opencode.mjs /usr/local/bin/configure-opencode.mjs
RUN mkdir -p /data/codex /data/opencode /workspaces \
    && chown -R node:node /data /workspaces /app

USER node
EXPOSE 8787
ENTRYPOINT ["cloud-agent-remote-entrypoint"]
CMD ["node", "/app/server/dist/main.js", "-config", "/config/config.json"]
