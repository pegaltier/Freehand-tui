# Native build of the freehand TUI with scriptc (https://scriptc.dev/docs/platforms)
#   docker build -t freehand-tui .
#   docker run --rm -it freehand-tui

# ---- build: Node.js >= 24 + npm to install the compiler, glibc >= 2.34 with clang as linker driver
FROM node:24-bookworm-slim AS build

RUN apt-get update \
    && apt-get install -y --no-install-recommends clang ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Install scriptc with its optional native compiler (@scriptc/cli-linux-x64-gnu)
COPY package.json package-lock.json ./
RUN npm ci && npx scriptc --version

# scriptc type-checks tui's sources with the project tsconfig.json, while
# src/tsconfig.json extends tsconfig.native.json.
COPY tsconfig.native.json ./tsconfig.native.json
COPY tsconfig.native.json ./tsconfig.json
COPY src ./src
RUN npm run build:native

# ---- runtime: the native executable only, no node runtime
FROM debian:bookworm-slim AS runtime

WORKDIR /work
COPY --from=build /app/dist/freehand /usr/local/bin/freehand

ENV TERM=xterm-256color
ENTRYPOINT ["freehand"]
