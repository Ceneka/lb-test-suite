/**
 * 182 — empty-database guard.
 *
 * PostgreSQL, MariaDB and SQLite: a good dump, then all tables dropped. The
 * next run fails with "Source is empty" before touching the destination, and
 * the earlier artifact still restores every row. Checked with versioning off
 * and both dedup off and dedup on (the fixed destination name would otherwise
 * be overwritten). allowEmptySource lets the empty run pass; a first-ever
 * empty database only warns; pointing the same backup at another, empty
 * database does not fail because of the old one.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { uniqueSuffix } from '../src/lib/auth-notify';
import { describeRun, runAny, runOk } from '../src/lib/data-safety';
import { MARIADB, POSTGRES, SERVICES, execInService, shQuote } from '../src/lib/env';
import {
  idSuffix,
  mariadbCreateDatabase,
  mariadbDropDatabase,
  mariadbQuery,
  mariadbScript,
  sqliteQuery,
  sqliteScript,
} from '../src/lib/docker-db';
import { pathExists } from '../src/lib/fixtures';
import { LbClient, type HistoryEntry } from '../src/lib/lb';
import { TEST_TIMEOUT_MS } from '../src/lib/server-paths';

const LB = SERVICES.lb;
const TIMEOUT = 300_000;

let lb: LbClient;
let id = '';
const configIds: string[] = [];
const cleanupDirs: string[] = [];
const pgDatabases: string[] = [];
const mariaDatabases: string[] = [];
const sqliteFiles: string[] = [];

type Engine = 'postgres' | 'mariadb' | 'sqlite';

async function psql(database: string, sql: string): Promise<string> {
  const encoded = Buffer.from(sql, 'utf8').toString('base64');
  const res = await execInService(
    SERVICES.postgres,
    `printf '%s' ${shQuote(encoded)} | base64 -d | PGPASSWORD=${POSTGRES.password} psql -X -q -tA -v ON_ERROR_STOP=1 -h 127.0.0.1 -U ${POSTGRES.user} -d ${shQuote(database)}`
  );
  return res.stdout.trim();
}

async function createPostgresDb(name: string): Promise<void> {
  await psql('postgres', `CREATE DATABASE "${name}" OWNER ${POSTGRES.user};`);
  pgDatabases.push(name);
}

async function createMariaDb(name: string): Promise<void> {
  await mariadbCreateDatabase(name);
  mariaDatabases.push(name);
}

async function createSqliteDb(file: string, seed: boolean): Promise<void> {
  sqliteFiles.push(file);
  const sql = seed
    ? `CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT NOT NULL);
WITH RECURSIVE seq (g) AS (SELECT 1 UNION ALL SELECT g + 1 FROM seq WHERE g < 20)
INSERT INTO items (id, label) SELECT g, 'row ' || g FROM seq;`
    : `CREATE TABLE tmp_empty (x INTEGER);
INSERT INTO tmp_empty VALUES (1);
DROP TABLE tmp_empty;`;
  await sqliteScript(LB, file, sql);
}

function labelFor(engine: Engine, kind: string): string {
  return `eg-${engine}-${kind}-${id}`;
}

function configFor(
  engine: Engine,
  sourcePath: string,
  destinationPath: string,
  options: { dedup: boolean; name?: string }
): Record<string, unknown> {
  const base: Record<string, unknown> = {
    name: options.name ?? `eg-${engine}-${id}`,
    sourceKind: 'local',
    serverId: null,
    sourceType: 'database',
    dbClient: 'native',
    dbEngine: engine,
    sourcePath,
    destinationKind: 'local',
    destinationPath,
    schedule: '0 3 * * *',
    enabled: false,
    enableEncryption: false,
    enableDedup: options.dedup,
    enableVersioning: false,
    enableFileRetention: false,
  };
  if (engine === 'postgres') {
    base.dbHost = POSTGRES.host;
    base.dbPort = POSTGRES.port;
    base.dbUser = POSTGRES.user;
    base.dbPassword = POSTGRES.password;
  } else if (engine === 'mariadb') {
    base.dbHost = MARIADB.host;
    base.dbPort = MARIADB.port;
    base.dbUser = MARIADB.user;
    base.dbPassword = MARIADB.password;
  }
  return base;
}

function seedSql(engine: Engine, database: string): string {
  if (engine === 'postgres') {
    return `CREATE TABLE items (id integer PRIMARY KEY, label text NOT NULL);
INSERT INTO items (id, label) SELECT g, 'row ' || g FROM generate_series(1, 20) AS g;`;
  }
  if (engine === 'mariadb') {
    return `CREATE TABLE items (id INT PRIMARY KEY, label VARCHAR(191) NOT NULL) ENGINE=InnoDB;
INSERT INTO items (id, label)
WITH RECURSIVE seq (g) AS (SELECT 1 UNION ALL SELECT g + 1 FROM seq WHERE g < 20)
SELECT g, CONCAT('row ', g) FROM seq;`;
  }
  return '';
}

async function seedEngineDb(engine: Engine, source: string): Promise<void> {
  if (engine === 'postgres') {
    await psql(source, seedSql(engine, source));
  } else if (engine === 'mariadb') {
    await mariadbScript(source, seedSql(engine, source));
  } else {
    await createSqliteDb(source, true);
  }
}

async function createEmptyEngineDb(engine: Engine, source: string): Promise<void> {
  if (engine === 'postgres') {
    await createPostgresDb(source);
  } else if (engine === 'mariadb') {
    await createMariaDb(source);
  } else {
    await createSqliteDb(source, false);
  }
}

async function createSeededEngineDb(engine: Engine, source: string): Promise<void> {
  if (engine === 'postgres') {
    await createPostgresDb(source);
    await seedEngineDb(engine, source);
  } else if (engine === 'mariadb') {
    await createMariaDb(source);
    await seedEngineDb(engine, source);
  } else {
    await createSqliteDb(source, true);
  }
}

async function engineState(engine: Engine, source: string): Promise<string> {
  if (engine === 'postgres') {
    return psql(
      source,
      `SELECT count(*) || ':' || coalesce(string_agg(id::text || '|' || label, ',' ORDER BY id), '') FROM items;`
    );
  }
  if (engine === 'mariadb') {
    return mariadbQuery(
      source,
      `SELECT CONCAT(count(*), ':', COALESCE(GROUP_CONCAT(CONCAT(id, '|', label) ORDER BY id SEPARATOR ','), '')) FROM items;`
    );
  }
  return sqliteQuery(
    LB,
    source,
    `SELECT count(*) || ':' || coalesce((SELECT group_concat(id || '|' || label, ',') FROM (SELECT id, label FROM items ORDER BY id)), '') FROM items;`
  );
}

async function dropAllTables(engine: Engine, source: string): Promise<void> {
  if (engine === 'postgres') {
    await psql(source, 'DROP TABLE items;');
  } else if (engine === 'mariadb') {
    await mariadbScript(source, 'DROP TABLE items;');
  } else {
    await sqliteScript(LB, source, 'DROP TABLE items;');
  }
}

async function sqliteIntegrity(file: string): Promise<string> {
  return sqliteQuery(LB, file, 'PRAGMA integrity_check;');
}

async function artifactSha(artifact: string): Promise<string> {
  const res = await execInService(LB, `sha256sum ${shQuote(artifact)} | cut -d' ' -f1`);
  return res.stdout.trim();
}

async function expectEmptyFailure(run: HistoryEntry, engine: Engine): Promise<void> {
  expect(run.status, describeRun(run)).toBe('failed');
  const message = run.errorMessage ?? '';
  expect(message).toContain('Source is empty');
  expect(message).toContain('has no tables');
  expect(message).toContain('The destination was not changed');
  expect(message).toContain('allowEmptySource');
  expect(run.artifactPath ?? null).toBeNull();
}

async function exerciseEngine(engine: Engine): Promise<void> {
  const uniqueName = (kind: string) => `${labelFor(engine, kind)}-${uniqueSuffix()}`;
  const newSource = (kind: string): string => {
    if (engine === 'sqlite') {
      const path = `/data/${labelFor(engine, kind)}-${id}.db`;
      return path;
    }
    return `eg_${engine}_${kind}_${id}`;
  };

  // ---- good run, drop all tables, failed run keeps the artifact, restore ----
  for (const dedup of [false, true]) {
    const kind = dedup ? 'dedup' : 'plain';
    const database = newSource(kind);
    const destination = `/backups/${labelFor(engine, `${kind}-${uniqueSuffix()}`)}`;
    cleanupDirs.push(destination);
    await createSeededEngineDb(engine, database);
    const before = await engineState(engine, database);
    expect(before.startsWith('20:')).toBe(true);

    const config = await lb.createBackup(
      configFor(engine, database, destination, {
        dedup,
        name: uniqueName(kind),
      })
    );
    configIds.push(config.id);
    const good = await runOk(lb, config.id);
    const artifact = good.artifactPath;
    expect(typeof artifact, `good ${kind} run must have an artifact`).toBe('string');
    if (dedup) expect(artifact).toEndWith('.chunks.json');
    else expect(artifact).not.toEndWith('.chunks.json');
    expect(await pathExists(LB, artifact!)).toBe(true);
    const shaBefore = await artifactSha(artifact!);

    await dropAllTables(engine, database);
    const failed = await runAny(lb, config.id);
    await expectEmptyFailure(failed, engine);

    // The earlier artifact is untouched and marks its run still present.
    expect(await pathExists(LB, artifact!)).toBe(true);
    expect(await artifactSha(artifact!)).toBe(shaBefore);
    const goodAgain = await lb.getHistory(good.id);
    expect(goodAgain.status).toBe('success');
    expect(goodAgain.artifactRemoved ?? false).toBe(false);

    const restored = await lb.restore(good.id, { allowRetarget: true });
    expect(restored.success).toBe(true);
    expect(restored.database).toBe(database);
    expect(await engineState(engine, database)).toBe(before);
    if (engine === 'sqlite') expect(await sqliteIntegrity(database)).toBe('ok');

    if (!dedup) {
      // allowEmptySource lets the empty run pass with a warning.
      await dropAllTables(engine, database);
      const put = await lb.put<{ allowEmptySource?: boolean }>(`/api/backups/${config.id}`, {
        allowEmptySource: true,
      });
      expect(put.status).toBe(200);
      expect(put.data.allowEmptySource).toBe(true);
      const allowed = await runOk(lb, config.id);
      expect(allowed.logOutput ?? '').toContain('has no tables');
      expect(allowed.sourceHasFiles).toBe(false);
    }
  }

  // ---- first-ever empty database succeeds with a warning -------------------
  {
    const emptyDb =
      engine === 'sqlite'
        ? `/data/${labelFor(engine, 'first-empty')}-${id}.db`
        : newSource('first_empty');
    const destination = `/backups/${labelFor(engine, `first-empty-${uniqueSuffix()}`)}`;
    cleanupDirs.push(destination);
    // SQLite gives fresh unique file names, Postgres/MariaDB need unique DBs.
    const sourceName =
      engine === 'sqlite'
        ? emptyDb
        : `eg_${engine}_fe_${id}_${configIds.length}`;
    await createEmptyEngineDb(engine, sourceName);
    const config = await lb.createBackup(
      configFor(engine, sourceName, destination, {
        dedup: false,
        name: uniqueName('first-empty'),
      })
    );
    configIds.push(config.id);
    const run = await runOk(lb, config.id);
    const log = run.logOutput ?? '';
    expect(log).toContain('has no tables');
    expect(log).toContain('WARNING');
    expect(run.sourceHasFiles).toBe(false);
    expect(typeof run.artifactPath).toBe('string');
    expect(await pathExists(LB, run.artifactPath!)).toBe(true);
  }

  // ---- pointing the same backup at another, empty database does not fail ---
  {
    const firstDb =
      engine === 'sqlite'
        ? `/data/${labelFor(engine, 'retarget-a')}-${id}.db`
        : `eg_${engine}_ra_${id}_${configIds.length}`;
    const emptyDb =
      engine === 'sqlite'
        ? `/data/${labelFor(engine, 'retarget-b')}-${id}.db`
        : `eg_${engine}_rb_${id}_${configIds.length}`;
    const destination = `/backups/${labelFor(engine, `retarget-${uniqueSuffix()}`)}`;
    cleanupDirs.push(destination);
    await createSeededEngineDb(engine, firstDb);
    const before = await engineState(engine, firstDb);

    const config = await lb.createBackup(
      configFor(engine, firstDb, destination, {
        dedup: false,
        name: uniqueName('retarget'),
      })
    );
    configIds.push(config.id);
    const good = await runOk(lb, config.id);
    expect(await engineState(engine, firstDb)).toBe(before);

    await createEmptyEngineDb(engine, emptyDb);
    const put = await lb.put<{ sourcePath?: string }>(`/api/backups/${config.id}`, {
      sourcePath: emptyDb,
    });
    expect(put.status).toBe(200);
    expect(put.data.sourcePath).toBe(emptyDb);

    const retargeted = await runOk(lb, config.id);
    expect(retargeted.status).toBe('success');
    expect(retargeted.logOutput ?? '').toContain('has no tables');
    expect(retargeted.sourceHasFiles).toBe(false);

    // The old good run still restores its own database.
    const restored = await lb.restore(good.id, { allowRetarget: true });
    expect(restored.success).toBe(true);
    expect(await engineState(engine, firstDb)).toBe(before);
  }
}

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  id = idSuffix();
}, TEST_TIMEOUT_MS);

afterAll(async () => {
  for (const configId of configIds) {
    await lb.del(`/api/backups/${configId}`, { allowError: true }).catch(() => undefined);
  }
  for (const directory of cleanupDirs) {
    await execInService(LB, `rm -rf ${shQuote(directory)}`, { allowFailure: true }).catch(
      () => undefined
    );
  }
  for (const file of sqliteFiles) {
    await execInService(
      LB,
      `rm -f ${shQuote(file)} ${shQuote(`${file}-wal`)} ${shQuote(`${file}-shm`)} ${shQuote(
        `${file}-journal`
      )}`,
      { allowFailure: true }
    ).catch(() => undefined);
  }
  for (const database of pgDatabases) {
    await psql('postgres', `DROP DATABASE IF EXISTS "${database}" WITH (FORCE);`).catch(
      () => undefined
    );
  }
  for (const database of mariaDatabases) {
    await mariadbDropDatabase(database).catch(() => undefined);
  }
}, TEST_TIMEOUT_MS);

describe('182 empty-database guard', () => {
  test(
    'PostgreSQL: empty database fails after a good dump unless allowed or first-ever',
    async () => {
      await exerciseEngine('postgres');
    },
    TIMEOUT
  );

  test(
    'MariaDB: empty database fails after a good dump unless allowed or first-ever',
    async () => {
      await exerciseEngine('mariadb');
    },
    TIMEOUT
  );

  test(
    'SQLite: empty database fails after a good dump unless allowed or first-ever',
    async () => {
      await exerciseEngine('sqlite');
    },
    TIMEOUT
  );
});
