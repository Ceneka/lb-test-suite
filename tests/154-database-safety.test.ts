/**
 * 154 — database backups and restores that must be all or nothing.
 *
 *   - a SQLite file that went away fails the run, is never created empty, and
 *     its last backup still restores;
 *   - cancelling a large PostgreSQL restore (from this host and through SSH)
 *     leaves the target exactly as it was;
 *   - deduplicated MariaDB with events, triggers, routines and a view;
 *   - MySQL with GTIDs, and a partitioned PostgreSQL database, both in place;
 *   - a SQLite restore over SSH keeps the owner and mode of the file.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { waitFor } from '../src/lib/auth-notify';
import { addServer, runAny, runOk, sh } from '../src/lib/data-safety';
import {
  MARIADB_CHECKSUM_SQL,
  MYSQL8_CHECKSUM_SQL,
  SQLITE_CHECKSUM_SQL,
  idSuffix,
  mariadbCreateDatabase,
  mariadbDropDatabase,
  mariadbQuery,
  mariadbScript,
  mariadbSeedSql,
  mysql8CreateDatabase,
  mysql8DropDatabase,
  mysql8Query,
  mysql8Script,
  sqliteQuery,
  sqliteScript,
  sqliteSeedSql,
} from '../src/lib/docker-db';
import {
  MARIADB,
  MYSQL8,
  POSTGRES,
  SERVICES,
  execInService,
  shQuote,
  testSshPrivateKey,
} from '../src/lib/env';
import { pathExists } from '../src/lib/fixtures';
import { LbClient } from '../src/lib/lb';
import { waitForContainerHealthy } from '../src/lib/recovery';

const TIMEOUT = 300_000;
const LB = SERVICES.lb;
const id = idSuffix();

let lb: LbClient;
let sshA = '';
const postgresDatabases: string[] = [];

function databaseBackup(extra: Record<string, unknown>): Record<string, unknown> {
  return {
    sourceKind: 'local',
    serverId: null,
    sourceType: 'database',
    dbClient: 'native',
    destinationKind: 'local',
    schedule: '0 3 * * *',
    enabled: false,
    enableEncryption: false,
    enableDedup: false,
    enableVersioning: false,
    enableFileRetention: false,
    ...extra,
  };
}

async function restoreInPlace(historyId: string): Promise<void> {
  const res = await lb.post<{ success?: boolean }>(
    `/api/history/${historyId}/restore?wait=1`,
    { confirm: true },
    { allowError: true }
  );
  expect(res.status, res.text.slice(-3_000)).toBe(200);
  expect(res.data.success).toBe(true);
}

async function psql(database: string, sql: string): Promise<string> {
  const encoded = Buffer.from(sql, 'utf8').toString('base64');
  return (
    await sh(
      SERVICES.postgres,
      `printf '%s' ${encoded} | base64 -d | psql -X -q -tA -v ON_ERROR_STOP=1 -U ${POSTGRES.user} -d ${database}`
    )
  ).trim();
}

async function createPostgres(database: string): Promise<void> {
  await psql('postgres', `CREATE DATABASE "${database}"`);
  postgresDatabases.push(database);
}

function postgresBackup(database: string, serverId: string | null): Record<string, unknown> {
  return databaseBackup({
    name: database,
    ...(serverId ? { sourceKind: 'server', serverId } : {}),
    dbEngine: 'postgres',
    dbHost: POSTGRES.host,
    dbPort: POSTGRES.port,
    dbUser: POSTGRES.user,
    dbPassword: POSTGRES.password,
    sourcePath: database,
    destinationPath: `/backups/${database}`,
  });
}

beforeAll(async () => {
  await waitForContainerHealthy(SERVICES.mysql8, 180_000);
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  const key = (await lb.createSshKey(`dbsafe-${id}`, await testSshPrivateKey())).id;
  sshA = await addServer(lb, { host: 'ssh-a', keyId: key, label: `dbsafe-${id}` });
}, TIMEOUT);

afterAll(async () => {
  for (const database of postgresDatabases) {
    await psql('postgres', `DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`).catch(() => undefined);
  }
  await mariadbDropDatabase(`dbsafe_${id}`).catch(() => undefined);
  await mysql8DropDatabase(`dbsafe_${id}`, `dbsafe${id}`).catch(() => undefined);
}, TIMEOUT);

describe('154 database safety', () => {
  test(
    'a SQLite source that is gone fails the run, creates nothing, and its backup still restores',
    async () => {
      await Promise.all(
        (['local', 'ssh'] as const).map(async (where) => {
          try {
            const service = where === 'local' ? LB : SERVICES.sshA;
            const file = `/data/dbsafe-gone-${where}-${id}.db`;
            await sqliteScript(service, file, sqliteSeedSql(200));
            const checksum = await sqliteQuery(service, file, SQLITE_CHECKSUM_SQL);
            const config = await lb.createBackup(
              databaseBackup({
                name: `dbsafe-gone-${where}-${id}`,
                ...(where === 'ssh' ? { sourceKind: 'server', serverId: sshA } : {}),
                dbEngine: 'sqlite',
                sourcePath: file,
                destinationPath: `/backups/dbsafe-gone-${where}-${id}`,
              })
            );
            const good = await runOk(lb, config.id);
            await sh(service, `mv ${file} ${file}.moved`);
            for (let i = 0; i < 2; i += 1) {
              expect((await runAny(lb, config.id)).status, where).toBe('failed');
              expect(await pathExists(service, file), `${where}: no empty database`).toBe(false);
            }
            await restoreInPlace(good.id);
            expect(await sqliteQuery(service, file, 'PRAGMA integrity_check;')).toBe('ok');
            expect(await sqliteQuery(service, file, SQLITE_CHECKSUM_SQL)).toBe(checksum);
          } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            throw new Error(`${where}: ${detail}`);
          }
        })
      );
    },
    TIMEOUT
  );

  test(
    'cancelling a large PostgreSQL restore (local and ssh) leaves the target exactly as it was',
    async () => {
      const databases = {
        local: `dbsafe_cancel_local_${id}`,
        ssh: `dbsafe_cancel_ssh_${id}`,
      } as const;
      // CREATE DATABASE is serialized; the rest of both cases runs in parallel.
      for (const database of Object.values(databases)) await createPostgres(database);
      await Promise.all(
        (['local', 'ssh'] as const).map(async (where) => {
          try {
            const fingerprint = (database: string) =>
              psql(
                database,
                `SELECT (SELECT string_agg(relname || relkind::text, ',' ORDER BY relname) FROM pg_class WHERE relnamespace = 'public'::regnamespace);
SELECT count(*), sum(hashtextextended(t::text, 0)) FROM big t;
SELECT count(*), sum(hashtextextended(t::text, 0)) FROM small t;`
              );
            const database = databases[where];
            await psql(
              database,
              `CREATE TABLE small (id int PRIMARY KEY, label text);
INSERT INTO small SELECT g, 'fila ñ ' || g FROM generate_series(1, 500) g;
CREATE TABLE big (id int PRIMARY KEY, a text, b text);
INSERT INTO big SELECT g, md5(g::text), repeat(md5((g * 7)::text), 3) FROM generate_series(1, 400000) g;
CREATE INDEX big_a ON big (a);`
            );
            const original = await fingerprint(database);
            const config = await lb.createBackup(postgresBackup(database, where === 'ssh' ? sshA : null));
            const run = await runOk(lb, config.id);

            // The target moved on since the backup; a cancelled restore keeps that.
            await psql(
              database,
              `DELETE FROM big WHERE id % 3 = 0; UPDATE small SET label = 'newer' WHERE id < 50; CREATE TABLE added_later AS SELECT 1 AS x;`
            );
            const before = await fingerprint(database);
            expect(before).not.toBe(original);

            const started = await lb.post<{ restoreId: string }>(`/api/history/${run.id}/restore`, {
              confirm: true,
            });
            expect(started.status).toBe(202);
            await waitFor(
              async () =>
                (await psql(
                  'postgres',
                  `SELECT count(*) FROM pg_stat_activity WHERE datname = '${database}' AND state = 'active' AND query ILIKE 'COPY%big%'`
                )) !== '0',
              { timeoutMs: 90_000, intervalMs: 50, label: `${where}: the restore loading rows` }
            );
            const cancelled = await lb.post(`/api/restores/${started.data.restoreId}/cancel`, {});
            expect(cancelled.status).toBe(200);
            const row = await waitFor(
              async () => {
                const res = await lb.get<{ status: string; errorMessage?: string; logOutput?: string }>(
                  `/api/restores/${started.data.restoreId}`
                );
                return res.data.status === 'running' ? null : res.data;
              },
              { timeoutMs: 60_000, label: `${where}: the cancelled restore to end` }
            );
            expect(row.status).toBe('failed');
            expect(row.errorMessage).toContain('Cancelled by user');
            // PostgreSQL ends a terminated session on its own time (rollback), and
            // autovacuum may be visiting the table that just changed.
            await waitFor(
              async () =>
                (await psql(
                  'postgres',
                  `SELECT count(*) FROM pg_stat_activity WHERE datname = '${database}' AND backend_type = 'client backend'`
                )) === '0',
              { timeoutMs: 10_000, label: `${where}: no session is left behind` }
            );
            expect(await fingerprint(database), where).toBe(before);

            // The same backup still restores completely afterwards.
            await psql(database, 'DROP TABLE added_later');
            await restoreInPlace(run.id);
            expect(await fingerprint(database), where).toBe(original);
          } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            throw new Error(`${where}: ${detail}`);
          }
        })
      );
    },
    TIMEOUT
  );

  test(
    'deduplicated MariaDB with events, triggers, routines and a view restores complete',
    async () => {
      const database = `dbsafe_${id}`;
      await mariadbCreateDatabase(database);
      await mariadbScript(database, mariadbSeedSql(300));
      await mariadbScript(
        database,
        `CREATE TABLE audit_log (id int AUTO_INCREMENT PRIMARY KEY, item_id int NOT NULL, action varchar(20));
DELIMITER //
CREATE TRIGGER trg_after_insert AFTER INSERT ON items FOR EACH ROW
BEGIN
  INSERT INTO audit_log (item_id, action) VALUES (NEW.id, 'DEFINER=x; insert');
END//
CREATE FUNCTION fn_label(p varchar(20), n int) RETURNS varchar(255) DETERMINISTIC
BEGIN
  RETURN CONCAT(p, '-', n);
END//
CREATE PROCEDURE sp_touch(IN p_id int)
BEGIN
  UPDATE items SET label = CONCAT(label, '!') WHERE id = p_id;
END//
CREATE EVENT ev_nightly ON SCHEDULE EVERY 1 DAY STARTS '2035-01-01 00:00:00' DO
BEGIN
  DELETE FROM audit_log WHERE id < 0;
END//
DELIMITER ;
CREATE VIEW item_labels AS SELECT id, label FROM items;`
      );
      const objects = () =>
        mariadbQuery(
          null,
          `SELECT 'routine', ROUTINE_NAME, ROUTINE_TYPE, ROUTINE_DEFINITION FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA='${database}' ORDER BY 2;
SELECT 'trigger', TRIGGER_NAME, EVENT_MANIPULATION, ACTION_STATEMENT FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA='${database}' ORDER BY 2;
SELECT 'event', EVENT_NAME, STATUS, INTERVAL_VALUE, INTERVAL_FIELD, STARTS, EVENT_DEFINITION FROM information_schema.EVENTS WHERE EVENT_SCHEMA='${database}' ORDER BY 2;
SELECT 'table', TABLE_NAME, TABLE_TYPE FROM information_schema.TABLES WHERE TABLE_SCHEMA='${database}' ORDER BY 2;`
        );
      const originalObjects = await objects();
      for (const name of ['fn_label', 'sp_touch', 'trg_after_insert', 'ev_nightly', 'item_labels']) {
        expect(originalObjects).toContain(name);
      }
      const checksum = await mariadbQuery(database, MARIADB_CHECKSUM_SQL);
      const config = await lb.createBackup(
        databaseBackup({
          name: `dbsafe-mariadb-${id}`,
          dbEngine: 'mariadb',
          dbHost: MARIADB.host,
          dbPort: MARIADB.port,
          dbUser: MARIADB.user,
          dbPassword: MARIADB.password,
          sourcePath: database,
          destinationPath: `/backups/dbsafe-mariadb-${id}`,
          enableDedup: true,
        })
      );
      const run = await runOk(lb, config.id);
      expect(run.artifactPath).toEndWith('.chunks.json');

      await mariadbScript(
        database,
        `DROP TRIGGER trg_after_insert; DROP EVENT ev_nightly; DROP PROCEDURE sp_touch; DROP FUNCTION fn_label;
DROP VIEW item_labels; DROP TABLE audit_log; DELETE FROM items WHERE id > 5;`
      );
      await restoreInPlace(run.id);
      expect(await objects()).toBe(originalObjects);
      expect(await mariadbQuery(database, MARIADB_CHECKSUM_SQL)).toBe(checksum);
      expect(await mariadbQuery(database, "SELECT fn_label('id', 7);")).toBe('id-7');
      await mariadbScript(database, "INSERT INTO items VALUES (9999, 'new', NULL, 1, NULL, '2024-01-01'); CALL sp_touch(9999);");
      expect(await mariadbQuery(database, 'SELECT action FROM audit_log WHERE item_id = 9999')).toBe(
        'DEFINER=x; insert'
      );
      expect(await mariadbQuery(database, 'SELECT label FROM item_labels WHERE id = 9999')).toBe('new!');
    },
    TIMEOUT
  );

  test(
    'MySQL with GTIDs restores in place',
    async () => {
      const database = `dbsafe_${id}`;
      const user = `dbsafe${id}`;
      await mysql8CreateDatabase({ database, user, password: 'dbsafepass' });
      const originalMode = await mysql8Query(null, 'SELECT @@GLOBAL.gtid_mode');
      expect(originalMode).toBe('OFF');
      try {
        for (const statement of [
          "enforce_gtid_consistency = 'ON'",
          "gtid_mode = 'OFF_PERMISSIVE'",
          "gtid_mode = 'ON_PERMISSIVE'",
          "gtid_mode = 'ON'",
        ]) {
          await mysql8Script(null, `SET GLOBAL ${statement};`);
        }
        await mysql8Script(
          database,
          `CREATE TABLE items (id int PRIMARY KEY, label varchar(191) NOT NULL, note varchar(191) NULL,
  amount decimal(12,4) NOT NULL, payload blob NULL, created_at datetime NOT NULL) ENGINE=InnoDB;
INSERT INTO items VALUES (1, 'fila ñ ☃', NULL, 1.5, UNHEX('00ff27'), '2024-01-01 00:00:00'),
  (2, 'SET @@GLOBAL.GTID_PURGED=''x'';', 'n', 2.5, NULL, '2024-01-02 00:00:00');`
        );
        expect(await mysql8Query(null, 'SELECT @@GLOBAL.gtid_executed')).not.toBe('');
        const checksum = await mysql8Query(database, MYSQL8_CHECKSUM_SQL);
        const config = await lb.createBackup(
          databaseBackup({
            name: `dbsafe-gtid-${id}`,
            dbEngine: 'mysql',
            dbHost: MYSQL8.host,
            dbPort: MYSQL8.port,
            dbUser: user,
            dbPassword: 'dbsafepass',
            sourcePath: database,
            destinationPath: `/backups/dbsafe-gtid-${id}`,
          })
        );
        const run = await runOk(lb, config.id);
        await mysql8Script(database, "UPDATE items SET label = 'changed'; DELETE FROM items WHERE id = 2;");
        await restoreInPlace(run.id);
        expect(await mysql8Query(database, MYSQL8_CHECKSUM_SQL)).toBe(checksum);
      } finally {
        for (const mode of ['ON_PERMISSIVE', 'OFF_PERMISSIVE', 'OFF']) {
          await mysql8Script(null, `SET GLOBAL gtid_mode = '${mode}';`);
        }
        await mysql8Script(null, "SET GLOBAL enforce_gtid_consistency = 'OFF';");
      }
    },
    TIMEOUT
  );

  test(
    'a partitioned PostgreSQL database restores in place',
    async () => {
      const database = `dbsafe_part_${id}`;
      await createPostgres(database);
      await psql(
        database,
        `CREATE TABLE events (id int NOT NULL, day date NOT NULL, body text, PRIMARY KEY (id, day)) PARTITION BY RANGE (day);
CREATE TABLE events_2024 PARTITION OF events FOR VALUES FROM ('2024-01-01') TO ('2025-01-01');
CREATE TABLE events_2025 PARTITION OF events FOR VALUES FROM ('2025-01-01') TO ('2026-01-01');
CREATE INDEX events_body ON events (body);
ALTER TABLE events ADD CONSTRAINT events_body_key UNIQUE (day, body, id);
CREATE TABLE refs (id int PRIMARY KEY, event_id int, event_day date, FOREIGN KEY (event_id, event_day) REFERENCES events (id, day));
INSERT INTO events SELECT g, date '2024-01-01' + g, 'ñ ' || g FROM generate_series(1, 700) g;
INSERT INTO refs SELECT g, g, date '2024-01-01' + g FROM generate_series(1, 700, 9) g;
SELECT lo_from_bytea(0, decode('00ff', 'hex'));`
      );
      const state = () =>
        psql(
          database,
          `SELECT tableoid::regclass, count(*), sum(hashtextextended(e::text, 0)) FROM events e GROUP BY 1 ORDER BY 1;
SELECT count(*), sum(hashtextextended(r::text, 0)) FROM refs r;
SELECT conrelid::regclass, conname, pg_get_constraintdef(oid) FROM pg_constraint WHERE connamespace = 'public'::regnamespace AND conparentid = 0 ORDER BY 1, 2;
SELECT indexrelid::regclass::text, indrelid::regclass::text, indisvalid FROM pg_index WHERE indrelid::regclass::text ~ '^(events|refs)' ORDER BY 1;
SELECT oid, encode(lo_get(oid), 'hex') FROM pg_largeobject_metadata ORDER BY 1;`
        );
      const original = await state();
      const config = await lb.createBackup(postgresBackup(database, null));
      const run = await runOk(lb, config.id);
      await psql(database, `DELETE FROM refs; DELETE FROM events WHERE id > 20; UPDATE events SET body = 'x' || id;`);
      expect(await state()).not.toBe(original);
      await restoreInPlace(run.id);
      expect(await state()).toBe(original);
    },
    TIMEOUT
  );

  test(
    'a SQLite restore over SSH keeps the owner and mode of the file',
    async () => {
      const file = `/data/dbsafe-owner-${id}.db`;
      await sqliteScript(SERVICES.sshA, file, sqliteSeedSql(100));
      await sh(SERVICES.sshA, `chown lbt:lbt ${shQuote(file)}; chmod 640 ${shQuote(file)}`);
      const checksum = await sqliteQuery(SERVICES.sshA, file, SQLITE_CHECKSUM_SQL);
      const config = await lb.createBackup(
        databaseBackup({
          name: `dbsafe-owner-${id}`,
          sourceKind: 'server',
          serverId: sshA,
          dbEngine: 'sqlite',
          sourcePath: file,
          destinationPath: `/backups/dbsafe-owner-${id}`,
        })
      );
      const run = await runOk(lb, config.id);
      await sqliteScript(SERVICES.sshA, file, 'DELETE FROM items WHERE id > 3;');
      await restoreInPlace(run.id);
      expect(await sqliteQuery(SERVICES.sshA, file, SQLITE_CHECKSUM_SQL)).toBe(checksum);
      expect((await execInService(SERVICES.sshA, `stat -c '%U:%G %a' ${file}`)).stdout.trim()).toBe(
        'lbt:lbt 640'
      );
    },
    TIMEOUT
  );
});
