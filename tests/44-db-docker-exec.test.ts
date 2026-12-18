/**
 * P2-02: database dump through `docker exec` inside the shared dind.
 *
 * - A PostgreSQL container runs in dind; `ssh-docker` (DOCKER_HOST → dind) is
 *   the source server, `dbClient=docker` makes LazyBackup run
 *   `docker exec … pg_dump` there.
 * - `GET /api/servers/:id/docker/containers/:name/db-hints` must infer the
 *   credentials from `docker inspect` (engine/user/password/database/port) and
 *   return the password for a browser session.
 * - Backup lands a valid .sql.gz; restore recreates the (emptied) database via
 *   the same docker exec path and reproduces the checksum.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  POSTGRES_CHECKSUM_SQL,
  RUN_TIMEOUT_MS,
  TEST_TIMEOUT_MS,
  createTestServer,
  dind,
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

let container = '';
let database = '';

const DB_USER = 'appuser';
const DB_PASSWORD = 'app-secret-pass';
const DIND_PUBLISHED_PORT = 18433;

const cleanup: {
  configIds: string[];
  serverIds: string[];
  sshKeyIds: string[];
} = { configIds: [], serverIds: [], sshKeyIds: [] };

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();

  const id = idSuffix();
  container = `lbt-g4-pgdb-${id}`;
  database = `lbtg4dock${id}`;
  await startDindPostgres({
    name: container,
    user: DB_USER,
    password: DB_PASSWORD,
    database,
    port: DIND_PUBLISHED_PORT,
  });

  const server = await createTestServer(lb, {
    name: `g4-dbdocker-server-${id}`,
    host: SERVICES.sshDocker,
  });
  serverId = server.serverId;
  sshKeyId = server.sshKeyId;
  cleanup.serverIds.push(serverId);
  cleanup.sshKeyIds.push(sshKeyId);

  const probe = await lb.testServer(serverId);
  if (!probe.success || !probe.dockerAvailable) {
    throw new Error(
      `ssh-docker probe failed: success=${probe.success} dockerAvailable=${probe.dockerAvailable}`
    );
  }
}, TEST_TIMEOUT_MS);

afterAll(async () => {
  if (container) await removeDockerContainer(container).catch(() => undefined);
  await removeCreatedResources(lb, cleanup);
}, TEST_TIMEOUT_MS);

async function checksum(): Promise<string> {
  return dindPsql(container, database, POSTGRES_CHECKSUM_SQL, {
    user: DB_USER,
    tuples: true,
  });
}

async function query(sql: string): Promise<string> {
  return dindPsql(container, database, sql, { user: DB_USER, tuples: true });
}

function dockerDbConfig(options: { name: string; destinationPath: string }) {
  return {
    name: options.name,
    sourceKind: 'server',
    serverId,
    sourceType: 'database',
    dbEngine: 'postgres',
    dbClient: 'docker',
    dbContainer: container,
    // dbHost is resolved *inside* the DB container by the docker exec client.
    dbHost: '127.0.0.1',
    dbPort: 5432,
    dbUser: DB_USER,
    dbPassword: DB_PASSWORD,
    sourcePath: database,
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

describe('44 database dump through docker exec in dind', () => {
  test(
    'P2-02: db-hints, dump with dbClient=docker, restore and verify rows',
    async () => {
      const id = idSuffix();
      const destination = `/backups/g4-dockdb-${id}`;
      await dindPsql(container, database, postgresSeedSql(300), { user: DB_USER });
      const originalChecksum = await checksum();
      expect(await query('SELECT count(*) FROM items;')).toBe('300');

      // db-hints: docker inspect must expose the initdb credentials. A cookie
      // session gets the real password (Bearer tokens get it redacted).
      const hintsRes = await lb.get<{
        hints: {
          container: string;
          engine?: string;
          user?: string;
          password?: string;
          database?: string;
          port?: number;
          found: boolean;
          hasPassword?: boolean;
        };
      }>(
        `/api/servers/${serverId}/docker/containers/${encodeURIComponent(container)}/db-hints`
      );
      const hints = hintsRes.data.hints;
      expect(hints.found).toBe(true);
      expect(hints.engine).toBe('postgres');
      expect(hints.user).toBe(DB_USER);
      expect(hints.password).toBe(DB_PASSWORD);
      expect(hints.hasPassword).toBe(true);
      expect(hints.database).toBe(database);
      expect(hints.port).toBe(5432);

      const config = await lb.createBackup(
        dockerDbConfig({ name: `g4-dockdb-${id}`, destinationPath: destination })
      );
      cleanup.configIds.push(config.id);

      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');
      const artifact = `${destination}/${database}.sql.gz`;
      expect(run.artifactPath).toBe(artifact);
      expect(await pathExists(SERVICES.lb, artifact)).toBe(true);
      await execInService(SERVICES.lb, `gzip -t ${shQuote(artifact)}`);
      const dumpHead = (
        await execInService(SERVICES.lb, `gzip -dc ${shQuote(artifact)} | head -120`)
      ).stdout;
      expect(dumpHead).toContain('CREATE TABLE public.items');
      expect(dumpHead).toContain('COPY public.items');

      // Mutate, then empty the database: PostgreSQL restores never drop tables.
      await dindPsql(
        container,
        database,
        `DELETE FROM items WHERE id % 4 = 0;
UPDATE items SET label = 'mutated' WHERE id = 2;`,
        { user: DB_USER }
      );
      expect(await checksum()).not.toBe(originalChecksum);

      await dindPsql(container, 'postgres', `DROP DATABASE "${database}" WITH (FORCE);`, {
        user: DB_USER,
      });
      await dindPsql(container, 'postgres', `CREATE DATABASE "${database}" OWNER ${DB_USER};`, {
        user: DB_USER,
      });

      const restored = await lb.restore(run.id, { allowRetarget: true });
      expect(restored.success).toBe(true);
      expect(restored.database).toBe(database);
      expect(restored.log).toContain('Engine: postgres');
      expect(restored.log).toContain('Client: docker');
      expect(restored.log).toContain('Restore completed successfully.');

      expect(await checksum()).toBe(originalChecksum);
      expect(await query('SELECT count(*) FROM items;')).toBe('300');
      expect(await query('SELECT label FROM items WHERE id = 7;')).toBe(
        'fila 7 ñandú ☃ 日本語'
      );

      // db-hints on an unknown container must be a clean 400, not a crash.
      const missing = await lb.get<{ error?: string }>(
        `/api/servers/${serverId}/docker/containers/lbt-g4-does-not-exist/db-hints`,
        { allowError: true }
      );
      expect(missing.status).toBe(400);
      expect(String(missing.data?.error ?? '')).toContain('lbt-g4-does-not-exist');
    },
    TEST_TIMEOUT_MS
  );

  test(
    'POST /api/backups/database/test with dbClient=docker',
    async () => {
      // Inside the official postgres image, loopback (127.0.0.1) is `trust` in
      // pg_hba.conf, so a password check there proves nothing. The container's
      // bridge IP hits the `scram-sha-256` rule and does verify the password.
      const containerIp = (
        await dind(
          `docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' ${shQuote(
            container
          )}`
        )
      ).stdout.trim();
      expect(containerIp).toMatch(/^\d+\.\d+\.\d+\.\d+$/);

      const base = {
        sourceKind: 'server' as const,
        serverId,
        dbEngine: 'postgres' as const,
        dbClient: 'docker' as const,
        dbContainer: container,
        dbHost: containerIp,
        dbPort: 5432,
        dbUser: DB_USER,
        sourcePath: database,
      };

      const good = await lb.post<{ success: boolean; result: string }>(
        '/api/backups/database/test',
        { ...base, dbPassword: DB_PASSWORD }
      );
      expect(good.status).toBe(200);
      expect(good.data.success).toBe(true);
      expect(good.data.result.trim()).toBe('1');

      const bad = await lb.post<{ error?: string }>(
        '/api/backups/database/test',
        { ...base, dbPassword: 'definitely-wrong' },
        { allowError: true }
      );
      expect(bad.status).toBe(400);
      expect(String(bad.data?.error ?? '')).toMatch(/authentication failed|password/i);

      const missingDatabase = await lb.post<{ error?: string }>(
        '/api/backups/database/test',
        { ...base, dbPassword: DB_PASSWORD, sourcePath: 'lbtg4_missing_db_xyz' },
        { allowError: true }
      );
      expect(missingDatabase.status).toBe(400);
      expect(String(missingDatabase.data?.error ?? '')).toMatch(/does not exist|FATAL/i);
    },
    TEST_TIMEOUT_MS
  );
});
