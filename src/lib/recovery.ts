/**
 * Helpers for the disaster-recovery scenarios (140–142): dedicated LazyBackup
 * instance lifecycle (compose service remove/recreate/restart + project volume
 * cleanup), `/api/recovery` calls and driving a real LazyBro's sync pass.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { LbClient } from './lb';
import {
  baseUrlFor,
  clearBaseUrlCache,
  compose,
  projectName,
  publishedPort,
  SERVICES,
  waitForHttp,
} from './env';
import { lazyBroSync } from './lazybro';

const execFileAsync = promisify(execFile);

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitFor<T>(
  check: () => Promise<T | null | undefined | false>,
  options: { timeoutMs?: number; intervalMs?: number; label: string }
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 120_000;
  const intervalMs = options.intervalMs ?? 500;
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(intervalMs);
  }
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for ${options.label}` +
      (lastError ? ` (last error: ${String(lastError)})` : '')
  );
}

/** Fresh LbClient for a compose LazyBackup service (clears cached port). */
export async function serviceClient(service: string): Promise<LbClient> {
  clearBaseUrlCache(service);
  const url = await baseUrlFor(service);
  return new LbClient(url);
}

/** Wait until a LazyBackup compose service answers `/api/health`. */
export async function waitForServiceHealth(service: string, timeoutMs = 180_000): Promise<void> {
  clearBaseUrlCache(service);
  const url = await baseUrlFor(service);
  await waitForHttp(`${url}/api/health`, timeoutMs);
}

/** Wait until a container's compose healthcheck is healthy. */
export async function waitForContainerHealthy(service: string, timeoutMs = 180_000): Promise<void> {
  await waitFor(
    async () => {
      const id = (await compose(['ps', '-aq', service], { allowFailure: true })).stdout.trim();
      if (!id) return false;
      const res = await execFileAsync('docker', [
        'inspect',
        '-f',
        '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}',
        id,
      ]).catch(() => ({ stdout: '' }));
      return res.stdout.trim() === 'healthy';
    },
    { timeoutMs, intervalMs: 1_000, label: `compose service ${service} to be healthy` }
  );
}

/**
 * Remove one named volume belonging to this compose project. Refuses any
 * volume whose compose labels do not match this project and volume key.
 */
export async function removeProjectVolume(key: string): Promise<void> {
  const name = `${projectName()}_${key}`;
  const inspect = await execFileAsync('docker', [
    'volume',
    'inspect',
    name,
    '--format',
    '{{index .Labels "com.docker.compose.project"}} {{index .Labels "com.docker.compose.volume"}}',
  ]).catch(() => ({ stdout: '' }));
  const [project, volumeKey] = inspect.stdout.trim().split(/\s+/);
  if (project !== projectName() || volumeKey !== key) {
    // Already gone (or not ours): never remove an unverified volume.
    if (!inspect.stdout.trim()) return;
    throw new Error(
      `Refusing to remove volume ${name}: labels are project=${project ?? ''} volume=${volumeKey ?? ''}`
    );
  }
  await execFileAsync('docker', ['volume', 'rm', '-f', name]);
}

/**
 * Destroy a compose LazyBackup container and its data volume(s), then start a
 * fresh empty container with the same service name/hostname. Used to simulate
 * losing an instance completely in the recovery-kit drill.
 */
export async function recreateService(
  service: string,
  volumesToRemove: string[] = [],
  options: { waitHttp?: boolean } = {}
): Promise<void> {
  await compose(['rm', '-sf', service], { allowFailure: true });
  for (const key of volumesToRemove) await removeProjectVolume(key);
  await compose(['up', '-d', service]);
  await waitForContainerHealthy(service);
  if (options.waitHttp !== false) await waitForServiceHealth(service);
}

/** Restart a compose service in place (keeps its volumes) and wait for health. */
export async function restartService(service: string): Promise<void> {
  await compose(['restart', service]);
  await waitForContainerHealthy(service);
  await waitForServiceHealth(service);
}

export type RecoveryCandidate = {
  objectKey: string;
  sizeBytes: number;
  modifiedAt: string | null;
};

export type RecoveryFetchJob = {
  id: string;
  source?: 'friend' | 's3' | 'ssh' | 'upload';
  peerId: string | null;
  objectKey: string;
  status: 'requesting' | 'waiting' | 'downloading' | 'ready' | 'failed';
  recallId: string | null;
  error: string | null;
  localPath: string | null;
  sizeBytes: number | null;
  totalBytes?: number | null;
  bytesDownloaded?: number;
  encrypted?: boolean;
  startedAt: string;
  updatedAt: string;
  friendStatus: string | null;
};

export type RecoveryState = {
  fresh: boolean;
  hasBackupConfigs: boolean;
  peer: { id: string; name: string; online: boolean; lastSeenAt: string | null } | null;
  inventory: {
    requestedAt: string | null;
    reportedAt: string | null;
    pending: boolean;
    objectCount: number;
  } | null;
  candidates: RecoveryCandidate[];
  fetchJob: RecoveryFetchJob | null;
  staged: { stagedAt: string; fromPeerId: string; objectKey: string; source?: 'peer' | 'upload' | 's3' | 'ssh' } | null;
};

export async function getRecoveryState(client: LbClient): Promise<RecoveryState> {
  return (await client.get<RecoveryState>('/api/recovery')).data;
}

export async function postRecovery<T = Record<string, unknown>>(
  client: LbClient,
  body: Record<string, unknown>,
  options: { allowError?: boolean } = {}
): Promise<{ status: number; data: T; text: string }> {
  const res = await client.post<T>('/api/recovery', body, { allowError: options.allowError });
  return { status: res.status, data: res.data, text: res.text };
}

/** Ask the friend's LazyBro for an inventory and drive its sync until reported. */
export async function waitForRecoveryInventory(options: {
  client: LbClient;
  lazyBroService: string;
  timeoutMs?: number;
}): Promise<RecoveryState> {
  const deadline = Date.now() + (options.timeoutMs ?? 120_000);
  let lastSyncAt = 0;
  let lastState: RecoveryState | null = null;
  while (Date.now() < deadline) {
    lastState = await getRecoveryState(options.client);
    if (lastState.peer && lastState.inventory?.reportedAt) return lastState;
    if (Date.now() - lastSyncAt > 500) {
      lastSyncAt = Date.now();
      await lazyBroSync(options.lazyBroService).catch(() => undefined);
    }
    await sleep(300);
  }
  throw new Error(
    `Recovery inventory was not reported in time: ${JSON.stringify(lastState)}`
  );
}

/** Fetch a candidate archive and drive LazyBro sync until the file is ready locally. */
export async function waitForRecoveryFetchReady(options: {
  client: LbClient;
  lazyBroService: string;
  timeoutMs?: number;
}): Promise<RecoveryState> {
  const deadline = Date.now() + (options.timeoutMs ?? 180_000);
  let lastSyncAt = 0;
  let lastState: RecoveryState | null = null;
  while (Date.now() < deadline) {
    lastState = await getRecoveryState(options.client);
    const job = lastState.fetchJob;
    if (job?.status === 'ready') return lastState;
    if (job?.status === 'failed') {
      throw new Error(`Recovery fetch failed: ${job.error ?? '(no error)'}`);
    }
    if (job && Date.now() - lastSyncAt > 500) {
      lastSyncAt = Date.now();
      await lazyBroSync(options.lazyBroService).catch(() => undefined);
    }
    await sleep(300);
  }
  throw new Error(
    `Recovery fetch did not become ready in time: ${JSON.stringify(lastState?.fetchJob ?? null)}`
  );
}

export const RECOVERY_SERVICES = {
  instance: SERVICES.lbDr,
  lazyBro: SERVICES.lazyBroDr,
  instanceHostUrl: 'http://lb-dr:3000',
  dataVolume: 'dr-data',
  backupsVolume: 'dr-backups',
  srcVolume: 'dr-src',
  lazyBroDataVolume: 'lazybro-dr-data',
  lazyBroShareVolume: 'lazybro-dr-share',
} as const;

/** Wait for a service's published port to exist and answer `/api/health`. */
export async function publishedHealthUrl(service: string): Promise<string> {
  const port = await publishedPort(service, 3000);
  return `http://127.0.0.1:${port}/api/health`;
}

/** Run a shell command in a throwaway alpine container with a project volume mounted at /target. */
export async function withProjectVolume(
  key: string,
  script: string,
  extraMounts: Array<{ hostPath: string; target: string }> = []
): Promise<void> {
  const name = `${projectName()}_${key}`;
  const inspect = await execFileAsync('docker', [
    'volume',
    'inspect',
    name,
    '--format',
    '{{index .Labels "com.docker.compose.project"}} {{index .Labels "com.docker.compose.volume"}}',
  ]);
  const [project, volumeKey] = inspect.stdout.trim().split(/\s+/);
  if (project !== projectName() || volumeKey !== key) {
    throw new Error(
      `Refusing to mount volume ${name}: labels are project=${project ?? ''} volume=${volumeKey ?? ''}`
    );
  }
  const args = ['run', '--rm', '--user', '0:0', '-v', `${name}:/target`];
  for (const mount of extraMounts) {
    args.push('-v', `${mount.hostPath}:${mount.target}:ro`);
  }
  args.push('alpine:3.21', 'sh', '-c', script);
  await execFileAsync('docker', args);
}
