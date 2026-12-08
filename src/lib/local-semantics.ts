/**
 * Shared plumbing for the "local semantics" scenario group (P0-07, P0-10,
 * P0-16, P1-03, P1-04, P1-06 + pre-backup commands).
 *
 * Everything here runs against the `lb` container and the REST API only:
 * - payload builders for local path and `lazybackup_instance` backups,
 * - a run poller that returns failed runs instead of throwing (so the failure
 *   contract can be asserted),
 * - small in-container filesystem helpers (`stat` inode/links, `touch -d`,
 *   `rm -rf`) used to verify hard links and age-based retention.
 */
import { execInService, shQuote } from './env';
import { parseManifest, type ManifestEntry } from './fixtures';
import type { HistoryEntry, LbClient } from './lb';

export const RUN_TIMEOUT_MS = 240_000;
export const TEST_TIMEOUT_MS = 300_000;

/** Timestamp + random suffix: every test run must own its paths/configs. */
export function uniqueSuffix(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export type LocalPathBackupOptions = {
  name: string;
  sourcePath: string;
  destinationPath: string;
  enableVersioning?: boolean;
  versionsToKeep?: number | null;
  enableFileRetention?: boolean;
  retentionMaxAge?: number;
  retentionMaxAgeUnit?: 'days' | 'months';
  retentionMinKeep?: number;
  deleteExtraneous?: boolean;
  preBackupCommands?: string | null;
  enabled?: boolean;
};

/** Local -> local path backup payload (manual runs; schedule disabled by default). */
export function localPathBackupInput(
  options: LocalPathBackupOptions
): Record<string, unknown> {
  return {
    name: options.name,
    sourceKind: 'local',
    destinationKind: 'local',
    sourceType: 'path',
    sourcePath: options.sourcePath,
    destinationPath: options.destinationPath,
    schedule: '0 3 * * *',
    enabled: options.enabled ?? false,
    enableEncryption: false,
    deleteExtraneous: options.deleteExtraneous ?? false,
    enableVersioning: options.enableVersioning ?? false,
    versionsToKeep: options.versionsToKeep === undefined ? 5 : options.versionsToKeep,
    enableFileRetention: options.enableFileRetention ?? false,
    retentionMaxAge: options.retentionMaxAge ?? 30,
    retentionMaxAgeUnit: options.retentionMaxAgeUnit ?? 'days',
    retentionMinKeep: options.retentionMinKeep ?? 5,
    preBackupCommands: options.preBackupCommands ?? null,
  };
}

export type InstanceBackupOptions = {
  name: string;
  destinationPath: string;
  enableFileRetention?: boolean;
  retentionMaxAge?: number;
  retentionMaxAgeUnit?: 'days' | 'months';
  retentionMinKeep?: number;
  enabled?: boolean;
};

/**
 * Local `lazybackup_instance` backup payload. Unlike database/volume archives
 * (fixed `<db>.sql.gz` / `<volume>.tar.gz` names that each run overwrites), an
 * instance archive is timestamped (`lazybackup-instance-<ts>.tar.gz`), so
 * repeated runs leave several artifact files in one folder — exactly what
 * age-based file retention inspects.
 */
export function instanceBackupInput(options: InstanceBackupOptions): Record<string, unknown> {
  return {
    name: options.name,
    sourceKind: 'local',
    sourceType: 'lazybackup_instance',
    destinationKind: 'local',
    destinationPath: options.destinationPath,
    schedule: '0 3 * * *',
    enabled: options.enabled ?? false,
    enableEncryption: false,
    deleteExtraneous: false,
    enableVersioning: false,
    versionsToKeep: 5,
    enableFileRetention: options.enableFileRetention ?? false,
    retentionMaxAge: options.retentionMaxAge ?? 30,
    retentionMaxAgeUnit: options.retentionMaxAgeUnit ?? 'days',
    retentionMinKeep: options.retentionMinKeep ?? 5,
  };
}

export function artifactPathOf(run: HistoryEntry): string {
  const artifactPath = run.artifactPath;
  if (typeof artifactPath !== 'string' || !artifactPath) {
    throw new Error(
      `Run ${run.id} finished with status ${run.status} but has no artifactPath.\n` +
        `--- LazyBackup logOutput ---\n${run.logOutput ?? '(empty)'}`
    );
  }
  return artifactPath;
}

/** `artifactRemoved` / `artifactRemovedReason` normalized out of the row. */
export function artifactRemoval(run: HistoryEntry): {
  removed: boolean;
  reason: string | null;
} {
  return {
    removed: run.artifactRemoved === true,
    reason:
      typeof run.artifactRemovedReason === 'string' && run.artifactRemovedReason.trim()
        ? run.artifactRemovedReason
        : null,
  };
}

/**
 * Poll a run until it settles and return the row for both outcomes.
 * `LbClient.waitForRun` throws on `failed`; pre-backup / retention scenarios
 * need to assert the failed contract instead.
 */
export async function waitForRunOutcome(
  lb: LbClient,
  historyId: string,
  timeoutMs = RUN_TIMEOUT_MS
): Promise<HistoryEntry> {
  const deadline = Date.now() + timeoutMs;
  let last: HistoryEntry | null = null;
  while (Date.now() < deadline) {
    last = await lb.getHistory(historyId);
    if (last.status === 'success' || last.status === 'failed') return last;
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  throw new Error(
    `Run ${historyId} did not finish within ${timeoutMs}ms ` +
      `(last status: ${last?.status ?? 'never fetched'}).\n` +
      `--- LazyBackup logOutput ---\n${last?.logOutput ?? '(empty)'}`
  );
}

export type FileStat = {
  /** inode number as printed by `stat -c %i`. */
  inode: string;
  /** Hard-link count (`%h`). */
  links: number;
  /** Octal mode (`%a`). */
  mode: string;
  /** Size in bytes (`%s`). */
  size: number;
  /** Raw `'%i %h %a %s'` line, useful in assertion messages. */
  raw: string;
};

/** `stat -c '%i %h %a %s'` for one path inside a service. */
export async function statFile(service: string, filePath: string): Promise<FileStat> {
  const result = await execInService(service, `stat -c '%i %h %a %s' ${shQuote(filePath)}`);
  const raw = result.stdout.trim();
  const [inode, links, mode, size] = raw.split(/\s+/);
  if (!inode || !links || !mode || size === undefined) {
    throw new Error(`Unexpected stat output for ${filePath}: ${JSON.stringify(raw)}`);
  }
  return { inode, links: Number(links), mode, size: Number(size), raw };
}

/**
 * Backdate an in-container path's mtime by `daysAgo` days.
 *
 * The image uses BusyBox `touch`, which cannot parse "6 days ago"; it does
 * accept `-d @<epoch-seconds>`, which is timezone-independent.
 */
export async function backdateMtime(
  service: string,
  target: string,
  daysAgo: number
): Promise<void> {
  const epochSeconds = Math.floor((Date.now() - daysAgo * 24 * 60 * 60 * 1000) / 1000);
  await execInService(service, `touch -d @${epochSeconds} ${shQuote(target)}`);
}

/** Recursively remove a path inside a service (fixtures only: /data, /backups). */
export async function removePath(service: string, target: string): Promise<void> {
  if (!target.startsWith('/') || target === '/' || target.split('/').includes('..')) {
    throw new Error(`Refusing removePath(${JSON.stringify(target)})`);
  }
  await execInService(service, `rm -rf ${shQuote(target)}`);
}

/**
 * `fixtures.manifest` accepts only `/data|/tmp` roots (it guards an `rm -rf`
 * used by `createDataset`). Backups land under `/backups` and some checks read
 * them directly, so this is the same inventory for any absolute root without
 * `..` (still traversal-free).
 */
export async function treeManifest(
  service: string,
  root: string
): Promise<ManifestEntry[]> {
  if (!root.startsWith('/') || root === '/' || root.split('/').includes('..')) {
    throw new Error(
      `treeManifest expects an absolute path without '..', got ${JSON.stringify(root)}`
    );
  }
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
  const result = await execInService(service, script);
  return parseManifest(result.stdout);
}
