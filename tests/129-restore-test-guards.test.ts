/**
 * 129 — restore-test guard in a real deployment: no Docker engine.
 *
 * C11. No Docker on this host → `unavailable`, no failure webhook, and the
 *      source database stays intact. Instance/peer/API/MCP guards live in
 *      the product's restore-test-job.test.ts.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  clearWebhookRequests,
  readWebhookRequests,
  restoreSettings,
  setSettings,
  sleep,
  snapshotSettings,
  waitForWebhookReceiver,
  webhookUrl,
  type SettingsSnapshot,
  type WebhookRequest,
} from '../src/lib/auth-notify';
import {
  POSTGRES_CHECKSUM_SQL,
  RUN_TIMEOUT_MS,
  TEST_TIMEOUT_MS,
  idSuffix,
  postgresSeedSql,
  uniqueSuffix,
} from '../src/lib/docker-db';
import { POSTGRES, SERVICES, compose, execInService, shQuote } from '../src/lib/env';
import { LbClient } from '../src/lib/lb';
import {
  assertNoRestoreTestLeftovers,
  listLazybackupTmpEntries,
  restoreTestAndWait,
  waitFor,
} from '../src/lib/restore-test';

const WEBHOOK_KEYS = [
  'failureWebhookUrl',
  'failureWebhookMethod',
  'failureWebhookHeaders',
  'failureWebhookBody',
] as const;

let lb: LbClient;
let previousSettings: SettingsSnapshot;
let hookPath = '';
let pgConfigId = '';
let pgDatabase = '';
const configIds: string[] = [];
const cleanupDirs: Array<{ service: string; path: string }> = [];

async function postgresSql(database: string, sql: string): Promise<string> {
  const b64 = Buffer.from(sql, 'utf8').toString('base64');
  const res = await execInService(
    SERVICES.postgres,
    `printf '%s' ${shQuote(b64)} | base64 -d | PGPASSWORD=lbtpass psql -X -q -tA -v ON_ERROR_STOP=1 -h 127.0.0.1 -U lbt -d ${shQuote(database)}`
  );
  return res.stdout.trim();
}

function parseBody(request: WebhookRequest): Record<string, unknown> | null {
  try {
    return JSON.parse(request.body) as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function noWebhookFor(verifyId: string): Promise<void> {
  await sleep(400);
  const requests = (await readWebhookRequests())
    .filter((request) => request.path === hookPath)
    .map(parseBody)
    .filter((body) => body && body.historyId === verifyId);
  expect(
    requests,
    `unexpected webhook for restore test ${verifyId}: ${JSON.stringify(requests)}`
  ).toHaveLength(0);
}

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  previousSettings = await snapshotSettings(lb, WEBHOOK_KEYS);
  await waitForWebhookReceiver();
  hookPath = `/rt-guards-${uniqueSuffix()}`;
  await clearWebhookRequests();
  await setSettings(lb, {
    failureWebhookUrl: await webhookUrl(hookPath),
    failureWebhookMethod: 'POST',
    failureWebhookHeaders: JSON.stringify({
      'X-LBT-Event': '{{event}}',
      'X-LBT-Title': '{{title}}',
    }),
    failureWebhookBody: '',
  });

  // PostgreSQL backup for the "no Docker" unavailable case.
  const pgId = idSuffix();
  pgDatabase = `rtnopg${pgId}`;
  await postgresSql('postgres', `CREATE DATABASE "${pgDatabase}" OWNER lbt;`);
  await postgresSql(pgDatabase, postgresSeedSql(20));
  const pgDestination = `/backups/rt-nopg-${pgId}`;
  cleanupDirs.push({ service: SERVICES.lb, path: pgDestination });
  const pgConfig = await lb.createBackup({
    name: `rt-nopg-${pgId}`,
    sourceKind: 'local',
    sourceType: 'database',
    dbEngine: 'postgres',
    dbClient: 'native',
    dbHost: POSTGRES.host,
    dbPort: POSTGRES.port,
    dbUser: POSTGRES.user,
    dbPassword: POSTGRES.password,
    sourcePath: pgDatabase,
    destinationKind: 'local',
    destinationPath: pgDestination,
    schedule: '0 3 * * *',
    enabled: false,
    enableEncryption: false,
    enableDedup: false,
    enableVersioning: false,
    enableFileRetention: false,
  });
  pgConfigId = pgConfig.id;
  configIds.push(pgConfigId);
  const pgRun = await lb.runBackupToCompletion(pgConfigId, { timeoutMs: RUN_TIMEOUT_MS });
  expect(pgRun.status).toBe('success');
}, 240_000);

afterAll(async () => {
  for (const configId of configIds) {
    await lb.del(`/api/backups/${configId}`, { allowError: true }).catch(() => undefined);
  }
  if (pgDatabase) {
    await postgresSql('postgres', `DROP DATABASE IF EXISTS "${pgDatabase}" WITH (FORCE);`).catch(
      () => undefined
    );
  }
  for (const dir of cleanupDirs) {
    await execInService(dir.service, `rm -rf ${shQuote(dir.path)}`, {
      allowFailure: true,
    }).catch(() => undefined);
  }
  await restoreSettings(lb, previousSettings).catch(() => undefined);
}, TEST_TIMEOUT_MS);

describe('129 restore test guards', () => {
  test(
    'C11: no Docker available reports unavailable without a webhook; source DB stays intact',
    async () => {
      const baseline = await listLazybackupTmpEntries('lb');
      const checksumBefore = await postgresSql(pgDatabase, POSTGRES_CHECKSUM_SQL);
      await compose(['stop', SERVICES.dind]);
      try {
        const row = await restoreTestAndWait(lb, pgConfigId, { timeoutMs: 120_000 });
        expect(row.status, `log:\n${row.logOutput ?? ''}\nerror: ${row.errorMessage ?? ''}`).toBe(
          'unavailable'
        );
        const result = row.result!;
        expect(result.kind).toBe('restore_test');
        expect(result.ok).toBe(false);
        expect(result.status).toBe('unavailable');
        expect(String(result.unavailableReason)).toMatch(/No Docker engine is available/i);
        expect(String(row.errorMessage)).toMatch(/No Docker engine is available/i);
        expect(row.logOutput ?? '').toContain('Restore test could not run here');
        expect(row.logOutput ?? '').toMatch(/Docker is not available/i);
        await assertNoRestoreTestLeftovers(baseline, { checkContainers: false });
        await noWebhookFor(row.id);
      } finally {
        await compose(['start', SERVICES.dind]);
        await waitFor(
          async () => {
            const res = await execInService(SERVICES.lb, 'docker info >/dev/null 2>&1', {
              allowFailure: true,
            });
            return res.code === 0 ? true : null;
          },
          { timeoutMs: 180_000, intervalMs: 1_000, label: 'dind to come back after restart' }
        );
      }
      expect(await postgresSql(pgDatabase, POSTGRES_CHECKSUM_SQL)).toBe(checksumBefore);
    },
    TEST_TIMEOUT_MS
  );
});
