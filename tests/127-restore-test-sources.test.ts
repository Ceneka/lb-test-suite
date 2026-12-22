/**
 * 127 — restore tests (`POST/GET /api/backups/:id/restore-test`) across every
 * supported source type, plus the Prometheus success metric.
 *
 * C9.  PostgreSQL, MariaDB, SQLite, Docker volume, path tree, deduplicated
 *      path archive and Git mirror all report `ok`; the source data,
 *      database, volume and destination artifact are untouched.
 * C12. No `lazybackup-restore-test-*` container in dind and no new
 *      `lazybackup-*` temp entry in the LazyBackup container after `ok`.
 * C13. `lazybackup_last_restore_test_success_timestamp_seconds` appears for a
 *      backup after an `ok` test.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { compareManifests } from '../src/lib/assert';
import {
  MARIADB_CHECKSUM_SQL,
  POSTGRES_CHECKSUM_SQL,
  RUN_TIMEOUT_MS,
  TEST_TIMEOUT_MS,
  dind,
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
  SQLITE_CHECKSUM_SQL,
  sqliteQuery,
  sqliteScript,
  sqliteSeedSql,
  uniqueSuffix,
} from '../src/lib/docker-db';
import { localPathDedupInput, writeRandomFile } from '../src/lib/dedup';
import {
  MARIADB,
  POSTGRES,
  SERVICES,
  execInService,
  shQuote,
  testSshPrivateKey,
} from '../src/lib/env';
import { pathExists, writeTextFile } from '../src/lib/fixtures';
import { LbClient } from '../src/lib/lb';
import {
  RUN_TIMEOUT_MS as LOCAL_RUN_TIMEOUT_MS,
  localPathBackupInput,
  treeManifest,
} from '../src/lib/local-semantics';
import {
  assertNoRestoreTestLeftovers,
  getRestoreTestRun,
  getRestoreTestSummary,
  listLazybackupTmpEntries,
  restoreTestAndWait,
  restoreTestWaitTrue,
} from '../src/lib/restore-test';

let lb: LbClient;
const configIds: string[] = [];
const cleanupDirs: Array<{ service: string; path: string }> = [];
const volumes: string[] = [];
const pgDatabases: string[] = [];
const mariaDatabases: string[] = [];
const gitRepoIds: string[] = [];
const sshKeyIds: string[] = [];

async function postgresSql(database: string, sql: string): Promise<string> {
  const b64 = Buffer.from(sql, 'utf8').toString('base64');
  const res = await execInService(
    SERVICES.postgres,
    `printf '%s' ${shQuote(b64)} | base64 -d | PGPASSWORD=lbtpass psql -X -q -tA -v ON_ERROR_STOP=1 -h 127.0.0.1 -U lbt -d ${shQuote(database)}`
  );
  return res.stdout.trim();
}

async function createPostgresDatabase(name: string): Promise<void> {
  await postgresSql('postgres', `CREATE DATABASE "${name}" OWNER lbt;`);
  pgDatabases.push(name);
  await postgresSql(name, postgresSeedSql(50));
}

async function dropPostgresDatabase(name: string): Promise<void> {
  await postgresSql('postgres', `DROP DATABASE IF EXISTS "${name}" WITH (FORCE);`).catch(
    () => undefined
  );
}

function postgresConfig(name: string, database: string, destinationPath: string) {
  return {
    name,
    sourceKind: 'local',
    sourceType: 'database',
    dbEngine: 'postgres',
    dbClient: 'native',
    dbHost: POSTGRES.host,
    dbPort: POSTGRES.port,
    dbUser: POSTGRES.user,
    dbPassword: POSTGRES.password,
    sourcePath: database,
    destinationKind: 'local',
    destinationPath,
    schedule: '0 3 * * *',
    enabled: false,
    enableEncryption: false,
    enableDedup: false,
    enableVersioning: false,
    enableFileRetention: false,
  };
}

function mariadbConfig(name: string, database: string, destinationPath: string) {
  return {
    name,
    sourceKind: 'local',
    sourceType: 'database',
    dbEngine: 'mariadb',
    dbClient: 'native',
    dbHost: MARIADB.host,
    dbPort: MARIADB.port,
    dbUser: MARIADB.user,
    dbPassword: MARIADB.password,
    sourcePath: database,
    destinationKind: 'local',
    destinationPath,
    schedule: '0 3 * * *',
    enabled: false,
    enableEncryption: false,
    enableDedup: false,
    enableVersioning: false,
    enableFileRetention: false,
  };
}

async function createGitFixture(id: string): Promise<{
  bare: string;
  work: string;
  repoId: string;
}> {
  const bare = `/srv/git/rt-${id}.git`;
  const work = `/tmp/rt-git-work-${id}`;
  cleanupDirs.push(
    { service: SERVICES.sshA, path: bare },
    { service: SERVICES.sshA, path: work }
  );
  await execInService(
    SERVICES.sshA,
    `set -eu
rm -rf ${shQuote(bare)} ${shQuote(work)}
git init --bare -b main ${shQuote(bare)} >/dev/null
git clone ${shQuote(bare)} ${shQuote(work)} >/dev/null 2>&1
cd ${shQuote(work)}
git config user.name 'LBT Test'
git config user.email 'lbt@example.test'
echo one > a.txt
git add a.txt
git commit -qm 'first'
git push -q origin main`
  );
  const key = await lb.createSshKey(`rt-git-key-${id}`, await testSshPrivateKey());
  sshKeyIds.push(key.id);
  const repo = await lb.post<{ id: string }>('/api/git-repos', {
    name: `rt-git-${id}`,
    url: `root@ssh-a:${bare}`,
    sshKeyId: key.id,
  });
  gitRepoIds.push(repo.data.id);
  return { bare, work, repoId: repo.data.id };
}

async function refsOf(bare: string): Promise<string> {
  const res = await execInService(
    SERVICES.sshA,
    `git --git-dir=${shQuote(bare)} for-each-ref --format='%(refname) %(objectname)' | LC_ALL=C sort`
  );
  return res.stdout.trim();
}

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
}, TEST_TIMEOUT_MS);

afterAll(async () => {
  for (const configId of configIds) {
    await lb.del(`/api/backups/${configId}`, { allowError: true }).catch(() => undefined);
  }
  for (const repoId of gitRepoIds) {
    await lb.del(`/api/git-repos/${repoId}`, { allowError: true }).catch(() => undefined);
  }
  for (const keyId of sshKeyIds) {
    await lb.del(`/api/ssh-keys/${keyId}`, { allowError: true }).catch(() => undefined);
  }
  for (const volume of volumes) {
    await dockerVolumeRemove(volume).catch(() => undefined);
  }
  for (const database of mariaDatabases) {
    await mariadbDropDatabase(database).catch(() => undefined);
  }
  for (const database of pgDatabases) {
    await dropPostgresDatabase(database);
  }
  for (const dir of cleanupDirs) {
    await execInService(dir.service, `rm -rf ${shQuote(dir.path)}`, {
      allowFailure: true,
    }).catch(() => undefined);
  }
}, TEST_TIMEOUT_MS);

describe('127 restore test sources', () => {
  test(
    'C9/C13: SQLite restore test reports ok, keeps the source intact, cleans temp and feeds the metric',
    async () => {
      const id = idSuffix();
      const dbPath = `/data/rt-sqlite-${id}.db`;
      const destination = `/backups/rt-sqlite-${id}`;
      const configName = `rt-sqlite-${id}`;
      cleanupDirs.push(
        { service: SERVICES.lb, path: dbPath },
        { service: SERVICES.lb, path: destination }
      );
      await sqliteScript(SERVICES.lb, dbPath, sqliteSeedSql(50));
      const checksumBefore = await sqliteQuery(SERVICES.lb, dbPath, SQLITE_CHECKSUM_SQL);
      expect(checksumBefore.length).toBeGreaterThan(50);

      const config = await lb.createBackup({
        name: configName,
        sourceKind: 'local',
        sourceType: 'database',
        dbEngine: 'sqlite',
        dbClient: 'native',
        sourcePath: dbPath,
        destinationKind: 'local',
        destinationPath: destination,
        schedule: '0 3 * * *',
        enabled: false,
        enableEncryption: false,
        enableDedup: false,
        enableVersioning: false,
        enableFileRetention: false,
      });
      configIds.push(config.id);
      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');
      expect(run.artifactPath).toBe(`${destination}/rt-sqlite-${id}.sqlite.gz`);

      const baseline = await listLazybackupTmpEntries('lb');
      const startedMs = Date.now();
      const row = await restoreTestAndWait(lb, config.id);
      expect(row.status).toBe('ok');
      expect(row.kind).toBe('restore_test');
      const result = row.result!;
      expect(result.kind).toBe('restore_test');
      expect(result.ok).toBe(true);
      expect(result.status).toBe('ok');
      expect(result.engine).toBe('sqlite');
      expect(result.host).toBe('local');
      expect(result.summary).toContain('SQLite');
      expect(result.details?.integrity).toBe('ok');
      expect(result.details?.tables).toBe(1);
      expect(row.logOutput ?? '').toContain('SQLite integrity_check: ok');
      expect(row.triggeredBy).toBe('session');
      expect(result.historyId).toBe(run.id);

      // Source database untouched.
      expect(await sqliteQuery(SERVICES.lb, dbPath, SQLITE_CHECKSUM_SQL)).toBe(checksumBefore);
      expect(await sqliteQuery(SERVICES.lb, dbPath, 'PRAGMA integrity_check;')).toBe('ok');

      await assertNoRestoreTestLeftovers(baseline);

      const summary = await getRestoreTestSummary(lb, config.id);
      expect(summary.runs.some((item) => item.id === row.id)).toBe(true);
      expect(summary.lastSuccess).toBeTruthy();
      expect(summary.lastFinished).toBeTruthy();
      const detail = await getRestoreTestRun(lb, row.id);
      expect(detail.id).toBe(row.id);
      expect(detail.status).toBe('ok');
      expect(detail.logOutput ?? '').toContain('Restore test passed');

      // C13: Prometheus metric appears after the ok test.
      const metrics = await lb.get('/api/metrics');
      const body = metrics.text;
      expect(body).toContain('# TYPE lazybackup_last_restore_test_success_timestamp_seconds gauge');
      const prefix = `lazybackup_last_restore_test_success_timestamp_seconds{backup_id="${config.id}",backup_name="${configName}"} `;
      const line = body
        .split('\n')
        .find((candidate) => candidate.startsWith(prefix));
      expect(line, `metric sample missing:\n${body.split('\n').filter((l) => l.includes('restore_test')).join('\n')}`).toBeDefined();
      const value = Number(line!.slice(prefix.length).trim());
      expect(Number.isFinite(value)).toBe(true);
      expect(value).toBeGreaterThanOrEqual(Math.floor(startedMs / 1000) - 2);
      expect(value).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + 2);
    },
    TEST_TIMEOUT_MS
  );

  test(
    'C9: path tree restore test reports ok (wait:true) and leaves source/destination intact',
    async () => {
      const id = uniqueSuffix();
      const source = `/data/rt-tree-src-${id}`;
      const destination = `/backups/rt-tree-dst-${id}`;
      cleanupDirs.push(
        { service: SERVICES.lb, path: source },
        { service: SERVICES.lb, path: destination }
      );
      await writeTextFile(SERVICES.lb, `${source}/a.txt`, 'tree a\n');
      await writeTextFile(SERVICES.lb, `${source}/sub/b.txt`, 'tree b\n');
      const sourceBefore = await treeManifest(SERVICES.lb, source);

      const config = await lb.createBackup(
        localPathBackupInput({
          name: `rt-tree-${id}`,
          sourcePath: source,
          destinationPath: destination,
        })
      );
      configIds.push(config.id);
      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: LOCAL_RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');
      const destBefore = await treeManifest(SERVICES.lb, destination);

      const baseline = await listLazybackupTmpEntries('lb');
      const row = await restoreTestWaitTrue(lb, config.id);
      expect(row.status).toBe('ok');
      expect(row.kind).toBe('restore_test');
      const result = row.result!;
      expect(result.kind).toBe('restore_test');
      expect(result.ok).toBe(true);
      expect(result.status).toBe('ok');
      expect(result.details?.kind).toBe('path_tree');
      expect(result.details?.destinationKind).toBe('local');
      expect(Number(result.details?.files)).toBe(2);
      expect(Number(result.details?.sampleFiles)).toBeGreaterThanOrEqual(1);
      expect(result.summary).toContain('Path tree check');
      expect(row.logOutput ?? '').toContain('Path tree: 2 file(s)');

      compareManifests(sourceBefore, await treeManifest(SERVICES.lb, source), 'source tree after restore test');
      compareManifests(destBefore, await treeManifest(SERVICES.lb, destination), 'destination tree after restore test');
      await assertNoRestoreTestLeftovers(baseline);
    },
    TEST_TIMEOUT_MS
  );

  test(
    'C9/C12: deduplicated path archive restore test extracts, cleans temp and keeps the artifact',
    async () => {
      const id = uniqueSuffix();
      const source = `/data/rt-dedup-src-${id}`;
      const destination = `/backups/rt-dedup-dst-${id}`;
      cleanupDirs.push(
        { service: SERVICES.lb, path: source },
        { service: SERVICES.lb, path: destination }
      );
      await writeTextFile(SERVICES.lb, `${source}/notes.txt`, 'dedup restore test\n');
      await writeRandomFile(SERVICES.lb, `${source}/random.bin`, 512 * 1024);
      const sourceBefore = await treeManifest(SERVICES.lb, source);

      const config = await lb.createBackup(
        localPathDedupInput({
          name: `rt-dedup-${id}`,
          sourcePath: source,
          destinationPath: destination,
        })
      );
      configIds.push(config.id);
      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');
      expect(String(run.artifactPath)).toEndWith('.chunks.json');
      const artifact = String(run.artifactPath);
      expect(await pathExists(SERVICES.lb, artifact)).toBe(true);

      const baseline = await listLazybackupTmpEntries('lb');
      const row = await restoreTestAndWait(lb, config.id);
      expect(row.status).toBe('ok');
      const result = row.result!;
      expect(result.ok).toBe(true);
      expect(result.status).toBe('ok');
      expect(result.details?.kind).toBe('path_archive');
      expect(result.details?.extracted).toBe(true);
      expect(Number(result.details?.files)).toBe(2);
      expect(result.summary).toContain('Extracted archive');
      expect(row.logOutput ?? '').toContain('Extracted archive to a temporary directory');

      compareManifests(sourceBefore, await treeManifest(SERVICES.lb, source), 'dedup source after restore test');
      expect(await pathExists(SERVICES.lb, artifact)).toBe(true);
      await assertNoRestoreTestLeftovers(baseline);
    },
    TEST_TIMEOUT_MS
  );

  test(
    'C9: Docker volume restore test reports ok and keeps the source volume intact',
    async () => {
      const id = uniqueSuffix();
      const volume = `lbt-rt-vol-${id}`;
      const destination = `/backups/rt-vol-${id}`;
      volumes.push(volume);
      cleanupDirs.push({ service: SERVICES.lb, path: destination });
      await dockerVolumeCreate(volume);
      await dind(
        `docker run --rm -v ${shQuote(`${volume}:/v`)} alpine sh -c ${shQuote(
          `set -eu; mkdir -p /v/sub; printf 'vol a\\n' > /v/a.txt; printf 'vol b\\n' > /v/sub/b.txt`
        )}`
      );
      const before = await dockerVolumeManifest(volume);

      const config = await lb.createBackup({
        name: `rt-vol-${id}`,
        sourceKind: 'local',
        sourceType: 'docker_volume',
        sourcePath: volume,
        destinationKind: 'local',
        destinationPath: destination,
        schedule: '0 3 * * *',
        enabled: false,
        enableEncryption: false,
        enableDedup: false,
        deleteExtraneous: false,
        enableVersioning: false,
        enableFileRetention: false,
      });
      configIds.push(config.id);
      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');
      expect(run.artifactPath).toBe(`${destination}/${volume}.tar.gz`);

      const baseline = await listLazybackupTmpEntries('lb');
      const row = await restoreTestAndWait(lb, config.id);
      expect(row.status).toBe('ok');
      const result = row.result!;
      expect(result.ok).toBe(true);
      expect(result.details?.kind).toBe('docker_volume');
      expect(result.details?.extracted).toBe(true);
      expect(Number(result.details?.files)).toBe(2);
      expect(result.summary).toContain('Extracted archive');
      expect(row.logOutput ?? '').toContain('Extracted archive to a temporary directory');

      expect(await dockerVolumeExists(volume)).toBe(true);
      compareManifests(before, await dockerVolumeManifest(volume), `volume ${volume} after restore test`);
      await assertNoRestoreTestLeftovers(baseline);
    },
    TEST_TIMEOUT_MS
  );

  test(
    'C9: Git mirror restore test runs git fsck and reports ok',
    async () => {
      const id = uniqueSuffix();
      const { bare, repoId } = await createGitFixture(id);
      const destination = `/backups/rt-git-${id}`;
      cleanupDirs.push({ service: SERVICES.lb, path: destination });
      const refsBefore = await refsOf(bare);
      expect(refsBefore).toContain('refs/heads/main ');

      const config = await lb.createBackup({
        name: `rt-git-${id}`,
        sourceKind: 'git',
        sourceGitRepoId: repoId,
        sourceType: 'git_repo',
        sourcePath: '',
        destinationKind: 'local',
        destinationPath: destination,
        schedule: '0 3 * * *',
        enabled: false,
        enableEncryption: false,
        enableDedup: false,
        deleteExtraneous: false,
        enableVersioning: true,
        versionsToKeep: 5,
        enableFileRetention: false,
      });
      configIds.push(config.id);
      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');
      const artifact = String(run.artifactPath);
      expect(await pathExists(SERVICES.lb, artifact)).toBe(true);

      const baseline = await listLazybackupTmpEntries('lb');
      const row = await restoreTestAndWait(lb, config.id);
      expect(row.status).toBe('ok');
      const result = row.result!;
      expect(result.ok).toBe(true);
      expect(result.details?.refs).toBe(refsBefore.split('\n').filter(Boolean).length);
      expect(result.details?.fsck).toBe('ok');
      expect(result.summary).toContain('git fsck');
      expect(row.logOutput ?? '').toContain('Git fsck passed');

      expect(await refsOf(bare)).toBe(refsBefore);
      expect(await pathExists(SERVICES.lb, artifact)).toBe(true);
      await assertNoRestoreTestLeftovers(baseline);
    },
    TEST_TIMEOUT_MS
  );

  test(
    'C9/C12: PostgreSQL restore test loads a disposable container and reports ok',
    async () => {
      const id = idSuffix();
      const database = `rtpg${id}`;
      const destination = `/backups/rt-pg-${id}`;
      cleanupDirs.push({ service: SERVICES.lb, path: destination });
      await createPostgresDatabase(database);
      const checksumBefore = await postgresSql(database, POSTGRES_CHECKSUM_SQL);
      expect(checksumBefore).toMatch(/^[0-9a-f]{32}$/);
      expect(await postgresSql(database, 'SELECT count(*) FROM items;')).toBe('50');

      const config = await lb.createBackup(
        postgresConfig(`rt-pg-${id}`, database, destination)
      );
      configIds.push(config.id);
      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');
      expect(run.artifactPath).toBe(`${destination}/${database}.sql.gz`);
      expect(await pathExists(SERVICES.lb, run.artifactPath!)).toBe(true);

      const baseline = await listLazybackupTmpEntries('lb');
      const row = await restoreTestAndWait(lb, config.id, { timeoutMs: 300_000 });
      expect(row.status, `log:\n${row.logOutput ?? ''}\nerror: ${row.errorMessage ?? ''}`).toBe('ok');
      const result = row.result!;
      expect(result.ok).toBe(true);
      expect(result.engine).toBe('postgres');
      expect(result.host).toBe('local');
      expect(String(result.image)).toMatch(/^postgres:\d+$/);
      expect(result.details?.tables).toBe(1);
      expect(result.details?.rows).toBe(50);
      expect(result.details?.rowsExact).toBe(true);
      expect(result.details?.dumpHadTables).toBe(true);
      expect(result.summary).toContain('Loaded into a temporary postgres');
      expect(result.summary).toContain('1 table, 50 rows');
      expect(row.logOutput ?? '').toContain('Temporary postgres container is ready.');
      expect(row.logOutput ?? '').toContain('Restore test passed');

      expect(await postgresSql(database, POSTGRES_CHECKSUM_SQL)).toBe(checksumBefore);
      expect(await postgresSql(database, 'SELECT count(*) FROM items;')).toBe('50');
      await assertNoRestoreTestLeftovers(baseline);
    },
    300_000
  );

  test(
    'C9/C12: MariaDB restore test loads a disposable container and reports ok',
    async () => {
      const id = idSuffix();
      const database = `rtmaria${id}`;
      const destination = `/backups/rt-maria-${id}`;
      cleanupDirs.push({ service: SERVICES.lb, path: destination });
      await mariadbCreateDatabase(database);
      mariaDatabases.push(database);
      await mariadbScript(database, mariadbSeedSql(50));
      const checksumBefore = await mariadbQuery(database, MARIADB_CHECKSUM_SQL);
      expect(checksumBefore).toMatch(/^[0-9a-f]{32}$/);
      expect(await mariadbQuery(database, 'SELECT count(*) FROM items;')).toBe('50');

      const config = await lb.createBackup(
        mariadbConfig(`rt-maria-${id}`, database, destination)
      );
      configIds.push(config.id);
      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');
      expect(run.artifactPath).toBe(`${destination}/${database}.sql.gz`);
      expect(await pathExists(SERVICES.lb, run.artifactPath!)).toBe(true);

      const baseline = await listLazybackupTmpEntries('lb');
      const row = await restoreTestAndWait(lb, config.id, { timeoutMs: 300_000 });
      expect(row.status, `log:\n${row.logOutput ?? ''}\nerror: ${row.errorMessage ?? ''}`).toBe('ok');
      const result = row.result!;
      expect(result.ok).toBe(true);
      expect(result.engine).toBe('mariadb');
      expect(result.host).toBe('local');
      expect(String(result.image)).toMatch(/^mariadb:\d+\.\d+$/);
      expect(result.details?.tables).toBe(1);
      expect(result.details?.rows).toBe(50);
      expect(result.details?.rowsExact).toBe(true);
      expect(result.details?.dumpHadTables).toBe(true);
      expect(result.summary).toContain('Loaded into a temporary mariadb');
      expect(result.summary).toContain('1 table, 50 rows');
      expect(row.logOutput ?? '').toContain('Temporary mariadb container is ready.');
      expect(row.logOutput ?? '').toContain('Restore test passed');

      expect(await mariadbQuery(database, MARIADB_CHECKSUM_SQL)).toBe(checksumBefore);
      expect(await mariadbQuery(database, 'SELECT count(*) FROM items;')).toBe('50');
      await assertNoRestoreTestLeftovers(baseline);
    },
    300_000
  );
});
