/**
 * v0.8 / A6 — PostgreSQL restore in place over a non-empty database.
 *
 * The dump now uses `pg_dump --clean --if-exists`, so restoring over tables
 * that still exist drops and recreates them inside the single restore
 * transaction instead of failing and rolling back.
 *
 * The source server is PostgreSQL **16** while the LazyBackup host ships
 * `pg_dump` 18, whose dump starts with `SET transaction_timeout = 0;`. The
 * restore filters that statement, so the 18 → 16 skew this test creates is
 * exactly the second half of A6: dump from 16, mutate, restore in place, and
 * compare the checksum of an ordered query with the dumped state.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  POSTGRES_CHECKSUM_SQL,
  RUN_TIMEOUT_MS,
  TEST_TIMEOUT_MS,
  dindPsql,
  idSuffix,
  postgresSeedSql,
  removeDockerContainer,
  startDindPostgres,
} from '../src/lib/docker-db';
import { SERVICES, execInService, shQuote } from '../src/lib/env';
import { LbClient } from '../src/lib/lb';

const PG_PORT = 18439;
const PG_USER = 'lbt';
const PG_PASSWORD = 'lbtpass';
const PG_ADMIN_DB = 'postgres';

let lb: LbClient;
let serverContainer = '';
let configId = '';
let runId = '';
let database = '';
let destination = '';
const databases: string[] = [];

async function pgAdminSql(sql: string): Promise<string> {
  return dindPsql(serverContainer, PG_ADMIN_DB, sql, { user: PG_USER, tuples: true });
}

async function checksum(name: string): Promise<string> {
  return dindPsql(serverContainer, name, POSTGRES_CHECKSUM_SQL, { user: PG_USER, tuples: true });
}

async function query(name: string, sql: string): Promise<string> {
  return dindPsql(serverContainer, name, sql, { user: PG_USER, tuples: true });
}

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();

  const id = idSuffix();
  destination = `/backups/a6-pg16-${id}`;
  // Explicit 16: the runner's pg_dump is newer than the server on purpose.
  serverContainer = `lbt-a6-pg16-${id}`;
  await startDindPostgres({
    name: serverContainer,
    image: 'postgres:16-alpine',
    user: PG_USER,
    password: PG_PASSWORD,
    database: PG_ADMIN_DB,
    port: PG_PORT,
  });

  database = `lbta6pg${id}`;
  await pgAdminSql(`CREATE DATABASE "${database}" OWNER ${PG_USER};`);
  databases.push(database);
  await dindPsql(serverContainer, database, postgresSeedSql(300), { user: PG_USER });

  const config = await lb.createBackup({
    name: `a6-pg16-${id}`,
    sourceKind: 'local',
    serverId: null,
    sourceType: 'database',
    dbEngine: 'postgres',
    dbClient: 'native',
    dbHost: SERVICES.dind,
    dbPort: PG_PORT,
    dbUser: PG_USER,
    dbPassword: PG_PASSWORD,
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
  configId = config.id;

  const run = await lb.runBackupToCompletion(configId, { timeoutMs: RUN_TIMEOUT_MS });
  runId = run.id;
}, TEST_TIMEOUT_MS);

afterAll(async () => {
  for (const name of databases) {
    await pgAdminSql(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE);`).catch(() => undefined);
  }
  if (serverContainer) await removeDockerContainer(serverContainer).catch(() => undefined);
  await lb.del(`/api/backups/${configId}`, { allowError: true });
}, TEST_TIMEOUT_MS);

describe('89 postgres in-place restore', () => {
  test(
    'a clean dump restores over existing tables and yields the dumped state',
    async () => {
      const originalChecksum = await checksum(database);
      expect(originalChecksum).toMatch(/^[0-9a-f]{32}$/);
      expect(await query(database, 'SELECT count(*) FROM items;')).toBe('300');

      const run = await lb.getHistory(runId);
      expect(run.status).toBe('success');
      const artifact = run.artifactPath;
      expect(artifact).toBe(`${destination}/${database}.sql.gz`);
      expect(typeof artifact).toBe('string');
      await execInService(SERVICES.lb, `gzip -t ${shQuote(artifact as string)}`);
      const dumpHead = (
        await execInService(SERVICES.lb, `gzip -dc ${shQuote(artifact as string)} | head -160`)
      ).stdout;
      expect(dumpHead).toContain('CREATE TABLE public.items');
      expect(dumpHead).toContain('COPY public.items');
      // pg_dump --clean --if-exists: no manual prep needed before a restore.
      expect(dumpHead).toContain('DROP TABLE IF EXISTS public.items');
      expect(dumpHead).not.toContain('CREATE DATABASE');
      // pg_dump 18 against a 16 server: the restore filters this line.
      expect(dumpHead).toContain('SET transaction_timeout = 0;');

      // Mutate the live database: fewer rows, changed values, one extra row.
      await dindPsql(
        serverContainer,
        database,
        `DELETE FROM items WHERE id % 2 = 0;
UPDATE items SET label = 'mutated', amount = 0 WHERE id = 1;
INSERT INTO items (id, label, note, amount, payload, created_at)
VALUES (99999, 'extra row', NULL, 1, NULL, timestamptz '2024-06-01 00:00:00+00');`,
        { user: PG_USER }
      );
      expect(await checksum(database)).not.toBe(originalChecksum);
      expect(await query(database, 'SELECT count(*) FROM items;')).toBe('151');

      // In place: no target fields, no allowRetarget. This is the restore that
      // used to fail because the dump had no DROP statements.
      const restored = await lb.post<{
        success: boolean;
        database?: string;
        log?: string;
        restoreId?: string;
      }>(`/api/history/${runId}/restore?wait=1`, { confirm: true });
      expect(restored.status).toBe(200);
      expect(restored.data.success).toBe(true);
      expect(restored.data.database).toBe(database);
      expect(restored.data.log ?? '').toContain('Restore completed successfully.');
      expect(typeof restored.data.restoreId).toBe('string');

      expect(await checksum(database)).toBe(originalChecksum);
      expect(await query(database, 'SELECT count(*) FROM items;')).toBe('300');
      expect(await query(database, 'SELECT label FROM items WHERE id = 3;')).toBe(
        'fila 3 ñandú ☃ 日本語'
      );
      expect(await query(database, 'SELECT count(*) FROM items WHERE id = 99999;')).toBe('0');
    },
    TEST_TIMEOUT_MS
  );
});
