#!/usr/bin/env bash
# Build the LazyBackup runner image used by env/compose.yml.
#
#   LBT_IMAGE       if set, do not build; compose uses that image as-is
#                   (it must already contain the docker CLI and DB clients).
#   LBT_BASE_IMAGE  if set, skip the source build and layer the test tools onto
#                   that published image instead (e.g.
#                   ghcr.io/ceneka/lazybackup:latest) → lbt-lazybackup:dev.
#
# Two stages on purpose: the repo's `runner` image does not include the Docker
# CLI, but local Docker-volume / docker-exec scenarios need one to talk to the
# `dind` service. env/images/lb/Dockerfile layers `docker-cli` onto the exact
# runner artifact and the result is tagged as the compose default,
# `lbt-lazybackup:dev`. The unmodified runner stays available as
# `lbt-lazybackup:dev-base`.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

if [ -n "${LBT_IMAGE:-}" ]; then
  echo "[build] LBT_IMAGE=$LBT_IMAGE set — skipping build (compose will use it)"
  exit 0
fi

BASE="lbt-lazybackup:dev-base"
if [ -n "${LBT_BASE_IMAGE:-}" ]; then
  echo "[build] LBT_BASE_IMAGE=$LBT_BASE_IMAGE — skipping the source build"
  docker pull "$LBT_BASE_IMAGE"
  BASE="$LBT_BASE_IMAGE"
else
  SRC="$ROOT/.work/lazybackup"
  if [ ! -d "$SRC" ]; then
    echo "[build] ERROR: $SRC is missing. Run 'bin/lbt fetch' first." >&2
    exit 1
  fi
  echo "[build] docker build --target runner (LazyBackup standalone image)"
  docker build --target runner -t "$BASE" "$SRC"
fi

echo "[build] adding docker CLI for the in-network dind"
docker build \
  -f "$ROOT/env/images/lb/Dockerfile" \
  --build-arg "BASE_IMAGE=$BASE" \
  -t lbt-lazybackup:dev \
  "$ROOT/env/images/lb"

docker image inspect lbt-lazybackup:dev --format '[build] image ready: {{.RepoTags}} ({{.Size}} bytes)'
