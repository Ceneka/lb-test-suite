# Real LazyBro client from the LazyBackup checkout's `bro/` folder.
# Built by scripts/build.sh from `.work/lazybackup/bro` and tagged
# `lbt-lazybro:dev`. Keep the Bun version pinned to the same one as
# LazyBackup's Dockerfile / CI (oven/bun:1.4.5-alpine).
FROM oven/bun:1.4.5-alpine

WORKDIR /app

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

COPY src ./src

# Headless, offline, dev-friendly defaults. LAZYBRO_AUTOSTART=1 keeps the
# command-line build from trying to open a browser (there is none here);
# LAZYBRO_UPDATE_CHECK=0 stops the daily GitHub check.
ENV LAZYBRO_DATA_DIR=/data \
    LAZYBRO_SHARE_DIR=/share \
    LAZYBRO_PORT=3789 \
    LAZYBRO_UPDATE_CHECK=0 \
    LAZYBRO_AUTOSTART=1

EXPOSE 3789

CMD ["bun", "run", "src/main.ts"]
