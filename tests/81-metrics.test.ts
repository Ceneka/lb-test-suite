/**
 * v0.8 — Prometheus metrics (`GET /api/metrics`, `lib/metrics/*`).
 *
 * - A `read_only` API token may scrape it: 200 with
 *   `text/plain; version=0.0.4; charset=utf-8`.
 * - The body carries the `lazybackup_*` families for every backup, including
 *   the just-finished run's success timestamp, outcome, size and run counters,
 *   plus the queue/storage gauges (`lazybackup_queued_runs`,
 *   `lazybackup_storage_free_bytes`, `lazybackup_storage_total_bytes`).
 * - Without any credential the endpoint is not public (401) once the instance
 *   has auth enabled, which `bootstrap()` guarantees here.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  bearerRequest,
  mintApiToken,
  uniqueSuffix,
  type MintedToken,
} from '../src/lib/auth-notify';
import { LB_PASSWORD, SERVICES, baseUrlFor } from '../src/lib/env';
import { writeTextFile } from '../src/lib/fixtures';
import { LbClient } from '../src/lib/lb';
import { localPathBackupInput, RUN_TIMEOUT_MS, TEST_TIMEOUT_MS } from '../src/lib/local-semantics';

let lb: LbClient;
let baseUrl = '';
let configId = '';
let configName = '';
let readOnlyToken: MintedToken;
let runStartedAtMs = 0;

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  baseUrl = await baseUrlFor('lb');

  const id = uniqueSuffix();
  configName = `metrics-${id}`;
  await writeTextFile(SERVICES.lb, `/data/metrics-src-${id}/file.txt`, 'metrics fixture\n');
  const config = await lb.createBackup(
    localPathBackupInput({
      name: configName,
      sourcePath: `/data/metrics-src-${id}`,
      destinationPath: `/backups/metrics-${id}`,
    })
  );
  configId = config.id;

  runStartedAtMs = Date.now();
  const run = await lb.runBackupToCompletion(configId, { timeoutMs: RUN_TIMEOUT_MS });
  expect(run.status).toBe('success');

  readOnlyToken = await mintApiToken(lb, {
    name: `metrics-readonly-${id}`,
    permissions: ['read_only'],
    currentPassword: LB_PASSWORD,
  });
}, TEST_TIMEOUT_MS);

afterAll(async () => {
  if (readOnlyToken?.id) await lb.del(`/api/api-tokens/${readOnlyToken.id}`, { allowError: true });
  await lb.del(`/api/backups/${configId}`, { allowError: true });
});

/** Value of the first sample line starting with `prefix` (labels included). */
function sampleValue(body: string, prefix: string): number | null {
  for (const line of body.split('\n')) {
    if (!line.startsWith(prefix)) continue;
    const value = Number(line.slice(prefix.length).trim());
    if (Number.isFinite(value)) return value;
  }
  return null;
}

function labels(metric: string, extra = ''): string {
  return `${metric}{backup_id="${configId}",backup_name="${configName}"${extra}} `;
}

describe('81 prometheus metrics', () => {
  test(
    'a read_only bearer token scrapes lazybackup_* series for a real run',
    async () => {
      const response = await bearerRequest(baseUrl, readOnlyToken.token, 'GET', '/api/metrics');
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type') ?? '').toContain(
        'text/plain; version=0.0.4'
      );

      const body = response.text;
      expect(body.endsWith('\n')).toBe(true);

      // Exposition headers + instance info.
      expect(body).toContain('# TYPE lazybackup_backup_last_success_timestamp_seconds gauge');
      expect(body).toContain('# TYPE lazybackup_backup_runs_total counter');
      expect(body).toMatch(/^lazybackup_info\{version="[^"]+"\} 1$/m);

      // The run this test just completed is visible for its own config.
      const lastSuccess = sampleValue(
        body,
        labels('lazybackup_backup_last_success_timestamp_seconds')
      );
      expect(lastSuccess, `no last-success sample for ${configName}:\n${body}`).not.toBeNull();
      // Whole seconds since the run started; allow setup/poll slack.
      expect(lastSuccess as number).toBeGreaterThanOrEqual(
        Math.floor(runStartedAtMs / 1000) - 1
      );
      expect(lastSuccess as number).toBeLessThanOrEqual(
        Math.floor(Date.now() / 1000) + 1
      );

      expect(sampleValue(body, labels('lazybackup_backup_last_run_success'))).toBe(1);
      expect(sampleValue(body, labels('lazybackup_backup_running'))).toBe(0);
      expect(sampleValue(body, labels('lazybackup_backup_enabled'))).toBe(0);
      expect(
        sampleValue(body, labels('lazybackup_backup_last_run_timestamp_seconds'))
      ).toBeGreaterThanOrEqual(Math.floor(runStartedAtMs / 1000) - 1);

      // Counters are per outcome; this config ran exactly once, successfully.
      const succeeded = sampleValue(
        body,
        labels('lazybackup_backup_runs_total', ',status="success"')
      );
      expect(succeeded).toBe(1);
      const failed = sampleValue(
        body,
        labels('lazybackup_backup_runs_total', ',status="failed"')
      );
      expect(failed).toBe(0);

      const lastSize = sampleValue(body, labels('lazybackup_backup_last_size_bytes'));
      expect(lastSize).toBeGreaterThan(0);
      expect(
        sampleValue(body, labels('lazybackup_backup_last_duration_seconds'))
      ).toBeGreaterThanOrEqual(0);
    },
    TEST_TIMEOUT_MS
  );

  test(
    'exposes queued runs and storage free bytes',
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

  test('the endpoint is not public once a password is configured', async () => {
    const unauthenticated = await fetch(`${baseUrl}/api/metrics`);
    expect(unauthenticated.status).toBe(401);
    await unauthenticated.text();
  });
});
