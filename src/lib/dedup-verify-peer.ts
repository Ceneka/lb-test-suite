/**
 * Shared plumbing for the Bro Space peer verify/repair scenarios (117–121).
 *
 * Mailbox peers (LB ↔ LB and the real LazyBro client) answer on-disk object
 * checks only on a sync pass, so a deep/quick verification stays `waiting`
 * until the friend is driven. These helpers observe that `waiting` state and
 * then drive deterministic sync passes while polling the verification row.
 */
import { peerStoredFiles, sha256InService, stagingFiles, syncNow } from './bro';
import {
  flipFileByte,
  getVerifyRun,
  getVerifySummary,
  sleep,
  startVerify,
  waitFor,
  type BackupVerifySummary,
  type VerifyRunDetail,
} from './dedup-verify';
import {
  CHUNK_STORE_DIR,
  parseChunkManifestText,
  type ChunkManifestJson,
  type DedupHistoryEntry,
} from './dedup';
import {
  baseUrlFor,
  clearBaseUrlCache,
  compose,
  execInService,
  SERVICES,
  shQuote,
} from './env';
import { readTextFile } from './fixtures';
import { LbClient } from './lb';
import { lazyBroReadText, lazyBroSync } from './lazybro';

export type VerifyDrive = () => Promise<unknown>;

export type PeerArtifactRef = { peerId: string; objectKey: string };

/** `peer://<peerId>/<objectKey>` or a clear failure naming the run. */
export function requirePeerArtifact(
  run: Pick<DedupHistoryEntry, 'artifactPath'> | { artifactPath?: unknown },
  label: string
): PeerArtifactRef {
  const artifactPath = typeof run.artifactPath === 'string' ? run.artifactPath : null;
  const match = artifactPath ? /^peer:\/\/([^/]+)\/(.+)$/.exec(artifactPath) : null;
  if (!match?.[1] || !match[2]) {
    throw new Error(`${label} has no peer artifactPath: ${String(run.artifactPath)}`);
  }
  return { peerId: match[1], objectKey: match[2] };
}

export function peerPackObjectKey(prefix: string, packId: string): string {
  return `${prefix.replace(/^\/+|\/+$/g, '')}/${CHUNK_STORE_DIR}/packs/${packId}.pack`;
}

export function peerIndexObjectKey(prefix: string, indexName: string): string {
  return `${prefix.replace(/^\/+|\/+$/g, '')}/${CHUNK_STORE_DIR}/index/${indexName}`;
}

/** Age-encrypted index file name of a peer pack (peer destinations always encrypt). */
export function peerIndexName(packId: string): string {
  return `${packId}.idx.age`;
}

/** The single file a friend stores for an object key (LB ↔ LB peer service). */
export async function requirePeerStoredFile(
  service: string,
  objectKey: string
): Promise<string> {
  const files = await peerStoredFiles(service, objectKey);
  if (files.length !== 1) {
    throw new Error(
      `Expected exactly one stored file for ${objectKey} on ${service}, got ${JSON.stringify(files)}`
    );
  }
  return files[0]!;
}

export async function readPeerManifest(
  service: string,
  objectKey: string
): Promise<{ manifest: ChunkManifestJson; text: string }> {
  const filePath = await requirePeerStoredFile(service, objectKey);
  const text = await readTextFile(service, filePath);
  return { manifest: parseChunkManifestText(text, `${service}:${objectKey}`), text };
}

export async function readLazyBroManifest(
  objectKey: string
): Promise<{ manifest: ChunkManifestJson; text: string }> {
  const text = await lazyBroReadText(objectKey);
  return { manifest: parseChunkManifestText(text, `lazybro:${objectKey}`), text };
}

/** Poll one verification row until it reaches `waiting` (fails fast if it ends first). */
export async function waitForVerifyWaiting(
  lb: LbClient,
  verifyId: string,
  timeoutMs = 120_000
): Promise<VerifyRunDetail> {
  const deadline = Date.now() + timeoutMs;
  let last: VerifyRunDetail | null = null;
  while (Date.now() < deadline) {
    last = await getVerifyRun(lb, verifyId);
    if (last.status === 'waiting') return last;
    if (last.status !== 'running') {
      throw new Error(
        `Verification ${verifyId} finished as ${last.status} without reaching waiting` +
          ` (error=${JSON.stringify(last.errorMessage)})\n--- log ---\n${last.logOutput ?? '(empty)'}`
      );
    }
    await sleep(200);
  }
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for verification ${verifyId} to reach waiting ` +
      `(last status ${last?.status ?? 'unknown'})`
  );
}

/**
 * Run `task` with lb-peer frozen. It syncs by itself every 45 s, so otherwise it
 * can answer pending work while a test still expects it to be `waiting`.
 */
export async function whilePeerPaused<T>(task: () => Promise<T>): Promise<T> {
  await compose(['pause', SERVICES.lbPeer]);
  try {
    return await task();
  } finally {
    await compose(['unpause', SERVICES.lbPeer]);
  }
}

/** Start a verification and wait until the job hands over to the friend (`waiting`). */
export async function startVerifyAndWaitWaiting(
  lb: LbClient,
  configId: string,
  readData: boolean,
  timeoutMs = 120_000
): Promise<{ verifyId: string; waiting: VerifyRunDetail }> {
  return whilePeerPaused(async () => {
    const { verifyId } = await startVerify(lb, configId, readData);
    const waiting = await waitForVerifyWaiting(lb, verifyId, timeoutMs);
    return { verifyId, waiting };
  });
}

/**
 * Wait for a verification row to finish, running `drive` (a friend sync pass)
 * while it stays `running`/`waiting`. Deterministic polling with a deadline.
 */
export async function waitForVerifyTerminalWithSync(
  lb: LbClient,
  verifyId: string,
  drive: VerifyDrive,
  options: { timeoutMs?: number; intervalMs?: number; driveEveryMs?: number } = {}
): Promise<VerifyRunDetail> {
  const timeoutMs = options.timeoutMs ?? 180_000;
  const intervalMs = options.intervalMs ?? 250;
  const driveEveryMs = options.driveEveryMs ?? 600;
  const deadline = Date.now() + timeoutMs;
  let last: VerifyRunDetail | null = null;
  let lastDriveAt = 0;
  let lastDriveError: string | null = null;
  let drives = 0;
  while (Date.now() < deadline) {
    last = await getVerifyRun(lb, verifyId);
    if (last.status !== 'running' && last.status !== 'waiting') return last;
    if (Date.now() - lastDriveAt >= driveEveryMs) {
      lastDriveAt = Date.now();
      try {
        await drive();
        lastDriveError = null;
      } catch (error) {
        lastDriveError = error instanceof Error ? error.message : String(error);
      }
      drives += 1;
    }
    await sleep(intervalMs);
  }
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for verification ${verifyId} to finish ` +
      `(last status ${last?.status ?? 'unknown'}, drives=${drives}, ` +
      `last drive error=${lastDriveError ?? 'none'})\n--- log ---\n${last?.logOutput ?? '(empty)'}`
  );
}

/** Start a verification on a mailbox peer, assert it waits, then drive it to completion. */
export async function verifyMailboxPeerAndWait(
  lb: LbClient,
  configId: string,
  readData: boolean,
  drive: VerifyDrive,
  options: { timeoutMs?: number; waitTimeoutMs?: number } = {}
): Promise<{ waiting: VerifyRunDetail; finished: VerifyRunDetail }> {
  const { verifyId, waiting } = await startVerifyAndWaitWaiting(
    lb,
    configId,
    readData,
    options.waitTimeoutMs
  );
  const finished = await waitForVerifyTerminalWithSync(lb, verifyId, drive, {
    timeoutMs: options.timeoutMs,
  });
  return { waiting, finished };
}

/** Drive a full LB friend's mailbox pass (lb-peer calls our lb). */
export function mailboxDrive(peer: LbClient, friendPeerId: string): VerifyDrive {
  return async () => {
    await syncNow(peer, friendPeerId);
  };
}

/** Drive the real LazyBro client's sync pass. */
export function lazyBroDrive(): VerifyDrive {
  return async () => {
    await lazyBroSync();
  };
}

/** Run friend sync passes until `condition` is true (e.g. file deleted/re-uploaded). */
export async function drivePeerSyncUntil(options: {
  peer: LbClient;
  friendPeerId: string;
  condition: () => Promise<boolean>;
  label: string;
  timeoutMs?: number;
}): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 120_000;
  const deadline = Date.now() + timeoutMs;
  let lastNote = '';
  let lastError: string | null = null;
  while (Date.now() < deadline) {
    if (await options.condition()) return;
    try {
      const result = await syncNow(options.peer, options.friendPeerId);
      lastNote = result.note ?? '';
      lastError = null;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await sleep(300);
  }
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for ${options.label} ` +
      `(last syncNow note=${JSON.stringify(lastNote)}, error=${lastError ?? 'none'})`
  );
}

/** Run LazyBro sync passes until `condition` is true. */
export async function driveLazyBroSyncUntil(options: {
  condition: () => Promise<boolean>;
  label: string;
  timeoutMs?: number;
}): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 120_000;
  const deadline = Date.now() + timeoutMs;
  let lastError: string | null = null;
  while (Date.now() < deadline) {
    if (await options.condition()) return;
    try {
      const result = await lazyBroSync();
      lastError = result.sync?.lastError ?? null;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await sleep(300);
  }
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for ${options.label} ` +
      `(last lazybro sync error=${lastError ?? 'none'})`
  );
}

/**
 * Wait for the automatic after-run verification started by a successful backup
 * (triggered when history rows are marked damaged), driving friend sync passes
 * while the check waits for the friend.
 */
export async function waitForAfterRunVerifyWithDrive(
  lb: LbClient,
  configId: string,
  options: { excludeIds?: readonly string[]; drive: VerifyDrive; timeoutMs?: number }
): Promise<VerifyRunDetail> {
  const exclude = new Set(options.excludeIds ?? []);
  const timeoutMs = options.timeoutMs ?? 180_000;
  const deadline = Date.now() + timeoutMs;
  let lastDriveAt = 0;
  let lastDriveError: string | null = null;
  let lastSummary: BackupVerifySummary | null = null;
  while (Date.now() < deadline) {
    const summary = await getVerifySummary(lb, configId);
    lastSummary = summary;
    const candidate = summary.runs.find(
      (run) => run.triggeredBy === 'after-run' && !exclude.has(run.id)
    );
    if (candidate && candidate.status !== 'running' && candidate.status !== 'waiting') {
      return getVerifyRun(lb, candidate.id);
    }
    if (Date.now() - lastDriveAt >= 600) {
      lastDriveAt = Date.now();
      try {
        await options.drive();
        lastDriveError = null;
      } catch (error) {
        lastDriveError = error instanceof Error ? error.message : String(error);
      }
    }
    await sleep(250);
  }
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for the after-run verification of ${configId} ` +
      `(runs=${JSON.stringify(lastSummary?.runs.map((run) => ({ id: run.id, status: run.status, by: run.triggeredBy })) ?? [])}, ` +
      `drive error=${lastDriveError ?? 'none'})`
  );
}

/** Flip one byte in a pack on a friend's disk and keep the size identical. */
export async function corruptPeerPack(
  service: string,
  packPath: string
): Promise<{ offset: number; before: number; after: number; size: number }> {
  return flipFileByte(service, packPath);
}

/** SHA-256 of a file inside a service container (peer/LazyBro objects). */
export async function fileSha256InService(service: string, filePath: string): Promise<string> {
  return sha256InService(service, filePath);
}

/** True when no staged copy of `objectKey` remains on the origin (`lb`). */
export async function stagedOnOriginGone(objectKey: string): Promise<boolean> {
  return (await stagingFiles(SERVICES.lb, objectKey)).length === 0;
}

/**
 * Change the sender's peer transport in the lb SQLite DB (the public API only
 * creates mailbox pairs). Tests restore the original value in `finally`.
 */
export async function setPeerTransportInLb(
  peerId: string,
  transport: 'mailbox' | 'direct'
): Promise<void> {
  if (!/^[A-Za-z0-9_-]+$/.test(peerId)) {
    throw new Error(`Refusing unsafe peer id ${JSON.stringify(peerId)}`);
  }
  if (transport !== 'mailbox' && transport !== 'direct') {
    throw new Error(`Invalid transport ${JSON.stringify(transport)}`);
  }
  const sql = `PRAGMA busy_timeout=5000; UPDATE peers SET transport = '${transport}' WHERE id = '${peerId}';`;
  await execInService(SERVICES.lb, `sqlite3 /app/data/data.db ${shQuote(sql)}`);
}

/**
 * Restart the lb container and return a freshly logged-in client on its URL
 * (the ephemeral published port can change on restart, so re-discover it).
 */
export async function restartLbService(timeoutMs = 180_000): Promise<LbClient> {
  await compose(['restart', 'lb']);
  clearBaseUrlCache('lb');
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  let baseUrl = '';
  while (Date.now() < deadline) {
    try {
      clearBaseUrlCache('lb');
      baseUrl = await baseUrlFor('lb');
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) break;
      lastError = new Error(`HTTP ${res.status}`);
    } catch (error) {
      lastError = error;
    }
    await sleep(200);
  }
  if (!baseUrl) {
    throw new Error(`lb did not become healthy after restart: ${String(lastError)}`);
  }
  const healthDeadline = Date.now() + Math.max(1000, deadline - Date.now());
  let healthy = false;
  while (Date.now() < healthDeadline) {
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) {
        healthy = true;
        break;
      }
      lastError = new Error(`HTTP ${res.status}`);
    } catch (error) {
      lastError = error;
    }
    await sleep(200);
  }
  if (!healthy) {
    throw new Error(`Timed out waiting for ${baseUrl}/api/health: ${String(lastError)}`);
  }
  const client = new LbClient(baseUrl);
  await waitFor(
    async () => {
      try {
        await client.bootstrap();
        return true;
      } catch {
        return false;
      }
    },
    { timeoutMs: 60_000, intervalMs: 500, label: 'lb auth after restart' }
  );
  return client;
}
