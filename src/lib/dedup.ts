/**
 * Shared plumbing for the deduplicated-storage (`enableDedup`) scenarios.
 *
 * Everything here only talks to the real environment: the REST API for runs
 * and restores, the container filesystems for what actually landed in
 * `/.lazybackup-chunks/`, and MinIO's `mc` client for S3 objects. No
 * LazyBackup source modules are imported.
 */
import { fileHead, syncNow } from './bro';
import { execInService, shQuote } from './env';
import { readTextFile } from './fixtures';
import type { LbClient } from './lb';
import { mcRun } from './s3';

export const CHUNK_STORE_DIR = '.lazybackup-chunks';
export const AGE_HEADER = 'age-encryption.org/v1';
export const DEDUP_NON_NORMALIZED_PATH_MESSAGE =
  'Deduplicated storage requires a normalized destination path for server/S3/peer destinations (no empty, "." or ".." segments)';
export const DEDUP_INSTANCE_MESSAGE =
  'Deduplicated storage is not supported for LazyBackup instance backups';

export type StoreFile = { name: string; path: string };

export type ChunkManifestJson = {
  format: 'lazybackup-chunks';
  version: 2;
  archive: string;
  encoding?: string;
  encryption: 'age' | null;
  store: string;
  packs: string[];
  chunks: string[];
  rawSize?: number;
  contentSha256?: string;
  sealed?: string;
  [key: string]: unknown;
};

export type DedupHistoryEntry = {
  id: string;
  status: string;
  artifactPath?: string | null;
  artifactSha256?: string | null;
  artifactRemoved?: boolean | null;
  artifactRemovedReason?: string | null;
  fileCount?: number | null;
  totalSize?: number | null;
  transferredSize?: number | null;
  mailboxPending?: boolean | null;
  deliveryState?: string | null;
  deliveryError?: string | null;
  deliveryProgress?: { delivered: number; total: number } | null;
  logOutput?: string | null;
  [key: string]: unknown;
};

/** Minimal local path payload with `enableDedup` enabled. */
export function localPathDedupInput(options: {
  name: string;
  sourcePath: string;
  destinationPath: string;
  enableVersioning?: boolean;
  versionsToKeep?: number;
  enableEncryption?: boolean;
  deleteExtraneous?: boolean;
}): Record<string, unknown> {
  return {
    name: options.name,
    sourceKind: 'local',
    destinationKind: 'local',
    sourceType: 'path',
    sourcePath: options.sourcePath,
    destinationPath: options.destinationPath,
    schedule: '0 3 * * *',
    enabled: false,
    enableEncryption: options.enableEncryption ?? false,
    enableDedup: true,
    deleteExtraneous: options.deleteExtraneous ?? false,
    enableVersioning: options.enableVersioning ?? false,
    versionsToKeep: options.versionsToKeep ?? 5,
    enableFileRetention: false,
    retentionMaxAge: 30,
    retentionMaxAgeUnit: 'days',
    retentionMinKeep: 5,
  };
}

export function parseChunkManifestText(text: string, label = 'chunk manifest'): ChunkManifestJson {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`${label}: invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${label}: expected a JSON object`);
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.format !== 'lazybackup-chunks') {
    throw new Error(`${label}: unexpected format ${JSON.stringify(obj.format)}`);
  }
  if (obj.version !== 2) {
    throw new Error(`${label}: unexpected version ${JSON.stringify(obj.version)}`);
  }
  if (!Array.isArray(obj.packs) || !Array.isArray(obj.chunks)) {
    throw new Error(`${label}: packs/chunks must be arrays`);
  }
  if (typeof obj.archive !== 'string' || typeof obj.store !== 'string') {
    throw new Error(`${label}: archive/store must be strings`);
  }
  return parsed as ChunkManifestJson;
}

export async function readChunkManifest(
  service: string,
  manifestPath: string
): Promise<ChunkManifestJson> {
  return parseChunkManifestText(
    await readTextFile(service, manifestPath),
    `${service}:${manifestPath}`
  );
}

/** All regular files under an absolute directory in a service (sorted). */
export async function filesUnder(service: string, root: string): Promise<string[]> {
  const normalized = root.replace(/\/+$/, '') || '/';
  const result = await execInService(
    service,
    `find ${shQuote(normalized)} -type f 2>/dev/null | LC_ALL=C sort`,
    { allowFailure: true }
  );
  return result.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

async function toStoreFiles(paths: string[]): Promise<StoreFile[]> {
  return paths.map((filePath) => ({
    name: filePath.split('/').pop() ?? filePath,
    path: filePath,
  }));
}

/** Pack and index files under `<base>/.lazybackup-chunks/{packs,index}`. */
export async function chunkStoreFiles(
  service: string,
  base: string
): Promise<{ packs: StoreFile[]; indexes: StoreFile[] }> {
  const storeRoot = `${base.replace(/\/+$/, '')}/${CHUNK_STORE_DIR}`;
  const [packs, indexes] = await Promise.all([
    filesUnder(service, `${storeRoot}/packs`),
    filesUnder(service, `${storeRoot}/index`),
  ]);
  return { packs: await toStoreFiles(packs), indexes: await toStoreFiles(indexes) };
}

/** Every `*.chunks.json` manifest below `base` (recursive). */
export async function chunkManifestFiles(service: string, base: string): Promise<string[]> {
  const root = base.replace(/\/+$/, '') || '/';
  const result = await execInService(
    service,
    `find ${shQuote(root)} -type f -name '*.chunks.json' 2>/dev/null | LC_ALL=C sort`,
    { allowFailure: true }
  );
  return result.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

/** First `bytes` of a file in a service (used for gzip/age magic checks). */
export async function filePrefix(
  service: string,
  filePath: string,
  bytes = 21
): Promise<string> {
  return fileHead(service, filePath, bytes);
}

/** Files under `root` whose bytes contain `needle` (base64-free literal grep). */
export async function grepInService(
  service: string,
  needle: string,
  root: string
): Promise<string[]> {
  const result = await execInService(
    service,
    `grep -r -a -F -l ${shQuote(needle)} ${shQuote(root)} 2>/dev/null || true`,
    { allowFailure: true }
  );
  return result.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

/** Overwrite a file in a service with `bytes` of random data. */
export async function writeRandomFile(
  service: string,
  filePath: string,
  bytes: number
): Promise<void> {
  const dir = filePath.slice(0, filePath.lastIndexOf('/')) || '/';
  await execInService(
    service,
    `mkdir -p ${shQuote(dir)} && head -c ${bytes} /dev/urandom > ${shQuote(filePath)}`
  );
}

/** Set every file under `<base>/.lazybackup-chunks` mtime `ageMs` in the past. */
export async function backdateChunkStore(
  service: string,
  base: string,
  ageMs = 2 * 60 * 60 * 1000
): Promise<void> {
  const epoch = Math.floor((Date.now() - ageMs) / 1000);
  const storeRoot = `${base.replace(/\/+$/, '')}/${CHUNK_STORE_DIR}`;
  await execInService(
    service,
    `find ${shQuote(storeRoot)} -type f -exec touch -d @${epoch} {} \\;`
  );
}

/** Read a UTF-8 object from MinIO (via the pinned `mc` helper image). */
export async function s3ObjectText(bucket: string, key: string): Promise<string> {
  const result = await mcRun(
    `mc cat ${shQuote(`lbt/${bucket}/${key.replace(/^\/+/, '')}`)}`
  );
  return result.stdout;
}

export type PeerRestoreResult = {
  firstStatus: number;
  firstBody: Record<string, unknown>;
  firstMessage: string | null;
  recallId: string | null;
  retries: number;
  response: { success: boolean; targetPath?: string; log?: string; [key: string]: unknown };
};

/**
 * Restore a deduplicated Bro Space run: expect the first POST to queue a
 * recall (202 with the `Waiting for <peer> to send X of Y packs` message),
 * then drive the friend's mailbox worker and retry until it succeeds.
 */
export async function restoreFromPeerDedupWithRecall(options: {
  client: LbClient;
  peerClient: LbClient;
  friendPeerId: string;
  historyId: string;
  targetPath: string;
  timeoutMs?: number;
}): Promise<PeerRestoreResult> {
  const timeoutMs = options.timeoutMs ?? 120_000;
  const body = { confirm: true, targetPath: options.targetPath, allowRetarget: true };
  const path = `/api/history/${options.historyId}/restore?wait=1`;

  const first = await options.client.post<Record<string, unknown>>(path, body, {
    allowError: true,
  });
  if (first.status === 200 && first.data.success === true) {
    return {
      firstStatus: 200,
      firstBody: first.data,
      firstMessage: null,
      recallId: null,
      retries: 0,
      response: first.data as PeerRestoreResult['response'],
    };
  }
  if (first.status !== 202) {
    throw new Error(
      `restore(${options.historyId}) expected 202 (dedup pack recalls) but got ${first.status}: ${first.text.slice(0, 800)}`
    );
  }
  const firstBody = first.data;
  const firstMessage = typeof firstBody.message === 'string' ? firstBody.message : null;
  const recallId = typeof firstBody.recallId === 'string' ? firstBody.recallId : null;

  const deadline = Date.now() + timeoutMs;
  let retries = 0;
  let lastText = first.text;
  let lastSync = '';
  while (Date.now() < deadline) {
    try {
      const synced = await syncNow(options.peerClient, options.friendPeerId);
      lastSync = synced.note ?? '';
    } catch (error) {
      lastSync = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
    const retry = await options.client.post<Record<string, unknown>>(path, body, {
      allowError: true,
    });
    retries += 1;
    lastText = retry.text;
    if (retry.status === 200 && retry.data.success === true) {
      return {
        firstStatus: 202,
        firstBody,
        firstMessage,
        recallId,
        retries,
        response: retry.data as PeerRestoreResult['response'],
      };
    }
    if (retry.status !== 202) {
      throw new Error(
        `restore retry for ${options.historyId} failed with ${retry.status}: ${retry.text.slice(0, 800)}`
      );
    }
  }
  throw new Error(
    `Dedup peer recall restore did not complete within ${timeoutMs}ms (history ${options.historyId}).\n` +
      `last syncNow: ${lastSync || '(none)'}\nlast response: ${lastText.slice(0, 800)}`
  );
}
