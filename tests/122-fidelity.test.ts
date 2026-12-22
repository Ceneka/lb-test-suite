/**
 * 122 — backup/restore fidelity and failure notifications.
 *
 * A1. MariaDB scheduled events: a database with an EVENT dumps/restores the
 *     event; a dump user without the EVENT privilege still succeeds and logs
 *     exactly one WARNING naming the GRANT EVENT needed.
 * A2. preserveMetadata over real SSH: pull server→local and restore to the
 *     server keeps hard links (same inode), user.* xattrs, sparse files and
 *     numeric uid/gid; validate reports rsync ACL/xattr support; dedup or
 *     encryption combined with preserveMetadata is rejected with 400.
 *     The SSH fixture image now ships setfacl/getfacl, so real POSIX ACL
 *     entries are created and checked too (extended coverage in 144).
 * A3. A restore failing inside the job sends exactly one `restore.failed`
 *     webhook with restoreId/restoreTarget; a user-cancelled restore and a
 *     pre-job 400 validation stay silent.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  clearWebhookRequests,
  mintApiToken,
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
  MARIADB_CHECKSUM_SQL,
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
import {
  createSparseFile,
  installPaxXattrFile,
  readXattrHexInLb,
  readXattrInLb,
  readXattrViaGnuTar,
} from '../src/lib/fidelity';
import { createDataset, pathExists } from '../src/lib/fixtures';
import { LbClient } from '../src/lib/lb';
import { localPathBackupInput, removePath, treeManifest } from '../src/lib/local-semantics';
import { pathExistsInService, statPath } from '../src/lib/selective';
import { createRootServer, pathBackupInput } from '../src/lib/server-paths';

const WEBHOOK_KEYS = [
  'failureWebhookUrl',
  'failureWebhookMethod',
  'failureWebhookHeaders',
  'failureWebhookBody',
] as const;

const XATTR_KEY = 'user.lbt_test';
const XATTR_VALUE = 'lbt-xattr-value';
const SPARSE_SIZE = 4 * 1024 * 1024;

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
    'A2: preserveMetadata over SSH keeps hard links, xattrs, sparse files and numeric ids; invalid combinations are 400',
    async () => {
      const id = uniqueSuffix();
      const source = `/data/pm-src-${id}`;
      const destination = `/backups/pm-dst-${id}`;
      const restored = `/data/pm-restored-${id}`;
      cleanupDirs.push(
        { service: SERVICES.sshA, path: source },
        { service: SERVICES.sshA, path: restored },
        { service: SERVICES.lb, path: destination }
      );

      // Guard combinations first.
      for (const [flag, phrase] of [
        ['enableDedup', 'preserveMetadata cannot be combined with deduplicated storage'],
        ['enableEncryption', 'preserveMetadata cannot be combined with encryption'],
      ] as const) {
        const payload = {
          ...localPathBackupInput({
            name: `pm-guard-${flag}-${id}`,
            sourcePath: `/data/pm-guard-src-${id}`,
            destinationPath: `/backups/pm-guard-dst-${id}`,
          }),
          preserveMetadata: true,
          [flag]: true,
        };
        const res = await lb.post<{ error?: string; details?: unknown }>(
          '/api/backups',
          payload,
          { allowError: true }
        );
        expect(res.status, `preserveMetadata + ${flag}`).toBe(400);
        expect(res.text).toContain(phrase);
      }

      // --- Source tree on ssh-a ---------------------------------------------
      await execInService(
        SERVICES.sshA,
        `set -eu
rm -rf ${shQuote(source)}
mkdir -p ${shQuote(`${source}/dir`)}
printf 'plain content\\n' > ${shQuote(`${source}/plain.txt`)}
chmod 640 ${shQuote(`${source}/plain.txt`)}
printf 'hardlinked content\\n' > ${shQuote(`${source}/hard-a.txt`)}
ln ${shQuote(`${source}/hard-a.txt`)} ${shQuote(`${source}/hard-b.txt`)}
printf 'owned content\\n' > ${shQuote(`${source}/owned.txt`)}
chown 12345:23456 ${shQuote(`${source}/owned.txt`)}
setfacl -m u:54321:r-- ${shQuote(`${source}/owned.txt`)}
printf 'inside dir\\n' > ${shQuote(`${source}/dir/inner.txt`)}
chmod 750 ${shQuote(`${source}/dir`)}`
      );
      await installPaxXattrFile(
        SERVICES.sshA,
        source,
        'xattr.txt',
        'xattr content\n',
        XATTR_KEY,
        XATTR_VALUE
      );
      await createSparseFile(
        SERVICES.sshA,
        `${source}/sparse.bin`,
        SPARSE_SIZE,
        'sparse-head\n',
        'sparse-tail\n'
      );

      const srcHardA = await statPath(SERVICES.sshA, `${source}/hard-a.txt`);
      const srcHardB = await statPath(SERVICES.sshA, `${source}/hard-b.txt`);
      expect(srcHardA.ino).toBe(srcHardB.ino);
      expect(srcHardA.links).toBe(2);
      const srcSparse = await statPath(SERVICES.sshA, `${source}/sparse.bin`);
      expect(srcSparse.size).toBe(SPARSE_SIZE);
      expect(srcSparse.blocks * 512).toBeLessThan(SPARSE_SIZE / 2);
      expect(await readXattrViaGnuTar(SERVICES.sshA, `${source}/xattr.txt`, XATTR_KEY, XATTR_VALUE)).toBe(1);

      const config = await lb.createBackup({
        ...pathBackupInput({
          name: `pm-ssh-${id}`,
          sourceKind: 'server',
          serverId,
          sourcePath: source,
          destinationKind: 'local',
          destinationPath: destination,
        }),
        preserveMetadata: true,
      });
      configIds.push(config.id);

      // Validate reports rsync ACL/xattr support on all endpoints.
      const validate = await lb.post<{
        ok: boolean;
        checks: Array<{ id: string; label: string; status: string; message: string }>;
      }>(`/api/backups/${config.id}/validate`);
      expect(validate.data.ok).toBe(true);
      const metadataCheck = validate.data.checks.find((check) => check.id === 'preserve-metadata');
      expect(metadataCheck, JSON.stringify(validate.data.checks)).toBeDefined();
      expect(metadataCheck!.status).toBe('pass');
      expect(metadataCheck!.message).toContain('rsync supports ACLs and xattrs on all endpoints');

      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');
      expect(run.artifactPath).toBe(destination);

      // --- Local destination (pulled from ssh-a) ----------------------------
      const dstHardA = await statPath(SERVICES.lb, `${destination}/hard-a.txt`);
      const dstHardB = await statPath(SERVICES.lb, `${destination}/hard-b.txt`);
      expect(dstHardA.ino).toBe(dstHardB.ino);
      expect(dstHardA.links).toBe(2);
      const dstSparse = await statPath(SERVICES.lb, `${destination}/sparse.bin`);
      expect(dstSparse.size).toBe(SPARSE_SIZE);
      expect(dstSparse.blocks * 512).toBeLessThan(SPARSE_SIZE / 2);
      const dstOwned = await statPath(SERVICES.lb, `${destination}/owned.txt`);
      expect(dstOwned.uid).toBe('12345');
      expect(dstOwned.gid).toBe('23456');
      const dstPlain = await statPath(SERVICES.lb, `${destination}/plain.txt`);
      expect(dstPlain.mode).toBe('640');
      expect(await readXattrInLb(`${destination}/xattr.txt`, XATTR_KEY)).toBe(XATTR_VALUE);
      const localAcl = await readXattrHexInLb(`${destination}/owned.txt`, 'system.posix_acl_access');
      expect(localAcl, 'ACL xattr on the local destination').toBeTruthy();
      expect(localAcl!.startsWith('02000000')).toBe(true);

      // --- Restore back onto ssh-a ------------------------------------------
      const restore = await lb.restore(run.id, {
        targetPath: restored,
        targetServerId: serverId,
        allowRetarget: true,
      });
      expect(restore.success).toBe(true);
      expect(restore.targetPath).toBe(restored);
      expect(restore.log ?? '').toContain('Restore completed successfully.');

      const resHardA = await statPath(SERVICES.sshA, `${restored}/hard-a.txt`);
      const resHardB = await statPath(SERVICES.sshA, `${restored}/hard-b.txt`);
      expect(resHardA.ino).toBe(resHardB.ino);
      expect(resHardA.links).toBe(2);
      const resSparse = await statPath(SERVICES.sshA, `${restored}/sparse.bin`);
      expect(resSparse.size).toBe(SPARSE_SIZE);
      expect(resSparse.blocks * 512).toBeLessThan(SPARSE_SIZE / 2);
      const resOwned = await statPath(SERVICES.sshA, `${restored}/owned.txt`);
      expect(resOwned.uid).toBe('12345');
      expect(resOwned.gid).toBe('23456');
      const resPlain = await statPath(SERVICES.sshA, `${restored}/plain.txt`);
      expect(resPlain.mode).toBe('640');
      expect(await readXattrViaGnuTar(SERVICES.sshA, `${restored}/xattr.txt`, XATTR_KEY, XATTR_VALUE)).toBe(1);
      const restoredAcl = (
        await execInService(SERVICES.sshA, `getfacl -p ${shQuote(`${restored}/owned.txt`)} 2>/dev/null`)
      ).stdout;
      expect(restoredAcl).toContain('user:54321:r--');
      const resDir = await statPath(SERVICES.sshA, `${restored}/dir`);
      expect(resDir.mode).toBe('750');
      // Content of sparse file: head and tail survived.
      const sparseHead = (
        await execInService(SERVICES.sshA, `head -c 12 ${shQuote(`${restored}/sparse.bin`)}`)
      ).stdout;
      expect(sparseHead).toBe('sparse-head\n');
      const sparseTail = (
        await execInService(SERVICES.sshA, `tail -c 12 ${shQuote(`${restored}/sparse.bin`)}`)
      ).stdout;
      expect(sparseTail).toBe('sparse-tail\n');
    },
    TEST_TIMEOUT_MS
  );

  test(
    'A3: failed restore sends restore.failed once with restoreId/restoreTarget; cancel and 400 validation stay silent',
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

        // Cancel a running restore: no webhook.
        const bigSource = `/data/rf-big-src-${id}`;
        const bigDestination = `/backups/rf-big-dst-${id}`;
        const bigTarget = `/data/rf-big-restored-${id}`;
        cleanupDirs.push(
          { service: SERVICES.lb, path: bigSource },
          { service: SERVICES.lb, path: bigDestination },
          { service: SERVICES.lb, path: bigTarget }
        );
        await execInService(
          SERVICES.lb,
          `mkdir -p ${shQuote(bigSource)} && head -c 402653184 /dev/zero > ${shQuote(
            `${bigSource}/big.bin`
          )}`
        );
        const bigConfig = await lb.createBackup(
          localPathBackupInput({
            name: `rf-big-${id}`,
            sourcePath: bigSource,
            destinationPath: bigDestination,
          })
        );
        configIds.push(bigConfig.id);
        const bigRun = await lb.runBackupToCompletion(bigConfig.id, {
          timeoutMs: RUN_TIMEOUT_MS,
        });
        expect(bigRun.status).toBe('success');

        const start = await lb.post<{ restoreId?: string; status?: string }>(
          `/api/history/${bigRun.id}/restore`,
          { confirm: true, allowRetarget: true, targetPath: bigTarget },
          { allowError: true }
        );
        expect(start.status).toBe(202);
        const cancelledRestoreId = String(start.data.restoreId ?? '');
        expect(cancelledRestoreId.length).toBeGreaterThan(0);

        let cancelStatus = 0;
        let cancelBody: { cancelled?: boolean; error?: string } = {};
        const cancelDeadline = Date.now() + 20_000;
        while (Date.now() < cancelDeadline) {
          const cancel = await lb.post<{ cancelled?: boolean; error?: string }>(
            `/api/restores/${cancelledRestoreId}/cancel`,
            undefined,
            { allowError: true }
          );
          cancelStatus = cancel.status;
          cancelBody = cancel.data;
          if (cancel.status === 200) break;
          if (cancel.status !== 404) {
            throw new Error(
              `cancel restore ${cancelledRestoreId} answered ${cancel.status}: ${cancel.text.slice(0, 400)}`
            );
          }
          await sleep(100);
        }
        expect(cancelStatus).toBe(200);
        expect(cancelBody.cancelled).toBe(true);

        let row: { status?: string; errorMessage?: string | null } = {};
        const rowDeadline = Date.now() + 60_000;
        while (Date.now() < rowDeadline) {
          row = (await lb.get<{ status?: string; errorMessage?: string | null }>(
            `/api/restores/${cancelledRestoreId}`
          )).data;
          if (row.status !== 'running') break;
          await sleep(200);
        }
        expect(row.status).toBe('failed');
        expect(row.errorMessage).toBe('Cancelled by user');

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
        expect(
          restoreFailed.some((entry) => entry.restoreId === cancelledRestoreId),
          'cancelled restore must not send restore.failed'
        ).toBe(false);
        expect(requests.some((request) => request.body.includes(`rf-invalid-${id}`))).toBe(false);
      } finally {
        await restoreSettings(lb, previousSettings).catch(() => undefined);
      }
    },
    TEST_TIMEOUT_MS
  );
});
