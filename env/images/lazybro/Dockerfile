# Real LazyBro client from the LazyBackup checkout's `bro/` folder.
# Built by scripts/build.sh from `.work/lazybackup/bro` and tagged
# `lbt-lazybro:dev`.
#
# Multi-stage: compile with Bun 1.5.0 AOT + --trim on Debian (glibc, same as the
# released binaries) using bro/scripts/build.ts, then run the single binary on a
# minimal debian:bookworm-slim image. curl is only for the suite's local-API
# helper and healthcheck (the agent itself has no shell dependency).
FROM oven/bun:1.5.0 AS build

WORKDIR /app

COPY package.json bun.lock tsconfig.json ./
RUN bun install --frozen-lockfile

COPY scripts ./scripts
COPY src ./src

# Host target (linux-x64) -> /app/dist/lazybro-linux-x64.
RUN bun run scripts/build.ts

FROM debian:bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    libgcc-s1 \
    libstdc++6 \
 && rm -rf /var/lib/apt/lists/*

COPY --from=build /app/dist/lazybro-linux-x64 /usr/local/bin/lazybro

# Headless, offline, dev-friendly defaults. LAZYBRO_AUTOSTART=1 keeps the
# command-line build from trying to open a browser (there is none here);
# LAZYBRO_UPDATE_CHECK=0 stops the daily GitHub check.
ENV LAZYBRO_DATA_DIR=/data \
    LAZYBRO_SHARE_DIR=/share \
    LAZYBRO_PORT=3789 \
    LAZYBRO_UPDATE_CHECK=0 \
    LAZYBRO_AUTOSTART=1

EXPOSE 3789

CMD ["lazybro"]
