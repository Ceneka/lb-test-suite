/**
 * 145 — real MySQL 8 server: native dump/restore with EVENT, routine, trigger
 * and view; in-place restore; restore to another database; restore test `ok`;
 * corrupt dump → failed restore.
 *
 * The compose `mysql8` service is MySQL 8.0.46. Its test user uses
 * mysql_native_password because the LazyBackup runner image's MariaDB client
 * once lacked the caching_sha2_password plugin (known issue B6; there is a test
 * at the bottom for the default plugin).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  MYSQL8_CHECKSUM_SQL,
  RUN_TIMEOUT_MS,
  TEST_TIMEOUT_MS,
  idSuffix,
  mysql8CreateDatabase,
  mysql8DropDatabase,
  mysql8Query,
  mysql8Script,
  uniqueSuffix,
} from '../src/lib/docker-db';
import { MYSQL8, SERVICES, execInService, shQuote } from '../src/lib/env';
import { pathExists } from '../src/lib/fixtures';
import { LbClient } from '../src/lib/lb';
import { restoreTestAndWait } from '../src/lib/restore-test';
import { waitForContainerHealthy } from '../src/lib/recovery';

let lb: LbClient;
const configIds: string[] = [];
const cleanupDirs: Array<{ service: string; path: string }> = [];
const databases: Array<{ database: string; user: string }> = [];

function mysqlConfig(options: {
  name: string;
  database: string;
  user: string;
  password: string;
  destinationPath: string;
}) {
  return {
    name: options.name,
    sourceKind: 'local',
    sourceType: 'database',
    dbEngine: 'mysql',
    dbClient: 'native',
    dbHost: MYSQL8.host,
    dbPort: MYSQL8.port,
    dbUser: options.user,
    dbPassword: options.password,
    sourcePath: options.database,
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

function seedSql(rows: number): string {
  const values: string[] = [];
  for (let i = 1; i <= rows; i += 1) {
    const note = i % 7 === 0 ? 'NULL' : `'nota ${i}'`;
    const payload = i % 5 === 0 ? 'NULL' : `UNHEX(MD5(${i}))`;
    values.push(
      `(${i}, 'fila ${i} ñandú ☃ 日本語', ${note}, ${(i * 1.25).toFixed(4)}, ${payload}, '2024-01-01 00:00:00' + INTERVAL ${i} MINUTE)`
    );
  }
  return `
CREATE TABLE items (
  id int PRIMARY KEY,
  label varchar(191) NOT NULL,
  note varchar(191) NULL,
  amount decimal(12,4) NOT NULL,
  payload blob NULL,
  created_at datetime NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
INSERT INTO items VALUES ${values.join(',\n')};
CREATE TABLE audit_log (
  id int AUTO_INCREMENT PRIMARY KEY,
  item_id int NOT NULL,
  action varchar(20) NOT NULL
) ENGINE=InnoDB;
CREATE TRIGGER trg_items_after_insert AFTER INSERT ON items
  FOR EACH ROW INSERT INTO audit_log(item_id, action) VALUES (NEW.id, 'insert');
CREATE FUNCTION fn_label(prefix VARCHAR(20), id INT) RETURNS VARCHAR(255)
  DETERMINISTIC RETURN CONCAT(prefix, id);
CREATE PROCEDURE sp_touch_item(IN p_id INT)
  UPDATE items SET label = CONCAT(label, '!') WHERE id = p_id;
CREATE EVENT ev_nightly ON SCHEDULE EVERY 1 DAY STARTS '2030-01-01 00:00:00' DISABLE
  DO DELETE FROM items WHERE id = -1;
CREATE VIEW item_labels AS SELECT id, label FROM items;
`;
}

async function routineNames(database: string): Promise<string[]> {
  const out = await mysql8Query(
    null,
    `SELECT ROUTINE_NAME FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA='${database}' ORDER BY ROUTINE_NAME;`
  );
  return out.split(/\r?\n/).filter(Boolean);
}

async function eventNames(database: string): Promise<string[]> {
  const out = await mysql8Query(
    null,
    `SELECT EVENT_NAME FROM information_schema.EVENTS WHERE EVENT_SCHEMA='${database}' ORDER BY EVENT_NAME;`
  );
  return out.split(/\r?\n/).filter(Boolean);
}

async function triggerNames(database: string): Promise<string[]> {
  const out = await mysql8Query(
    null,
    `SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA='${database}' ORDER BY TRIGGER_NAME;`
  );
  return out.split(/\r?\n/).filter(Boolean);
}

async function viewNames(database: string): Promise<string[]> {
  const out = await mysql8Query(
    null,
    `SELECT TABLE_NAME FROM information_schema.VIEWS WHERE TABLE_SCHEMA='${database}' ORDER BY TABLE_NAME;`
  );
  return out.split(/\r?\n/).filter(Boolean);
}

async function assertRestoredObjects(database: string, rows: number): Promise<void> {
  const summary = await mysql8Query(
    database,
    `SELECT CONCAT_WS('|',
      (SELECT COUNT(*) FROM items),
      (${MYSQL8_CHECKSUM_SQL.trim().replace(/;$/, '')}),
      COALESCE((SELECT GROUP_CONCAT(TRIGGER_NAME ORDER BY TRIGGER_NAME) FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = '${database}'), ''),
      COALESCE((SELECT GROUP_CONCAT(ROUTINE_NAME ORDER BY ROUTINE_NAME) FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = '${database}'), ''),
      COALESCE((SELECT GROUP_CONCAT(EVENT_NAME ORDER BY EVENT_NAME) FROM information_schema.EVENTS WHERE EVENT_SCHEMA = '${database}'), ''),
      COALESCE((SELECT GROUP_CONCAT(TABLE_NAME ORDER BY TABLE_NAME) FROM information_schema.VIEWS WHERE TABLE_SCHEMA = '${database}'), ''),
      (SELECT fn_label('id-', 7)),
      (SELECT COUNT(*) FROM item_labels)
    );`
  );
  const [count, checksum, triggers, routines, events, views, label, viewCount] = summary.split('|');
  expect(count).toBe(String(rows));
  expect(checksum).toMatch(/^[0-9a-f]{32}$/);
  expect(triggers).toContain('trg_items_after_insert');
  expect(routines).toBe('fn_label,sp_touch_item');
  expect(events).toContain('ev_nightly');
  expect(views).toContain('item_labels');
  expect(label).toBe('id-7');
  expect(viewCount).toBe(String(rows));

  // Trigger fires after restore.
  const auditBefore = Number(await mysql8Query(database, 'SELECT count(*) FROM audit_log;'));
  await mysql8Script(
    database,
    `INSERT INTO items VALUES (999, 'triggered row', NULL, 1.0000, NULL, '2024-01-01 00:00:00');`
  );
  const audit = await mysql8Query(
    database,
    "SELECT CONCAT_WS('|', (SELECT COUNT(*) FROM audit_log), (SELECT action FROM audit_log WHERE item_id = 999));"
  );
  const [auditAfter, action] = audit.split('|');
  expect(Number(auditAfter)).toBe(auditBefore + 1);
  expect(action).toBe('insert');

  // Procedure is callable and updates data; it acts on the throwaway row so
  // the restored database returns to its exact original state after cleanup.
  await mysql8Script(database, 'CALL sp_touch_item(999);');
  expect(await mysql8Query(database, 'SELECT label FROM items WHERE id = 999;')).toEndWith('!');
  // Clean up the trigger/procedure test row so checksums stay comparable.
  await mysql8Script(database, 'DELETE FROM audit_log WHERE item_id = 999; DELETE FROM items WHERE id = 999;');
}

beforeAll(async () => {
  await waitForContainerHealthy(SERVICES.mysql8, 180_000);
  lb = await LbClient.create('lb');
  await lb.bootstrap();
}, TEST_TIMEOUT_MS);

afterAll(async () => {
  for (const id of configIds) {
    await lb.del(`/api/backups/${id}`, { allowError: true }).catch(() => undefined);
  }
  for (const entry of databases) {
    await mysql8DropDatabase(entry.database, entry.user).catch(() => undefined);
  }
  for (const dir of cleanupDirs) {
    await execInService(dir.service, `rm -rf ${shQuote(dir.path)}`, {
      allowFailure: true,
    }).catch(() => undefined);
  }
}, TEST_TIMEOUT_MS);

describe('145 MySQL 8', () => {
  test(
    'dumps events/routines/triggers/views, restores in place and to another database, restore test ok, corrupt dump fails',
    async () => {
      const id = idSuffix();
      const database = `lbtmy8${id}`;
      const other = `lbtmy8other${id}`;
      const user = `my8u${id}`;
      const password = `My8Pass_${id}`;
      const destination = `/backups/my8-${id}`;
      cleanupDirs.push({ service: SERVICES.lb, path: destination });

      await mysql8CreateDatabase({ database, user, password });
      databases.push({ database, user });
      await mysql8Script(database, seedSql(20));
      await mysql8CreateDatabase({ database: other, user: `other${id}`, password });
      databases.push({ database: other, user: `other${id}` });
      await mysql8Script(
        null,
        `GRANT ALL PRIVILEGES ON \`${other}\`.* TO '${user}'@'%'; FLUSH PRIVILEGES;`
      );

      const originalChecksum = await mysql8Query(database, MYSQL8_CHECKSUM_SQL);
      expect(originalChecksum).toMatch(/^[0-9a-f]{32}$/);
      expect(await mysql8Query(database, 'SELECT count(*) FROM items;')).toBe('20');
      expect(await triggerNames(database)).toEqual(['trg_items_after_insert']);
      expect(await routineNames(database)).toEqual(['fn_label', 'sp_touch_item']);
      expect(await eventNames(database)).toEqual(['ev_nightly']);
      expect(await viewNames(database)).toEqual(['item_labels']);
      expect(await mysql8Query(database, 'SELECT count(*) FROM audit_log;')).toBe('0');

      const config = await lb.createBackup(
        mysqlConfig({
          name: `my8-${id}`,
          database,
          user,
          password,
          destinationPath: destination,
        })
      );
      configIds.push(config.id);
      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');
      expect(run.logOutput ?? '').not.toContain('GRANT EVENT');
      const artifact = `${destination}/${database}.sql.gz`;
      expect(run.artifactPath).toBe(artifact);
      expect(await pathExists(SERVICES.lb, artifact)).toBe(true);

      const dump = (
        await execInService(SERVICES.lb, `gzip -dc ${shQuote(artifact)}`)
      ).stdout;
      expect(dump).toContain('CREATE TABLE `items`');
      expect(dump).toContain('CREATE TABLE `audit_log`');
      expect(dump).toContain('TRIGGER `trg_items_after_insert`');
      expect(dump).toContain('FUNCTION `fn_label`');
      expect(dump).toContain('PROCEDURE `sp_touch_item`');
      expect(dump).toContain('EVENT `ev_nightly`');
      expect(dump).toContain('VIEW `item_labels`');
      expect(dump).toContain('Dumping events for database');
      expect(dump).toContain('Dumping routines for database');

      // --- Restore in place over mutated/dropped objects --------------------
      await mysql8Script(
        database,
        `DELETE FROM items WHERE id <= 5;
UPDATE items SET label = 'mutated' WHERE id = 6;
DROP EVENT ev_nightly;
DROP TRIGGER trg_items_after_insert;
DROP PROCEDURE sp_touch_item;
DROP FUNCTION fn_label;
DROP VIEW item_labels;`
      );
      expect(await mysql8Query(database, 'SELECT count(*) FROM items;')).toBe('15');
      expect(await eventNames(database)).toEqual([]);

      const restored = await lb.restore(run.id, { allowRetarget: true });
      expect(restored.success).toBe(true);
      expect(restored.database).toBe(database);
      expect(restored.log ?? '').toContain('Engine: mysql');
      expect(restored.log ?? '').toContain('Restore completed successfully.');
      expect(await mysql8Query(database, MYSQL8_CHECKSUM_SQL)).toBe(originalChecksum);
      await assertRestoredObjects(database, 20);

      // --- Restore to another database --------------------------------------
      const otherRestore = await lb.restore(run.id, {
        databaseName: other,
        allowRetarget: true,
      });
      expect(otherRestore.success).toBe(true);
      expect(otherRestore.database).toBe(other);
      expect(otherRestore.log ?? '').toContain('Restore completed successfully.');
      expect(await mysql8Query(other, 'SELECT count(*) FROM items;')).toBe('20');
      expect(await triggerNames(other)).toEqual(['trg_items_after_insert']);
      expect(await routineNames(other)).toEqual(['fn_label', 'sp_touch_item']);
      expect(await eventNames(other)).toEqual(['ev_nightly']);
      expect(await viewNames(other)).toEqual(['item_labels']);
      await assertRestoredObjects(other, 20);
      // The source database was not modified by the retargeted restore.
      expect(await mysql8Query(database, MYSQL8_CHECKSUM_SQL)).toBe(originalChecksum);

      // --- Restore test reports ok ------------------------------------------
      const restoreTest = await restoreTestAndWait(lb, config.id, { timeoutMs: 420_000 });
      expect(
        restoreTest.status,
        `log:\n${restoreTest.logOutput ?? ''}\nerror: ${restoreTest.errorMessage ?? ''}`
      ).toBe('ok');
      const result = restoreTest.result!;
      expect(result.ok).toBe(true);
      expect(result.engine).toBe('mysql');
      expect(result.image).toBe('mysql:8.0');
      expect(result.details?.tables).toBe(2);
      expect(result.details?.rows).toBe(20);
      expect(result.details?.rowsExact).toBe(true);
      expect(result.details?.dumpHadTables).toBe(true);
      expect(result.summary).toContain('Loaded into a temporary mysql:8.0 container');
      expect(restoreTest.logOutput ?? '').toContain('Restore test passed');
      expect(await mysql8Query(database, MYSQL8_CHECKSUM_SQL)).toBe(originalChecksum);

      // --- Corrupt dump → failed restore ------------------------------------
      await execInService(
        SERVICES.lb,
        `printf 'this is not a gzip dump' > ${shQuote(artifact)}`
      );
      const failedResponse = await lb.post<{ error?: string; success?: boolean }>(
        `/api/history/${run.id}/restore?wait=1`,
        { confirm: true, allowRetarget: true },
        { allowError: true }
      );
      expect(failedResponse.status >= 400 || failedResponse.data?.success === false).toBe(true);
      const restores = await lb.get<{
        restores: Array<{ id: string; status: string; errorMessage?: string | null; logOutput?: string | null }>;
      }>(`/api/restores?historyId=${run.id}&limit=20`);
      const failedRow = restores.data.restores.find((row) => row.status === 'failed');
      expect(failedRow, `expected a failed restore row: ${JSON.stringify(restores.data.restores)}`).toBeDefined();
      expect(
        `${failedRow!.errorMessage ?? ''}\n${failedRow!.logOutput ?? ''}`
      ).toMatch(/SHA-256 mismatch|gzip|unexpected end|invalid|not in gzip format/i);
    },
    TEST_TIMEOUT_MS
  );

  // Needs the caching_sha2_password plugin (mariadb-connector-c on Alpine).
  test('MySQL 8 default caching_sha2_password user can be dumped', async () => {
    const id = idSuffix();
    const database = `lbtmy8sha${id}`;
    const user = `my8sha${id}`;
    const password = `My8ShaPass_${id}`;
    const destination = `/backups/my8-sha-${id}`;
    let configId = '';
    await mysql8Script(
      null,
      `CREATE DATABASE \`${database}\`;
CREATE USER '${user}'@'%' IDENTIFIED BY '${password}';
GRANT ALL PRIVILEGES ON \`${database}\`.* TO '${user}'@'%';
FLUSH PRIVILEGES;`
    );
    try {
      await mysql8Script(database, 'CREATE TABLE t (id INT PRIMARY KEY); INSERT INTO t VALUES (1);');
      const config = await lb.createBackup(
        mysqlConfig({ name: `my8-sha-${id}`, database, user, password, destinationPath: destination })
      );
      configId = config.id;
      const run = await lb.runBackupToCompletion(configId, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');
    } finally {
      if (configId) {
        await lb.del(`/api/backups/${configId}`, { allowError: true }).catch(() => undefined);
      }
      await mysql8DropDatabase(database, user).catch(() => undefined);
      await execInService(SERVICES.lb, `rm -rf ${shQuote(destination)}`, { allowFailure: true }).catch(() => undefined);
    }
  }, TEST_TIMEOUT_MS);
});
