#!/usr/bin/env bash
# Snapshot the LazyBackup source tree into .work/lazybackup.
#
#   LB_SOURCE  local directory (default ../lazybackup, next to this repo) or a git URL
#   LB_REF     branch/tag/sha to check out when LB_SOURCE is a URL
#
# Local sources are snapshotted including uncommitted edits and untracked
# (non-ignored) files: `git ls-files -co --exclude-standard` drives an rsync.
# A URL source is cloned/fetched and checked out at LB_REF (default: default
# branch). `.work/lazybackup.rev` records the commit and whether the tree was
# dirty, so test runs are traceable.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

SRC="${LB_SOURCE:-$ROOT/../lazybackup}"
REF="${LB_REF:-}"
WORK="$ROOT/.work"
DEST="$WORK/lazybackup"
REV="$WORK/lazybackup.rev"
mkdir -p "$WORK"

is_git_repo() {
  git -C "$1" rev-parse --git-dir >/dev/null 2>&1
}

if [ -d "$SRC" ]; then
  # ---- local working-tree snapshot -------------------------------------------
  if ! is_git_repo "$SRC"; then
    echo "[fetch] ERROR: LB_SOURCE is a directory but not a git repository: $SRC" >&2
    exit 1
  fi

  SHA="$(git -C "$SRC" rev-parse HEAD)"
  BRANCH="$(git -C "$SRC" branch --show-current || true)"
  if [ -n "$(git -C "$SRC" status --porcelain 2>/dev/null || true)" ]; then
    DIRTY=true
  else
    DIRTY=false
  fi

  LIST="$(mktemp)"
  trap 'rm -f "$LIST"' EXIT
  # Cached (tracked) + other (untracked, not ignored). Deleted-but-tracked files
  # are listed too; rsync --ignore-missing-args skips those instead of failing.
  git -C "$SRC" ls-files -co --exclude-standard -z >"$LIST"

  echo "[fetch] snapshotting working tree of $SRC (branch ${BRANCH:-detached}, dirty=$DIRTY)"
  rm -rf "$DEST"
  mkdir -p "$DEST"
  rsync -a --from0 --files-from="$LIST" --ignore-missing-args "$SRC"/ "$DEST"/

  {
    echo "sha=$SHA"
    echo "dirty=$DIRTY"
    echo "branch=$BRANCH"
    echo "source=$SRC"
    echo "ref="
    echo "fetchedAt=$(date -Iseconds)"
  } >"$REV"
else
  # ---- git URL ---------------------------------------------------------------
  echo "[fetch] cloning/fetching $SRC${REF:+ (ref: $REF)}"
  if [ ! -d "$DEST/.git" ]; then
    rm -rf "$DEST"
    git clone "$SRC" "$DEST"
  else
    git -C "$DEST" fetch --all --tags --prune
  fi

  if [ -n "$REF" ]; then
    if ! git -C "$DEST" checkout -f "$REF" 2>/dev/null; then
      # Plain branches need the remote-tracking ref after a fresh clone with
      # --no-checkout; this also covers tags that were fetched above.
      git -C "$DEST" checkout -f "origin/$REF"
    fi
  else
    # No ref: track the remote's default branch, even on a reused clone.
    DEFAULT_BRANCH="$(git -C "$DEST" symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null | sed 's|^origin/||' || true)"
    git -C "$DEST" checkout -f "${DEFAULT_BRANCH:-HEAD}"
  fi

  SHA="$(git -C "$DEST" rev-parse HEAD)"
  BRANCH="$(git -C "$DEST" branch --show-current || true)"
  {
    echo "sha=$SHA"
    echo "dirty=false"
    echo "branch=$BRANCH"
    echo "source=$SRC"
    echo "ref=$REF"
    echo "fetchedAt=$(date -Iseconds)"
  } >"$REV"
fi

echo "[fetch] ready: $DEST"
sed 's/^/[fetch]   /' "$REV"
