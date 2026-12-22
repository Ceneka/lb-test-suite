/**
 * 108 — Deduplicated Docker volume and database backups restore byte-exact.
 *
 * Deduplicated volume/database runs feed the producer's gzip bytes into the
 * chunk store (`Deduplicated landing: …`), and restores materialize the archive
 * back from the chunk store either streamed (a full verification pass, then the
 * restore pass) or staged in the host temp dir, per `chooseDedupRestoreMode`
 * (`resolveRestoreArtifactInput`). Every run/restore asserts the exact decision
 * line the code promises for the running image (`src/lib/dedup-modes.ts`):
 *
 * - default `auto` image: the first run streams (`no size estimate yet`), a
 *   later run stages when the temp dir has room, and restores stage when the
 *   temp dir has room for the stored archive (+1 GiB);
 * - `DEDUP_ARCHIVE_STAGING=stream` image: every landing and restore streams.
 *
 * Covers, all with `enableDedup: true` to a local destination:
 * 1. Docker volume on this host (dind via the local Docker CLI): run 1 →
 *    restore into a new volume; mutate; run 2 (chunks reused) → restore into a
 *    second new volume. Full volume manifests compared.
 * 2. Docker volume on a source server (`ssh-docker`, streamed over SSH) →
 *    restore into a new volume on that server.
 * 3. SQLite on this host and on `ssh-a`: mutate, restore in place, integrity
 *    check + canonical checksum + row count.
 * 4. MariaDB (`dbEngine=mariadb`, native on `ssh-a`) and MySQL
 *    (`dbEngine=mysql`, native on this host): mutate, restore in place,
 *    canonical checksum + row checks.
 * 5. PostgreSQL 17 (dind container, native `pg_dump` on `ssh-a`): mutate,
 *    restore in place, canonical checksum + row checks.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { compareManifests } from '../src/lib/assert';
import { readChunkManifest } from '../src/lib/dedup';
import { expectDedupLandingLine, expectDedupReadModeLine } from '../src/lib/dedup-modes';
import {
  MARIADB_CHECKSUM_SQL,
  POSTGRES_CHECKSUM_SQL,
  RUN_TIMEOUT_MS,
  SQLITE_CHECKSUM_SQL,
  TEST_TIMEOUT_MS,
  createTestServer,
  dind,
  dindPsql,
  dockerVolumeCreate,
  dockerVolumeExists,
  dockerVolumeManifest,
  dockerVolumeRemove,
  idSuffix,
  mariadbCreateDatabase,
  mariadbDropDatabase,
  mariadbQuery,
  mariadbScript,
  mariadbSeedSql,
  postgresSeedSql,
  removeCreatedResources,
  removeDockerContainer,
  seedDockerVolume,
  sqliteQuery,
  sqliteScript,
  sqliteSeedSql,
  startDindPostgres,
  uniqueSuffix,
} from '../src/lib/docker-db';
import { MARIADB, SERVICES, execInService, shQuote } from '../src/lib/env';
import { LbClient, type HistoryEntry } from '../src/lib/lb';

const VOLUME_PASSES = 'archive check pass, then extract pass';
const DB_PASSES = 'gzip verify pass, then load pass';
const SQLITE_PASSES =
  'single pass into a temp file next to the target, renamed only after the size check';

const PG_PORT = 19442;
const PG_USER = 'lbt';
const PG_PASSWORD = 'lbtpass';
const PG_ADMIN_DB = 'postgres';

let lb: LbClient;
let sshAId = '';
let sshDockerId = '';
let pgContainer = '';

const volumes: string[] = [];
const mariaDatabases: string[] = [];
const pgDatabases: string[] = [];
const sqliteFiles: Array<{ service: string; dbPath: string }> = [];
const cleanup: { configIds: string[]; serverIds: string[]; sshKeyIds: string[] } = {
  configIds: [],
  serverIds: [],
  sshKeyIds: [],
};

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();

  const id = idSuffix();
  const a = await createTestServer(lb, { name: `dedup-dbv-a-${id}`, host: SERVICES.sshA });
  sshAId = a.serverId;
  cleanup.serverIds.push(a.serverId);
  cleanup.sshKeyIds.push(a.sshKeyId);
  const docker = await createTestServer(lb, {
    name: `dedup-dbv-docker-${id}`,
    host: SERVICES.sshDocker,
  });
  sshDockerId = docker.serverId;
  cleanup.serverIds.push(docker.serverId);
  cleanup.sshKeyIds.push(docker.sshKeyId);
  for (const serverId of [sshAId, sshDockerId]) {
    const probe = await lb.testServer(serverId);
    if (!probe.success) throw new Error(`server probe failed: ${probe.message ?? '(no message)'}`);
  }

  pgContainer = `lbt-dedup-dbv-pg17-${id}`;
  await startDindPostgres({
    name: pgContainer,
    user: PG_USER,
    password: PG_PASSWORD,
    database: PG_ADMIN_DB,
    port: PG_PORT,
  });
}, TEST_TIMEOUT_MS);

afterAll(async () => {
  for (const volume of volumes) await dockerVolumeRemove(volume).catch(() => undefined);
  for (const database of mariaDatabases) {
    await mariadbDropDatabase(database).catch(() => undefined);
  }
  for (const database of pgDatabases) {
    await dindPsql(pgContainer, PG_ADMIN_DB, `DROP DATABASE IF EXISTS "${database}" WITH (FORCE);`, {
      user: PG_USER,
    }).catch(() => undefined);
  }
  if (pgContainer) await removeDockerContainer(pgContainer).catch(() => undefined);
  for (const file of sqliteFiles) {
    await execInService(
      file.service,
      `rm -f ${shQuote(file.dbPath)} ${shQuote(`${file.dbPath}-wal`)} ${shQuote(`${file.dbPath}-shm`)} ${shQuote(`${file.dbPath}-journal`)}`,
      { allowFailure: true }
    ).catch(() => undefined);
  }
  await removeCreatedResources(lb, cleanup);
}, TEST_TIMEOUT_MS);

function baseConfig(name: string, destinationPath: string): Record<string, unknown> {
  return {
    name,
    destinationKind: 'local',
    destinationPath,
    schedule: '0 3 * * *',
    enabled: false,
    enableEncryption: false,
    enableDedup: true,
    deleteExtraneous: false,
    enableVersioning: false,
    enableFileRetention: false,
  };
}

async function createDedupConfig(input: Record<string, unknown>): Promise<string> {
  const config = await lb.createBackup<{ enableDedup?: boolean }>(input);
  cleanup.configIds.push(config.id);
  expect(config.enableDedup).toBe(true);
  return config.id;
}

/** Run a deduplicated config; assert the landing line and the manifest artifact. */
async function runDedup(
  configId: string,
  options: { what: 'volume archive' | 'dump'; firstRun: boolean; archive: string }
): Promise<HistoryEntry> {
  const run = await lb.runBackupToCompletion(configId, { timeoutMs: RUN_TIMEOUT_MS });
  expect(run.status).toBe('success');
  const log = run.logOutput ?? '';
  await expectDedupLandingLine(log, { what: options.what, firstRun: options.firstRun });
  expect(log).toContain('Deduplicated storage:');
  const artifact = String(run.artifactPath ?? '');
  expect(artifact.endsWith(`/${options.archive}.chunks.json`)).toBe(true);
  const chunkManifest = await readChunkManifest(SERVICES.lb, artifact);
  expect(chunkManifest.archive).toBe(options.archive);
  expect(chunkManifest.encryption).toBeNull();
  expect(chunkManifest.chunks.length).toBeGreaterThan(0);
  return run;
}

/** Add a ~3 MiB random file so the volume archive spans many chunks. */
async function addBigFile(volume: string, name: string): Promise<void> {
  await dind(
    `docker run --rm -v ${shQuote(`${volume}:/v`)} alpine sh -c ${shQuote(
      `head -c 3145728 /dev/urandom > /v/${name}`
    )}`
  );
}

async function mutateVolume(volume: string): Promise<void> {
  await dind(
    `docker run --rm -v ${shQuote(`${volume}:/v`)} alpine sh -c ${shQuote(
      "set -eu; printf 'changed for run 2\\n' > /v/notes.txt; rm -f /v/remove-me.txt; mkdir -p /v/added; printf 'new\\n' > /v/added/new.txt"
    )}`
  );
}

describe('108 deduplicated volume and database restores', () => {
  test(
    'local Docker volume: two dedup runs restore into new volumes byte-exact',
    async () => {
      const id = uniqueSuffix();
      const volume = `lbt-dd-vol-${id}`;
      const restored1 = `lbt-dd-vol-r1-${id}`;
      const restored2 = `lbt-dd-vol-r2-${id}`;
      volumes.push(volume, restored1, restored2);
      await dockerVolumeCreate(volume);
      await seedDockerVolume(volume);
      await addBigFile(volume, 'big-3m.bin');
      const before1 = await dockerVolumeManifest(volume);

      const configId = await createDedupConfig({
        ...baseConfig(`dd-vol-${id}`, `/backups/dd-vol-${id}`),
        sourceKind: 'local',
        sourceType: 'docker_volume',
        sourcePath: volume,
        enableVersioning: true,
        versionsToKeep: 5,
      });
      const run1 = await runDedup(configId, {
        what: 'volume archive',
        firstRun: true,
        archive: `${volume}.tar.gz`,
      });

      const restore1 = await lb.restore(run1.id, { volumeName: restored1, allowRetarget: true });
      expect(restore1.volumeName).toBe(restored1);
      await expectDedupReadModeLine(restore1.log ?? '', {
        purpose: 'restore',
        streamPasses: VOLUME_PASSES,
        label: 'local volume restore (run 1)',
      });
      expect(await dockerVolumeExists(restored1)).toBe(true);
      compareManifests(before1, await dockerVolumeManifest(restored1), `dedup volume restore ${restored1}`);

      await mutateVolume(volume);
      const before2 = await dockerVolumeManifest(volume);
      expect(before2).not.toEqual(before1);
      const run2 = await runDedup(configId, {
        what: 'volume archive',
        firstRun: false,
        archive: `${volume}.tar.gz`,
      });
      const reused = /Deduplicated storage: \d+ chunks, \d+ new \([^)]*\), (\d+) reused/.exec(
        run2.logOutput ?? ''
      );
      expect(reused, 'dedup summary of run 2').not.toBeNull();
      expect(Number(reused![1])).toBeGreaterThan(0);

      const restore2 = await lb.restore(run2.id, { volumeName: restored2, allowRetarget: true });
      await expectDedupReadModeLine(restore2.log ?? '', {
        purpose: 'restore',
        streamPasses: VOLUME_PASSES,
        label: 'local volume restore (run 2)',
      });
      compareManifests(before2, await dockerVolumeManifest(restored2), `dedup volume restore ${restored2}`);
    },
    TEST_TIMEOUT_MS
  );

  test(
    'Docker volume on a source server (ssh-docker): dedup run restores into a new volume',
    async () => {
      const id = uniqueSuffix();
      const volume = `lbt-dd-rvol-${id}`;
      const restored = `lbt-dd-rvol-r-${id}`;
      volumes.push(volume, restored);
      await dockerVolumeCreate(volume);
      await seedDockerVolume(volume);
      await addBigFile(volume, 'big-3m.bin');
      const before = await dockerVolumeManifest(volume);

      const configId = await createDedupConfig({
        ...baseConfig(`dd-rvol-${id}`, `/backups/dd-rvol-${id}`),
        sourceKind: 'server',
        serverId: sshDockerId,
        sourceType: 'docker_volume',
        sourcePath: volume,
      });
      const run = await runDedup(configId, {
        what: 'volume archive',
        firstRun: true,
        archive: `${volume}.tar.gz`,
      });
      const restore = await lb.restore(run.id, { volumeName: restored, allowRetarget: true });
      expect(restore.volumeName).toBe(restored);
      await expectDedupReadModeLine(restore.log ?? '', {
        purpose: 'restore',
        streamPasses: VOLUME_PASSES,
        label: 'server volume restore',
      });
      compareManifests(before, await dockerVolumeManifest(restored), `dedup server volume restore ${restored}`);
    },
    TEST_TIMEOUT_MS
  );

  for (const where of ['local', 'server'] as const) {
    test(
      `SQLite on ${where === 'local' ? 'this host' : 'ssh-a'}: dedup dump restores in place`,
      async () => {
        const service = where === 'local' ? SERVICES.lb : SERVICES.sshA;
        const id = idSuffix();
        const dbPath = `/data/dd-sqlite-${where}-${id}.db`;
        sqliteFiles.push({ service, dbPath });
        await sqliteScript(service, dbPath, sqliteSeedSql(2000));
        const originalChecksum = await sqliteQuery(service, dbPath, SQLITE_CHECKSUM_SQL);
        expect(await sqliteQuery(service, dbPath, 'SELECT count(*) FROM items;')).toBe('2000');

        const configId = await createDedupConfig({
          ...baseConfig(`dd-sqlite-${where}-${id}`, `/backups/dd-sqlite-${where}-${id}`),
          sourceKind: where,
          serverId: where === 'server' ? sshAId : null,
          sourceType: 'database',
          dbEngine: 'sqlite',
          dbClient: 'native',
          sourcePath: dbPath,
        });
        const run = await runDedup(configId, {
          what: 'dump',
          firstRun: true,
          archive: `dd-sqlite-${where}-${id}.sqlite.gz`,
        });

        await sqliteScript(
          service,
          dbPath,
          `DELETE FROM items WHERE id % 2 = 0; UPDATE items SET label = 'mutated' WHERE id = 1;`
        );
        expect(await sqliteQuery(service, dbPath, SQLITE_CHECKSUM_SQL)).not.toBe(originalChecksum);

        const restored = await lb.restore(run.id, { allowRetarget: true });
        expect(restored.success).toBe(true);
        await expectDedupReadModeLine(restored.log ?? '', {
          purpose: 'restore',
          streamPasses: SQLITE_PASSES,
          label: `SQLite ${where} restore`,
        });
        expect(await sqliteQuery(service, dbPath, 'PRAGMA integrity_check;')).toBe('ok');
        expect(await sqliteQuery(service, dbPath, SQLITE_CHECKSUM_SQL)).toBe(originalChecksum);
        expect(await sqliteQuery(service, dbPath, 'SELECT count(*) FROM items;')).toBe('2000');
        expect(await sqliteQuery(service, dbPath, 'SELECT label FROM items WHERE id = 1;')).toBe(
          'fila 1 ñandú ☃ 日本語'
        );
      },
      TEST_TIMEOUT_MS
    );
  }

  for (const variant of [
    { engine: 'mariadb', where: 'server' },
    { engine: 'mysql', where: 'local' },
  ] as const) {
    test(
      `${variant.engine} (native on ${variant.where === 'server' ? 'ssh-a' : 'this host'}): dedup dump restores over the mutated database`,
      async () => {
        const id = idSuffix();
        const database = `lbtdd${variant.engine}${id}`;
        await mariadbCreateDatabase(database);
        mariaDatabases.push(database);
        // MariaDB caps recursive CTEs at max_recursive_iterations = 1000.
        await mariadbScript(database, mariadbSeedSql(900));
        const originalChecksum = await mariadbQuery(database, MARIADB_CHECKSUM_SQL);
        expect(originalChecksum).toMatch(/^[0-9a-f]{32}$/);

        const configId = await createDedupConfig({
          ...baseConfig(`dd-${variant.engine}-${id}`, `/backups/dd-${variant.engine}-${id}`),
          sourceKind: variant.where,
          serverId: variant.where === 'server' ? sshAId : null,
          sourceType: 'database',
          dbEngine: variant.engine,
          dbClient: 'native',
          dbHost: MARIADB.host,
          dbPort: MARIADB.port,
          dbUser: MARIADB.user,
          dbPassword: MARIADB.password,
          sourcePath: database,
        });
        const run = await runDedup(configId, {
          what: 'dump',
          firstRun: true,
          archive: `${database}.sql.gz`,
        });

        await mariadbScript(
          database,
          `DELETE FROM items WHERE id % 2 = 0;
UPDATE items SET label = 'mutated' WHERE id = 1;`
        );
        expect(await mariadbQuery(database, 'SELECT count(*) FROM items;')).toBe('450');

        const restored = await lb.restore(run.id, { allowRetarget: true });
        expect(restored.database).toBe(database);
        expect(restored.log ?? '').toContain(`Engine: ${variant.engine}`);
        expect(restored.log ?? '').toContain('Restore completed successfully.');
        await expectDedupReadModeLine(restored.log ?? '', {
          purpose: 'restore',
          streamPasses: DB_PASSES,
          label: `${variant.engine} restore`,
        });
        expect(await mariadbQuery(database, MARIADB_CHECKSUM_SQL)).toBe(originalChecksum);
        expect(await mariadbQuery(database, 'SELECT count(*) FROM items;')).toBe('900');
        expect(await mariadbQuery(database, 'SELECT label FROM items WHERE id = 1;')).toBe(
          'fila 1 ñandú ☃ 日本語'
        );
      },
      TEST_TIMEOUT_MS
    );
  }

  test(
    'PostgreSQL 17 (native pg_dump on ssh-a): dedup dump restores over the mutated database',
    async () => {
      const id = idSuffix();
      const database = `lbtddpg${id}`;
      await dindPsql(pgContainer, PG_ADMIN_DB, `CREATE DATABASE "${database}" OWNER ${PG_USER};`, {
        user: PG_USER,
      });
      pgDatabases.push(database);
      await dindPsql(pgContainer, database, postgresSeedSql(3000), { user: PG_USER });
      const checksum = () =>
        dindPsql(pgContainer, database, POSTGRES_CHECKSUM_SQL, { user: PG_USER, tuples: true });
      const query = (sql: string) => dindPsql(pgContainer, database, sql, { user: PG_USER, tuples: true });
      const originalChecksum = await checksum();
      expect(originalChecksum).toMatch(/^[0-9a-f]{32}$/);

      const configId = await createDedupConfig({
        ...baseConfig(`dd-pg-${id}`, `/backups/dd-pg-${id}`),
        sourceKind: 'server',
        serverId: sshAId,
        sourceType: 'database',
        dbEngine: 'postgres',
        dbClient: 'native',
        dbHost: SERVICES.dind,
        dbPort: PG_PORT,
        dbUser: PG_USER,
        dbPassword: PG_PASSWORD,
        sourcePath: database,
      });
      const run = await runDedup(configId, {
        what: 'dump',
        firstRun: true,
        archive: `${database}.sql.gz`,
      });

      await dindPsql(
        pgContainer,
        database,
        `UPDATE items SET label = 'mutated' WHERE id = 1;
DELETE FROM items WHERE id > 2500;`,
        { user: PG_USER }
      );
      expect(await query('SELECT count(*) FROM items;')).toBe('2500');

      const restored = await lb.restore(run.id, { allowRetarget: true });
      expect(restored.database).toBe(database);
      expect(restored.log ?? '').toContain('Engine: postgres');
      expect(restored.log ?? '').toContain('Restore completed successfully.');
      await expectDedupReadModeLine(restored.log ?? '', {
        purpose: 'restore',
        streamPasses: DB_PASSES,
        label: 'postgres restore',
      });
      expect(await checksum()).toBe(originalChecksum);
      expect(await query('SELECT count(*) FROM items;')).toBe('3000');
      expect(await query('SELECT label FROM items WHERE id = 1;')).toBe('fila 1 ñandú ☃ 日本語');
    },
    TEST_TIMEOUT_MS
  );
});
