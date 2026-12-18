/**
 * Shared plumbing for the server-path scenarios (P0-03…P0-05, P0-08, P1-02,
 * P1-05, P1-15, P1-19).
 *
 * - `createRootServer` registers an SSH endpoint that authenticates with the
 *   suite's generated key and fails loudly when Test connection is not clean.
 * - `pathBackupInput` builds the From→To payload used by every scenario here
 *   (disabled schedule, no encryption/versioning unless asked for).
 * - `treeManifest` is the `fixtures.manifest` inventory without its
 *   `/data|/tmp` safe-root restriction: artifacts land under `/backups`,
 *   which must be compared byte-for-byte too.
 * - `waitForRunOutcome` returns failed runs instead of throwing, so a test can
 *   assert the failure contract (P1-15) without parsing an exception.
 */
import { execInService, shQuote, SSH, testSshPrivateKey, type CommandResult } from './env';
import { parseManifest, type ManifestEntry } from './fixtures';
import type { HistoryEntry, LbClient } from './lb';

export const RUN_TIMEOUT_MS = 240_000;
export const TEST_TIMEOUT_MS = 300_000;

export function uniqueSuffix(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export type RootServer = {
  serverId: string;
  serverName: string;
  keyId: string;
};

/**
 * Create a vault key plus a server row for `host` logging in as `root` with
 * that key, and prove the endpoint can really move files (rsync on the host).
 */
export async function createRootServer(
  lb: LbClient,
  host: string,
  label: string
): Promise<RootServer> {
  const id = uniqueSuffix();
  const key = await lb.createSshKey(`sp-key-${label}-${id}`, await testSshPrivateKey());
  const serverName = `sp-${label}-${id}`;
  const server = await lb.createServer({
    name: serverName,
    host,
    port: SSH.port,
    username: SSH.root.username,
    authType: 'key',
    sshKeyId: key.id,
  });

  const tested = await lb.testServer(server.id);
  if (!tested.success) {
    throw new Error(
      `Test connection to ${host} (${serverName}) failed: ${tested.message ?? 'no message'}`
    );
  }
  if (!tested.rsyncAvailable) {
    throw new Error(
      `${host} reports rsyncAvailable=false; server-path scenarios need rsync on the endpoint.`
    );
  }
  return { serverId: server.id, serverName, keyId: key.id };
}

export type PathBackupOptions = {
  name: string;
  sourceKind: 'local' | 'server';
  sourcePath: string;
  serverId?: string;
  destinationKind: 'local' | 'server';
  destinationPath: string;
  destinationServerId?: string;
  enableVersioning?: boolean;
  versionsToKeep?: number;
  deleteExtraneous?: boolean;
  excludePatterns?: string | null;
};

/** Minimal path backup payload (schedule disabled; run manually with /run). */
export function pathBackupInput(options: PathBackupOptions): Record<string, unknown> {
  const input: Record<string, unknown> = {
    name: options.name,
    sourceKind: options.sourceKind,
    sourceType: 'path',
    sourcePath: options.sourcePath,
    destinationKind: options.destinationKind,
    destinationPath: options.destinationPath,
    schedule: '0 3 * * *',
    enabled: false,
    enableEncryption: false,
    enableDedup: false,
    deleteExtraneous: options.deleteExtraneous ?? false,
    enableVersioning: options.enableVersioning ?? false,
    versionsToKeep: options.versionsToKeep ?? 5,
    enableFileRetention: false,
    retentionMaxAge: 30,
    retentionMaxAgeUnit: 'days',
    retentionMinKeep: 5,
  };
  if (options.sourceKind === 'server') input.serverId = options.serverId ?? null;
  if (options.destinationKind === 'server') {
    input.destinationServerId = options.destinationServerId ?? null;
  }
  if (options.excludePatterns !== undefined) {
    input.excludePatterns = options.excludePatterns;
  }
  return input;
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

/**
 * Ordered inventory of every entry below `root`, identical to
 * `fixtures.manifest` but usable for paths outside `/data` and `/tmp`
 * (`/backups`). `root` must still be absolute and traversal-free.
 */
export async function treeManifest(service: string, root: string): Promise<ManifestEntry[]> {
  if (!root.startsWith('/') || root === '/' || root.split('/').some((s) => s === '..')) {
    throw new Error(`treeManifest expects an absolute path without '..', got ${JSON.stringify(root)}`);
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
  const result: CommandResult = await execInService(service, script);
  return parseManifest(result.stdout);
}

/**
 * Poll a run until `success`/`failed` and return the entry in both cases.
 * `LbClient.waitForRun` throws on failures; P1-15 needs the failed row.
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
