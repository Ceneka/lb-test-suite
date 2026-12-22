/**
 * 136 — retention is skipped while a restore test reads the destination, and
 * the next run applies it.
 *
 * A versioned PostgreSQL dump config (`versionsToKeep: 1`) has one successful
 * run. A restore test is started on that run; while it is active a second
 * backup completes with a new version. Its log must say
 * `Retention skipped: a restore test is reading this backup; the next run
 * applies it`, both version dirs must survive, and the restore test must still
 * finish `ok`. A third backup after the test finished applies retention: only
 * the newest version folder remains and the two older runs are flagged as
 * removed by version retention.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { POSTGRES_CHECKSUM_SQL, postgresSeedSql } from '../src/lib/docker-db';
import { SERVICES, execInService, shQuote } from '../src/lib/env';
import { listDir, pathExists } from '../src/lib/fixtures';
import {
  REL,
  resetRelInstance,
  startRelInstance,
  stopRelInstance,
} from '../src/lib/instances';
import { LbClient } from '../src/lib/lb';
import { artifactRemoval } from '../src/lib/local-semantics';
import { artifactPathOf, createRootServer, RUN_TIMEOUT_MS, uniqueSuffix } from '../src/lib/server-paths';
import { startRestoreTest, waitForRestoreTestRun } from '../src/lib/restore-test';

const SERVICE = REL.retention;
const TEST_IMAGE = 'lbt-lazybackup:dev';
const TEST_TIMEOUT_MS = 300_000;

let lb: LbClient;
let suffix = '';
let database = '';
let serverId = '';
const databases: string[] = [];
const RETAIN_SKIP =
  'Retention skipped: a restore test is reading this backup; the next run applies it';

async function pgSql(targetDb: string, sql: string, tuples = false): Promise<string> {
  const encoded = Buffer.from(sql, 'utf8').toString('base64');
  return (
    await execInService(
      SERVICES.postgres,
      `printf '%s' ${shQuote(encoded)} | base64 -d | PGPASSWORD=lbtpass psql -X -q ${
        tuples ? '-tA ' : ''
      }-v ON_ERROR_STOP=1 -h 127.0.0.1 -U lbt -d ${shQuote(targetDb)}`
    )
  ).stdout.trim();
}

async function createDatabase(name: string, sql?: string): Promise<void> {
  databases.push(name);
  await pgSql('postgres', `CREATE DATABASE "${name}" OWNER lbt;`);
  if (sql) await pgSql(name, sql);
}

function versionNames(entries: string[]): string[] {
  return entries.filter((name) => /^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}(?:-\d+)?$/.test(name));
}

beforeAll(async () => {
  suffix = uniqueSuffix();
  await resetRelInstance(SERVICE);
  lb = await startRelInstance(SERVICE, { image: TEST_IMAGE });
  await lb.bootstrap();
  database = `relret${suffix}`;
  await createDatabase(database, postgresSeedSql(3000));
  const srv = await createRootServer(lb, SERVICES.sshA, `retention-${suffix}`);
  serverId = srv.serverId;
}, 180_000);

afterAll(async () => {
  for (const name of databases) {
    await pgSql('postgres', `DROP DATABASE IF EXISTS "${name}" WITH (FORCE);`).catch(() => undefined);
  }
  await stopRelInstance(SERVICE).catch(() => undefined);
}, 120_000);

describe('136 retention during a restore test', () => {
  test(
    'a backup finishing during its restore test skips retention; the next run applies it',
    async () => {
      const destination = `/backups/rel-retention-${suffix}`;
      const config = await lb.createBackup({
        name: `rel-retention-${suffix}`,
        sourceKind: 'server',
        serverId,
        sourceType: 'database',
        dbEngine: 'postgres',
        dbClient: 'native',
        dbHost: 'postgres',
        dbPort: 5432,
        dbUser: 'lbt',
        dbPassword: 'lbtpass',
        sourcePath: database,
        destinationKind: 'local',
        destinationPath: destination,
        schedule: '0 3 * * *',
        enabled: false,
        enableEncryption: false,
        enableDedup: false,
        enableVersioning: true,
        versionsToKeep: 1,
        enableFileRetention: false,
      });

      const run1 = await lb.runBackupToCompletion(config.id, {
        timeoutMs: RUN_TIMEOUT_MS,
        intervalMs: 200,
      });
      expect(run1.status).toBe('success');
      const artifact1 = artifactPathOf(run1);
      expect(await pathExists(SERVICE, artifact1)).toBe(true);
      expect(versionNames(await listDir(SERVICE, destination))).toHaveLength(1);

      // Start a restore test on run1 (async: active flag is set before 202).
      const { verifyId } = await startRestoreTest(lb, config.id, { historyId: run1.id });

      // While the restore test is active, change the source and run backup #2.
      await pgSql(
        database,
        `UPDATE items SET label = label || ' ret2' WHERE id <= 5;
         INSERT INTO items (id, label, note, amount, payload, created_at)
         VALUES (400001, 'retention run 2', NULL, 1.2500, NULL, timestamptz '2025-02-01 00:00:00+00');`
      );
      const run2 = await lb.runBackupToCompletion(config.id, {
        timeoutMs: RUN_TIMEOUT_MS,
        intervalMs: 100,
      });
      expect(run2.status).toBe('success');
      const artifact2 = artifactPathOf(run2);
      expect(artifact2).not.toBe(artifact1);
      expect(run2.logOutput ?? '').toContain(RETAIN_SKIP);

      // The old version was NOT deleted while the restore test was active.
      expect(await pathExists(SERVICE, artifact1)).toBe(true);
      expect(await pathExists(SERVICE, artifact2)).toBe(true);
      const versionsAfter2 = versionNames(await listDir(SERVICE, destination));
      expect(versionsAfter2, JSON.stringify(versionsAfter2)).toHaveLength(2);

      // The restore test still finishes ok on the untouched run1 artifact.
      const restoreTest = await waitForRestoreTestRun(lb, verifyId, 300_000);
      expect(restoreTest.status, `restore test log:\n${restoreTest.logOutput ?? ''}`).toBe('ok');
      expect(restoreTest.result?.ok).toBe(true);
      expect(restoreTest.kind).toBe('restore_test');

      // Run #3 happens after the test finished and applies the retention (keep 1).
      await pgSql(database, `UPDATE items SET amount = amount + 1 WHERE id <= 3;`);
      const run3 = await lb.runBackupToCompletion(config.id, {
        timeoutMs: RUN_TIMEOUT_MS,
        intervalMs: 200,
      });
      expect(run3.status).toBe('success');
      const artifact3 = artifactPathOf(run3);
      expect(run3.logOutput ?? '').not.toContain(RETAIN_SKIP);
      expect(await pathExists(SERVICE, artifact3)).toBe(true);
      expect(await pathExists(SERVICE, artifact1)).toBe(false);
      expect(await pathExists(SERVICE, artifact2)).toBe(false);
      const versionsAfter3 = versionNames(await listDir(SERVICE, destination));
      expect(versionsAfter3, JSON.stringify(versionsAfter3)).toHaveLength(1);
      expect(versionsAfter3[0]).toBe(artifact3.slice(destination.length + 1).split('/')[0]);

      // Pruned history rows are flagged; the newest run still restores.
      const pruned1 = await lb.getHistory(run1.id);
      const pruned2 = await lb.getHistory(run2.id);
      expect(artifactRemoval(pruned1).removed).toBe(true);
      expect(artifactRemoval(pruned1).reason ?? '').toContain('version retention');
      expect(artifactRemoval(pruned2).removed).toBe(true);

      const restoredDb = `relret_new_${suffix}`;
      await createDatabase(restoredDb);
      const restored = await lb.restore(run3.id, {
        databaseName: restoredDb,
        targetServerId: serverId,
        allowRetarget: true,
      });
      expect(restored.success).toBe(true);
      const checksumSource = await pgSql(database, POSTGRES_CHECKSUM_SQL, true);
      const checksumRestored = await pgSql(restoredDb, POSTGRES_CHECKSUM_SQL, true);
      expect(checksumRestored).toBe(checksumSource);
    },
    TEST_TIMEOUT_MS
  );

  // LB-BUG (KNOWN_ISSUES.md B7): `pipeDumpToGzip` attaches `collectStd` to the
  // gzip stdout that is also piped into the archive/or inspector, buffering the
  // whole binary archive (and dump SQL stdout) into the run log. The log then
  // contains NUL/gzip bytes and everything appended after it (such as the
  // retention line) is unreadable through the API. Re-enable once B7 is fixed.
  test.skip('LB-BUG: a local native dump log has no raw archive bytes', async () => {
    const destination = `/backups/rel-retention-local-${suffix}`;
    const config = await lb.createBackup({
      name: `rel-retention-local-${suffix}`,
      sourceKind: 'local',
      sourceType: 'database',
      dbEngine: 'postgres',
      dbClient: 'native',
      dbHost: 'postgres',
      dbPort: 5432,
      dbUser: 'lbt',
      dbPassword: 'lbtpass',
      sourcePath: database,
      destinationKind: 'local',
      destinationPath: destination,
      schedule: '0 3 * * *',
      enabled: false,
      enableEncryption: false,
      enableDedup: false,
      enableVersioning: false,
      enableFileRetention: false,
    });
    const run = await lb.runBackupToCompletion(config.id, {
      timeoutMs: RUN_TIMEOUT_MS,
      intervalMs: 200,
    });
    expect(run.status).toBe('success');
    const log = run.logOutput ?? '';
    expect(log).not.toContain('CREATE TABLE');
    expect(log).not.toContain('\u001f');
    expect(log.length).toBeLessThan(100_000);
  });
});
