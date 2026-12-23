# Shared install layer: full node_modules, including the dev tooling that builds
# both images (vite/typescript for the bundle, esbuild for the server).
FROM node:26.15.1-alpine3.25@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts && npm rebuild esbuild

# Bundle the server into one ESM file. `ws` stays external: it is CommonJS and
# its dynamic `require('events')` cannot survive being bundled into ESM. It is
# the only runtime module the final image needs, so it is copied on its own.
# See docs/THREAT_MODEL.md TM-17 for why the transpiler stops here.
FROM deps AS server-build
COPY src ./src
COPY server ./server
RUN ./node_modules/.bin/esbuild server/index.ts \
      --bundle --platform=node --format=esm --target=node26 \
      --external:ws --outfile=dist-server/server.mjs

# Online-alpha WebSocket server: compiled JS + `ws`, and nothing else. No npm
# install, no tsx/esbuild, no phaser — an image that cannot rewrite its own code
# and carries no build tooling. Drops to the built-in unprivileged `node` user
# (docs/THREAT_MODEL.md TM-16): the server binds 8787 and writes nothing to
# disk, so root buys it nothing.
FROM node:26.15.1-alpine3.25@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS server
WORKDIR /app
# Read at startup for the build string in the startup log. The bundle sits one folder below it,
# as server/index.ts does in the repo, because it looks for ../package.json.
COPY package.json ./
COPY --from=server-build /app/dist-server/server.mjs ./server/server.mjs
COPY --from=server-build /app/node_modules/ws ./node_modules/ws
USER node
EXPOSE 8787
CMD ["node", "server/server.mjs"]

FROM deps AS build
# Baked into the bundle at build time; see docs/SELF_HOSTING.md for HTTPS/wss setups.
ARG VITE_WS_URL
COPY tsconfig.json vite.config.ts index.html ./
COPY public ./public
COPY src ./src
RUN npm run build

# Default target: the static game. The unprivileged nginx image runs the master
# as uid 101 and listens on 8080 (docs/THREAT_MODEL.md TM-21).
FROM nginxinc/nginx-unprivileged:1.31.7-alpine3.24@sha256:b5047b9b76845eac124358373c6852377c52e4b05834a47647e955dd91cb8f1e AS web
# Access logging off, error logging kept — see nginx.conf and docs/OBSERVABILITY_PRIVACY.md.
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html
EXPOSE 8080
