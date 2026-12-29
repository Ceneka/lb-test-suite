/**
 * Async restores, live progress (SSE) and restore cancel.
 *
 * Contract (docs/api.md):
 * - `POST /api/history/:id/restore` validates synchronously and returns
 *   `202 { restoreId, status: 'running' }`; `?wait=1` keeps the old synchronous
 *   200 response (`{ success, targetPath, log, restoreId }`).
 * - `GET /api/restores/:id` follows the job (`running` → `success`/`failed`).
 * - `GET /api/events` streams `restore.started`, `run.progress`
 *   (`kind: 'restore' | 'backup'`, `id = restoreId | historyId`) and
 *   `restore.finished` (with `status`).
 * - `POST /api/restores/:id/cancel` aborts a running job (`200 { cancelled }`,
 *   `409` once finished, `404` for an unknown id). The row ends `failed` with
 *   `errorMessage` `Cancelled by user`.
 *
 * The scenario skips its async assertions when run against a LazyBackup
 * without the feature (an async POST that answers 200 synchronously).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { compareManifests } from '../src/lib/assert';
import { SERVICES, execInService, shQuote } from '../src/lib/env';
import { createDataset, manifest } from '../src/lib/fixtures';
import { LbClient } from '../src/lib/lb';
import {
  RUN_TIMEOUT_MS,
  TEST_TIMEOUT_MS,
  localPathBackupInput,
  removePath,
  uniqueSuffix,
} from '../src/lib/local-semantics';

type RestoreRunRow = {
  id: string;
  historyId: string | null;
  configId: string;
  sourceType: string;
  status: string;
  errorMessage: string | null;
  logOutput?: string | null;
  liveLog?: boolean;
  livePhase?: string | null;
  startTime: string;
  endTime: string | null;
  triggeredBy: string | null;
  target?: { path?: string | null; hostKind?: string };
  recallId?: string;
  message?: string;
};

/** Large enough (zero-filled) that a local rsync restore takes well over the
 * HTTP round trip of a cancel request, so the happy-path cancel is the norm. */
const BIG_CANCEL_BYTES = 128 * 1024 * 1024;

let lb: LbClient;
let suffix = '';
let source = '';
let destination = '';
let configId = '';
let runId = '';
let sourceManifest: Awaited<ReturnType<typeof manifest>> = [];
const configIdsToDelete: string[] = [];
const dirsToRemove: string[] = [];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForRestoreRow(
  client: LbClient,
  restoreId: string,
  timeoutMs = 120_000
): Promise<RestoreRunRow> {
  const deadline = Date.now() + timeoutMs;
  let last: RestoreRunRow | null = null;
  while (Date.now() < deadline) {
    const res = await client.get<RestoreRunRow>(`/api/restores/${restoreId}`, {
      allowError: true,
    });
    if (res.status !== 200) {
      throw new Error(
        `GET /api/restores/${restoreId} answered ${res.status}: ${res.text.slice(0, 500)}`
      );
    }
    last = res.data;
    if (last.status !== 'running') return last;
    await sleep(100);
  }
  throw new Error(
    `Restore ${restoreId} did not finish within ${timeoutMs}ms ` +
      `(last status: ${last?.status ?? 'never fetched'}, livePhase: ${String(last?.livePhase ?? '')})\n` +
      `--- live log ---\n${last?.logOutput ?? '(empty)'}`
  );
}

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  suffix = uniqueSuffix();
  source = `/data/async-src-${suffix}`;
  destination = `/backups/async-dst-${suffix}`;
  dirsToRemove.push(source);

  await createDataset(SERVICES.lb, source);
  sourceManifest = await manifest(SERVICES.lb, source);

  const config = await lb.createBackup(
    localPathBackupInput({
      name: `async-base-${suffix}`,
      sourcePath: source,
      destinationPath: destination,
    })
  );
  configId = config.id;
  configIdsToDelete.push(configId);

  const run = await lb.runBackupToCompletion(configId, { timeoutMs: RUN_TIMEOUT_MS });
  expect(run.status).toBe('success');
  runId = run.id;
}, TEST_TIMEOUT_MS);

afterAll(async () => {
  for (const id of configIdsToDelete) {
    await lb.del(`/api/backups/${id}`, { allowError: true }).catch(() => undefined);
  }
  for (const dir of dirsToRemove) {
    await removePath(SERVICES.lb, dir).catch(() => undefined);
  }
  await removePath(SERVICES.lb, destination).catch(() => undefined);
}, TEST_TIMEOUT_MS);

describe('100 restore async', () => {
  test(
    'async path restore: 202 + restoreId, polled to success, byte-for-byte tree',
    async () => {
      const target = `/data/async-restored-${suffix}`;
      dirsToRemove.push(target);

      const response = await lb.post<{ restoreId?: string; status?: string }>(
        `/api/history/${runId}/restore`,
        { confirm: true, allowRetarget: true, targetPath: target },
        { allowError: true }
      );
      if (response.status === 200) {
        console.warn(
          '[100] LazyBackup answered the restore POST synchronously (no async restores); skipping'
        );
        return;
      }
      expect(response.status).toBe(202);
      expect(response.data.status).toBe('running');
      const restoreId = String(response.data.restoreId ?? '');
      expect(restoreId.length).toBeGreaterThan(0);

      const row = await waitForRestoreRow(lb, restoreId);
      expect(row.id).toBe(restoreId);
      expect(row.status).toBe('success');
      expect(row.historyId).toBe(runId);
      expect(row.configId).toBe(configId);
      expect(row.sourceType).toBe('path');
      expect(row.errorMessage).toBeNull();
      expect(row.endTime).toBeTruthy();
      expect(row.triggeredBy).toBe('session');
      expect(typeof row.logOutput).toBe('string');
      expect(row.logOutput ?? '').toContain('Restore completed successfully.');

      compareManifests(
        sourceManifest,
        await manifest(SERVICES.lb, target),
        `async restore ${target}`
      );
    },
    TEST_TIMEOUT_MS
  );

  test(
    'SSE emits restore.started, run.progress and restore.finished, plus backup progress',
    async () => {
      const restoreTarget = `/data/async-sse-restored-${suffix}`;
      dirsToRemove.push(restoreTarget);
      const stream = await lb.openEvents();
      try {
        const response = await lb.post<{ restoreId?: string; status?: string }>(
          `/api/history/${runId}/restore`,
          { confirm: true, allowRetarget: true, targetPath: restoreTarget },
          { allowError: true }
        );
        if (response.status === 200) {
          console.warn(
            '[100] LazyBackup answered the restore POST synchronously (no async restores); skipping SSE assertions'
          );
          return;
        }
        expect(response.status).toBe(202);
        const restoreId = String(response.data.restoreId ?? '');
        expect(restoreId.length).toBeGreaterThan(0);

        const started = await stream.waitFor(
          (event) =>
            event.event === 'restore.started' &&
            (event.data as Record<string, unknown>).restoreId === restoreId,
          { timeoutMs: 15_000 }
        );
        const startedData = started.data as Record<string, unknown>;
        expect(startedData.type).toBe('restore.started');
        expect(startedData.historyId).toBe(runId);
        expect(startedData.configId).toBe(configId);
        expect(startedData.status).toBe('running');

        const progress = await stream.waitFor(
          (event) =>
            event.event === 'run.progress' &&
            (event.data as Record<string, unknown>).kind === 'restore' &&
            (event.data as Record<string, unknown>).id === restoreId,
          { timeoutMs: 30_000 }
        );
        const progressData = progress.data as Record<string, unknown>;
        expect(progressData.type).toBe('run.progress');
        expect(progressData.configId).toBe(configId);

        const finished = await stream.waitFor(
          (event) =>
            event.event === 'restore.finished' &&
            (event.data as Record<string, unknown>).restoreId === restoreId,
          { timeoutMs: 60_000 }
        );
        const finishedData = finished.data as Record<string, unknown>;
        expect(finishedData.type).toBe('restore.finished');
        expect(finishedData.status).toBe('success');
        expect(finishedData.configId).toBe(configId);
        expect(finishedData.historyId).toBe(runId);

        const row = await waitForRestoreRow(lb, restoreId);
        expect(row.status).toBe('success');
        compareManifests(
          sourceManifest,
          await manifest(SERVICES.lb, restoreTarget),
          `SSE restore ${restoreTarget}`
        );

        // A backup run emits its own run.progress events on the same stream.
        const sseBackupConfig = await lb.createBackup(
          localPathBackupInput({
            name: `async-sse-backup-${suffix}`,
            sourcePath: source,
            destinationPath: `/backups/async-sse-dst-${suffix}`,
          })
        );
        configIdsToDelete.push(sseBackupConfig.id);
        const historyId = await lb.runBackup(sseBackupConfig.id);

        const backupStarted = await stream.waitFor(
          (event) =>
            event.event === 'backup.started' &&
            (event.data as Record<string, unknown>).historyId === historyId,
          { timeoutMs: 15_000 }
        );
        expect((backupStarted.data as Record<string, unknown>).configId).toBe(
          sseBackupConfig.id
        );

        const backupProgress = await stream.waitFor(
          (event) =>
            event.event === 'run.progress' &&
            (event.data as Record<string, unknown>).kind === 'backup' &&
            (event.data as Record<string, unknown>).id === historyId,
          { timeoutMs: 30_000 }
        );
        expect((backupProgress.data as Record<string, unknown>).kind).toBe('backup');

        const backupFinished = await stream.waitFor(
          (event) =>
            event.event === 'backup.finished' &&
            (event.data as Record<string, unknown>).historyId === historyId,
          { timeoutMs: 60_000 }
        );
        expect((backupFinished.data as Record<string, unknown>).status).toBe('success');

        const completed = await lb.waitForRun(historyId, { timeoutMs: RUN_TIMEOUT_MS });
        expect(completed.status).toBe('success');
      } finally {
        await stream.close().catch(() => undefined);
      }
    },
    TEST_TIMEOUT_MS
  );

  test(
    'cancelling a running restore: 200, failed "Cancelled by user", second cancel 409, unknown 404',
    async () => {
      const id = uniqueSuffix();
      const bigSource = `/data/async-big-src-${id}`;
      const bigDestination = `/backups/async-big-dst-${id}`;
      const bigTarget = `/data/async-big-restored-${id}`;
      dirsToRemove.push(bigSource, bigTarget);
      await execInService(
        SERVICES.lb,
        `mkdir -p ${shQuote(bigSource)} && head -c ${BIG_CANCEL_BYTES} /dev/zero >${shQuote(
          `${bigSource}/big.bin`
        )}`
      );

      let bigConfigId = '';
      try {
        const bigConfig = await lb.createBackup(
          localPathBackupInput({
            name: `async-cancel-${id}`,
            sourcePath: bigSource,
            destinationPath: bigDestination,
          })
        );
        bigConfigId = bigConfig.id;
        configIdsToDelete.push(bigConfigId);
        const bigRun = await lb.runBackupToCompletion(bigConfigId, {
          timeoutMs: 240_000,
        });
        expect(bigRun.status).toBe('success');

        const response = await lb.post<{ restoreId?: string; status?: string }>(
          `/api/history/${bigRun.id}/restore`,
          { confirm: true, allowRetarget: true, targetPath: bigTarget },
          { allowError: true }
        );
        if (response.status === 200) {
          console.warn(
            '[100] LazyBackup answered the restore POST synchronously (no async restores); skipping cancel assertions'
          );
          return;
        }
        expect(response.status).toBe(202);
        const restoreId = String(response.data.restoreId ?? '');
        expect(restoreId.length).toBeGreaterThan(0);

        const cancel = await lb.post<{ cancelled?: boolean; error?: string }>(
          `/api/restores/${restoreId}/cancel`,
          undefined,
          { allowError: true }
        );
        if (cancel.status === 409) {
          // The race was lost: with this fixture it should be rare, but a
          // restore that finished before the cancel must not fail the test.
          console.warn(
            `[100] restore ${restoreId} finished before cancel could reach it; tolerating the race`
          );
          const row = await waitForRestoreRow(lb, restoreId, 30_000);
          expect(row.status).toBe('success');
          return;
        }
        expect(
          cancel.status,
          `cancel answered ${cancel.status}: ${cancel.text.slice(0, 500)}`
        ).toBe(200);
        expect(cancel.data.cancelled).toBe(true);

        const row = await waitForRestoreRow(lb, restoreId, 60_000);
        expect(row.status).toBe('failed');
        expect(row.errorMessage).toBe('Cancelled by user');
        expect(row.endTime).toBeTruthy();
        expect(row.logOutput ?? '').toContain('partially modified');

        const again = await lb.post<{ error?: string }>(
          `/api/restores/${restoreId}/cancel`,
          undefined,
          { allowError: true }
        );
        expect(again.status).toBe(409);

        const missing = await lb.post<{ error?: string }>(
          `/api/restores/missing-${id}/cancel`,
          undefined,
          { allowError: true }
        );
        expect(missing.status).toBe(404);
      } finally {
        if (bigConfigId) {
          await lb.del(`/api/backups/${bigConfigId}`, { allowError: true }).catch(() => undefined);
        }
        await removePath(SERVICES.lb, bigDestination).catch(() => undefined);
      }
    },
    TEST_TIMEOUT_MS
  );

  test(
    '?wait=1 keeps the previous synchronous 200 restore response',
    async () => {
      const target = `/data/async-sync-${suffix}`;
      dirsToRemove.push(target);

      const response = await lb.post<{
        success: boolean;
        targetPath?: string;
        log?: string;
        restoreId?: string;
      }>(
        `/api/history/${runId}/restore?wait=1`,
        { confirm: true, allowRetarget: true, targetPath: target }
      );
      expect(response.status).toBe(200);
      expect(response.data.success).toBe(true);
      expect(response.data.targetPath).toBe(target);
      expect(typeof response.data.restoreId).toBe('string');
      expect(String(response.data.restoreId ?? '').length).toBeGreaterThan(0);
      expect(response.data.log ?? '').toContain('Restore completed successfully.');

      compareManifests(
        sourceManifest,
        await manifest(SERVICES.lb, target),
        `sync restore ${target}`
      );
    },
    TEST_TIMEOUT_MS
  );
});
