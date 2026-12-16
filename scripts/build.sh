#!/usr/bin/env bash
# Build the images used by env/compose.yml.
#
#   LBT_IMAGE          if set, do not build LazyBackup; compose uses that image
#                      as-is (it must already contain the docker CLI and DB
#                      clients).
#   LBT_BASE_IMAGE     if set, skip the LazyBackup source build and layer the
#                      test tools onto that published image instead (e.g.
#                      ghcr.io/ceneka/lazybackup:latest) → lbt-lazybackup:dev.
#   LBT_LAZYBRO_IMAGE  if set, do not build LazyBro; compose uses that image
#                      as-is (for example a prebuilt lbt-lazybro:dev).
#   LBT_PLAYWRIGHT_IMAGE  if set, do not build the Playwright runner image;
#                      compose uses that image as-is.
#
# Two stages on purpose: the repo's `runner` image does not include the Docker
# CLI, but local Docker-volume / docker-exec scenarios need one to talk to the
# `dind` service. env/images/lb/Dockerfile layers `docker-cli` onto the exact
# runner artifact and the result is tagged as the compose default,
# `lbt-lazybackup:dev`. The unmodified runner stays available as
# `lbt-lazybackup:dev-base`.
#
# The LazyBro image is built from the `bro/` folder of the fetched LazyBackup
# snapshot (`.work/lazybackup/bro`) with env/images/lazybro/Dockerfile and
# tagged `lbt-lazybro:dev`. The Playwright runner layers the matching npm
# package onto the official Playwright image (env/images/playwright/Dockerfile)
# as `lbt-playwright:dev`.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

build_lazybackup() {
  if [ -n "${LBT_IMAGE:-}" ]; then
    echo "[build] LBT_IMAGE=$LBT_IMAGE set — skipping LazyBackup build (compose will use it)"
    return 0
  fi

  local base="lbt-lazybackup:dev-base"
  if [ -n "${LBT_BASE_IMAGE:-}" ]; then
    echo "[build] LBT_BASE_IMAGE=$LBT_BASE_IMAGE — skipping the source build"
    docker pull "$LBT_BASE_IMAGE"
    base="$LBT_BASE_IMAGE"
  else
    local src="$ROOT/.work/lazybackup"
    if [ ! -d "$src" ]; then
      echo "[build] ERROR: $src is missing. Run 'bin/lbt fetch' first." >&2
      exit 1
    fi
    echo "[build] docker build --target runner (LazyBackup standalone image)"
    docker build --target runner -t "$base" "$src"
  fi

  echo "[build] adding docker CLI for the in-network dind"
  docker build \
    -f "$ROOT/env/images/lb/Dockerfile" \
    --build-arg "BASE_IMAGE=$base" \
    -t lbt-lazybackup:dev \
    "$ROOT/env/images/lb"

  docker image inspect lbt-lazybackup:dev --format '[build] image ready: {{.RepoTags}} ({{.Size}} bytes)'
}

build_lazybro() {
  if [ -n "${LBT_LAZYBRO_IMAGE:-}" ]; then
    echo "[build] LBT_LAZYBRO_IMAGE=$LBT_LAZYBRO_IMAGE set — skipping LazyBro build (compose will use it)"
    return 0
  fi

  local bro="$ROOT/.work/lazybackup/bro"
  if [ ! -d "$bro" ]; then
    echo "[build] ERROR: $bro is missing. Run 'bin/lbt fetch' first or set LBT_LAZYBRO_IMAGE." >&2
    exit 1
  fi
  if [ ! -f "$bro/package.json" ] || [ ! -f "$bro/src/main.ts" ]; then
    echo "[build] ERROR: $bro does not look like the LazyBro source (missing package.json or src/main.ts)." >&2
    exit 1
  fi

  echo "[build] docker build LazyBro image from .work/lazybackup/bro"
  docker build \
    -f "$ROOT/env/images/lazybro/Dockerfile" \
    -t lbt-lazybro:dev \
    "$bro"

  docker image inspect lbt-lazybro:dev --format '[build] image ready: {{.RepoTags}} ({{.Size}} bytes)'
}

build_playwright() {
  if [ -n "${LBT_PLAYWRIGHT_IMAGE:-}" ]; then
    echo "[build] LBT_PLAYWRIGHT_IMAGE=$LBT_PLAYWRIGHT_IMAGE set — skipping Playwright build (compose will use it)"
    return 0
  fi

  echo "[build] docker build Playwright runner image (official image + matching playwright package)"
  docker build \
    -f "$ROOT/env/images/playwright/Dockerfile" \
    -t lbt-playwright:dev \
    "$ROOT/env/images/playwright"

  docker image inspect lbt-playwright:dev --format '[build] image ready: {{.RepoTags}} ({{.Size}} bytes)'
}

build_lazybackup
build_lazybro
build_playwright
