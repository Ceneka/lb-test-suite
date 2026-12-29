/**
 * 122 — backup/restore fidelity and failure notifications.
 *
 * A1. MariaDB scheduled events: a database with an EVENT dumps/restores the
 *     event; a dump user without the EVENT privilege still succeeds and logs
 *     exactly one WARNING naming the GRANT EVENT needed.
 * A3. A restore failing inside the job sends exactly one `restore.failed`
 *     webhook with restoreId/restoreTarget; a pre-job 400 validation stays
 *     silent.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  clearWebhookRequests,
  readWebhookRequests,
  restoreSettings,
  setSettings,
  snapshotSettings,
  sleep,
  waitForWebhookReceiver,
  waitForWebhookRequest,
  webhookUrl,
  type SettingsSnapshot,
} from '../src/lib/auth-notify';
import {
  RUN_TIMEOUT_MS,
  TEST_TIMEOUT_MS,
  idSuffix,
  mariadbCreateDatabase,
  mariadbDropDatabase,
  mariadbQuery,
  mariadbScript,
  mariadbSeedSql,
  uniqueSuffix,
} from '../src/lib/docker-db';
import { MARIADB, SERVICES, execInService, shQuote } from '../src/lib/env';
import { createDataset } from '../src/lib/fixtures';
import { LbClient } from '../src/lib/lb';
import { localPathBackupInput } from '../src/lib/local-semantics';
import { createRootServer } from '../src/lib/server-paths';

const WEBHOOK_KEYS = [
  'failureWebhookUrl',
  'failureWebhookMethod',
  'failureWebhookHeaders',
  'failureWebhookBody',
] as const;

let lb: LbClient;
let serverId = '';
let keyId = '';
let serverName = '';
let previousSettings: SettingsSnapshot;
const configIds: string[] = [];
const databases: string[] = [];
const users: string[] = [];
const cleanupDirs: Array<{ service: string; path: string }> = [];

function mariadbConfig(options: {
  name: string;
  database: string;
  destinationPath: string;
  user?: string;
  password?: string;
}) {
  return {
    name: options.name,
    sourceKind: 'local',
    sourceType: 'database',
    dbEngine: 'mariadb',
    dbClient: 'native',
    dbHost: MARIADB.host,
    dbPort: MARIADB.port,
    dbUser: options.user ?? MARIADB.user,
    dbPassword: options.password ?? MARIADB.password,
    sourcePath: options.database,
    destinationKind: 'local',
    destinationPath: options.destinationPath,
    schedule: '0 3 * * *',
    enabled: false,
    enableEncryption: false,
    enableDedup: false,
    enableVersioning: false,
    enableFileRetention: false,
  };
}

async function eventRow(database: string, event: string): Promise<string> {
  return mariadbQuery(
    null,
    `SELECT CONCAT(EVENT_NAME, '|', STATUS, '|', INTERVAL_VALUE, '|', EVENT_DEFINITION)
     FROM information_schema.EVENTS
     WHERE EVENT_SCHEMA = '${database}' AND EVENT_NAME = '${event}';`
  );
}

async function mariadbCount(database: string): Promise<string> {
  return mariadbQuery(database, 'SELECT count(*) FROM items;');
}

async function createEventDatabase(database: string, event: string): Promise<void> {
  await mariadbCreateDatabase(database);
  databases.push(database);
  await mariadbScript(database, mariadbSeedSql(20));
  await mariadbScript(
    database,
    `CREATE EVENT \`${event}\` ON SCHEDULE EVERY 1 DAY STARTS '2030-01-01 00:00:00' DISABLE DO DELETE FROM items WHERE id = -1;`
  );
  expect(await eventRow(database, event)).toContain(event);
}

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  previousSettings = await snapshotSettings(lb, WEBHOOK_KEYS);
  await waitForWebhookReceiver();
  const server = await createRootServer(lb, SERVICES.sshA, 'fidelity');
  serverId = server.serverId;
  keyId = server.keyId;
  serverName = server.serverName;
}, TEST_TIMEOUT_MS);

afterAll(async () => {
  for (const configId of configIds) {
    await lb.del(`/api/backups/${configId}`, { allowError: true }).catch(() => undefined);
  }
  for (const user of users) {
    await mariadbScript(null, `DROP USER IF EXISTS '${user}'@'%';`).catch(() => undefined);
  }
  for (const database of databases) {
    await mariadbDropDatabase(database).catch(() => undefined);
  }
  for (const dir of cleanupDirs) {
    await execInService(dir.service, `rm -rf ${shQuote(dir.path)}`, {
      allowFailure: true,
    }).catch(() => undefined);
  }
  if (serverId) await lb.del(`/api/servers/${serverId}`, { allowError: true }).catch(() => undefined);
  if (keyId) await lb.del(`/api/ssh-keys/${keyId}`, { allowError: true }).catch(() => undefined);
  await restoreSettings(lb, previousSettings).catch(() => undefined);
}, TEST_TIMEOUT_MS);

describe('122 fidelity', () => {
  test(
    'A1: MariaDB scheduled EVENT is dumped and restored; a user without EVENT gets one GRANT EVENT warning',
    async () => {
      const id = idSuffix();
      const database = `lbtfidev${id}`;
      const event = `ev_nightly_${id}`;
      const destination = `/backups/fid-events-${id}`;
      cleanupDirs.push({ service: SERVICES.lb, path: destination });
      await createEventDatabase(database, event);
      const originalCount = await mariadbCount(database);
      expect(originalCount).toBe('20');

      const config = await lb.createBackup(
        mariadbConfig({
          name: `fid-events-${id}`,
          database,
          destinationPath: destination,
        })
      );
      configIds.push(config.id);

      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');
      expect(run.logOutput ?? '').not.toContain('GRANT EVENT');
      const artifact = `${destination}/${database}.sql.gz`;
      expect(run.artifactPath).toBe(artifact);
      const dumpHead = (
        await execInService(SERVICES.lb, `gzip -dc ${shQuote(artifact)} | head -200`)
      ).stdout;
      expect(dumpHead).toContain(event);
      expect(dumpHead).toContain('Dumping events for database');
      expect(dumpHead).toMatch(/EVENT\s+`/i);

      // Drop the event and mutate the table, then restore.
      await mariadbScript(database, `DROP EVENT \`${event}\`; DELETE FROM items WHERE id <= 5;`);
      expect(await eventRow(database, event)).toBe('');
      expect(await mariadbCount(database)).toBe('15');

      const restored = await lb.restore(run.id, { allowRetarget: true });
      expect(restored.success).toBe(true);
      expect(restored.log ?? '').toContain('Restore completed successfully.');
      const restoredEvent = await eventRow(database, event);
      expect(restoredEvent).toContain(event);
      expect(restoredEvent).toContain('DELETE FROM items');
      expect(await mariadbCount(database)).toBe('20');
      // DEFINER is stripped on restore (event owned by the restoring user, not root).
      const definer = await mariadbQuery(
        null,
        `SELECT DEFINER FROM information_schema.EVENTS WHERE EVENT_SCHEMA = '${database}' AND EVENT_NAME = '${event}';`
      );
      expect(definer).not.toContain('root@');

      // --- A user without the EVENT privilege --------------------------------
      const noEventDb = `lbtfidnoev${id}`;
      const noEvent = `noevt${id}`;
      const noEventPass = `NoEvtPass_${id}`;
      const noEventEvent = `ev_hidden_${id}`;
      await createEventDatabase(noEventDb, noEventEvent);
      users.push(noEvent);
      await mariadbScript(
        null,
        `CREATE USER '${noEvent}'@'%' IDENTIFIED BY '${noEventPass}';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, DROP, INDEX, ALTER, LOCK TABLES, SHOW VIEW, TRIGGER ON \`${noEventDb}\`.* TO '${noEvent}'@'%';
FLUSH PRIVILEGES;`
      );

      const noEventDest = `/backups/fid-noevent-${id}`;
      cleanupDirs.push({ service: SERVICES.lb, path: noEventDest });
      const noEventConfig = await lb.createBackup(
        mariadbConfig({
          name: `fid-noevent-${id}`,
          database: noEventDb,
          destinationPath: noEventDest,
          user: noEvent,
          password: noEventPass,
        })
      );
      configIds.push(noEventConfig.id);

      const noEventRun = await lb.runBackupToCompletion(noEventConfig.id, {
        timeoutMs: RUN_TIMEOUT_MS,
      });
      expect(noEventRun.status).toBe('success');
      const log = noEventRun.logOutput ?? '';
      const warnings = log
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.includes('WARNING: MySQL/MariaDB scheduled events'));
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('SHOW EVENTS failed');
      expect(warnings[0]).toContain(
        `GRANT EVENT ON \`${noEventDb}\`.* TO '${noEvent}'@'%'`
      );
      expect(log.match(/GRANT EVENT/g)?.length ?? 0).toBe(1);

      const noEventArtifact = `${noEventDest}/${noEventDb}.sql.gz`;
      expect(noEventRun.artifactPath).toBe(noEventArtifact);
      const noEventDump = (
        await execInService(SERVICES.lb, `gzip -dc ${shQuote(noEventArtifact)}`)
      ).stdout;
      expect(noEventDump).toContain('CREATE TABLE `items`');
      expect(noEventDump).not.toContain(noEventEvent);

      // Restore also works with the restricted user (no event comes back).
      await mariadbScript(noEventDb, `DROP EVENT \`${noEventEvent}\`; DELETE FROM items WHERE id > 5;`);
      expect(await mariadbCount(noEventDb)).toBe('5');
      const noEventRestored = await lb.restore(noEventRun.id, { allowRetarget: true });
      expect(noEventRestored.success).toBe(true);
      expect(await mariadbCount(noEventDb)).toBe('20');
      expect(await eventRow(noEventDb, noEventEvent)).toBe('');
    },
    TEST_TIMEOUT_MS
  );

  test(
    'A3: failed restore sends restore.failed once with restoreId/restoreTarget; pre-job 400 validation stays silent',
    async () => {
      const id = uniqueSuffix();
      const hookPath = `/restore-failed-${id}`;
      const hookUrl = await webhookUrl(hookPath);
      await clearWebhookRequests();
      await setSettings(lb, {
        failureWebhookUrl: hookUrl,
        failureWebhookMethod: 'POST',
        failureWebhookHeaders: JSON.stringify({ 'X-LBT-Event': '{{event}}' }),
        failureWebhookBody: JSON.stringify({
          event: '{{event}}',
          title: '{{title}}',
          historyId: '{{historyId}}',
          configId: '{{configId}}',
          restoreId: '{{restoreId}}',
          restoreTarget: '{{restoreTarget}}',
          error: '{{errorMessage}}',
        }),
      });

      try {
        const source = `/data/rf-src-${id}`;
        const destination = `/backups/rf-dst-${id}`;
        cleanupDirs.push(
          { service: SERVICES.lb, path: source },
          { service: SERVICES.lb, path: destination }
        );
        await createDataset(SERVICES.lb, source);
        const config = await lb.createBackup(
          localPathBackupInput({
            name: `rf-${id}`,
            sourcePath: source,
            destinationPath: destination,
          })
        );
        configIds.push(config.id);
        const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
        expect(run.status).toBe('success');

        // Restore to /etc on ssh-a: refused inside the restore job pipeline.
        const failedRes = await lb.post<{ error?: string }>(
          `/api/history/${run.id}/restore?wait=1`,
          {
            confirm: true,
            allowRetarget: true,
            targetServerId: serverId,
            targetPath: '/etc',
          },
          { allowError: true }
        );
        expect(failedRes.status).toBe(400);
        expect(String(failedRes.data.error ?? '')).toContain('Refusing to restore');
        expect(String(failedRes.data.error ?? '')).toContain('/etc');

        const list = await lb.get<{
          restores: Array<{ id: string; status: string; target?: { path?: string | null } }>;
        }>(`/api/restores?historyId=${run.id}&limit=20`);
        const failedRow = list.data.restores.find((row) => row.target?.path === '/etc');
        expect(failedRow, 'failed restore row must be recorded').toBeDefined();
        expect(failedRow!.status).toBe('failed');

        const delivered = await waitForWebhookRequest(
          (request) =>
            request.path === hookPath &&
            (() => {
              try {
                return JSON.parse(request.body).event === 'restore.failed';
              } catch {
                return false;
              }
            })(),
          { label: `restore.failed webhook ${hookPath}` }
        );
        expect(delivered.method).toBe('POST');
        expect(delivered.headers['x-lbt-event']).toBe('restore.failed');
        const body = JSON.parse(delivered.body) as Record<string, unknown>;
        expect(body.event).toBe('restore.failed');
        expect(body.title).toBe('Restore failed');
        expect(body.restoreId).toBe(failedRow!.id);
        expect(body.restoreTarget).toBe(`${serverName} · /etc`);
        expect(body.historyId).toBe(run.id);
        expect(body.configId).toBe(config.id);
        expect(String(body.error)).toContain('Refusing to restore');

        // Pre-job 400 validation stays silent.
        const invalid = await lb.post<{ error?: string }>(
          `/api/history/${run.id}/restore?wait=1`,
          { targetPath: `/data/rf-invalid-${id}` },
          { allowError: true }
        );
        expect(invalid.status).toBe(400);

        // Give a buggy fire-and-forget notification a moment to show up, then
        // assert the failed restore's webhook is the only one.
        await sleep(1_000);
        const requests = (await readWebhookRequests()).filter(
          (request) => request.path === hookPath
        );
        const restoreFailed = requests
          .map((request) => {
            try {
              return JSON.parse(request.body) as Record<string, unknown>;
            } catch {
              return null;
            }
          })
          .filter((body): body is Record<string, unknown> => body !== null && body.event === 'restore.failed');
        expect(restoreFailed).toHaveLength(1);
        expect(restoreFailed[0]!.restoreId).toBe(failedRow!.id);
        expect(requests.some((request) => request.body.includes(`rf-invalid-${id}`))).toBe(false);
      } finally {
        await restoreSettings(lb, previousSettings).catch(() => undefined);
      }
    },
    TEST_TIMEOUT_MS
  );
});
