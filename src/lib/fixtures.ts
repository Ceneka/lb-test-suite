/**
 * Deterministic test datasets, generated *inside* a service container (the
 * container's filesystem is what LazyBackup will read), plus manifest
 * generation for byte-for-byte tree verification.
 *
 * `manifest()` intentionally reads metadata and content out of the container:
 * comparing a source tree in one container with a restored tree in another
 * proves the transfer/restore pipeline, not just the test runner's view.
 */
import { execInService, shQuote, type CommandResult } from './env';

export type ManifestEntry = {
  /** Path relative to the manifest root, using `/` separators. */
  path: string;
  type: 'file' | 'dir' | 'symlink' | 'other';
  /** Octal mode string as reported by stat, e.g. "600". */
  mode: string;
  size: number;
  /** sha256 for regular files; empty otherwise. */
  sha256: string;
  /** symlink target; empty otherwise. */
  linkTarget: string;
};

const SAFE_ROOTS = ['/data/', '/tmp/'];

/** Guard the `rm -rf` in createDataset against typos and traversal. */
export function assertSafeDatasetRoot(root: string): void {
  const isAbsolute = root.startsWith('/');
  const safeRoot = SAFE_ROOTS.some((prefix) => root.startsWith(prefix));
  const hasTraversal = root.split('/').some((segment) => segment === '..');
  if (!isAbsolute || !safeRoot || hasTraversal || root === '/' || root.length < 2) {
    throw new Error(
      `Refusing dataset path ${JSON.stringify(root)}: use an absolute path under /data/ or /tmp/`
    );
  }
}

async function run(service: string, script: string): Promise<CommandResult> {
  return execInService(service, script);
}

/**
 * Create a tree with nested directories, empty file/dir, spaces + unicode
 * names, symlinks, 0600/0755 modes, a ~5 MiB binary and a 64 KiB binary.
 * Previous contents of `root` are removed.
 *
 * Binary payloads are deterministic when the container has `openssl`
 * (AES-CTR over /dev/zero); otherwise /dev/urandom is used. Either way the
 * source manifest is captured after creation, so restores are compared to the
 * exact bytes that were backed up.
 */
export async function createDataset(service: string, root: string): Promise<void> {
  assertSafeDatasetRoot(root);
  const script = `
set -eu
root=${shQuote(root)}
rm -rf "$root"
mkdir -p "$root" "$root/nested/a/b" "$root/empty-dir" "$root/perms-750"
umask 022

printf 'hello lazybackup\\n' >"$root/notes.txt"
printf 'line two\\n' >>"$root/notes.txt"
printf 'remove me in v2\\n' >"$root/remove-me.txt"
: >"$root/empty-file"
printf '#!/bin/sh\\necho executable\\n' >"$root/run.sh"
chmod 755 "$root/run.sh"
printf 'top secret\\n' >"$root/secret.txt"
chmod 600 "$root/secret.txt"
chmod 750 "$root/perms-750"
printf 'deep file\\n' >"$root/nested/a/b/deep.txt"
printf 'spaces are fine\\n' >"$root/file with spaces.txt"
printf 'unicode snowman\\n' >"$root/café-☃.txt"
printf 'japanese name\\n' >"$root/日本語.txt"
printf 'nested text\\n' >"$root/nested/nested.txt"
ln -s nested/a/b/deep.txt "$root/link-to-deep"
ln -s ../notes.txt "$root/nested/link-up"

make_binary() {
  size="$1"
  dest="$2"
  pass="$3"
  if command -v openssl >/dev/null 2>&1; then
    openssl enc -aes-256-ctr -pbkdf2 -pass "pass:$pass" -nosalt </dev/zero 2>/dev/null | head -c "$size" >"$dest" || true
  fi
  # Fallback (or if the pipeline died early): random bytes.
  if [ ! -s "$dest" ]; then
    head -c "$size" /dev/urandom >"$dest"
  fi
}

make_binary 5242880 "$root/big-5mib.bin" lbt-big
make_binary 65536 "$root/nested/a/b/random.bin" lbt-small
`;
  await run(service, script);
}

/** Mutate a dataset created by {@link createDataset} into its v2 state. */
export async function mutateDatasetToV2(service: string, root: string): Promise<void> {
  assertSafeDatasetRoot(root);
  const script = `
set -eu
root=${shQuote(root)}
printf 'hello lazybackup v2\\n' >"$root/notes.txt"
rm -f "$root/remove-me.txt"
printf 'added in v2\\n' >"$root/added-v2.txt"
printf 'deep file v2\\n' >"$root/nested/a/b/deep.txt"
mkdir -p "$root/v2-dir"
printf 'new directory\\n' >"$root/v2-dir/new.txt"
`;
  await run(service, script);
}

/** Ordered manifest of every entry below `root`. */
export async function manifest(service: string, root: string): Promise<ManifestEntry[]> {
  assertSafeDatasetRoot(root);
  const script = `
set -eu
root=${shQuote(root)}
if [ ! -d "$root" ]; then
  echo "manifest: not a directory: $root" >&2
  exit 2
fi
cd "$root"
find . -mindepth 1 -print | LC_ALL=C sort | while IFS= read -r p; do
  rel="\${p#./}"
  if [ -L "$p" ]; then
    mode="$(stat -c '%a' "$p")"
    link="$(readlink "$p")"
    printf 'symlink\\t%s\\t0\\t\\t%s\\t%s\\n' "$mode" "$link" "$rel"
  elif [ -d "$p" ]; then
    mode="$(stat -c '%a' "$p")"
    printf 'dir\\t%s\\t0\\t\\t\\t%s\\n' "$mode" "$rel"
  elif [ -f "$p" ]; then
    mode="$(stat -c '%a' "$p")"
    size="$(stat -c '%s' "$p")"
    sha="$(sha256sum "$p" | cut -d' ' -f1)"
    printf 'file\\t%s\\t%s\\t%s\\t\\t%s\\n' "$mode" "$size" "$sha" "$rel"
  else
    mode="$(stat -c '%a' "$p")"
    size="$(stat -c '%s' "$p")"
    printf 'other\\t%s\\t%s\\t\\t\\t%s\\n' "$mode" "$size" "$rel"
  fi
done
`;
  const result = await run(service, script);
  return parseManifest(result.stdout);
}

export function parseManifest(stdout: string): ManifestEntry[] {
  const entries: ManifestEntry[] = [];
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    const fields = line.split('\t');
    if (fields.length < 6) {
      throw new Error(`Malformed manifest line (expected 6 tab-separated fields): ${line}`);
    }
    const [type, mode, size, sha256, linkTarget, ...rest] = fields;
    if (type !== 'file' && type !== 'dir' && type !== 'symlink' && type !== 'other') {
      throw new Error(`Malformed manifest type ${JSON.stringify(type)} in line: ${line}`);
    }
    entries.push({
      path: rest.join('\t'),
      type,
      mode: mode ?? '',
      size: Number(size ?? 0),
      sha256: sha256 ?? '',
      linkTarget: linkTarget ?? '',
    });
  }
  return entries;
}

/** Read a text file from inside a service. */
export async function readTextFile(service: string, filePath: string): Promise<string> {
  const result = await run(service, `cat ${shQuote(filePath)}`);
  return result.stdout;
}

/** True if the path exists (any type). */
export async function pathExists(service: string, filePath: string): Promise<boolean> {
  const result = await execInService(service, `test -e ${shQuote(filePath)}`, {
    allowFailure: true,
  });
  return result.code === 0;
}

/** List a directory (names only, sorted). */
export async function listDir(service: string, dirPath: string): Promise<string[]> {
  const result = await run(
    service,
    `find ${shQuote(dirPath)} -mindepth 1 -maxdepth 1 -print | LC_ALL=C sort`
  );
  return result.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => line.slice(dirPath.replace(/\/+$/, '').length + 1));
}

/** Write a text file inside a service, creating parent directories. */
export async function writeTextFile(
  service: string,
  filePath: string,
  content: string
): Promise<void> {
  // Base64 avoids shell-quoting content with newlines/quotes.
  const encoded = Buffer.from(content, 'utf8').toString('base64');
  const dir = filePath.slice(0, filePath.lastIndexOf('/')) || '/';
  await run(
    service,
    `mkdir -p ${shQuote(dir)} && printf '%s' ${shQuote(encoded)} | base64 -d >${shQuote(filePath)}`
  );
}
