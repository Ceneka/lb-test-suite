/**
 * v0.8 — restore records (`restore_runs`).
 *
 * Every restore attempt through the History API is recorded and exposed:
 * - the restore response carries a `restoreId`;
 * - `GET /api/restores?historyId=` lists it (no log) with status, target and
 *   `triggeredBy: 'session'`;
 * - `GET /api/restores/:id` returns the stored log;
 * - a restore that fails after the record exists (here: a path restore onto
 *   ssh-a's `/etc`, refused by the running-system guard inside the pipeline)
 *   shows up `failed` with the error message and no log.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { SERVICES, execInService, shQuote } from '../src/lib/env';
import { compareManifests } from '../src/lib/assert';
import { createDataset, manifest } from '../src/lib/fixtures';
import { LbClient } from '../src/lib/lb';
import { localPathBackupInput, uniqueSuffix } from '../src/lib/local-semantics';
import {
  RUN_TIMEOUT_MS,
  TEST_TIMEOUT_MS,
  createRootServer,
} from '../src/lib/server-paths';

type RestoreRow = {
  id: string;
  historyId: string | null;
  configId: string;
  sourceType: string;
  status: string;
  errorMessage: string | null;
  triggeredBy: string | null;
  startTime: string;
  endTime: string | null;
  target: {
    hostKind: string;
    serverId: string | null;
    path: string | null;
    database: string | null;
    volume: string | null;
    retargeted: boolean;
  };
  logOutput?: string | null;
};

let lb: LbClient;
let serverId = '';
let keyId = '';
let configId = '';
let runId = '';
let source = '';
let suffix = '';

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  suffix = uniqueSuffix();
  const server = await createRootServer(lb, SERVICES.sshA, 'restore-records');
  serverId = server.serverId;
  keyId = server.keyId;

  source = `/data/rr-src-${suffix}`;
  await createDataset(SERVICES.lb, source);
  const config = await lb.createBackup(
    localPathBackupInput({
      name: `rr-${suffix}`,
      sourcePath: source,
      destinationPath: `/backups/rr-dst-${suffix}`,
      enableVersioning: true,
      versionsToKeep: 2,
    })
  );
  configId = config.id;
  const run = await lb.runBackupToCompletion(configId, { timeoutMs: RUN_TIMEOUT_MS });
  runId = run.id;
}, TEST_TIMEOUT_MS);

afterAll(async () => {
  await lb.del(`/api/backups/${configId}`, { allowError: true });
  await lb.del(`/api/servers/${serverId}`, { allowError: true });
  await lb.del(`/api/ssh-keys/${keyId}`, { allowError: true });
  await execInService(SERVICES.lb, `rm -rf ${shQuote(`${source}-restored-${suffix}`)}`, {
    allowFailure: true,
  });
}, TEST_TIMEOUT_MS);

describe('86 restore records', () => {
  test(
    'a successful restore is listed with its id, target and stored log',
    async () => {
      const restoreTarget = `${source}-restored-${suffix}`;
      const response = await lb.post<{
        success: boolean;
        targetPath?: string;
        restoreId?: string;
        log?: string;
      }>(`/api/history/${runId}/restore?wait=1`, {
        confirm: true,
        allowRetarget: true,
        targetPath: restoreTarget,
      });
      expect(response.status).toBe(200);
      expect(response.data.success).toBe(true);
      expect(response.data.targetPath).toBe(restoreTarget);
      const restoreId = String(response.data.restoreId ?? '');
      expect(restoreId.length).toBeGreaterThan(0);

      // The restored tree really matches the source.
      compareManifests(
        await manifest(SERVICES.lb, source),
        await manifest(SERVICES.lb, restoreTarget),
        `restore ${restoreTarget}`
      );

      const list = await lb.get<{ restores: RestoreRow[]; limit: number }>(
        `/api/restores?historyId=${runId}&limit=20`
      );
      expect(list.status).toBe(200);
      expect(Array.isArray(list.data.restores)).toBe(true);
      const row = list.data.restores.find((entry) => entry.id === restoreId);
      expect(row, `restore ${restoreId} must be listed for run ${runId}`).toBeDefined();
      expect(row!.status).toBe('success');
      expect(row!.historyId).toBe(runId);
      expect(row!.configId).toBe(configId);
      expect(row!.sourceType).toBe('path');
      expect(row!.triggeredBy).toBe('session');
      expect(row!.errorMessage).toBeNull();
      expect(row!.endTime).toBeTruthy();
      expect(row!.target.hostKind).toBe('local');
      expect(row!.target.path).toBe(restoreTarget);
      expect(row!.target.retargeted).toBe(true);
      // The list stays lean; the log is served by the detail route.
      expect(row).not.toHaveProperty('logOutput');

      const detail = await lb.get<RestoreRow>(`/api/restores/${restoreId}`);
      expect(detail.status).toBe(200);
      expect(detail.data.id).toBe(restoreId);
      expect(detail.data.status).toBe('success');
      expect(typeof detail.data.logOutput).toBe('string');
      expect(detail.data.logOutput ?? '').toContain('Restore completed successfully.');
      expect(detail.data.target.path).toBe(restoreTarget);
      expect(detail.data.triggeredBy).toBe('session');

      // A restore of a run keeps the backup's own history untouched.
      const run = await lb.getHistory(runId);
      expect(run.status).toBe('success');
    },
    TEST_TIMEOUT_MS
  );

  test(
    'a failing restore is recorded as failed with its error',
    async () => {
      // `/etc` on ssh-a is refused by the running-system guard *inside* the
      // restore pipeline, after the running row exists: that is the failure
      // path we want recorded (a request-level 400 would have no row).
      const refused = await lb.post<{ error?: string }>(
        `/api/history/${runId}/restore?wait=1`,
        {
          confirm: true,
          allowRetarget: true,
          targetServerId: serverId,
          targetPath: '/etc',
        },
        { allowError: true }
      );
      expect(refused.status).toBe(400);
      expect(String(refused.data.error ?? '')).toContain(
        'Refusing to restore onto /etc'
      );

      const list = await lb.get<{ restores: RestoreRow[] }>(
        `/api/restores?historyId=${runId}&limit=20`
      );
      const failedRow = list.data.restores.find(
        (entry) => entry.target.path === '/etc'
      );
      expect(failedRow, 'the refused restore must have a failed record').toBeDefined();
      expect(failedRow!.status).toBe('failed');
      expect(failedRow!.historyId).toBe(runId);
      expect(failedRow!.target.hostKind).toBe('server');
      expect(failedRow!.target.serverId).toBe(serverId);
      expect(failedRow!.errorMessage ?? '').toContain('Refusing to restore onto /etc');

      const detail = await lb.get<RestoreRow>(`/api/restores/${failedRow!.id}`);
      expect(detail.data.status).toBe('failed');
      expect(detail.data.errorMessage ?? '').toContain('this is the running system');
      expect(detail.data.logOutput ?? null).toBeNull();
      expect(detail.data.endTime).toBeTruthy();
    },
    TEST_TIMEOUT_MS
  );
});
