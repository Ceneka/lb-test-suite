/**
 * P1-17: SQLite database dumps (native-only) on a server and on the
 * LazyBackup host.
 *
 * - The dump is a consistent `sqlite3 .backup` snapshot compressed to
 *   `.sqlite.gz`; the artifact itself must open and pass integrity_check.
 * - Restore replaces the target file atomically and removes stale
 *   `-wal`/`-shm`/`-journal` sidecars from the previous database.
 * - Content is compared with a canonical checksum of an ordered query.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  SQLITE_CHECKSUM_SQL,
  RUN_TIMEOUT_MS,
  TEST_TIMEOUT_MS,
  createTestServer,
  idSuffix,
  removeCreatedResources,
  sqliteQuery,
  sqliteScript,
  sqliteSeedSql,
} from '../src/lib/docker-db';
import { SERVICES, execInService, shQuote } from '../src/lib/env';
import { pathExists } from '../src/lib/fixtures';
import { LbClient } from '../src/lib/lb';

let lb: LbClient;
let serverId = '';
let sshKeyId = '';

const cleanup: {
  configIds: string[];
  serverIds: string[];
  sshKeyIds: string[];
} = { configIds: [], serverIds: [], sshKeyIds: [] };

/** SQLite files created by these scenarios, removed in afterAll. */
const sqliteFiles: Array<{ service: string; dbPath: string }> = [];

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();

  const id = idSuffix();
  const server = await createTestServer(lb, { name: `g4-sqlite-server-${id}`, host: SERVICES.sshA });
  serverId = server.serverId;
  sshKeyId = server.sshKeyId;
  cleanup.serverIds.push(serverId);
  cleanup.sshKeyIds.push(sshKeyId);

  const probe = await lb.testServer(serverId);
  if (!probe.success) {
    throw new Error(`ssh-a server probe failed: ${probe.message ?? '(no message)'}`);
  }
}, TEST_TIMEOUT_MS);

afterAll(async () => {
  for (const file of sqliteFiles) {
    await execInService(
      file.service,
      `rm -f ${shQuote(file.dbPath)} ${shQuote(`${file.dbPath}-wal`)} ${shQuote(
        `${file.dbPath}-shm`
      )} ${shQuote(`${file.dbPath}-journal`)}`,
      { allowFailure: true }
    ).catch(() => undefined);
  }
  await removeCreatedResources(lb, cleanup);
}, TEST_TIMEOUT_MS);

function sqliteConfig(options: {
  name: string;
  serverId?: string | null;
  dbPath: string;
  destinationPath: string;
}) {
  return {
    name: options.name,
    sourceKind: options.serverId ? 'server' : 'local',
    serverId: options.serverId ?? null,
    sourceType: 'database',
    dbEngine: 'sqlite',
    dbClient: 'native',
    sourcePath: options.dbPath,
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

/** Decompress an artifact to a throwaway file and open it with sqlite3. */
async function inspectArtifact(artifact: string, suffix: string): Promise<{
  integrity: string;
  checksum: string;
  count: string;
}> {
  const copy = `/tmp/lbt-g4-artifact-${suffix}.db`;
  await execInService(SERVICES.lb, `rm -f ${shQuote(copy)} && gzip -dc ${shQuote(artifact)} > ${shQuote(copy)}`);
  try {
    return {
      integrity: await sqliteQuery(SERVICES.lb, copy, 'PRAGMA integrity_check;'),
      checksum: await sqliteQuery(SERVICES.lb, copy, SQLITE_CHECKSUM_SQL),
      count: await sqliteQuery(SERVICES.lb, copy, 'SELECT count(*) FROM items;'),
    };
  } finally {
    await execInService(SERVICES.lb, `rm -f ${shQuote(copy)}`).catch(() => undefined);
  }
}

async function pathMissing(service: string, filePath: string): Promise<boolean> {
  const result = await execInService(service, `test ! -e ${shQuote(filePath)}`, {
    allowFailure: true,
  });
  return result.code === 0;
}

describe('45 sqlite dumps and restores', () => {
  test(
    'P1-17: SQLite on a server (ssh-a has sqlite3): dump, mutate, restore',
    async () => {
      const id = idSuffix();
      const stem = `g4-sqlite-${id}`;
      const dbPath = `/data/${stem}.db`;
      const destination = `/backups/g4-sqlite-${id}`;
      sqliteFiles.push({ service: SERVICES.sshA, dbPath });
      await sqliteScript(SERVICES.sshA, dbPath, sqliteSeedSql(50));

      const originalChecksum = await sqliteQuery(SERVICES.sshA, dbPath, SQLITE_CHECKSUM_SQL);
      expect(originalChecksum.length).toBeGreaterThan(100);
      expect(await sqliteQuery(SERVICES.sshA, dbPath, 'PRAGMA integrity_check;')).toBe('ok');
      expect(await sqliteQuery(SERVICES.sshA, dbPath, 'SELECT count(*) FROM items;')).toBe('50');

      const config = await lb.createBackup(
        sqliteConfig({
          name: `g4-sqlite-server-${id}`,
          serverId,
          dbPath,
          destinationPath: destination,
        })
      );
      cleanup.configIds.push(config.id);

      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');
      const artifact = `${destination}/${stem}.sqlite.gz`;
      expect(run.artifactPath).toBe(artifact);
      expect(await pathExists(SERVICES.lb, artifact)).toBe(true);
      expect(run.logOutput ?? '').toContain('Database Dump Backup');
      // sqlite3 is present on ssh-a: no cp fallback warning.
      expect(run.logOutput ?? '').not.toContain('falling back to cp');

      // The artifact is a real, openable SQLite database with the same rows.
      const inspected = await inspectArtifact(artifact, `server-${id}`);
      expect(inspected.integrity).toBe('ok');
      expect(inspected.count).toBe('50');
      expect(inspected.checksum).toBe(originalChecksum);

      // Mutate the source and leave stale WAL sidecars, like a crashed writer
      // would. Restoring must replace the file and remove the sidecars.
      await sqliteScript(SERVICES.sshA, dbPath, 'DELETE FROM items WHERE id > 10;');
      await execInService(
        SERVICES.sshA,
        `printf stale > ${shQuote(`${dbPath}-wal`)} && printf stale > ${shQuote(`${dbPath}-shm`)} && printf stale > ${shQuote(`${dbPath}-journal`)}`
      );
      const mutatedChecksum = await sqliteQuery(SERVICES.sshA, dbPath, SQLITE_CHECKSUM_SQL);
      expect(mutatedChecksum).not.toBe(originalChecksum);

      const restored = await lb.restore(run.id, { allowRetarget: true });
      expect(restored.success).toBe(true);
      expect(restored.database).toBe(dbPath);
      expect(restored.log).toContain('Engine: sqlite');
      expect(restored.log).toContain('Restore completed successfully.');

      expect(await sqliteQuery(SERVICES.sshA, dbPath, SQLITE_CHECKSUM_SQL)).toBe(
        originalChecksum
      );
      expect(await sqliteQuery(SERVICES.sshA, dbPath, 'PRAGMA integrity_check;')).toBe('ok');
      expect(await sqliteQuery(SERVICES.sshA, dbPath, 'SELECT count(*) FROM items;')).toBe('50');
      expect(await pathMissing(SERVICES.sshA, `${dbPath}-wal`)).toBe(true);
      expect(await pathMissing(SERVICES.sshA, `${dbPath}-shm`)).toBe(true);
      expect(await pathMissing(SERVICES.sshA, `${dbPath}-journal`)).toBe(true);

      // POST /api/backups/database/test: readable file succeeds, missing fails.
      const probeBase = {
        sourceKind: 'server' as const,
        serverId,
        dbEngine: 'sqlite' as const,
        dbClient: 'native' as const,
        dbUser: '',
        sourcePath: dbPath,
      };
      const good = await lb.post<{ success: boolean }>('/api/backups/database/test', probeBase);
      expect(good.status).toBe(200);
      expect(good.data.success).toBe(true);

      const missing = await lb.post<{ error?: string }>(
        '/api/backups/database/test',
        { ...probeBase, sourcePath: `/data/lbt-g4-missing-${id}.db` },
        { allowError: true }
      );
      expect(missing.status).toBe(400);
      expect(String(missing.data?.error ?? '')).toMatch(/Database connection failed/i);
    },
    TEST_TIMEOUT_MS
  );

  test(
    'P1-17: SQLite on the LazyBackup host: dump, restore to a new path and in place',
    async () => {
      const id = idSuffix();
      const stem = `g4-sqlite-local-${id}`;
      const dbPath = `/data/${stem}.db`;
      const restoredPath = `/data/${stem}-restored.db`;
      const destination = `/backups/g4-sqlite-local-${id}`;
      sqliteFiles.push({ service: SERVICES.lb, dbPath });
      sqliteFiles.push({ service: SERVICES.lb, dbPath: restoredPath });
      await sqliteScript(SERVICES.lb, dbPath, sqliteSeedSql(50));
      const originalChecksum = await sqliteQuery(SERVICES.lb, dbPath, SQLITE_CHECKSUM_SQL);

      const config = await lb.createBackup(
        sqliteConfig({
          name: `g4-sqlite-local-${id}`,
          serverId: null,
          dbPath,
          destinationPath: destination,
        })
      );
      cleanup.configIds.push(config.id);

      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');
      const artifact = `${destination}/${stem}.sqlite.gz`;
      expect(run.artifactPath).toBe(artifact);
      const inspected = await inspectArtifact(artifact, `local-${id}`);
      expect(inspected.integrity).toBe('ok');
      expect(inspected.checksum).toBe(originalChecksum);

      // Mutate the source between backup and restore.
      await sqliteScript(SERVICES.lb, dbPath, 'DELETE FROM items WHERE id % 2 = 0;');
      expect(await sqliteQuery(SERVICES.lb, dbPath, SQLITE_CHECKSUM_SQL)).not.toBe(
        originalChecksum
      );

      // Restore to a different file: the mutated original must stay untouched.
      const toNewPath = await lb.restore(run.id, { databaseName: restoredPath, allowRetarget: true });
      expect(toNewPath.success).toBe(true);
      expect(toNewPath.database).toBe(restoredPath);
      expect(await sqliteQuery(SERVICES.lb, restoredPath, SQLITE_CHECKSUM_SQL)).toBe(
        originalChecksum
      );
      expect(await sqliteQuery(SERVICES.lb, restoredPath, 'PRAGMA integrity_check;')).toBe('ok');
      expect(await sqliteQuery(SERVICES.lb, dbPath, 'SELECT count(*) FROM items;')).toBe('25');

      // Restore in place over a deleted file with stale sidecars.
      await execInService(
        SERVICES.lb,
        `rm -f ${shQuote(dbPath)} && printf stale > ${shQuote(`${dbPath}-wal`)}`
      );
      const inPlace = await lb.restore(run.id, { allowRetarget: true });
      expect(inPlace.success).toBe(true);
      expect(inPlace.database).toBe(dbPath);
      expect(inPlace.log).toContain('Restore completed successfully.');
      expect(await sqliteQuery(SERVICES.lb, dbPath, SQLITE_CHECKSUM_SQL)).toBe(originalChecksum);
      expect(await sqliteQuery(SERVICES.lb, dbPath, 'PRAGMA integrity_check;')).toBe('ok');
      expect(await pathMissing(SERVICES.lb, `${dbPath}-wal`)).toBe(true);
    },
    TEST_TIMEOUT_MS
  );
});
