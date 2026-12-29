/**
 * Helpers for the restore-test scenarios (127–129): API wrappers for
 * POST/GET /api/backups/:id/restore-test, polling, cancellation and leftover
 * checks (containers in dind, temp entries in the LazyBackup container).
 */
import { dind } from './docker-db';
import { execInService, shQuote } from './env';
import type { LbClient } from './lb';

export const RESTORE_TEST_CONTAINER_PREFIX = 'lazybackup-restore-test-';

export type RestoreTestStatus = 'ok' | 'failed' | 'unavailable';

export type RestoreTestResultPayload = {
  kind: 'restore_test';
  ok: boolean;
  status: RestoreTestStatus;
  checkedAt: string;
  historyId: string | null;
  sourceType: string;
  summary: string;
  durationMs: number;
  engine?: string | null;
  image?: string | null;
  host?: 'local' | 'server' | 'none' | null;
  cancelled?: boolean;
  unavailableReason?: string | null;
  details?: Record<string, unknown>;
};

export type RestoreTestRun = {
  id: string;
  configId: string;
  kind: 'restore_test';
  readData: boolean;
  startTime: string;
  endTime: string | null;
  status: 'running' | RestoreTestStatus;
  result: RestoreTestResultPayload | null;
  errorMessage: string | null;
  logOutput?: string | null;
  triggeredBy: string | null;
  liveLog?: boolean;
  livePhase?: string | null;
};

export type RestoreTestSummary = {
  runs: Array<Omit<RestoreTestRun, 'logOutput' | 'result'> & { result: unknown }>;
  running: {
    id: string;
    configId: string;
    kind: string;
    status: 'running' | 'waiting';
    triggeredBy: string | null;
    startTime: string;
  } | null;
  lastSuccess: string | null;
  lastFinished: string | null;
};

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitFor<T>(
  check: () => Promise<T | null | undefined | false>,
  options: { timeoutMs?: number; intervalMs?: number; label: string }
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 60_000;
  const intervalMs = options.intervalMs ?? 200;
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const result = await check();
      if (result) return result;
    } catch (error) {
      lastError = error;
    }
    await sleep(intervalMs);
  }
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for ${options.label}` +
      (lastError instanceof Error ? ` (last error: ${lastError.message})` : '')
  );
}

export async function getRestoreTestSummary(
  lb: LbClient,
  configId: string
): Promise<RestoreTestSummary> {
  return (await lb.get<RestoreTestSummary>(`/api/backups/${configId}/restore-test`)).data;
}

/** POST restore-test async (expects 202 {verifyId, status:"running"}). */
export async function startRestoreTest(
  lb: LbClient,
  configId: string,
  options: { historyId?: string } = {}
): Promise<{ verifyId: string; status: string }> {
  const body: Record<string, unknown> = {};
  if (options.historyId !== undefined) body.historyId = options.historyId;
  const res = await lb.post<{ verifyId?: string; status?: string }>(
    `/api/backups/${configId}/restore-test`,
    body
  );
  if (res.status !== 202 || !res.data?.verifyId) {
    throw new Error(
      `POST restore-test(${configId}) expected 202 {verifyId}, got ${res.status}: ${res.text.slice(0, 600)}`
    );
  }
  return { verifyId: res.data.verifyId, status: String(res.data.status ?? 'running') };
}

export async function getRestoreTestRun(lb: LbClient, verifyId: string): Promise<RestoreTestRun> {
  return (await lb.get<RestoreTestRun>(`/api/verifications/${verifyId}`)).data;
}

export async function waitForRestoreTestRun(
  lb: LbClient,
  verifyId: string,
  timeoutMs = 300_000
): Promise<RestoreTestRun> {
  return waitFor(
    async () => {
      const row = await getRestoreTestRun(lb, verifyId);
      return row.status === 'running' ? null : row;
    },
    { timeoutMs, intervalMs: 200, label: `restore test ${verifyId} to finish` }
  );
}

/** Start async and poll until the restore-test row is terminal. */
export async function restoreTestAndWait(
  lb: LbClient,
  configId: string,
  options: { historyId?: string; timeoutMs?: number } = {}
): Promise<RestoreTestRun> {
  // LazyBackup answers `unavailable` when a backup ended in the same second the
  // test started (it may have changed the files), so start in the next one.
  await sleep(1_000 - (Date.now() % 1_000));
  const { verifyId } = await startRestoreTest(lb, configId, options);
  return waitForRestoreTestRun(lb, verifyId, options.timeoutMs ?? 300_000);
}

/** POST restore-test with `wait: true` (expects 200 finished row). */
export async function restoreTestWaitTrue(
  lb: LbClient,
  configId: string,
  options: { historyId?: string } = {}
): Promise<RestoreTestRun> {
  const body: Record<string, unknown> = { wait: true };
  if (options.historyId !== undefined) body.historyId = options.historyId;
  const res = await lb.post<RestoreTestRun>(`/api/backups/${configId}/restore-test`, body);
  if (res.status !== 200 || !res.data?.id) {
    throw new Error(
      `POST restore-test(wait:true)(${configId}) expected 200 row, got ${res.status}: ${res.text.slice(0, 600)}`
    );
  }
  return res.data;
}

export async function cancelVerifyRun(
  lb: LbClient,
  verifyId: string
): Promise<{ status: number; data: { cancelled?: boolean; error?: string } }> {
  const res = await lb.post<{ cancelled?: boolean; error?: string }>(
    `/api/verifications/${verifyId}/cancel`,
    undefined,
    { allowError: true }
  );
  return { status: res.status, data: res.data };
}

/** Names of restore-test containers currently present in dind (any state). */
export async function listRestoreTestContainers(): Promise<string[]> {
  const res = await dind(
    `docker ps -a --format '{{.Names}}' --filter name=${shQuote(RESTORE_TEST_CONTAINER_PREFIX)}`,
    { allowFailure: true }
  );
  if (res.code !== 0) return [];
  return res.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith(RESTORE_TEST_CONTAINER_PREFIX));
}

/** `lazybackup-*` entries currently under /tmp inside a service. */
export async function listLazybackupTmpEntries(service = 'lb'): Promise<string[]> {
  const res = await execInService(
    service,
    `find /tmp -maxdepth 1 -name 'lazybackup-*' 2>/dev/null | LC_ALL=C sort`,
    { allowFailure: true }
  );
  if (res.code !== 0) return [];
  return res.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => line.replace(/^\/tmp\//, ''));
}

/**
 * After a restore test ends, no `lazybackup-restore-test-*` container may be
 * left in dind and no new `lazybackup-*` temp entry may remain in lb's /tmp.
 */
export async function assertNoRestoreTestLeftovers(
  baselineTmp: readonly string[],
  options: { checkContainers?: boolean } = {}
): Promise<void> {
  if (options.checkContainers !== false) {
    const containers = await waitFor(
      async () => {
        const names = await listRestoreTestContainers();
        return names.length === 0 ? true : null;
      },
      { timeoutMs: 15_000, intervalMs: 200, label: 'restore-test containers to be removed' }
    );
    void containers;
  }
  const baseline = new Set(baselineTmp);
  const leftovers = await waitFor(
    async () => {
      const current = await listLazybackupTmpEntries('lb');
      const extra = current.filter((name) => !baseline.has(name));
      return extra.length === 0 ? [] : null;
    },
    { timeoutMs: 10_000, intervalMs: 200, label: 'lazybackup-* temp entries to be cleaned' }
  ).catch(async () => {
    const current = await listLazybackupTmpEntries('lb');
    throw new Error(
      `Temporary entries left behind in lb /tmp after restore test: ${JSON.stringify(
        current.filter((name) => !baseline.has(name))
      )}`
    );
  });
  void leftovers;
}
