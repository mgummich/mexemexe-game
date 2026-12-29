# Static Rust build stage for the WebSocket server: compiles a stripped, statically linked
# musl binary with zero dynamic interpreter (`INTERP`) so the runtime stage needs `scratch` only.
# Independent of the Node `deps` stage, so `--target server` never downloads Node or runs `npm ci`.
FROM rust:1.100.1-alpine3.25@sha256:1906bb6dd3d6de828a5b0707f06fb35c1f1de4e79c3bceb0193df54e7caa6d32 AS server-build
RUN apk add --no-cache musl-dev binutils
WORKDIR /app
# musl links statically by default. Forcing it with RUSTFLAGS also hits the build's proc-macros,
# which cannot be static, and fails; the readelf check below is what holds the result to it.
COPY server/Cargo.toml server/Cargo.lock ./server/
COPY server/src ./server/src
RUN cargo build --release --locked --manifest-path server/Cargo.toml --bin mexe-server \
    && ! readelf -l server/target/release/mexe-server | grep -q INTERP

# Online-alpha WebSocket server: stripped static Rust binary on `scratch` and nothing else.
# Zero OS packages, zero shell, zero runtime interpreter or build tooling (docs/explanation/threat-model.md
# TM-17). Runs unprivileged as uid/gid 65532:65532 (nonroot, TM-16): the server binds 8787 and
# writes nothing to disk, so root buys it nothing.
FROM scratch AS server
WORKDIR /app
COPY package.json ./package.json
COPY --from=server-build /app/server/target/release/mexe-server /app/mexe-server
USER 65532:65532
EXPOSE 8787
ENTRYPOINT ["/app/mexe-server"]

# Client build dependencies: full node_modules for Vite + TypeScript bundling.
FROM node:26.15.1-alpine3.25@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts && npm rebuild esbuild

FROM deps AS build
# Baked into the bundle at build time; see docs/guides/self-hosting.md for HTTPS/wss setups.
ARG VITE_WS_URL
COPY tsconfig.json vite.config.ts index.html ./
COPY public ./public
COPY src ./src
RUN npm run build

# Default target: the static game. The unprivileged nginx image runs the master
# as uid 101 and listens on 8080 (docs/explanation/threat-model.md TM-21).
FROM nginxinc/nginx-unprivileged:1.31.7-alpine3.24@sha256:b5047b9b76845eac124358373c6852377c52e4b05834a47647e955dd91cb8f1e AS web
# Access logging off, error logging kept — see deploy/nginx.conf and docs/explanation/observability-and-privacy.md.
COPY deploy/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html
EXPOSE 8080
