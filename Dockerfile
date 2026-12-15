# Jitteron Multiviewer — browser multi-account Second Life viewer + relay server
# Build:  docker build -t jitteron-multiviewer .
# Run:    docker run -p 8080:8080 -v jitteron-multiviewer-cache:/data jitteron-multiviewer   → http://localhost:8080
# No VOLUME instruction: Railway rejects it. Mount /data yourself (compose and Railway do).

FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json* ./
# Behind a TLS-intercepting proxy, pass its CA certificate (PEM text):
#   docker build --build-arg BUILD_CA_PEM="$(cat ca.crt)" ...
# A build arg, not a secret mount: Railway's builder only accepts cache mounts.
ARG BUILD_CA_PEM=""
RUN if [ -n "$BUILD_CA_PEM" ]; then printf '%s\n' "$BUILD_CA_PEM" > /tmp/build-ca.crt; export NODE_EXTRA_CA_CERTS=/tmp/build-ca.crt; fi; npm ci || npm install
COPY vite.config.js ./
COPY client ./client
# the setup guide the client links to (Settings → AI agents)
COPY docs/guides/vscode-claude.pdf ./docs/guides/vscode-claude.pdf
COPY server ./server
RUN npm run build
# Protocol template and system avatar files (skeleton, base meshes, attachment
# points) from the Firestorm viewer sources (pinned with FIRESTORM_REF)
ARG FIRESTORM_REF=master
ENV FIRESTORM_REF=${FIRESTORM_REF}
RUN if [ -n "$BUILD_CA_PEM" ]; then printf '%s\n' "$BUILD_CA_PEM" > /tmp/build-ca.crt; export NODE_EXTRA_CA_CERTS=/tmp/build-ca.crt; fi; NODE_USE_ENV_PROXY=1 node server/fetch-template.js

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production \
    PORT=8080 \
    HOST=0.0.0.0 \
    ASSET_CACHE_DIR=/data/cache
COPY package.json package-lock.json* ./
ARG BUILD_CA_PEM=""
RUN if [ -n "$BUILD_CA_PEM" ]; then printf '%s\n' "$BUILD_CA_PEM" > /tmp/build-ca.crt; export NODE_EXTRA_CA_CERTS=/tmp/build-ca.crt; fi; npm ci --omit=dev || npm install --omit=dev
COPY server ./server
# login code shared with the desktop app
COPY client/src/net/login-core.js ./client/src/net/login-core.js
COPY --from=build /app/dist ./dist
COPY --from=build /app/server/data/message_template.msg ./server/data/message_template.msg
COPY --from=build /app/server/data/character ./server/data/character
RUN mkdir -p /data/cache && chown -R node:node /data /app/server/data
USER node
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT}/health" >/dev/null 2>&1 || exit 1
CMD ["node", "server/index.js"]
