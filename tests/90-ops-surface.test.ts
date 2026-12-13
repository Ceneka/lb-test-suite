/**
 * v0.8 — operator surface: run-queue/maintenance settings, `/api/status`
 * queue + disk snapshot, Prometheus queue/storage series and the on-demand
 * history-maintenance pass.
 *
 * - `POST /api/settings` validates `maxConcurrentRuns` (1–20),
 *   `scheduledRunRetries` (0–3), `historyRetentionDays` (0–3650) and
 *   `historyKeepPerBackup` (0–100000); valid values round-trip.
 * - `GET /api/status` carries `queuedRuns` (array of waiting run snapshots)
 *   and a `disk` snapshot for the storage root and temp dir.
 * - `GET /api/metrics` with a `read_only` token exposes
 *   `lazybackup_queued_runs` and `lazybackup_storage_free_bytes`.
 * - `POST /api/settings/maintenance` returns the pass counters and keeps a
 *   just-finished run (retention is off by age, the newest runs are kept).
 *
 * Settings are restored in afterAll (the suite shares one instance).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  bearerRequest,
  mintApiToken,
  restoreSettings,
  snapshotSettings,
  type MintedToken,
  type SettingsSnapshot,
} from '../src/lib/auth-notify';
import { LB_PASSWORD, SERVICES, baseUrlFor } from '../src/lib/env';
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
let baseUrl = '';
let suffix = '';
let previousSettings: SettingsSnapshot;
let readOnlyToken: MintedToken;
let configId = '';
let runId = '';

/** Value of the first sample line starting with `prefix` (labels included). */
function sampleValue(body: string, prefix: string): number | null {
  for (const line of body.split('\n')) {
    if (!line.startsWith(prefix)) continue;
    const value = Number(line.slice(prefix.length).trim());
    if (Number.isFinite(value)) return value;
  }
  return null;
}

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  baseUrl = await baseUrlFor('lb');
  suffix = uniqueSuffix();
  previousSettings = await snapshotSettings(lb, SETTINGS_KEYS);
  readOnlyToken = await mintApiToken(lb, {
    name: `ops-readonly-${suffix}`,
    permissions: ['read_only'],
    currentPassword: LB_PASSWORD,
  });
}, TEST_TIMEOUT_MS);

afterAll(async () => {
  if (readOnlyToken?.id) {
    await lb.del(`/api/api-tokens/${readOnlyToken.id}`, { allowError: true });
  }
  if (configId) await lb.del(`/api/backups/${configId}`, { allowError: true });
  await restoreSettings(lb, previousSettings);
}, TEST_TIMEOUT_MS);

describe('90 ops surface', () => {
  test(
    'queue and history-retention settings are validated and round-trip',
    async () => {
      const invalid: Array<[key: string, value: string]> = [
        ['maxConcurrentRuns', '0'],
        ['maxConcurrentRuns', '21'],
        ['maxConcurrentRuns', '1.5'],
        ['scheduledRunRetries', '4'],
        ['scheduledRunRetries', '-1'],
        ['historyRetentionDays', '3651'],
        ['historyRetentionDays', 'abc'],
        ['historyKeepPerBackup', '200000'],
      ];
      for (const [key, value] of invalid) {
        const rejected = await lb.post<{ error?: string }>(
          '/api/settings',
          { key, value },
          { allowError: true }
        );
        expect(rejected.status, `${key}=${value} must be rejected`).toBe(400);
        const message = String(rejected.data?.error ?? '');
        expect(message).toContain('Invalid');
        expect(message).toContain(key);
      }

      const accepted: Array<[key: string, value: string]> = [
        ['maxConcurrentRuns', '20'],
        ['scheduledRunRetries', '3'],
        ['historyRetentionDays', '30'],
        ['historyKeepPerBackup', '10'],
      ];
      for (const [key, value] of accepted) {
        const saved = await lb.post<{ key: string; value: string }>('/api/settings', {
          key,
          value,
        });
        expect([200, 201], `${key}=${value} must be accepted`).toContain(saved.status);
        expect(saved.data.key).toBe(key);
        expect(saved.data.value).toBe(value);
      }

      const stored = (await lb.get<Record<string, string>>('/api/settings')).data;
      expect(stored.maxConcurrentRuns).toBe('20');
      expect(stored.scheduledRunRetries).toBe('3');
      expect(stored.historyRetentionDays).toBe('30');
      expect(stored.historyKeepPerBackup).toBe('10');
    },
    TEST_TIMEOUT_MS
  );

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
    'Prometheus metrics expose queued runs and storage free bytes',
    async () => {
      const response = await bearerRequest(baseUrl, readOnlyToken.token, 'GET', '/api/metrics');
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type') ?? '').toContain('text/plain');
      const body = response.text;

      expect(body).toContain('# TYPE lazybackup_queued_runs gauge');
      const queued = sampleValue(body, 'lazybackup_queued_runs ');
      expect(queued, `no lazybackup_queued_runs sample:\n${body.slice(0, 4000)}`).not.toBeNull();
      expect(Number.isInteger(queued)).toBe(true);
      expect(queued as number).toBeGreaterThanOrEqual(0);

      expect(body).toContain('# TYPE lazybackup_storage_free_bytes gauge');
      const freeBytes = sampleValue(body, 'lazybackup_storage_free_bytes ');
      expect(freeBytes, 'no lazybackup_storage_free_bytes sample').not.toBeNull();
      expect(freeBytes as number).toBeGreaterThan(0);

      expect(body).toContain('# TYPE lazybackup_storage_total_bytes gauge');
      const totalBytes = sampleValue(body, 'lazybackup_storage_total_bytes ');
      expect(totalBytes).not.toBeNull();
      expect(totalBytes as number).toBeGreaterThan(0);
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
