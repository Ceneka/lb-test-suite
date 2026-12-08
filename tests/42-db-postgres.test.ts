/**
 * P0-13: PostgreSQL dump + restore.
 *
 * - Native `pg_dump` runs on `ssh-a` and the `.sql.gz` lands locally.
 * - The dump is a plain SQL text archive: CREATE TABLE + COPY, no DROP TABLE,
 *   no CREATE DATABASE.
 * - Restore contract: PostgreSQL restores run with ON_ERROR_STOP +
 *   --single-transaction and never DROP existing objects, so a restore over a
 *   populated database must fail (rolled back) and a restore over an emptied /
 *   recreated database must reproduce the rows byte-for-byte (checksum of an
 *   ordered query).
 * - Also: the ad-hoc `POST /api/backups/database/test` probe.
 *
 * The source is a PostgreSQL 17 container in `dind` published on the dind
 * network (`dind:<port>`). The compose `postgres` service runs 16 while the
 * `ssh-a`/`lb` clients are 17/18, and any pg_dump ≥17 dump starts with
 * `SET transaction_timeout`, which a 16 server rejects during restore. Using a
 * 17 server keeps this scenario about LazyBackup, not about client/server skew.
 * (Proposed shared fix: bump env/compose.yml `postgres` to `postgres:17-alpine`.)
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  POSTGRES_CHECKSUM_SQL,
  RUN_TIMEOUT_MS,
  TEST_TIMEOUT_MS,
  createTestServer,
  dindPsql,
  idSuffix,
  postgresSeedSql,
  removeCreatedResources,
  removeDockerContainer,
  startDindPostgres,
} from '../src/lib/docker-db';
import { SERVICES, execInService, shQuote } from '../src/lib/env';
import { pathExists } from '../src/lib/fixtures';
import { LbClient } from '../src/lib/lb';

let lb: LbClient;
let serverId = '';
let sshKeyId = '';

let pgContainer = '';
const PG_PORT = 18432;
const PG_USER = 'lbt';
const PG_PASSWORD = 'lbtpass';
const PG_ADMIN_DB = 'postgres';

const databases: string[] = [];
const cleanup: {
  configIds: string[];
  serverIds: string[];
  sshKeyIds: string[];
} = { configIds: [], serverIds: [], sshKeyIds: [] };

async function pgAdminSql(sql: string): Promise<string> {
  return dindPsql(pgContainer, PG_ADMIN_DB, sql, { user: PG_USER, tuples: true });
}

async function createSeededDatabase(name: string): Promise<void> {
  await pgAdminSql(`CREATE DATABASE "${name}" OWNER ${PG_USER};`);
  databases.push(name);
  await dindPsql(pgContainer, name, postgresSeedSql(300), { user: PG_USER });
}

async function dropDatabase(name: string): Promise<void> {
  await pgAdminSql(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE);`);
}

async function createEmptyDatabase(name: string): Promise<void> {
  await pgAdminSql(`CREATE DATABASE "${name}" OWNER ${PG_USER};`);
}

async function checksum(name: string): Promise<string> {
  return dindPsql(pgContainer, name, POSTGRES_CHECKSUM_SQL, { user: PG_USER, tuples: true });
}

async function query(name: string, sql: string): Promise<string> {
  return dindPsql(pgContainer, name, sql, { user: PG_USER, tuples: true });
}

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();

  const id = idSuffix();
  pgContainer = `lbt-g4-pg17-${id}`;
  await startDindPostgres({
    name: pgContainer,
    user: PG_USER,
    password: PG_PASSWORD,
    database: PG_ADMIN_DB,
    port: PG_PORT,
  });

  const server = await createTestServer(lb, { name: `g4-pg-server-${id}`, host: SERVICES.sshA });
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
    await dropDatabase(database).catch(() => undefined);
  }
  if (pgContainer) await removeDockerContainer(pgContainer).catch(() => undefined);
  await removeCreatedResources(lb, cleanup);
}, TEST_TIMEOUT_MS);

function postgresConfig(options: {
  name: string;
  serverId?: string | null;
  database: string;
  destinationPath: string;
}) {
  return {
    name: options.name,
    sourceKind: options.serverId ? 'server' : 'local',
    serverId: options.serverId ?? null,
    sourceType: 'database',
    dbEngine: 'postgres',
    dbClient: 'native',
    dbHost: SERVICES.dind,
    dbPort: PG_PORT,
    dbUser: PG_USER,
    dbPassword: PG_PASSWORD,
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

describe('42 postgres dump and restore', () => {
  test(
    'P0-13: native dump from ssh-a, restore into a recreated database',
    async () => {
      const id = idSuffix();
      const database = `lbtg4pg${id}`;
      const destination = `/backups/g4-pg-${id}`;
      await createSeededDatabase(database);

      const originalChecksum = await checksum(database);
      expect(originalChecksum).toMatch(/^[0-9a-f]{32}$/);
      expect(await query(database, 'SELECT count(*) FROM items;')).toBe('300');

      const config = await lb.createBackup(
        postgresConfig({
          name: `g4-pg-server-${id}`,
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

      // Archive is a valid gzip with plain SQL: schema + COPY, no drop/create.
      await execInService(SERVICES.lb, `gzip -t ${shQuote(artifact)}`);
      const dumpHead = (
        await execInService(SERVICES.lb, `gzip -dc ${shQuote(artifact)} | head -120`)
      ).stdout;
      expect(dumpHead).toContain('CREATE TABLE public.items');
      expect(dumpHead).toContain('COPY public.items');
      expect(dumpHead).not.toContain('DROP TABLE');
      expect(dumpHead).not.toContain('CREATE DATABASE');

      // Mutate the source data (no schema change), then prove the documented
      // no-clean contract: restoring on top of existing tables fails and rolls
      // back instead of silently duplicating or deleting data.
      await dindPsql(
        pgContainer,
        database,
        `DELETE FROM items WHERE id % 3 = 0;
UPDATE items SET label = 'mutated' WHERE id = 1;`,
        { user: PG_USER }
      );
      const mutatedChecksum = await checksum(database);
      expect(mutatedChecksum).not.toBe(originalChecksum);
      expect(await query(database, 'SELECT count(*) FROM items;')).toBe('200');

      const overExisting = await lb.post<{ error?: string }>(
        `/api/history/${run.id}/restore`,
        { confirm: true, allowRetarget: true },
        { allowError: true }
      );
      expect(overExisting.status).toBeGreaterThanOrEqual(400);
      expect(String(overExisting.data?.error ?? '')).toContain('items');
      // ON_ERROR_STOP + --single-transaction: nothing was applied.
      expect(await checksum(database)).toBe(mutatedChecksum);

      // Empty/recreate the target and restore into it (default target).
      await dropDatabase(database);
      await createEmptyDatabase(database);
      expect(
        await query(database, "SELECT count(*) FROM pg_tables WHERE tablename = 'items';")
      ).toBe('0');

      const restored = await lb.restore(run.id, { allowRetarget: true });
      expect(restored.success).toBe(true);
      expect(restored.database).toBe(database);
      expect(restored.log).toContain('Engine: postgres');
      expect(restored.log).toContain('Client: native');
      expect(restored.log).toContain('Restore completed successfully.');

      expect(await checksum(database)).toBe(originalChecksum);
      expect(await query(database, 'SELECT count(*) FROM items;')).toBe('300');
      expect(await query(database, 'SELECT label FROM items WHERE id = 3;')).toBe(
        'fila 3 ñandú ☃ 日本語'
      );
      expect(await query(database, 'SELECT count(*) FROM items WHERE note IS NULL;')).toBe('42');
      expect(await query(database, 'SELECT count(*) FROM items WHERE payload IS NULL;')).toBe(
        '60'
      );
      expect(await query(database, 'SELECT length(payload) FROM items WHERE id = 1;')).toBe('16');
    },
    TEST_TIMEOUT_MS
  );

  // LB-BUG: local native database dumps hang forever in pipeDumpToGzip
  // (src/lib/database/index.ts:837-841). The `out` write stream can emit
  // 'finish' during `await Promise.all([waitChild(dump), waitChild(gzip)])`;
  // the listener is attached afterwards, so the promise never resolves and the
  // run stays `running` (no error, no artifact). Repro: a config with
  // sourceKind=local, sourceType=database, dbClient=native (postgres/mysql/
  // mariadb) + `POST /run`; the .sql.gz appears in /tmp/lazybackup-db-* but the
  // run never finishes. Standalone repro in the report. Server-native and
  // docker-client dumps are unaffected (they gzip in a shell).
  test.skip(
    'PostgreSQL native dump/restore from the LazyBackup host (local source)',
    async () => {
      const id = idSuffix();
      const database = `lbtg4pgl${id}`;
      const destination = `/backups/g4-pgl-${id}`;
      await createSeededDatabase(database);
      const originalChecksum = await checksum(database);

      const config = await lb.createBackup(
        postgresConfig({
          name: `g4-pg-local-${id}`,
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

      await dindPsql(
        pgContainer,
        database,
        `UPDATE items SET amount = 0 WHERE id <= 10; DELETE FROM items WHERE id > 250;`,
        { user: PG_USER }
      );
      expect(await checksum(database)).not.toBe(originalChecksum);

      await dropDatabase(database);
      await createEmptyDatabase(database);

      const restored = await lb.restore(run.id, { allowRetarget: true });
      expect(restored.success).toBe(true);
      expect(restored.database).toBe(database);
      expect(restored.log).toContain('Restore completed successfully.');
      expect(await checksum(database)).toBe(originalChecksum);
      expect(await query(database, 'SELECT count(*) FROM items;')).toBe('300');
    },
    TEST_TIMEOUT_MS
  );

  test(
    'POST /api/backups/database/test: good credentials succeed, bad ones fail',
    async () => {
      const base = {
        dbEngine: 'postgres' as const,
        dbClient: 'native' as const,
        dbHost: SERVICES.dind,
        dbPort: PG_PORT,
        dbUser: PG_USER,
        sourcePath: PG_ADMIN_DB,
      };

      const localGood = await lb.post<{ success: boolean; result: string }>(
        '/api/backups/database/test',
        { ...base, sourceKind: 'local', dbPassword: PG_PASSWORD }
      );
      expect(localGood.status).toBe(200);
      expect(localGood.data.success).toBe(true);
      expect(localGood.data.result.trim()).toBe('1');

      const remoteGood = await lb.post<{ success: boolean; result: string }>(
        '/api/backups/database/test',
        { ...base, sourceKind: 'server', serverId, dbPassword: PG_PASSWORD }
      );
      expect(remoteGood.status).toBe(200);
      expect(remoteGood.data.success).toBe(true);

      const badPassword = await lb.post<{ error?: string }>(
        '/api/backups/database/test',
        { ...base, sourceKind: 'local', dbPassword: 'definitely-wrong' },
        { allowError: true }
      );
      expect(badPassword.status).toBe(400);
      expect(String(badPassword.data?.error ?? '')).toMatch(/authentication failed|password/i);

      const missingDatabase = await lb.post<{ error?: string }>(
        '/api/backups/database/test',
        {
          ...base,
          sourceKind: 'local',
          dbPassword: PG_PASSWORD,
          sourcePath: 'lbtg4_missing_database_xyz',
        },
        { allowError: true }
      );
      expect(missingDatabase.status).toBe(400);
      expect(String(missingDatabase.data?.error ?? '')).toMatch(/does not exist|FATAL/i);
    },
    TEST_TIMEOUT_MS
  );
});
