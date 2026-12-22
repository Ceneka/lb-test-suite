/**
 * 128 — restore-test failure alerts and cleanup.
 *
 * C10. A corrupt artifact ends `failed` and sends `backup.restore_test_failed`
 *      once per failing streak: repeating the failed test does not re-alert,
 *      an `ok` test ends the streak, and a later failure alerts again.
 * C12. After a failed PostgreSQL restore test and after a cancelled one, no
 *      `lazybackup-restore-test-*` container remains in dind and no new
 *      `lazybackup-*` temp entry remains in the LazyBackup container; a
 *      cancelled restore test sends no failure webhook.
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
  waitForWebhookRequest,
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
import { POSTGRES, SERVICES, execInService, shQuote } from '../src/lib/env';
import { pathExists, writeTextFile } from '../src/lib/fixtures';
import { LbClient } from '../src/lib/lb';
import { localPathBackupInput, removePath } from '../src/lib/local-semantics';
import {
  assertNoRestoreTestLeftovers,
  cancelVerifyRun,
  listLazybackupTmpEntries,
  listRestoreTestContainers,
  restoreTestAndWait,
  startRestoreTest,
  waitFor,
  waitForRestoreTestRun,
} from '../src/lib/restore-test';

const WEBHOOK_KEYS = [
  'failureWebhookUrl',
  'failureWebhookMethod',
  'failureWebhookHeaders',
  'failureWebhookBody',
] as const;

let lb: LbClient;
let previousSettings: SettingsSnapshot;
const configIds: string[] = [];
const cleanupDirs: Array<{ service: string; path: string }> = [];
const pgDatabases: string[] = [];

async function postgresSql(database: string, sql: string): Promise<string> {
  const b64 = Buffer.from(sql, 'utf8').toString('base64');
  const res = await execInService(
    SERVICES.postgres,
    `printf '%s' ${shQuote(b64)} | base64 -d | PGPASSWORD=lbtpass psql -X -q -tA -v ON_ERROR_STOP=1 -h 127.0.0.1 -U lbt -d ${shQuote(database)}`
  );
  return res.stdout.trim();
}

async function createPostgresDatabase(name: string): Promise<void> {
  await postgresSql('postgres', `CREATE DATABASE "${name}" OWNER lbt;`);
  pgDatabases.push(name);
  await postgresSql(name, postgresSeedSql(50));
}

function postgresConfig(name: string, database: string, destinationPath: string) {
  return {
    name,
    sourceKind: 'local',
    sourceType: 'database',
    dbEngine: 'postgres',
    dbClient: 'native',
    dbHost: POSTGRES.host,
    dbPort: POSTGRES.port,
    dbUser: POSTGRES.user,
    dbPassword: POSTGRES.password,
    sourcePath: database,
    destinationKind: 'local',
    destinationPath,
    schedule: '0 3 * * *',
    enabled: false,
    enableEncryption: false,
    enableDedup: false,
    enableVersioning: false,
    enableFileRetention: false,
  };
}

function parseBody(request: WebhookRequest): Record<string, unknown> | null {
  try {
    return JSON.parse(request.body) as Record<string, unknown>;
  } catch {
    return null;
  }
}

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  previousSettings = await snapshotSettings(lb, WEBHOOK_KEYS);
  await waitForWebhookReceiver();
}, 120_000);

afterAll(async () => {
  for (const configId of configIds) {
    await lb.del(`/api/backups/${configId}`, { allowError: true }).catch(() => undefined);
  }
  for (const database of pgDatabases) {
    await postgresSql('postgres', `DROP DATABASE IF EXISTS "${database}" WITH (FORCE);`).catch(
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

describe('128 restore test failures', () => {
  test(
    'C10: corrupt artifact fails and alerts once per streak; ok resets; a later failure alerts again',
    async () => {
      const id = uniqueSuffix();
      const hookPath = `/restore-test-failed-${id}`;
      const hookUrl = await webhookUrl(hookPath);
      const source = `/data/rt-fail-src-${id}`;
      const destination = `/backups/rt-fail-dst-${id}`;
      const configName = `rt-fail-${id}`;
      cleanupDirs.push(
        { service: SERVICES.lb, path: source },
        { service: SERVICES.lb, path: destination }
      );
      await clearWebhookRequests();
      await setSettings(lb, {
        failureWebhookUrl: hookUrl,
        failureWebhookMethod: 'POST',
        failureWebhookHeaders: JSON.stringify({
          'X-LBT-Event': '{{event}}',
          'X-LBT-Title': '{{title}}',
        }),
        failureWebhookBody: '',
      });

      try {
        await writeTextFile(SERVICES.lb, `${source}/notes.txt`, 'restore test fixture\n');
        await execInService(
          SERVICES.lb,
          `head -c 262144 /dev/urandom > ${shQuote(`${source}/data.bin`)}`
        );
        const config = await lb.createBackup({
          ...localPathBackupInput({
            name: configName,
            sourcePath: source,
            destinationPath: destination,
            enableVersioning: true,
            versionsToKeep: 10,
          }),
        });
        configIds.push(config.id);
        const run1 = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
        expect(run1.status).toBe('success');
        const artifact1 = String(run1.artifactPath ?? '');
        expect(artifact1.startsWith(`${destination}/`)).toBe(true);
        expect(await pathExists(SERVICES.lb, `${artifact1}/data.bin`)).toBe(true);

        const failedRequests = async () =>
          (await readWebhookRequests())
            .filter((request) => request.path === hookPath)
            .map(parseBody)
            .filter(
              (body): body is Record<string, unknown> =>
                body !== null && body.event === 'backup.restore_test_failed'
            );

        // 1. Baseline ok.
        const ok1 = await restoreTestAndWait(lb, config.id, { historyId: run1.id });
        expect(ok1.status).toBe('ok');
        expect(ok1.result?.ok).toBe(true);
        expect(await failedRequests()).toHaveLength(0);

        // 2. Remove a file from the stored version tree → failed + webhook #1.
        await execInService(SERVICES.lb, `rm -f ${shQuote(`${artifact1}/data.bin`)}`);
        const baseline1 = await listLazybackupTmpEntries('lb');
        const failed1 = await restoreTestAndWait(lb, config.id, { historyId: run1.id });
        expect(failed1.status).toBe('failed');
        expect(failed1.kind).toBe('restore_test');
        const result1 = failed1.result!;
        expect(result1.ok).toBe(false);
        expect(result1.status).toBe('failed');
        expect(result1.cancelled ?? false).toBe(false);
        expect(result1.summary).toMatch(/Restore test failed|mismatch|missing/i);
        expect(failed1.logOutput ?? '').toContain('Restore test failed');
        await assertNoRestoreTestLeftovers(baseline1);

        const delivered = await waitForWebhookRequest(
          (request) => {
            if (request.path !== hookPath) return false;
            const body = parseBody(request);
            return body?.event === 'backup.restore_test_failed' && body.historyId === failed1.id;
          },
          { label: `restore_test_failed webhook for ${failed1.id}` }
        );
        expect(delivered.headers['x-lbt-event']).toBe('backup.restore_test_failed');
        expect(delivered.headers['x-lbt-title']).toBe('Backup restore test failed');
        const payload = parseBody(delivered)!;
        expect(payload.event).toBe('backup.restore_test_failed');
        expect(payload.historyId).toBe(failed1.id);
        expect(payload.configId).toBe(config.id);
        expect(payload.backupName).toBe(configName);
        expect(String(payload.errorMessage)).toContain(`Restore test of "${configName}" failed`);
        expect((await failedRequests())).toHaveLength(1);

        // 3. Repeat the same failure: no second webhook.
        const failed2 = await restoreTestAndWait(lb, config.id, { historyId: run1.id });
        expect(failed2.status).toBe('failed');
        expect(failed2.id).not.toBe(failed1.id);

        // 4. A fresh successful run + ok test ends the streak.
        await writeTextFile(SERVICES.lb, `${source}/added.txt`, 'added for run 2\n');
        const run2 = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
        expect(run2.status).toBe('success');
        const ok2 = await restoreTestAndWait(lb, config.id, { historyId: run2.id });
        expect(ok2.status).toBe('ok');
        expect(ok2.result?.ok).toBe(true);

        const afterOk = await failedRequests();
        expect(afterOk).toHaveLength(1);
        expect(afterOk.some((body) => body.historyId === failed2.id)).toBe(false);

        // 5. A new failure after the ok test alerts again (webhook #2).
        const failed3 = await restoreTestAndWait(lb, config.id, { historyId: run1.id });
        expect(failed3.status).toBe('failed');
        const delivered2 = await waitForWebhookRequest(
          (request) => {
            if (request.path !== hookPath) return false;
            const body = parseBody(request);
            return body?.event === 'backup.restore_test_failed' && body.historyId === failed3.id;
          },
          { label: `second restore_test_failed webhook for ${failed3.id}` }
        );
        expect(parseBody(delivered2)?.historyId).toBe(failed3.id);
        const afterSecond = await failedRequests();
        expect(afterSecond).toHaveLength(2);
        expect(afterSecond.map((body) => body.historyId).sort()).toEqual(
          [failed1.id, failed3.id].sort()
        );
      } finally {
        await restoreSettings(lb, previousSettings).catch(() => undefined);
      }
    },
    TEST_TIMEOUT_MS
  );

  test(
    'C10/C12: a corrupt PostgreSQL artifact fails, alerts and leaves no container or temp entry behind',
    async () => {
      const id = idSuffix();
      const database = `rtbadpg${id}`;
      const destination = `/backups/rt-badpg-${id}`;
      const configName = `rt-badpg-${id}`;
      const hookPath = `/restore-test-badpg-${id}`;
      cleanupDirs.push({ service: SERVICES.lb, path: destination });
      await createPostgresDatabase(database);
      const checksumBefore = await postgresSql(database, POSTGRES_CHECKSUM_SQL);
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

      try {
        const config = await lb.createBackup(
          postgresConfig(configName, database, destination)
        );
        configIds.push(config.id);
        const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
        expect(run.status).toBe('success');
        const artifact = String(run.artifactPath);
        expect(await pathExists(SERVICES.lb, artifact)).toBe(true);

        // Corrupt the SQL (keep the dump header so the engine/image detection
        // works) so psql fails while loading it.
        const tempSql = `/tmp/rt-badpg-${id}.sql`;
        await execInService(
          SERVICES.lb,
          `set -eu
gzip -dc ${shQuote(artifact)} > ${shQuote(tempSql)}
printf '\\nSELECT * FROM lbt_no_such_table_restore_test;\\n' >> ${shQuote(tempSql)}
gzip -c ${shQuote(tempSql)} > ${shQuote(artifact)}
rm -f ${shQuote(tempSql)}`
        );

        const baseline = await listLazybackupTmpEntries('lb');
        const row = await restoreTestAndWait(lb, config.id, { timeoutMs: 300_000 });
        expect(row.status, `log:\n${row.logOutput ?? ''}\nerror: ${row.errorMessage ?? ''}`).toBe(
          'failed'
        );
        const result = row.result!;
        expect(result.ok).toBe(false);
        expect(result.status).toBe('failed');
        expect(result.cancelled ?? false).toBe(false);
        expect(String(result.summary)).toMatch(/Restore test failed|no_such_table|does not exist/i);
        expect(row.logOutput ?? '').toContain('Restore test failed');

        const delivered = await waitForWebhookRequest(
          (request) => {
            if (request.path !== hookPath) return false;
            const body = parseBody(request);
            return body?.event === 'backup.restore_test_failed' && body.historyId === row.id;
          },
          { label: `restore_test_failed webhook for corrupt artifact ${row.id}` }
        );
        expect(delivered.headers['x-lbt-event']).toBe('backup.restore_test_failed');
        expect(delivered.headers['x-lbt-title']).toBe('Backup restore test failed');
        const payload = parseBody(delivered)!;
        expect(payload.event).toBe('backup.restore_test_failed');
        expect(payload.historyId).toBe(row.id);
        expect(payload.configId).toBe(config.id);
        expect(payload.backupName).toBe(configName);
        expect(String(payload.errorMessage)).toContain(`Restore test of "${configName}" failed`);
        const alerts = (await readWebhookRequests())
          .filter((request) => request.path === hookPath)
          .map(parseBody)
          .filter(
            (body): body is Record<string, unknown> =>
              body !== null && body.event === 'backup.restore_test_failed'
          );
        expect(alerts).toHaveLength(1);

        expect(await postgresSql(database, POSTGRES_CHECKSUM_SQL)).toBe(checksumBefore);
        await assertNoRestoreTestLeftovers(baseline);
      } finally {
        await restoreSettings(lb, previousSettings).catch(() => undefined);
      }
    },
    TEST_TIMEOUT_MS
  );

  test(
    'C12: cancelling a running PostgreSQL restore test removes its container/temp and sends no webhook',
    async () => {
      const id = idSuffix();
      const hookPath = `/restore-test-cancel-${id}`;
      const hookUrl = await webhookUrl(hookPath);
      const database = `rtcancelpg${id}`;
      const destination = `/backups/rt-cancelpg-${id}`;
      cleanupDirs.push({ service: SERVICES.lb, path: destination });
      await createPostgresDatabase(database);
      const config = await lb.createBackup(
        postgresConfig(`rt-cancelpg-${id}`, database, destination)
      );
      configIds.push(config.id);
      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');

      await clearWebhookRequests();
      await setSettings(lb, {
        failureWebhookUrl: hookUrl,
        failureWebhookMethod: 'POST',
        failureWebhookHeaders: JSON.stringify({ 'X-LBT-Event': '{{event}}' }),
        failureWebhookBody: '',
      });

      try {
        const baseline = await listLazybackupTmpEntries('lb');
        const { verifyId } = await startRestoreTest(lb, config.id);

        // Wait until the temporary container exists, then cancel mid-startup.
        const container = await waitFor(
          async () => {
            const names = await listRestoreTestContainers();
            return names.find((name) => name.includes(verifyId)) ?? null;
          },
          { timeoutMs: 240_000, intervalMs: 100, label: 'temporary restore-test container' }
        );
        expect(container.startsWith('lazybackup-restore-test-')).toBe(true);

        const cancel = await cancelVerifyRun(lb, verifyId);
        expect(cancel.status, JSON.stringify(cancel.data)).toBe(200);
        expect(cancel.data.cancelled).toBe(true);

        const row = await waitForRestoreTestRun(lb, verifyId, 120_000);
        expect(row.status).toBe('failed');
        const result = row.result!;
        expect(result.ok).toBe(false);
        expect(result.status).toBe('failed');
        expect(result.cancelled).toBe(true);
        expect(row.errorMessage).toContain('Cancelled by user');
        expect(row.logOutput ?? '').toMatch(/cancelled|interrupted/i);

        await assertNoRestoreTestLeftovers(baseline);

        await sleep(500);
        const requests = (await readWebhookRequests()).filter(
          (request) => request.path === hookPath
        );
        const alerts = requests
          .map(parseBody)
          .filter(
            (body): body is Record<string, unknown> =>
              body !== null &&
              body.event === 'backup.restore_test_failed' &&
              body.historyId === verifyId
          );
        expect(alerts, 'cancelled restore test must not send a webhook').toHaveLength(0);
      } finally {
        await restoreSettings(lb, previousSettings).catch(() => undefined);
      }
    },
    TEST_TIMEOUT_MS
  );
});
