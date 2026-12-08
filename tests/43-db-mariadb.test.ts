/**
 * P0-14: MariaDB/MySQL dump + restore from a native client on `ssh-a`.
 *
 * - `dbEngine=mariadb` uses mariadb-dump/mariadb; `dbEngine=mysql` uses the
 *   mysqldump/mysql symlinks on the same server.
 * - Dumps are plain SQL with DROP TABLE IF EXISTS (so restoring over a
 *   populated database replaces tables) and a DEFINER=root view, which the
 *   restore pipeline must strip (ERROR 1227 otherwise).
 * - Verification is a checksum of an ordered query covering unicode, NULLs
 *   and BLOB columns.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  MARIADB_CHECKSUM_SQL,
  RUN_TIMEOUT_MS,
  TEST_TIMEOUT_MS,
  createTestServer,
  idSuffix,
  mariadbCreateDatabase,
  mariadbDropDatabase,
  mariadbQuery,
  mariadbScript,
  mariadbSeedSql,
  removeCreatedResources,
} from '../src/lib/docker-db';
import { MARIADB, SERVICES, execInService, shQuote } from '../src/lib/env';
import { pathExists } from '../src/lib/fixtures';
import { LbClient } from '../src/lib/lb';

let lb: LbClient;
let serverId = '';
let sshKeyId = '';

const databases: string[] = [];
const cleanup: {
  configIds: string[];
  serverIds: string[];
  sshKeyIds: string[];
} = { configIds: [], serverIds: [], sshKeyIds: [] };

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();

  const id = idSuffix();
  const server = await createTestServer(lb, { name: `g4-maria-server-${id}`, host: SERVICES.sshA });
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
  for (const database of databases) {
    await mariadbDropDatabase(database).catch(() => undefined);
  }
  await removeCreatedResources(lb, cleanup);
}, TEST_TIMEOUT_MS);

async function createSeededDatabase(name: string, options: { view?: boolean; rows?: number } = {}) {
  await mariadbCreateDatabase(name);
  databases.push(name);
  await mariadbScript(name, mariadbSeedSql(options.rows ?? 300));
  if (options.view !== false) {
    // A DEFINER=root view makes the restore fail with ERROR 1227 unless the
    // DEFINER clause is stripped, so this doubles as the strip regression.
    await mariadbScript(
      name,
      `CREATE DEFINER='root'@'localhost' VIEW item_labels AS SELECT id, label FROM items;`
    );
  }
}

async function checksum(name: string): Promise<string> {
  return mariadbQuery(name, MARIADB_CHECKSUM_SQL);
}

function mariadbConfig(options: {
  name: string;
  engine: 'mariadb' | 'mysql';
  serverId?: string | null;
  database: string;
  destinationPath: string;
}) {
  return {
    name: options.name,
    sourceKind: options.serverId ? 'server' : 'local',
    serverId: options.serverId ?? null,
    sourceType: 'database',
    dbEngine: options.engine,
    dbClient: 'native',
    dbHost: MARIADB.host,
    dbPort: MARIADB.port,
    dbUser: MARIADB.user,
    dbPassword: MARIADB.password,
    sourcePath: options.database,
    destinationKind: 'local',
    destinationPath: options.destinationPath,
    schedule: '0 3 * * *',
    enabled: false,
    enableEncryption: false,
    enableVersioning: false,
    enableFileRetention: false,
  };
}

describe('43 mariadb/mysql dump and restore', () => {
  test(
    'P0-14: mariadb native dump from ssh-a, restore over the mutated database',
    async () => {
      const id = idSuffix();
      const database = `lbtg4maria${id}`;
      const destination = `/backups/g4-maria-${id}`;
      await createSeededDatabase(database);

      const originalChecksum = await checksum(database);
      expect(originalChecksum).toMatch(/^[0-9a-f]{32}$/);
      expect(await mariadbQuery(database, 'SELECT count(*) FROM items;')).toBe('300');

      const config = await lb.createBackup(
        mariadbConfig({
          name: `g4-maria-${id}`,
          engine: 'mariadb',
          serverId,
          database,
          destinationPath: destination,
        })
      );
      cleanup.configIds.push(config.id);

      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');
      const artifact = `${destination}/${database}.sql.gz`;
      expect(run.artifactPath).toBe(artifact);
      expect(await pathExists(SERVICES.lb, artifact)).toBe(true);

      await execInService(SERVICES.lb, `gzip -t ${shQuote(artifact)}`);
      const dumpHead = (
        await execInService(SERVICES.lb, `gzip -dc ${shQuote(artifact)} | head -160`)
      ).stdout;
      expect(dumpHead).toContain('CREATE TABLE `items`');
      expect(dumpHead).toContain('INSERT INTO `items`');
      expect(dumpHead).toContain('DROP TABLE IF EXISTS');
      // The view definition carries root's DEFINER, which the restore strips.
      expect(
        (await execInService(SERVICES.lb, `gzip -dc ${shQuote(artifact)} | grep -c DEFINER`))
          .stdout.trim()
      ).not.toBe('0');

      // mysqldump includes DROP TABLE IF EXISTS, so restoring over a populated
      // database replaces the tables (unlike PostgreSQL).
      await mariadbScript(
        database,
        `DELETE FROM items WHERE id % 2 = 0;
UPDATE items SET label = 'mutated' WHERE id = 1;`
      );
      const mutatedChecksum = await checksum(database);
      expect(mutatedChecksum).not.toBe(originalChecksum);
      expect(await mariadbQuery(database, 'SELECT count(*) FROM items;')).toBe('150');

      const restored = await lb.restore(run.id, { allowRetarget: true });
      expect(restored.success).toBe(true);
      expect(restored.database).toBe(database);
      expect(restored.log).toContain('Engine: mariadb');
      expect(restored.log).toContain('Restore completed successfully.');

      expect(await checksum(database)).toBe(originalChecksum);
      expect(await mariadbQuery(database, 'SELECT count(*) FROM items;')).toBe('300');
      expect(await mariadbQuery(database, 'SELECT label FROM items WHERE id = 3;')).toBe(
        'fila 3 ñandú ☃ 日本語'
      );
      expect(await mariadbQuery(database, 'SELECT count(*) FROM items WHERE note IS NULL;')).toBe(
        '42'
      );
      expect(
        await mariadbQuery(database, 'SELECT count(*) FROM items WHERE payload IS NULL;')
      ).toBe('60');

      // The DEFINER=root view was restored as the restoring user, not root.
      expect(await mariadbQuery(database, 'SELECT count(*) FROM item_labels;')).toBe('300');
      expect(
        await mariadbQuery(
          database,
          `SELECT DEFINER FROM information_schema.VIEWS WHERE TABLE_SCHEMA = '${database}' AND TABLE_NAME = 'item_labels';`
        )
      ).not.toContain('root');
    },
    TEST_TIMEOUT_MS
  );

  test(
    'dbEngine=mysql (mysqldump/mysql binaries) works against the same server',
    async () => {
      const id = idSuffix();
      const database = `lbtg4mysql${id}`;
      const destination = `/backups/g4-mysql-${id}`;
      await createSeededDatabase(database, { view: false, rows: 120 });
      const originalChecksum = await checksum(database);

      const config = await lb.createBackup(
        mariadbConfig({
          name: `g4-mysql-${id}`,
          engine: 'mysql',
          serverId,
          database,
          destinationPath: destination,
        })
      );
      cleanup.configIds.push(config.id);

      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');
      const artifact = `${destination}/${database}.sql.gz`;
      expect(run.artifactPath).toBe(artifact);
      await execInService(SERVICES.lb, `gzip -t ${shQuote(artifact)}`);

      await mariadbScript(database, `DELETE FROM items WHERE id <= 60;`);
      expect(await checksum(database)).not.toBe(originalChecksum);

      const restored = await lb.restore(run.id, { allowRetarget: true });
      expect(restored.success).toBe(true);
      expect(restored.log).toContain('Engine: mysql');
      expect(await checksum(database)).toBe(originalChecksum);
      expect(await mariadbQuery(database, 'SELECT count(*) FROM items;')).toBe('120');
    },
    TEST_TIMEOUT_MS
  );

  // LB-BUG: local native dumps (postgres/mysql/mariadb) hang forever in
  // pipeDumpToGzip — src/lib/database/index.ts:837-841 attaches the
  // `out.on('finish')` listener after the stream may already be finished, so
  // the promise never resolves and the run stays `running` without an artifact.
  // Server-native and docker-client dumps gzip in a shell and are unaffected.
  test.skip(
    'mariadb native dump/restore from the LazyBackup host (local source)',
    async () => {
      const id = idSuffix();
      const database = `lbtg4marial${id}`;
      const destination = `/backups/g4-marial-${id}`;
      await createSeededDatabase(database);
      const originalChecksum = await checksum(database);

      const config = await lb.createBackup(
        mariadbConfig({
          name: `g4-maria-local-${id}`,
          engine: 'mariadb',
          serverId: null,
          database,
          destinationPath: destination,
        })
      );
      cleanup.configIds.push(config.id);

      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');
      const artifact = `${destination}/${database}.sql.gz`;
      expect(run.artifactPath).toBe(artifact);
      await execInService(SERVICES.lb, `gzip -t ${shQuote(artifact)}`);

      await mariadbScript(database, `DELETE FROM items WHERE id > 100;`);
      expect(await checksum(database)).not.toBe(originalChecksum);

      const restored = await lb.restore(run.id, { allowRetarget: true });
      expect(restored.success).toBe(true);
      expect(restored.database).toBe(database);
      expect(await checksum(database)).toBe(originalChecksum);
      expect(await mariadbQuery(database, 'SELECT count(*) FROM items;')).toBe('300');
    },
    TEST_TIMEOUT_MS
  );

  test(
    'POST /api/backups/database/test: mariadb credentials are validated',
    async () => {
      const base = {
        dbEngine: 'mariadb' as const,
        dbClient: 'native' as const,
        dbHost: MARIADB.host,
        dbPort: MARIADB.port,
        dbUser: MARIADB.user,
        sourcePath: MARIADB.database,
      };

      const good = await lb.post<{ success: boolean; result: string }>('/api/backups/database/test', {
        ...base,
        sourceKind: 'local',
        dbPassword: MARIADB.password,
      });
      expect(good.status).toBe(200);
      expect(good.data.success).toBe(true);
      expect(good.data.result.trim()).toBe('1');

      const bad = await lb.post<{ error?: string }>(
        '/api/backups/database/test',
        { ...base, sourceKind: 'local', dbPassword: 'definitely-wrong' },
        { allowError: true }
      );
      expect(bad.status).toBe(400);
      expect(String(bad.data?.error ?? '')).toMatch(/access denied|authentication|password/i);
    },
    TEST_TIMEOUT_MS
  );
});
