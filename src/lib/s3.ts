/**
 * S3/MinIO helpers for the "s3" scenario group, plus the small amount of
 * encryption-vault plumbing those scenarios need.
 *
 * MinIO is only reachable inside the compose network (it publishes no host
 * port), so every object operation runs in a throwaway `minio-init` container
 * (the pinned `mc` client image) via `docker compose run`. The helper mirrors a
 * bucket prefix into the container's `/tmp`, runs the same manifest script the
 * fixtures use, and parses it here — so object names with spaces/unicode and
 * binary contents are handled without shell word-splitting.
 */
import { MINIO, SERVICES, LB_PASSWORD, compose, shQuote, type CommandResult } from './env';
import { parseManifest, type ManifestEntry } from './fixtures';
import type { LbClient } from './lb';

const ALIAS = 'lbt';
const MANIFEST_MARKER = '__LBT_MANIFEST__';

function mcScript(body: string): string {
  return [
    'set -eu',
    `mc alias set ${ALIAS} ${shQuote(MINIO.endpoint)} "$MINIO_ROOT_USER" "$MINIO_ROOT_PASSWORD" >/dev/null`,
    body,
  ].join('\n');
}

/**
 * Run a shell script in a one-off `minio-init` container with the `mc` alias
 * `lbt` already configured. Throws on failure unless `allowFailure` is set.
 */
export async function mcRun(
  body: string,
  options: { allowFailure?: boolean } = {}
): Promise<CommandResult> {
  return compose(
    [
      'run',
      '--rm',
      '--no-deps',
      '--entrypoint',
      '/bin/sh',
      SERVICES.minioInit,
      '-c',
      mcScript(body),
    ],
    { allowFailure: options.allowFailure, maxBuffer: 64 * 1024 * 1024 }
  );
}

/** Object key for a path relative to a bucket prefix ("" prefix = bucket root). */
export function s3KeyPath(prefix: string, relativePath: string): string {
  const base = prefix.replace(/^\/+|\/+$/g, '');
  const rel = relativePath.replace(/^\/+/g, '');
  return base ? `${base}/${rel}` : rel;
}

/**
 * Download every object under `bucket/prefix` into a fresh container dir and
 * return the same manifest shape as `manifest()` from fixtures: path, type,
 * size, sha256 (dirs too; modes are the mirror's umask, not backup metadata).
 */
export async function s3Manifest(bucket: string, prefix: string): Promise<ManifestEntry[]> {
  const source = s3KeyPath(bucket, prefix);
  const script = `
rm -rf /tmp/lbt-pull
mkdir -p /tmp/lbt-pull
mc mirror --overwrite ${shQuote(`${ALIAS}/${source}`)} /tmp/lbt-pull >/dev/null 2>&1 || true
echo ${MANIFEST_MARKER}
cd /tmp/lbt-pull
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
done`;
  const result = await mcRun(script);
  const markerAt = result.stdout.indexOf(MANIFEST_MARKER);
  if (markerAt < 0) {
    throw new Error(`mc manifest marker missing.\n${result.output.trim()}`);
  }
  return parseManifest(result.stdout.slice(markerAt + MANIFEST_MARKER.length));
}

/** List of the files one run stored, written by LazyBackup under a plain S3 folder. */
export const S3_TREE_LIST = '.lazybackup-tree-v1';

/** File-only view of an S3 prefix, the shape LazyBackup can preserve on S3 (without its file list). */
export function s3Files(entries: ManifestEntry[]): ManifestEntry[] {
  return entries.filter((entry) => entry.type === 'file' && entry.path !== S3_TREE_LIST);
}

/**
 * Compare only what an S3 path backup can preserve: regular file paths, sizes
 * and content hashes. S3 objects have no modes, symlinks or empty dirs, so
 * those are deliberately not part of the comparison.
 */
export function compareS3FileContents(
  expected: ManifestEntry[],
  actual: ManifestEntry[],
  label = 'S3 content mismatch'
): void {
  const want = new Map(s3Files(expected).map((entry) => [entry.path, entry]));
  const got = new Map(s3Files(actual).map((entry) => [entry.path, entry]));
  const differences: string[] = [];

  for (const [path, entry] of want) {
    const other = got.get(path);
    if (!other) {
      differences.push(`missing: ${path} (size=${entry.size} sha256=${entry.sha256})`);
      continue;
    }
    if (other.size !== entry.size) {
      differences.push(`${path}: size ${entry.size} != ${other.size}`);
    }
    if (other.sha256 !== entry.sha256) {
      differences.push(`${path}: sha256 ${entry.sha256} != ${other.sha256}`);
    }
  }
  for (const path of got.keys()) {
    if (!want.has(path)) differences.push(`unexpected: ${path}`);
  }

  if (differences.length > 0) {
    throw new Error(
      `${label}: ${differences.length} difference(s)\n` +
        differences.map((difference) => `  - ${difference}`).join('\n')
    );
  }
}

/** Seed `bucket/prefix` from an in-memory tree (small text/binary fixtures only). */
export async function seedS3Tree(
  bucket: string,
  prefix: string,
  files: Array<{ path: string; content: string | Uint8Array }>
): Promise<void> {
  const root = '/tmp/lbt-seed';
  const lines = ['rm -rf ' + root, 'mkdir -p ' + root];
  for (const file of files) {
    if (file.path.startsWith('/') || file.path.split('/').includes('..')) {
      throw new Error(`Unsafe S3 fixture path: ${file.path}`);
    }
    const dir = file.path.includes('/')
      ? file.path.slice(0, file.path.lastIndexOf('/'))
      : '';
    if (dir) lines.push(`mkdir -p ${shQuote(`${root}/${dir}`)}`);
    const encoded = Buffer.from(file.content).toString('base64');
    lines.push(`printf '%s' ${shQuote(encoded)} | base64 -d > ${shQuote(`${root}/${file.path}`)}`);
  }
  lines.push(
    `mc mirror --overwrite ${root} ${shQuote(`${ALIAS}/${s3KeyPath(bucket, prefix)}`)} >/dev/null`
  );
  await mcRun(lines.join('\n'));
}

/** True when the object exists. */
export async function s3ObjectExists(bucket: string, key: string): Promise<boolean> {
  const result = await mcRun(
    `mc stat ${shQuote(`${ALIAS}/${s3KeyPath(bucket, key)}`)} >/dev/null 2>&1`,
    { allowFailure: true }
  );
  return result.code === 0;
}

/** First `bytes` bytes of an object decoded as UTF-8 (age header checks). */
export async function s3ObjectHead(
  bucket: string,
  key: string,
  bytes = 64
): Promise<string> {
  const result = await mcRun(
    `mc cat ${shQuote(`${ALIAS}/${s3KeyPath(bucket, key)}`)} | head -c ${Math.max(1, bytes)}`
  );
  return result.stdout;
}

/** SHA-256 of the stored object bytes (as reported by sha256sum inside the mc container). */
export async function s3ObjectSha256(bucket: string, key: string): Promise<string> {
  const result = await mcRun(
    `mc cat ${shQuote(`${ALIAS}/${s3KeyPath(bucket, key)}`)} | sha256sum | cut -d' ' -f1`
  );
  return result.stdout.trim();
}

export type S3ListingEntry = { name: string; type: 'file' | 'folder' };

/** Immediate children of a prefix (`mc ls`), folders include their trailing slash. */
export async function s3ListChildren(bucket: string, prefix: string): Promise<S3ListingEntry[]> {
  const normalized = prefix.replace(/^\/+|\/+$/g, '');
  const target = normalized
    ? shQuote(`${ALIAS}/${s3KeyPath(bucket, normalized)}/`)
    : shQuote(`${ALIAS}/${bucket}`);
  const result = await mcRun(`mc ls --json ${target}`);
  const entries: S3ListingEntry[] = [];
  for (const line of result.stdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    let parsed: { key?: string; type?: string };
    try {
      parsed = JSON.parse(trimmed) as { key?: string; type?: string };
    } catch {
      continue;
    }
    if (!parsed.key || (parsed.type !== 'file' && parsed.type !== 'folder')) continue;
    entries.push({
      name: parsed.key.replace(/\/$/, ''),
      type: parsed.type === 'folder' ? 'folder' : 'file',
    });
  }
  return entries;
}

/** Version folder names directly under `bucket/basePrefix`. */
export async function s3VersionNames(bucket: string, basePrefix: string): Promise<string[]> {
  return (await s3ListChildren(bucket, basePrefix))
    .filter((entry) => entry.type === 'folder')
    .map((entry) => entry.name)
    .sort();
}

export type EncryptionKeyState = {
  configured: boolean;
  activeKeyId: string | null;
  keys: Array<{ id: string; label?: string; status: 'active' | 'retired' | 'compromised' }>;
};

/**
 * Ensure the age vault has an active key, idempotently: when a key is already
 * active it is reused (never generate a new one, which would demote it).
 */
export async function ensureActiveAgeKey(lb: LbClient): Promise<{ id: string; created: boolean }> {
  const state = (await lb.get<EncryptionKeyState>('/api/encryption')).data;
  const active = state.keys?.find((key) => key.status === 'active');
  if (active) return { id: active.id, created: false };

  const created = await lb.post<{ id: string }>('/api/encryption', {
    action: 'generate',
    label: 'lbt-s3',
    currentPassword: LB_PASSWORD,
  });
  return { id: created.data.id, created: true };
}

/** Stop the MinIO service for this compose project (P1-16). */
export async function stopMinio(): Promise<void> {
  await compose(['stop', SERVICES.minio]);
}

/** Start the MinIO service again. */
export async function startMinio(): Promise<void> {
  await compose(['start', SERVICES.minio]);
}

/** Poll MinIO through `mc` until it answers (after a restart). */
export async function waitForMinio(timeoutMs = 90_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last: CommandResult | null = null;
  while (Date.now() < deadline) {
    last = await mcRun(`mc ls ${shQuote(`${ALIAS}/${MINIO.sourceBucket}`)} >/dev/null 2>&1`, {
      allowFailure: true,
    });
    if (last.code === 0) return;
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  throw new Error(
    `MinIO did not come back within ${timeoutMs}ms.\n${last?.output?.trim() ?? '(no output)'}`
  );
}
