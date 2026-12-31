/**
 * 191 — A4: restore PostgreSQL and MariaDB into another server/container with
 * a different user and password and a missing database.
 *
 * Source dumps come from the compose PostgreSQL/MariaDB services. Targets are
 * throwaway containers in `dind` (reached as `dind:<port>`), each with only a
 * new user/password (`a4user`/`a4pass`) and no target database. `databaseTarget`
 * + `createDatabase: true` creates the database and restores; checksums match.
 * A missing role gives the CREATE ROLE hint and creates nothing; a corrupted
 * dump (after pass 1 fails) creates no database either. The restore password
 * never appears in responses, logs, restore rows or target summaries.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { uniqueSuffix } from '../src/lib/auth-notify';
import {
  MARIADB_CHECKSUM_SQL,
  POSTGRES_CHECKSUM_SQL,
  dind,
  dindPsql,
  idSuffix,
  mariadbCreateDatabase,
  mariadbDropDatabase,
  mariadbQuery,
  mariadbScript,
  mariadbSeedSql,
  postgresSeedSql,
  removeDockerContainer,
  startDindPostgres,
} from '../src/lib/docker-db';
import {
  MARIADB,
  POSTGRES,
  SERVICES,
  execInService,
  shQuote,
} from '../src/lib/env';
import { LbClient } from '../src/lib/lb';
import { RUN_TIMEOUT_MS, TEST_TIMEOUT_MS } from '../src/lib/server-paths';

const LB = SERVICES.lb;
const TIMEOUT = 420_000;
const TARGET_USER = 'a4user';
const TARGET_PASSWORD = 'A4-secret-pass-123';
const PG_NET_PORT = 19461;

let lb: LbClient;
let id = '';
let pgTarget = '';
let pgNetTarget = '';
let mariaTarget = '';
const configIds: string[] = [];
const cleanupLocalDirs: string[] = [];
const pgSourceDbs: string[] = [];
const mariaSourceDbs: string[] = [];

async function pgSourceSql(database: string, sql: string): Promise<string> {
  const encoded = Buffer.from(sql, 'utf8').toString('base64');
  const res = await execInService(
    SERVICES.postgres,
    `printf '%s' ${shQuote(encoded)} | base64 -d | PGPASSWORD=${POSTGRES.password} psql -X -q -tA -v ON_ERROR_STOP=1 -h 127.0.0.1 -U ${POSTGRES.user} -d ${shQuote(database)}`
  );
  return res.stdout.trim();
}

async function pgTargetSql(database: string, sql: string): Promise<string> {
  const encoded = Buffer.from(sql, 'utf8').toString('base64');
  const res = await dind(
    `printf '%s' ${shQuote(encoded)} | base64 -d | docker exec -i ${shQuote(
      pgTarget
    )} psql -X -q -tA -v ON_ERROR_STOP=1 -U ${shQuote(TARGET_USER)} -d ${shQuote(database)}`
  );
  return res.stdout.trim();
}

async function pgNetSql(database: string, sql: string): Promise<string> {
  return dindPsql(pgNetTarget, database, sql, { user: TARGET_USER, tuples: true });
}

async function mariaTargetExec(sql: string, user = TARGET_USER, password = TARGET_PASSWORD): Promise<string> {
  const encoded = Buffer.from(sql, 'utf8').toString('base64');
  const res = await dind(
    `printf '%s' ${shQuote(encoded)} | base64 -d | docker exec -i ${shQuote(
      mariaTarget
    )} mariadb -u ${shQuote(user)} -p${shQuote(password)} -N -B --default-character-set=utf8mb4`
  );
  return res.stdout.trim();
}

function mariadbConfig(sourceDb: string, destination: string): Record<string, unknown> {
  return {
    name: `a4-maria-${id}`,
    sourceKind: 'local',
    sourceType: 'database',
    dbEngine: 'mariadb',
    dbClient: 'native',
    dbHost: MARIADB.host,
    dbPort: MARIADB.port,
    dbUser: MARIADB.user,
    dbPassword: MARIADB.password,
    sourcePath: sourceDb,
    destinationKind: 'local',
    destinationPath: destination,
    schedule: '0 3 * * *',
    enabled: false,
    enableEncryption: false,
    enableDedup: false,
    enableVersioning: false,
    enableFileRetention: false,
  };
}

function postgresConfig(sourceDb: string, destination: string): Record<string, unknown> {
  return {
    name: `a4-pg-${id}`,
    sourceKind: 'local',
    sourceType: 'database',
    dbEngine: 'postgres',
    dbClient: 'native',
    dbHost: POSTGRES.host,
    dbPort: POSTGRES.port,
    dbUser: POSTGRES.user,
    dbPassword: POSTGRES.password,
    sourcePath: sourceDb,
    destinationKind: 'local',
    destinationPath: destination,
    schedule: '0 3 * * *',
    enabled: false,
    enableEncryption: false,
    enableDedup: false,
    enableVersioning: false,
    enableFileRetention: false,
  };
}

async function restoreRequest(
  historyId: string,
  body: Record<string, unknown>,
  options: { allowError?: boolean } = {}
) {
  return lb.post<Record<string, unknown>>(
    `/api/history/${historyId}/restore?wait=1`,
    { confirm: true, allowRetarget: true, ...body },
    { allowError: options.allowError ?? true }
  );
}

async function latestRestoreLog(configId: string): Promise<string> {
  const list = await lb.get<{ restores?: Array<{ id: string; status: string }> }>(
    `/api/restores?configId=${encodeURIComponent(configId)}&limit=5`
  );
  const rows = list.data.restores ?? [];
  if (rows.length === 0) return '';
  const details = await Promise.all(
    rows.slice(0, 3).map((row) =>
      lb
        .get<{ logOutput?: string; errorMessage?: string; target?: unknown }>(
          `/api/restores/${row.id}`
        )
        .then((res) => `${res.data.errorMessage ?? ''}\n${res.data.logOutput ?? ''}`)
        .catch(() => '')
    )
  );
  return details.join('\n');
}

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  id = idSuffix();

  pgTarget = `lbt-a4-pg-${id}`;
  pgNetTarget = `lbt-a4-pgnet-${id}`;
  mariaTarget = `lbt-a4-mar-${id}`;

  // A second PostgreSQL published on the dind network, reached by the
  // LazyBackup host as dind:<port> with password authentication (the native
  // host/port restore target, not docker exec into a container).
  await startDindPostgres({
    name: pgNetTarget,
    user: TARGET_USER,
    password: TARGET_PASSWORD,
    database: 'postgres',
    port: PG_NET_PORT,
  });

  // Throwaway target containers inside dind, no published ports: the restore
  // uses the docker client mode (docker exec into the target container).
  await dind(
    `docker run -d --name ${shQuote(pgTarget)} -e POSTGRES_USER=${shQuote(
      TARGET_USER
    )} -e POSTGRES_PASSWORD=${shQuote(TARGET_PASSWORD)} -e POSTGRES_DB=postgres postgres:17-alpine`
  );
  const pgDeadline = Date.now() + 180_000;
  for (;;) {
    const ready = await dind(
      `docker exec ${shQuote(pgTarget)} pg_isready -h 127.0.0.1 -U ${shQuote(TARGET_USER)} -d postgres`,
      { allowFailure: true }
    );
    if (ready.code === 0) break;
    if (Date.now() > pgDeadline) throw new Error(`PostgreSQL target ${pgTarget} did not start`);
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }

  await dind(
    `docker run -d --name ${shQuote(mariaTarget)} -e MARIADB_ROOT_PASSWORD=rootpass mariadb:11`
  );
  const deadline = Date.now() + 120_000;
  for (;;) {
    const ping = await dind(
      `docker exec ${shQuote(mariaTarget)} mariadb-admin ping -h 127.0.0.1 -u root -prootpass --silent`,
      { allowFailure: true }
    );
    if (ping.code === 0) break;
    if (Date.now() > deadline) throw new Error(`MariaDB target ${mariaTarget} did not start`);
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  const createUser = Buffer.from(
    `CREATE USER IF NOT EXISTS '${TARGET_USER}'@'%' IDENTIFIED BY '${TARGET_PASSWORD}';
GRANT ALL PRIVILEGES ON *.* TO '${TARGET_USER}'@'%' WITH GRANT OPTION;
FLUSH PRIVILEGES;`,
    'utf8'
  ).toString('base64');
  await dind(
    `printf '%s' ${shQuote(createUser)} | base64 -d | docker exec -i ${shQuote(
      mariaTarget
    )} mariadb -u root -prootpass`
  );
}, 300_000);

afterAll(async () => {
  for (const configId of configIds) {
    await lb.del(`/api/backups/${configId}`, { allowError: true }).catch(() => undefined);
  }
  for (const database of pgSourceDbs) {
    await pgSourceSql('postgres', `DROP DATABASE IF EXISTS "${database}" WITH (FORCE);`).catch(
      () => undefined
    );
  }
  for (const database of mariaSourceDbs) {
    await mariadbDropDatabase(database).catch(() => undefined);
  }
  if (pgTarget) await removeDockerContainer(pgTarget).catch(() => undefined);
  if (pgNetTarget) await removeDockerContainer(pgNetTarget).catch(() => undefined);
  if (mariaTarget) await removeDockerContainer(mariaTarget).catch(() => undefined);
  for (const dir of cleanupLocalDirs) {
    await execInService(LB, `rm -rf ${shQuote(dir)}`, { allowFailure: true }).catch(
      () => undefined
    );
  }
}, 300_000);

describe('191 database restore on another server (A4)', () => {
  test(
    'PostgreSQL: new user/password, missing database created, content matches, password never exposed',
    async () => {
      const sourceDb = `a4pg${id}`;
      const targetDb = `a4new${id}`;
      const destination = `/backups/a4-pg-${id}`;
      cleanupLocalDirs.push(destination);
      await pgSourceSql('postgres', `CREATE DATABASE "${sourceDb}" OWNER ${POSTGRES.user};`);
      pgSourceDbs.push(sourceDb);
      await pgSourceSql(sourceDb, postgresSeedSql(40));
      const expected = await pgSourceSql(sourceDb, POSTGRES_CHECKSUM_SQL);
      expect(expected).toMatch(/^[0-9a-f]{32}$/);

      const config = await lb.createBackup(postgresConfig(sourceDb, destination));
      configIds.push(config.id);
      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');

      // Target database is missing before the restore.
      expect(
        await pgTargetSql('postgres', `SELECT count(*) FROM pg_database WHERE datname = '${targetDb}';`)
      ).toBe('0');

      const res = await restoreRequest(run.id, {
        databaseName: targetDb,
        createDatabase: true,
        databaseTarget: {
          client: 'docker',
          container: pgTarget,
          host: '127.0.0.1',
          port: 5432,
          user: TARGET_USER,
          password: TARGET_PASSWORD,
        },
      });
      expect(res.status, res.text.slice(0, 1500)).toBe(200);
      expect(res.data.success).toBe(true);
      const log = String(res.data.log ?? '');
      expect(log).toContain('Created database');
      expect(log).toContain(targetDb);
      expect(log).toContain('Restore completed successfully.');
      expect(res.text).not.toContain(TARGET_PASSWORD);
      expect(log).not.toContain(TARGET_PASSWORD);

      expect(
        await pgTargetSql('postgres', `SELECT count(*) FROM pg_database WHERE datname = '${targetDb}';`)
      ).toBe('1');
      const actual = await pgTargetSql(targetDb, POSTGRES_CHECKSUM_SQL);
      expect(actual).toBe(expected);
      expect(await pgTargetSql(targetDb, 'SELECT count(*) FROM items;')).toBe('40');

      // Target summary shows host/port/user but never the password.
      const restoreId = String(res.data.restoreId ?? '');
      if (restoreId) {
        const detail = await lb.get<{ target?: Record<string, unknown>; logOutput?: string }>(
          `/api/restores/${restoreId}`
        );
        expect(detail.text).not.toContain(TARGET_PASSWORD);
        expect(detail.data.target?.databaseHost).toBe('127.0.0.1');
        expect(detail.data.target?.databaseUser).toBe(TARGET_USER);
        expect(detail.data.target?.databasePort).toBe(5432);
        expect(detail.data.target?.database).toBe(targetDb);
      }
      const history = await lb.getHistory(run.id);
      expect(history.logOutput ?? '').not.toContain(TARGET_PASSWORD);
    },
    TIMEOUT
  );

  test(
    'PostgreSQL over the network (native host/port): new login, missing database created, content matches, missing login changes nothing',
    async () => {
      const sourceDb = `a4net${id}`;
      const targetDb = `a4netnew${id}`;
      const ghostDb = `a4netghost${id}`;
      const destination = `/backups/a4-pgnet-${id}`;
      cleanupLocalDirs.push(destination);
      await pgSourceSql('postgres', `CREATE DATABASE "${sourceDb}" OWNER ${POSTGRES.user};`);
      pgSourceDbs.push(sourceDb);
      await pgSourceSql(sourceDb, postgresSeedSql(25));
      const expected = await pgSourceSql(sourceDb, POSTGRES_CHECKSUM_SQL);
      expect(expected).toMatch(/^[0-9a-f]{32}$/);

      const config = await lb.createBackup(postgresConfig(sourceDb, destination));
      configIds.push(config.id);
      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');

      // Target database is missing before the restore; pg_hba requires the
      // password for connections coming from outside the container.
      expect(
        await pgNetSql('postgres', `SELECT count(*) FROM pg_database WHERE datname = '${targetDb}';`)
      ).toBe('0');

      // Native client, host + port only (no docker exec): this is the direct
      // connection that used to fail with fe_sendauth: no password supplied
      // while creating the missing database through the maintenance database.
      const res = await restoreRequest(run.id, {
        databaseName: targetDb,
        createDatabase: true,
        databaseTarget: {
          host: SERVICES.dind,
          port: PG_NET_PORT,
          user: TARGET_USER,
          password: TARGET_PASSWORD,
        },
      });
      expect(res.status, res.text.slice(0, 1500)).toBe(200);
      expect(res.data.success).toBe(true);
      const log = String(res.data.log ?? '');
      expect(log).toContain('Created database');
      expect(log).toContain(targetDb);
      expect(log).toContain('Restore completed successfully.');
      expect(res.text).not.toContain(TARGET_PASSWORD);
      expect(log).not.toContain(TARGET_PASSWORD);

      expect(
        await pgNetSql('postgres', `SELECT count(*) FROM pg_database WHERE datname = '${targetDb}';`)
      ).toBe('1');
      const actual = await pgNetSql(targetDb, POSTGRES_CHECKSUM_SQL);
      expect(actual).toBe(expected);
      expect(await pgNetSql(targetDb, 'SELECT count(*) FROM items;')).toBe('25');

      const restoreId = String(res.data.restoreId ?? '');
      if (restoreId) {
        const detail = await lb.get<{ target?: Record<string, unknown>; logOutput?: string }>(
          `/api/restores/${restoreId}`
        );
        expect(detail.text).not.toContain(TARGET_PASSWORD);
        expect(detail.data.target?.databaseHost).toBe(SERVICES.dind);
        expect(detail.data.target?.databaseUser).toBe(TARGET_USER);
        expect(detail.data.target?.databasePort).toBe(PG_NET_PORT);
        expect(detail.data.target?.database).toBe(targetDb);
      }

      // Missing role over the same direct connection. With password
      // authentication PostgreSQL does not reveal that the role is missing, so
      // the error points at the login: nothing is created and the secret is
      // never echoed.
      const ghostUser = `ghost_a4net_${id}`;
      const missingRole = await restoreRequest(run.id, {
        databaseName: ghostDb,
        createDatabase: true,
        databaseTarget: {
          host: SERVICES.dind,
          port: PG_NET_PORT,
          user: ghostUser,
          password: 'whatever-secret',
        },
      });
      expect(missingRole.status).toBeGreaterThanOrEqual(400);
      const missingError = (missingRole.data as { error?: string }).error ?? missingRole.text;
      const detailText = `${missingError}\n${await latestRestoreLog(config.id)}`;
      expect(detailText).toContain(`password authentication failed for user "${ghostUser}"`);
      expect(detailText).toContain('Nothing was changed');
      expect(detailText).toContain('the user name and password');
      expect(detailText).not.toContain('whatever-secret');
      expect(
        await pgNetSql('postgres', `SELECT count(*) FROM pg_database WHERE datname = '${ghostDb}';`)
      ).toBe('0');
    },
    TIMEOUT
  );

  test(
    'MariaDB: new user/password, missing database created, content matches',
    async () => {
      const sourceDb = `a4mar${id}`;
      const targetDb = `a4mnew${id}`;
      const destination = `/backups/a4-maria-${id}`;
      cleanupLocalDirs.push(destination);
      await mariadbCreateDatabase(sourceDb);
      mariaSourceDbs.push(sourceDb);
      await mariadbScript(sourceDb, mariadbSeedSql(40));
      const expected = await mariadbQuery(sourceDb, MARIADB_CHECKSUM_SQL);
      expect(expected).toMatch(/^[0-9a-f]{32}$/);

      const config = await lb.createBackup(mariadbConfig(sourceDb, destination));
      configIds.push(config.id);
      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');

      expect(
        await mariaTargetExec(
          `SELECT count(*) FROM INFORMATION_SCHEMA.SCHEMATA WHERE SCHEMA_NAME = '${targetDb}';`
        )
      ).toBe('0');

      const res = await restoreRequest(run.id, {
        databaseName: targetDb,
        createDatabase: true,
        databaseTarget: {
          client: 'docker',
          container: mariaTarget,
          host: '127.0.0.1',
          port: 3306,
          user: TARGET_USER,
          password: TARGET_PASSWORD,
        },
      });
      expect(res.status, res.text.slice(0, 1500)).toBe(200);
      expect(res.data.success).toBe(true);
      const log = String(res.data.log ?? '');
      expect(log).toContain('Created database');
      expect(log).toContain(targetDb);
      expect(log).toContain('Restore completed successfully.');
      expect(res.text).not.toContain(TARGET_PASSWORD);

      expect(
        await mariaTargetExec(
          `SELECT count(*) FROM INFORMATION_SCHEMA.SCHEMATA WHERE SCHEMA_NAME = '${targetDb}';`
        )
      ).toBe('1');
      const actual = await mariaTargetExec(
        `USE \`${targetDb}\`; ${MARIADB_CHECKSUM_SQL}`
      );
      expect(actual).toBe(expected);
      expect(
        await mariaTargetExec(`SELECT count(*) FROM \`${targetDb}\`.items;`)
      ).toBe('40');
    },
    TIMEOUT
  );

  test(
    'missing role error names the role and creates no database; corrupted dump creates no database',
    async () => {
      const sourceDb = `a4err${id}`;
      const ghostDb = `a4ghost${id}`;
      const corruptDb = `a4corrupt${id}`;
      const destination = `/backups/a4-err-${id}`;
      const corruptDest = `/backups/a4-corrupt-${id}`;
      cleanupLocalDirs.push(destination, corruptDest);
      await pgSourceSql('postgres', `CREATE DATABASE "${sourceDb}" OWNER ${POSTGRES.user};`);
      pgSourceDbs.push(sourceDb);
      await pgSourceSql(sourceDb, postgresSeedSql(10));

      const config = await lb.createBackup(postgresConfig(sourceDb, destination));
      configIds.push(config.id);
      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');

      const ghostUser = `ghost_a4_${id}`;
      const missingRole = await restoreRequest(run.id, {
        databaseName: ghostDb,
        createDatabase: true,
        databaseTarget: {
          client: 'docker',
          container: pgTarget,
          host: '127.0.0.1',
          port: 5432,
          user: ghostUser,
          password: 'whatever-secret',
        },
      });
      expect(missingRole.status).toBeGreaterThanOrEqual(400);
      const missingError = (missingRole.data as { error?: string }).error ?? missingRole.text;
      const detailText = `${missingError}\n${await latestRestoreLog(config.id)}`;
      expect(detailText).toContain(`role "${ghostUser}" does not exist`);
      expect(detailText).toContain('CREATE ROLE');
      expect(detailText).toContain('Roles and grants are not part of the dump');
      expect(detailText).not.toContain('whatever-secret');
      expect(
        await pgTargetSql('postgres', `SELECT count(*) FROM pg_database WHERE datname = '${ghostDb}';`)
      ).toBe('0');

      // Corrupted dump: overwrite the gzip artifact with garbage, then try to
      // restore into a missing database with createDatabase enabled.
      const corruptConfig = await lb.createBackup(postgresConfig(sourceDb, corruptDest));
      configIds.push(corruptConfig.id);
      const corruptRun = await lb.runBackupToCompletion(corruptConfig.id, {
        timeoutMs: RUN_TIMEOUT_MS,
      });
      expect(corruptRun.status).toBe('success');
      const artifact = String(corruptRun.artifactPath);
      await execInService(
        LB,
        `printf 'this is not a gzip dump\\n' > ${shQuote(artifact)}`
      );
      const corruptRestore = await restoreRequest(corruptRun.id, {
        databaseName: corruptDb,
        createDatabase: true,
        acceptChangedArtifact: true,
        databaseTarget: {
          client: 'docker',
          container: pgTarget,
          host: '127.0.0.1',
          port: 5432,
          user: TARGET_USER,
          password: TARGET_PASSWORD,
        },
      });
      expect(corruptRestore.status).toBeGreaterThanOrEqual(400);
      expect(
        await pgTargetSql('postgres', `SELECT count(*) FROM pg_database WHERE datname = '${corruptDb}';`)
      ).toBe('0');
      const corruptText = `${corruptRestore.text}\n${await latestRestoreLog(corruptConfig.id)}`;
      expect(corruptText).not.toContain(TARGET_PASSWORD);
    },
    TIMEOUT
  );
});
