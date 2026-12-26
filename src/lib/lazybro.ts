/**
 * Real LazyBro client helpers for the E2E suite.
 *
 * LazyBro (LazyBackup's outbound-only `bro/` agent) binds 127.0.0.1 inside its
 * compose service, so every local API call runs *inside* the container through
 * `docker compose exec` with shell + curl (the slim runtime image has no Bun):
 * the request reads the local API token from `/data/config.json` and sends the
 * headers `validateLocalControlRequest` requires (token plus CSRF/content-type
 * on mutations).
 *
 * The service is shared by scenarios 98 and 99. Every scenario that calls the
 * local API or stops/starts the container serializes through
 * {@link withLazyBroLock}; pairing additionally goes through the suite's
 * shared Bro Space pairing lock (`withBroLock('pairing')`).
 *
 * LazyBro stores friend objects under `<shareDir>/objects/<objectKey>` as-is
 * (see `objectFilePath` in `bro/src/db.ts`); `/share` is the share volume.
 */
import {
  fileHead,
  listPeers,
  sha256InService,
  withBroLock,
  type PeerInfo,
  type RecallRestore,
  type RestoreResponse,
} from './bro';
import type { PeerRestoreResult } from './dedup';
import { compose, execInService, projectName, serviceLogs, SERVICES, shQuote } from './env';
import { readTextFile } from './fixtures';
import type { HistoryEntry, LbClient } from './lb';

export const LB_INTERNAL_URL = 'http://lb:3000';
export const LAZYBRO_CONFIG_PATH = '/data/config.json';
export const LAZYBRO_OBJECTS_ROOT = '/share/objects';
export const LAZYBRO_DATA_DIR = '/data';
export const LAZYBRO_SHARE_DIR = '/share';
export const LAZYBRO_PORT = 3789;

export type LazyBroConfigFile = {
  dataDir: string;
  shareDir: string;
  port: number;
  label: string;
  pollIntervalMs: number;
  hostBaseUrl: string | null;
  outboundToken: string | null;
  localPeerId: string | null;
  remotePeerId: string | null;
  remoteLabel: string | null;
  quotaBytes: number;
  clientId: string;
  localApiToken: string;
  [key: string]: unknown;
};

export type LazyBroObject = { key: string; size: number; mtime: string };

export type LazyBroSyncStatus = {
  lastPingAt: string | null;
  lastSyncAt: string | null;
  lastError: string | null;
  hostReachable: boolean;
  authRevoked: boolean;
  needsAttention: boolean;
  pendingPulls: number;
  pendingRecalls: number;
  usedBytes: number;
  quotaBytes: number;
  consecutiveFailures: number;
  nextAttemptAt: string | null;
  activity: { kind: string; [key: string]: unknown };
};

export type LazyBroStatus = {
  version: string;
  logPath: string;
  config: {
    shareDir: string;
    label: string;
    hostBaseUrl: string | null;
    remoteLabel: string | null;
    quotaBytes: number;
    hostStoreLimitBytes: number | null;
    hostAcceptBackups: boolean | null;
    hostStoredBytes: number;
    pollIntervalMs: number;
    maxTransferKBps: number;
    port: number;
    [key: string]: unknown;
  };
  sync: LazyBroSyncStatus;
  objects: LazyBroObject[];
  [key: string]: unknown;
};

export type LazyBroSyncResponse = { ok: boolean; sync: LazyBroSyncStatus };

export type LazyBroDeliveryHistory = HistoryEntry & {
  mailboxPending?: boolean | null;
  deliveryProgress?: { delivered: number; total: number } | null;
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Host-side lock shared by every scenario that touches the LazyBro service. */
export function withLazyBroLock<T>(fn: () => Promise<T>): Promise<T> {
  return withBroLock('lazybro', fn);
}

type LocalApiRaw = { status: number; text: string };

const LOCAL_API_SCRIPT = `
set -eu
tok=$(sed -n 's/^  "localApiToken": "\\([^"]*\\)".*/\\1/p' /data/config.json)
port=$(sed -n 's/^  "port": \\([0-9][0-9]*\\).*/\\1/p' /data/config.json)
case "$port" in ''|0) port=${LAZYBRO_PORT} ;; esac
body=$(mktemp /tmp/lbt-lazybro-body.XXXXXX)
status=$(mktemp /tmp/lbt-lazybro-status.XXXXXX)
request=$(mktemp /tmp/lbt-lazybro-request.XXXXXX)
trap 'rm -f "$body" "$status" "$request"' EXIT
set -- -sS -o "$body" -w '%{http_code}' -H "X-LazyBro-Token: $tok"
if [ "$LBT_LAZYBRO_METHOD" != GET ]; then
  printf '%s' "$LBT_LAZYBRO_BODY" > "$request"
  set -- "$@" -X "$LBT_LAZYBRO_METHOD" -H 'X-LazyBro-CSRF: 1' -H 'Content-Type: application/json' --data-binary "@$request"
fi
code=0
curl "$@" "http://127.0.0.1:$port$LBT_LAZYBRO_PATH" > "$status" || code=$?
if [ "$code" -ne 0 ]; then exit "$code"; fi
printf '%s\\n' "$(cat "$status")"
cat "$body"
`;

async function lazyBroRequestRaw(
  method: 'GET' | 'POST',
  apiPath: string,
  body?: unknown,
  service: string = SERVICES.lazybro
): Promise<LocalApiRaw> {
  if (!apiPath.startsWith('/api/')) {
    throw new Error(`Refusing non-API LazyBro path ${JSON.stringify(apiPath)}`);
  }
  const result = await execInService(service, LOCAL_API_SCRIPT, {
    allowFailure: true,
    env: {
      LBT_LAZYBRO_METHOD: method,
      LBT_LAZYBRO_PATH: apiPath,
      LBT_LAZYBRO_BODY: body === undefined ? '' : JSON.stringify(body),
    },
  });
  if (result.code !== 0) {
    throw new Error(
      `LazyBro API ${method} ${apiPath} failed inside the container (exit ${result.code}): ` +
        `${result.output.trim().slice(0, 800)}`
    );
  }
  const stdout = result.stdout;
  const newline = stdout.indexOf('\n');
  if (newline === -1) {
    throw new Error(
      `LazyBro API ${method} ${apiPath} returned an unreadable envelope: ${stdout.slice(0, 500)}`
    );
  }
  const status = Number(stdout.slice(0, newline).trim());
  const text = stdout.slice(newline + 1);
  if (!Number.isInteger(status) || status < 100 || status > 599) {
    throw new Error(
      `LazyBro API ${method} ${apiPath} returned an unexpected status: ${stdout.slice(0, 500)}`
    );
  }
  return { status, text };
}

async function lazyBroRequest<T>(
  method: 'GET' | 'POST',
  apiPath: string,
  body?: unknown,
  service: string = SERVICES.lazybro
): Promise<T> {
  const raw = await lazyBroRequestRaw(method, apiPath, body, service);
  if (raw.status < 200 || raw.status >= 300) {
    throw new Error(
      `LazyBro API ${method} ${apiPath} -> HTTP ${raw.status}: ${raw.text.slice(0, 500)}`
    );
  }
  return (raw.text ? JSON.parse(raw.text) : null) as T;
}

export async function lazyBroHealth(service: string = SERVICES.lazybro): Promise<boolean> {
  try {
    const raw = await lazyBroRequestRaw('GET', '/api/health', undefined, service);
    if (raw.status !== 200) return false;
    const body = JSON.parse(raw.text) as { ok?: unknown };
    return body?.ok === true;
  } catch {
    return false;
  }
}

export async function lazyBroStatus(service: string = SERVICES.lazybro): Promise<LazyBroStatus> {
  return lazyBroRequest<LazyBroStatus>('GET', '/api/status', undefined, service);
}

/** Read the LazyBro data-dir config (includes pairing ids and the local API token). */
export async function lazyBroConfig(service: string = SERVICES.lazybro): Promise<LazyBroConfigFile> {
  const result = await execInService(service, `cat ${shQuote(LAZYBRO_CONFIG_PATH)}`);
  const parsed = JSON.parse(result.stdout) as LazyBroConfigFile;
  if (!parsed || typeof parsed !== 'object' || typeof parsed.localApiToken !== 'string') {
    throw new Error(`LazyBro config at ${LAZYBRO_CONFIG_PATH} is malformed`);
  }
  return parsed;
}

/** Disconnect like the UI's button: tells the host, then deletes everything stored for it. */
export async function unpairLazyBro(service: string = SERVICES.lazybro): Promise<void> {
  await lazyBroRequest('POST', '/api/unpair', { confirm: true }, service);
}

export type LazyBroJob = {
  jobId: string;
  state: 'queued' | 'running' | 'done' | 'failed';
  error: string | null;
  code: string | null;
  warnings: string[];
};

/** Start one of LazyBro's own backup/restore jobs (`/api/own/…`) and wait for it. */
export async function lazyBroOwnJob(apiPath: string, body: unknown): Promise<LazyBroJob> {
  const { jobId } = await lazyBroRequest<{ jobId: string }>('POST', apiPath, body);
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    const job = await lazyBroRequest<LazyBroJob>('GET', `/api/own/jobs/${jobId}`);
    if (job.state === 'done' || job.state === 'failed') return job;
    await sleep(250);
  }
  throw new Error(`LazyBro job ${jobId} did not finish\n${await serviceLogs(SERVICES.lazybro, 80)}`);
}

export async function lazyBroOwnGet<T>(apiPath: string): Promise<T> {
  return lazyBroRequest<T>('GET', apiPath);
}

export async function lazyBroOwnPost<T>(apiPath: string, body: unknown): Promise<T> {
  return lazyBroRequest<T>('POST', apiPath, body);
}

/** Trigger a sync pass and wait for it to finish (single-flight on the LazyBro side). */
export async function lazyBroSync(service: string = SERVICES.lazybro): Promise<LazyBroSyncResponse> {
  return lazyBroRequest<LazyBroSyncResponse>('POST', '/api/sync', undefined, service);
}

export async function waitForLazyBro(timeoutMs = 60_000, service: string = SERVICES.lazybro): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await lazyBroHealth(service)) return;
    await sleep(300);
  }
  throw new Error(
    `LazyBro did not become healthy within ${timeoutMs}ms.\n` +
      `--- lazybro log ---\n${await serviceLogs(service, 100)}`
  );
}

/**
 * Stop the LazyBro container so mailbox runs stay in `waiting` until a test
 * starts it again. Only call while holding {@link withLazyBroLock}.
 */
export async function stopLazyBro(service: string = SERVICES.lazybro): Promise<void> {
  await compose(['stop', service]);
}

/** Start a stopped LazyBro container and wait for its local API to answer. */
export async function startLazyBro(timeoutMs = 60_000, service: string = SERVICES.lazybro): Promise<void> {
  await compose(['start', service]);
  await waitForLazyBro(timeoutMs, service);
}

/** Start LazyBro only when its local API is not answering (e.g. after a failure). */
export async function ensureLazyBroStarted(timeoutMs = 60_000, service: string = SERVICES.lazybro): Promise<void> {
  if (await lazyBroHealth(service)) return;
  await startLazyBro(timeoutMs, service);
}

function normalizeUrl(url: string | null | undefined): string {
  return (url ?? '').trim().replace(/\/+$/, '').toLowerCase();
}

async function findLazyBroPeer(lb: LbClient, localPeerId?: string | null): Promise<PeerInfo | null> {
  const { peers } = await listPeers(lb);
  const active = peers.filter((row) => row.kind === 'lazybro' && row.status === 'active');
  if (localPeerId) {
    return active.find((row) => row.remotePeerId === localPeerId) ?? null;
  }
  return active[0] ?? null;
}

/**
 * Idempotent pairing of `lb` with the real LazyBro client: set lb's internal
 * URL, create an invite on lb, `POST /api/pair` on LazyBro, then find the
 * active LazyBro peer row on lb. Serialized under the existing pairing lock.
 */
export async function pairLazyBro(
  lb: LbClient,
  options: { service?: string; hostBaseUrl?: string; label?: string } = {}
): Promise<PeerInfo> {
  const service = options.service ?? SERVICES.lazybro;
  const hostBaseUrl = options.hostBaseUrl ?? LB_INTERNAL_URL;
  return withBroLock(service === SERVICES.lazybro ? 'pairing' : `pairing-${service}`, async () => {
    const current = await lazyBroConfig(service).catch(() => null);
    if (current?.localPeerId && normalizeUrl(current.hostBaseUrl) === normalizeUrl(hostBaseUrl)) {
      const existing = await findLazyBroPeer(lb, current.localPeerId);
      if (existing) return existing;
    }

    await lb.post('/api/peers', { action: 'setBaseUrl', baseUrl: hostBaseUrl });
    const label = options.label ?? `lazybro-${projectName()}`;
    const invite = await lb.post<{ inviteCode?: string; expiresAt?: string }>('/api/peers', {
      action: 'createInvite',
      label: `lb (${label})`,
      quotaGb: 1,
    });
    if (!invite.data.inviteCode) {
      throw new Error(`createInvite returned no inviteCode: ${invite.text.slice(0, 500)}`);
    }
    await lazyBroRequest<{ ok?: boolean; remoteLabel?: string }>(
      'POST',
      '/api/pair',
      { inviteCode: invite.data.inviteCode, label },
      service
    );

    const pairedConfig = await lazyBroConfig(service);
    const peer = pairedConfig.localPeerId
      ? await findLazyBroPeer(lb, pairedConfig.localPeerId)
      : null;
    if (!peer) {
      const peers = (await listPeers(lb)).peers.map((row) => ({
        id: row.id,
        name: row.name,
        kind: row.kind,
        status: row.status,
        remoteBaseUrl: row.remoteBaseUrl,
        remotePeerId: row.remotePeerId,
      }));
      throw new Error(
        'Pairing LazyBro did not produce an active LazyBro peer on lb ' +
          `(localPeerId=${String(pairedConfig.localPeerId)}, hostBaseUrl=${String(pairedConfig.hostBaseUrl)}). ` +
          `Peers: ${JSON.stringify(peers)}\n--- lazybro log ---\n${await serviceLogs(service, 80)}`
      );
    }
    return peer;
  });
}

/** All object keys stored under the share dir's `objects/` root (relative keys). */
export async function lazyBroStoredKeys(prefix?: string): Promise<string[]> {
  const result = await execInService(
    SERVICES.lazybro,
    `find ${shQuote(LAZYBRO_OBJECTS_ROOT)} -type f 2>/dev/null | LC_ALL=C sort`,
    { allowFailure: true }
  );
  const root = `${LAZYBRO_OBJECTS_ROOT}/`;
  const keys = result.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((filePath) =>
      filePath.startsWith(root) ? filePath.slice(root.length) : filePath
    );
  if (!prefix) return keys;
  const normalized = prefix.replace(/^\/+|\/+$/g, '');
  if (!normalized) return keys;
  return keys.filter(
    (key) => key === normalized || key.startsWith(`${normalized}/`)
  );
}

/** Object keys stored under `prefix` whose keys end with `/` + objectKey suffix. */

export function lazyBroObjectPath(objectKey: string): string {
  return `${LAZYBRO_OBJECTS_ROOT}/${objectKey.replace(/^\/+/, '')}`;
}

export async function lazyBroReadText(objectKey: string): Promise<string> {
  return readTextFile(SERVICES.lazybro, lazyBroObjectPath(objectKey));
}

export async function lazyBroFileHead(objectKey: string, bytes = 27): Promise<string> {
  return fileHead(SERVICES.lazybro, lazyBroObjectPath(objectKey), bytes);
}

export async function lazyBroSha256(objectKey: string): Promise<string> {
  return sha256InService(SERVICES.lazybro, lazyBroObjectPath(objectKey));
}

/** Files under the LazyBro share dir whose bytes contain `needle` (literal). */
export async function lazyBroGrep(
  needle: string,
  root: string = LAZYBRO_OBJECTS_ROOT
): Promise<string[]> {
  const result = await execInService(
    SERVICES.lazybro,
    `grep -r -a -F -l ${shQuote(needle)} ${shQuote(root)} 2>/dev/null || true`,
    { allowFailure: true }
  );
  return result.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

/**
 * Wait until a staged Bro run is delivered to LazyBro, driving `POST /api/sync`
 * on the client instead of waiting for its 45 s poll timer.
 */
export async function waitForLazyBroDelivery(options: {
  client: LbClient;
  historyId: string;
  timeoutMs?: number;
  service?: string;
}): Promise<LazyBroDeliveryHistory> {
  const service = options.service ?? SERVICES.lazybro;
  const timeoutMs = options.timeoutMs ?? 120_000;
  const deadline = Date.now() + timeoutMs;
  let last: LazyBroDeliveryHistory | null = null;
  let lastSyncAt = 0;
  let lastSyncNote = '';

  while (Date.now() < deadline) {
    last = await options.client.getHistory(options.historyId);
    const state = last.deliveryState ?? null;
    if (last.deliveryError) {
      throw new Error(
        `LazyBro delivery failed for history ${options.historyId}: ${last.deliveryError}\n` +
          `--- LazyBackup logOutput ---\n${last.logOutput ?? '(empty)'}`
      );
    }
    if (state === 'failed') {
      throw new Error(
        `LazyBro delivery state is failed for history ${options.historyId}` +
          (last.mailboxPending ? ' (still pending)' : '')
      );
    }
    if (!last.mailboxPending && state === 'stored') return last;

    if (Date.now() - lastSyncAt > 750) {
      lastSyncAt = Date.now();
      try {
        const synced = await lazyBroSync(service);
        lastSyncNote = synced.sync?.lastError ?? synced.sync?.lastSyncAt ?? '';
      } catch (error) {
        lastSyncNote = error instanceof Error ? error.message : String(error);
      }
    }
    await sleep(300);
  }

  throw new Error(
    `LazyBro delivery did not complete within ${timeoutMs}ms (history ${options.historyId}).\n` +
      `mailboxPending=${String(last?.mailboxPending)} deliveryState=${String(last?.deliveryState)}\n` +
      `last sync: ${lastSyncNote || '(none)'}\n` +
      `--- LazyBackup logOutput ---\n${last?.logOutput ?? '(empty)'}\n` +
      `--- lazybro log ---\n${await serviceLogs(service, 100)}`
  );
}

/**
 * Restore a plain peer artifact from LazyBro: the first call queues a recall
 * (202 + recallId), then we drive LazyBro sync passes until the retried
 * restore succeeds (200).
 */
export async function restoreFromLazyBroWithRecall(options: {
  client: LbClient;
  historyId: string;
  targetPath: string;
  timeoutMs?: number;
}): Promise<RecallRestore> {
  const timeoutMs = options.timeoutMs ?? 120_000;
  const body = { confirm: true, targetPath: options.targetPath, allowRetarget: true };
  const apiPath = `/api/history/${options.historyId}/restore?wait=1`;

  const first = await options.client.post<
    RestoreResponse & { status?: string; recallId?: string }
  >(apiPath, body, { allowError: true });
  if (first.status === 200 && first.data.success) {
    return { firstStatus: 200, recallId: null, response: first.data };
  }
  if (first.status !== 202) {
    throw new Error(
      `restore(${options.historyId}) expected 202 (LazyBro recall) but got ${first.status}: ` +
        `${first.text.slice(0, 800)}`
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
  while (Date.now() < deadline) {
    try {
      const synced = await lazyBroSync();
      lastSyncNote = synced.sync?.lastError ?? '';
    } catch (error) {
      lastSyncNote = error instanceof Error ? error.message : String(error);
    }
    await sleep(400);

    const retry = await options.client.post<RestoreResponse>(apiPath, body, { allowError: true });
    lastText = retry.text;
    if (retry.status === 200 && retry.data.success) {
      return { firstStatus: 202, recallId: waiting.recallId, response: retry.data };
    }
    if (retry.status !== 202) {
      throw new Error(
        `restore retry for ${options.historyId} failed with ${retry.status}: ` +
          `${retry.text.slice(0, 800)}`
      );
    }
  }

  throw new Error(
    `LazyBro recall did not complete within ${timeoutMs}ms (history ${options.historyId}).\n` +
      `last sync: ${lastSyncNote || '(none)'}\nlast response: ${lastText.slice(0, 800)}\n` +
      `--- lazybro log ---\n${await serviceLogs('lazybro', 100)}`
  );
}

/**
 * Restore a deduplicated Bro run from LazyBro. Mirrors
 * `restoreFromPeerDedupWithRecall` (src/lib/dedup.ts) but drives LazyBro's
 * `POST /api/sync` to answer the queued pack recalls.
 */
export async function restoreFromLazyBroDedupWithRecall(options: {
  client: LbClient;
  historyId: string;
  targetPath: string;
  timeoutMs?: number;
}): Promise<PeerRestoreResult> {
  const timeoutMs = options.timeoutMs ?? 120_000;
  const body = { confirm: true, targetPath: options.targetPath, allowRetarget: true };
  const apiPath = `/api/history/${options.historyId}/restore?wait=1`;

  const first = await options.client.post<Record<string, unknown>>(apiPath, body, {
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
      `restore(${options.historyId}) expected 202 (dedup pack recalls) but got ${first.status}: ` +
        `${first.text.slice(0, 800)}`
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
      const synced = await lazyBroSync();
      lastSync = synced.sync?.lastError ?? '';
    } catch (error) {
      lastSync = error instanceof Error ? error.message : String(error);
    }
    await sleep(400);
    const retry = await options.client.post<Record<string, unknown>>(apiPath, body, {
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
        `restore retry for ${options.historyId} failed with ${retry.status}: ` +
          `${retry.text.slice(0, 800)}`
      );
    }
  }
  throw new Error(
    `LazyBro dedup pack recall restore did not complete within ${timeoutMs}ms ` +
      `(history ${options.historyId}).\nlast sync: ${lastSync || '(none)'}\n` +
      `last response: ${lastText.slice(0, 800)}\n--- lazybro log ---\n${await serviceLogs('lazybro', 100)}`
  );
}
