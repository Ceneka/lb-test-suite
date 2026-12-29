/**
 * v0.8 — operator surface: `/api/status` queue + disk snapshot and the
 * on-demand history-maintenance pass.
 *
 * - `GET /api/status` carries `queuedRuns` (array of waiting run snapshots)
 *   and a `disk` snapshot for the storage root and temp dir.
 * - `POST /api/settings/maintenance` returns the pass counters and keeps a
 *   just-finished run (retention is off by age, the newest runs are kept).
 *
 * Settings are restored in afterAll (the suite shares one instance).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  restoreSettings,
  snapshotSettings,
  type SettingsSnapshot,
} from '../src/lib/auth-notify';
import { SERVICES } from '../src/lib/env';
import { writeTextFile } from '../src/lib/fixtures';
import { LbClient } from '../src/lib/lb';
import {
  RUN_TIMEOUT_MS,
  localPathBackupInput,
  uniqueSuffix,
} from '../src/lib/local-semantics';
import { TEST_TIMEOUT_MS } from '../src/lib/server-paths';

const SETTINGS_KEYS = [
  'maxConcurrentRuns',
  'scheduledRunRetries',
  'historyRetentionDays',
  'historyKeepPerBackup',
] as const;

type OperatorStatus = {
  generatedAt: string;
  timezone: string;
  queuedRuns: Array<{ configId: string; name: string; queuedAt: string; reason: string }>;
  summary: { overall: string; criticalCount: number; warnCount: number; okCount: number; infoCount: number };
  disk?: {
    storage: { path: string; freeBytes: number | null; totalBytes: number };
    tmp: { path: string; freeBytes: number | null; totalBytes: number };
  };
};

type MaintenanceResult = {
  startedAt: string;
  durationMs: number;
  retentionDays: number;
  keepPerBackup: number;
  deletedHistoryRows: number;
  trimmedLogs: number;
  deletedAuditRows: number;
  checkpointed: boolean;
  vacuumed: boolean;
  vacuumDurationMs: number | null;
};

let lb: LbClient;
let suffix = '';
let previousSettings: SettingsSnapshot;
let configId = '';
let runId = '';

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  suffix = uniqueSuffix();
  previousSettings = await snapshotSettings(lb, SETTINGS_KEYS);
}, TEST_TIMEOUT_MS);

afterAll(async () => {
  if (configId) await lb.del(`/api/backups/${configId}`, { allowError: true });
  await restoreSettings(lb, previousSettings);
}, TEST_TIMEOUT_MS);

describe('90 ops surface', () => {
  test(
    'GET /api/status exposes the run queue and disk snapshot',
    async () => {
      const response = await lb.get<OperatorStatus>('/api/status');
      expect(response.status).toBe(200);
      const status = response.data;

      expect(Array.isArray(status.queuedRuns)).toBe(true);
      for (const queued of status.queuedRuns) {
        expect(typeof queued.configId).toBe('string');
        expect(typeof queued.name).toBe('string');
        expect(Number.isNaN(Date.parse(queued.queuedAt))).toBe(false);
        expect(typeof queued.reason).toBe('string');
      }

      expect(status.disk, 'status must include the disk snapshot').toBeDefined();
      expect(status.disk!.storage.path).toBe('/backups');
      expect(typeof status.disk!.storage.totalBytes).toBe('number');
      expect(status.disk!.storage.totalBytes).toBeGreaterThan(0);
      expect(typeof status.disk!.storage.freeBytes).toBe('number');
      expect(status.disk!.storage.freeBytes as number).toBeGreaterThan(0);
      expect(status.disk!.tmp.path.length).toBeGreaterThan(0);
      expect(typeof status.disk!.tmp.totalBytes).toBe('number');

      expect(['ok', 'warn', 'critical']).toContain(status.summary.overall);
      expect(Number.isNaN(Date.parse(status.generatedAt))).toBe(false);
    },
    TEST_TIMEOUT_MS
  );

  test(
    'POST /api/settings/maintenance returns the pass counters and keeps recent runs',
    async () => {
      const id = uniqueSuffix();
      const source = `/data/ops-src-${id}`;
      await writeTextFile(SERVICES.lb, `${source}/file.txt`, 'maintenance fixture\n');
      const config = await lb.createBackup(
        localPathBackupInput({
          name: `ops-maint-${id}`,
          sourcePath: source,
          destinationPath: `/backups/ops-maint-${id}`,
        })
      );
      configId = config.id;
      const run = await lb.runBackupToCompletion(configId, { timeoutMs: RUN_TIMEOUT_MS });
      runId = run.id;

      // Explicit retention values: 30 days keeps everything this suite made.
      const set = await lb.post('/api/settings', {
        settings: { historyRetentionDays: '30', historyKeepPerBackup: '50' },
      });
      expect(set.status).toBe(200);

      const response = await lb.post<MaintenanceResult>('/api/settings/maintenance');
      expect(response.status).toBe(200);
      const result = response.data;
      expect(result.retentionDays).toBe(30);
      expect(result.keepPerBackup).toBe(50);
      expect(Number.isNaN(Date.parse(result.startedAt))).toBe(false);
      expect(result.durationMs).toBeGreaterThanOrEqual(0);
      for (const [name, value] of Object.entries({
        deletedHistoryRows: result.deletedHistoryRows,
        trimmedLogs: result.trimmedLogs,
        deletedAuditRows: result.deletedAuditRows,
      })) {
        expect(Number.isInteger(value), `${name} must be an integer`).toBe(true);
        expect(value as number).toBeGreaterThanOrEqual(0);
      }
      expect(typeof result.checkpointed).toBe('boolean');
      expect(typeof result.vacuumed).toBe('boolean');

      // The run is recent, so the pass must not delete it.
      const kept = await lb.getHistory(runId);
      expect(kept.id).toBe(runId);
      expect(kept.status).toBe('success');
    },
    TEST_TIMEOUT_MS
  );
});
