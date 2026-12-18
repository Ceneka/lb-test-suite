/**
 * Bro Space (peer) helpers for the E2E suite.
 *
 * Pairing `lb` ↔ `lb-peer` is shared state: every scenario in this group reuses
 * the same pair, guarded by a host-side lock so parallel test files cannot race
 * a re-pair (which rotates the inbound tokens and would revoke the other side).
 *
 * The peer storage layout is read from the *friend* container:
 *   /backups/peers/<our-peer-id-on-the-friend>/<objectKey>
 * The origin only knows its own peer row id, so callers filter by object key
 * (unique per scenario) instead of hardcoding the friend's row id.
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LbClient } from './lb';
import { execInService, LB_PASSWORD, projectName, shQuote, type ServiceName } from './env';

const LB_INTERNAL_URL = 'http://lb:3000';
const PEER_INTERNAL_URL = 'http://lb-peer:3000';
const PEER_STORAGE_ROOT = '/backups/peers';
const PEER_STAGING_ROOT = '/backups/peers-staging';

export type PeerStoredBy = {
  folders: number;
  versions: number;
  bytes: number;
  lastUploadAt: string | null;
};

export type PeerInfo = {
  id: string;
  name: string;
  remoteBaseUrl: string;
  remotePeerId: string | null;
  quotaBytes: number;
  usedBytes: number;
  transport: 'mailbox' | 'direct';
  status: string;
  kind: 'lazybro' | 'lazybackup';
  online: boolean;
  pendingSyncCount?: number;
  pendingBytes?: number;
  remoteUsedBytes: number | null;
  remoteQuotaBytes: number | null;
  remoteLastError: string | null;
  remoteLastSyncAt: string | null;
  storeLimitBytes: number;
  storeLimitCustomBytes: number | null;
  acceptBackups: boolean;
  storedBy?: PeerStoredBy;
};

export type PeersResponse = {
  instanceBaseUrl: string | null;
  peers: PeerInfo[];
  removedPeers: PeerInfo[];
  invites: Array<{ id: string; code: string; label: string; status: string }>;
};

/** `POST /api/peers {action:'recoveryKit'}` returns the kit object, not the text. */
export type RecoveryKitPayload = {
  v: 1;
  peerId: string;
  name: string;
  token: string;
  quotaBytes: number;
  transport: 'mailbox' | 'direct';
  remotePeerId: string | null;
  remoteBaseUrl: string;
  createdAt: string;
};

export type BroPair = {
  /** Peer row on `lb` that points at `lb-peer`. */
  lbSide: PeerInfo;
  /** Peer row on `lb-peer` that points at `lb`. */
  peerSide: PeerInfo;
};

export type PeerArtifact = { peerId: string; objectKey: string };

export type RestoreResponse = {
  success: boolean;
  targetPath?: string;
  volumeName?: string;
  database?: string;
  log?: string;
};

export type RecallRestore = {
  /** 202 for the first attempt (recall queued), 200 when staging was enough. */
  firstStatus: number;
  recallId: string | null;
  response: RestoreResponse;
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeUrl(url: string): string {
  return url.trim().replace(/\/+$/, '').toLowerCase();
}

/** Parse `peer://<peerId>/<objectKey>`. */
export function parsePeerArtifactPath(artifactPath: string | null | undefined): PeerArtifact | null {
  if (!artifactPath) return null;
  const match = /^peer:\/\/([^/]+)\/(.+)$/.exec(artifactPath);
  if (!match?.[1] || !match[2]) return null;
  return { peerId: match[1], objectKey: match[2] };
}

export async function listPeers(client: LbClient): Promise<PeersResponse> {
  return (await client.get<PeersResponse>('/api/peers')).data;
}

/**
 * Pairing is mutually exclusive per instance: two concurrent createInvite /
 * acceptInvite flows rotate the inbound tokens and make the losing worker
 * treat the peer as revoked. The lock is a directory on the host (shared by
 * every Bun test worker); stale locks older than 2 minutes are reclaimed.
 */
export async function withBroLock<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const root = path.join(os.tmpdir(), 'lbt-bro-locks');
  const lock = path.join(root, `${projectName()}-${name}`);
  await fs.mkdir(root, { recursive: true });
  const deadline = Date.now() + 180_000;
  for (;;) {
    try {
      await fs.mkdir(lock);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const stat = await fs.stat(lock).catch(() => null);
      if (stat && Date.now() - stat.mtimeMs > 120_000) {
        await fs.rm(lock, { recursive: true, force: true });
        continue;
      }
      if (Date.now() > deadline) {
        throw new Error(`Timed out waiting for the shared Bro Space ${name} lock`);
      }
      await sleep(250);
    }
  }
  try {
    return await fn();
  } finally {
    await fs.rm(lock, { recursive: true, force: true });
  }
}

async function findPair(lb: LbClient, peer: LbClient): Promise<BroPair | null> {
  const [lbPeers, peerPeers] = await Promise.all([listPeers(lb), listPeers(peer)]);
  const lbSide = lbPeers.peers.find(
    (row) => row.status === 'active' && normalizeUrl(row.remoteBaseUrl) === PEER_INTERNAL_URL
  );
  const peerSide = peerPeers.peers.find(
    (row) => row.status === 'active' && normalizeUrl(row.remoteBaseUrl) === LB_INTERNAL_URL
  );
  return lbSide && peerSide ? { lbSide, peerSide } : null;
}

/**
 * Idempotent lb ↔ lb-peer mailbox pairing. Reuses an existing active pair; only
 * when one side is missing does it set the Instance URLs and run invite/accept.
 */
export async function ensureBroPairing(lb: LbClient, peer: LbClient): Promise<BroPair> {
  return withBroLock('pairing', async () => {
    const existing = await findPair(lb, peer);
    if (existing) return existing;

    await lb.post('/api/peers', { action: 'setBaseUrl', baseUrl: LB_INTERNAL_URL });
    await peer.post('/api/peers', { action: 'setBaseUrl', baseUrl: PEER_INTERNAL_URL });

    const label = `lbt-${projectName()}`;
    const invite = await lb.post<{ inviteCode: string; expiresAt: string }>('/api/peers', {
      action: 'createInvite',
      label: `lb (${label})`,
      quotaGb: 1,
    });
    if (!invite.data.inviteCode) {
      throw new Error(`createInvite returned no inviteCode: ${invite.text}`);
    }
    await peer.post('/api/peers', {
      action: 'acceptInvite',
      inviteCode: invite.data.inviteCode,
      label: `lb-peer (${label})`,
    });

    const paired = await findPair(lb, peer);
    if (!paired) {
      throw new Error(
        'Pairing did not produce an active peer on both sides ' +
          `(lb -> ${PEER_INTERNAL_URL}, lb-peer -> ${LB_INTERNAL_URL})`
      );
    }
    return paired;
  });
}

/** Fresh address of the shared pair (owner controls may have changed). */
export async function refreshPair(lb: LbClient, peer: LbClient): Promise<BroPair> {
  const pair = await findPair(lb, peer);
  if (!pair) throw new Error('lb/lb-peer are no longer paired');
  return pair;
}

/** Ensure an active age key exists (peer destinations always encrypt). */
export async function ensureAgeVault(client: LbClient): Promise<void> {
  // Generating a key demotes the previous active one; serialize the check so
  // parallel test files never create a key each (and never expose a window
  // with no active key to a concurrent run).
  await withBroLock('vault', async () => {
    const status = await client.get<{ configured: boolean; activeKeyId: string | null }>(
      '/api/encryption'
    );
    if (status.data.configured) return;
    await client.post('/api/encryption', {
      action: 'generate',
      label: `lbt-${projectName()}-${Date.now().toString(36)}`,
      currentPassword: LB_PASSWORD,
    });
  });
}

export async function syncNow(
  client: LbClient,
  peerId: string
): Promise<{ ok: boolean; note?: string }> {
  return (await client.post<{ ok: boolean; note?: string }>('/api/peers', {
    action: 'syncNow',
    peerId,
  })).data;
}

/**
 * Wait until the friend pulled the staged object and ACKed it. Drives the
 * friend's mailbox pass with `syncNow` instead of sleeping 45 s.
 */
export async function waitForDelivery(options: {
  client: LbClient;
  peerClient: LbClient;
  friendPeerId: string;
  historyId: string;
  timeoutMs?: number;
}): Promise<Awaited<ReturnType<LbClient['getHistory']>>> {
  const timeoutMs = options.timeoutMs ?? 120_000;
  const deadline = Date.now() + timeoutMs;
  let last: Awaited<ReturnType<LbClient['getHistory']>> | null = null;
  let lastSyncAt = 0;
  let lastSyncNote = '';

  while (Date.now() < deadline) {
    last = await options.client.getHistory(options.historyId);
    const state = last.deliveryState ?? null;
    if (last.deliveryError) {
      throw new Error(
        `Bro delivery failed for history ${options.historyId}: ${last.deliveryError}\n` +
          `--- LazyBackup logOutput ---\n${last.logOutput ?? '(empty)'}`
      );
    }
    if (state === 'failed') {
      throw new Error(
        `Bro delivery state is failed for history ${options.historyId}` +
          (last.mailboxPending ? ' (still pending)' : '')
      );
    }
    if (!last.mailboxPending && state === 'stored') return last;

    if (Date.now() - lastSyncAt > 1_000) {
      lastSyncAt = Date.now();
      try {
        const synced = await syncNow(options.peerClient, options.friendPeerId);
        lastSyncNote = synced.note ?? '';
      } catch (error) {
        lastSyncNote = error instanceof Error ? error.message : String(error);
      }
    }
    await sleep(400);
  }

  throw new Error(
    `Bro delivery did not complete within ${timeoutMs}ms (history ${options.historyId}).\n` +
      `mailboxPending=${String(last?.mailboxPending)} deliveryState=${String(last?.deliveryState)}\n` +
      `last syncNow: ${lastSyncNote || '(none)'}\n` +
      `--- LazyBackup logOutput ---\n${last?.logOutput ?? '(empty)'}`
  );
}

/**
 * Restore a peer artifact. The first call must return 202 (the staging copy is
 * gone after the ACK) and then we drive the friend until the recall is ready.
 */
export async function restoreFromPeerWithRecall(options: {
  client: LbClient;
  peerClient: LbClient;
  friendPeerId: string;
  historyId: string;
  targetPath: string;
  timeoutMs?: number;
}): Promise<RecallRestore> {
  const timeoutMs = options.timeoutMs ?? 120_000;
  const body = { confirm: true, targetPath: options.targetPath, allowRetarget: true };
  const path = `/api/history/${options.historyId}/restore?wait=1`;

  const first = await options.client.post<RestoreResponse & { status?: string; recallId?: string }>(
    path,
    body,
    { allowError: true }
  );
  if (first.status === 200 && first.data.success) {
    return { firstStatus: 200, recallId: null, response: first.data };
  }
  if (first.status !== 202) {
    throw new Error(
      `restore(${options.historyId}) expected 202 (recall) but got ${first.status}: ${first.text.slice(0, 800)}`
    );
  }
  const waiting = first.data as unknown as {
    status?: string;
    recallId?: string;
    message?: string;
  };
  if (waiting.status !== 'waiting' || !waiting.recallId) {
    throw new Error(
      `restore(${options.historyId}) returned 202 without a waiting recall: ${first.text}`
    );
  }

  const deadline = Date.now() + timeoutMs;
  let lastText = first.text;
  let lastSyncNote = '';
  let lastSyncAt = 0;
  while (Date.now() < deadline) {
    if (Date.now() - lastSyncAt > 1_000) {
      lastSyncAt = Date.now();
      try {
        const synced = await syncNow(options.peerClient, options.friendPeerId);
        lastSyncNote = synced.note ?? '';
      } catch (error) {
        lastSyncNote = error instanceof Error ? error.message : String(error);
      }
    }
    await sleep(500);

    const retry = await options.client.post<RestoreResponse>(path, body, { allowError: true });
    lastText = retry.text;
    if (retry.status === 200 && retry.data.success) {
      return { firstStatus: 202, recallId: waiting.recallId, response: retry.data };
    }
    if (retry.status !== 202) {
      throw new Error(
        `restore retry for ${options.historyId} failed with ${retry.status}: ${retry.text.slice(0, 800)}`
      );
    }
  }

  throw new Error(
    `Peer recall did not complete within ${timeoutMs}ms (history ${options.historyId}).\n` +
      `last syncNow: ${lastSyncNote || '(none)'}\nlast response: ${lastText.slice(0, 800)}`
  );
}

/** Run a shell command inside a container and return trimmed stdout. */
async function runInService(
  service: ServiceName | string,
  command: string
): Promise<{ code: number; stdout: string; output: string }> {
  const result = await execInService(service, command, { allowFailure: true });
  return { code: result.code, stdout: result.stdout, output: result.output };
}

async function listFiles(service: ServiceName | string, root: string): Promise<string[]> {
  const result = await runInService(
    service,
    `find ${shQuote(root)} -type f 2>/dev/null | LC_ALL=C sort`
  );
  return result.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

/** Files under the friend's peer namespace whose path ends with `/<objectKey>`. */
export async function peerStoredFiles(
  service: ServiceName | string,
  objectKey: string
): Promise<string[]> {
  const suffix = `/${objectKey.replace(/^\/+/, '')}`;
  return (await listFiles(service, PEER_STORAGE_ROOT)).filter((file) => file.endsWith(suffix));
}

/** Object keys stored under `prefix` (relative to the friend's peer namespace). */
export async function peerStoredKeys(
  service: ServiceName | string,
  prefix: string
): Promise<string[]> {
  const needle = `/${prefix.replace(/^\/+|\/+$/g, '')}/`;
  const files = (await listFiles(service, PEER_STORAGE_ROOT)).filter((file) =>
    file.includes(needle)
  );
  return files
    .map((file) => {
      const relative = file.slice(`${PEER_STORAGE_ROOT}/`.length);
      const slash = relative.indexOf('/');
      return slash >= 0 ? relative.slice(slash + 1) : relative;
    })
    .sort();
}

/** Staged (not yet pulled) files on the origin matching an object key. */
export async function stagingFiles(
  service: ServiceName | string,
  objectKey: string
): Promise<string[]> {
  const suffix = `/${objectKey.replace(/^\/+/, '')}`;
  return (await listFiles(service, PEER_STAGING_ROOT)).filter((file) => file.endsWith(suffix));
}

/** Hex SHA-256 of a file inside a container. */
export async function sha256InService(
  service: ServiceName | string,
  filePath: string
): Promise<string> {
  const result = await runInService(
    service,
    `sha256sum ${shQuote(filePath)} | cut -d' ' -f1`
  );
  if (result.code !== 0) {
    throw new Error(`sha256sum failed in ${service}: ${result.output}`);
  }
  return result.stdout.trim();
}

/** First `bytes` bytes of a file as text (age headers are ASCII). */
export async function fileHead(
  service: ServiceName | string,
  filePath: string,
  bytes = 27
): Promise<string> {
  const result = await runInService(service, `head -c ${bytes} ${shQuote(filePath)}`);
  if (result.code !== 0) {
    throw new Error(`head failed in ${service}: ${result.output}`);
  }
  return result.stdout;
}

/** Input for a path backup to the shared peer. */
export function peerBackupInput(options: {
  name: string;
  sourcePath: string;
  destinationPath: string;
  destinationPeerId: string;
  versioning?: boolean;
  versionsToKeep?: number;
}): Record<string, unknown> {
  return {
    name: options.name,
    sourceKind: 'local',
    destinationKind: 'peer',
    destinationPeerId: options.destinationPeerId,
    sourceType: 'path',
    sourcePath: options.sourcePath,
    destinationPath: options.destinationPath,
    schedule: '0 3 * * *',
    enabled: false,
    enableEncryption: false,
    enableDedup: false,
    deleteExtraneous: false,
    enableVersioning: options.versioning ?? false,
    versionsToKeep: options.versionsToKeep ?? 5,
    enableFileRetention: false,
    retentionMaxAge: 30,
    retentionMaxAgeUnit: 'days',
    retentionMinKeep: 5,
  };
}

/** Unique suffix shared by names/paths inside a scenario. */
export function uniqueSuffix(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * The recovery kit carries the peer's inbound token. This lets a test act as
 * the friend against `/api/peers/store` without guessing secrets.
 */
export function recoveryKitToken(kit: RecoveryKitPayload): string {
  if (!kit.token?.startsWith('lbpeer_')) throw new Error('Recovery kit has no peer token');
  return kit.token;
}

/** Encode a kit object exactly like the UI (`lbrk1.<base64url(json)>`). */
export function encodeRecoveryKitText(kit: RecoveryKitPayload): string {
  return `lbrk1.${Buffer.from(JSON.stringify(kit), 'utf8').toString('base64url')}`;
}
