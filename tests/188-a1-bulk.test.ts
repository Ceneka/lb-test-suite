/**
 * 188 — A1: create backups for many Docker volumes or databases at once.
 *
 * - Several volumes on ssh-docker/dind are created with POST /api/backups/bulk,
 *   each runs and restores into a new volume (full manifest comparison).
 * - Several new PostgreSQL and MariaDB databases appear in POST
 *   /api/backups/database/list (system databases hidden, postgres kept), are
 *   bulk-created, run, mutated and restored with identical checksums.
 * - One invalid item rejects the whole request (400 naming the item) and
 *   creates nothing.
 * - Real browser: "Select several" lists local dind volumes, shows "Backed up
 *   by <name>" for a covered volume, selects only uncovered ones, previews
 *   names/destinations and saves from the form.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { compareManifests } from '../src/lib/assert';
import { uniqueSuffix } from '../src/lib/auth-notify';
import {
  connectBrowser,
  LB_BROWSER_URL,
  normalizeText,
  withLoggedInPage,
  type TestBrowser,
} from '../src/lib/browser';
import {
  MARIADB_CHECKSUM_SQL,
  POSTGRES_CHECKSUM_SQL,
  dind,
  dockerVolumeCreate,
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
  createTestServer,
} from '../src/lib/docker-db';
import {
  MARIADB,
  POSTGRES,
  SERVICES,
  execInService,
  shQuote,
} from '../src/lib/env';
import { manifest, writeTextFile } from '../src/lib/fixtures';
import { LbClient } from '../src/lib/lb';
import { RUN_TIMEOUT_MS, TEST_TIMEOUT_MS } from '../src/lib/server-paths';

const LB = SERVICES.lb;
const TIMEOUT = 420_000;

let lb: LbClient;
let browser: TestBrowser;
let id = '';
const configIds: string[] = [];
const serverIds: string[] = [];
const sshKeyIds: string[] = [];
const volumes: string[] = [];
const cleanupDirs: string[] = [];
const pgDatabases: string[] = [];
const mariaDatabases: string[] = [];

async function psql(database: string, sql: string): Promise<string> {
  const encoded = Buffer.from(sql, 'utf8').toString('base64');
  const res = await execInService(
    SERVICES.postgres,
    `printf '%s' ${shQuote(encoded)} | base64 -d | PGPASSWORD=${POSTGRES.password} psql -X -q -tA -v ON_ERROR_STOP=1 -h 127.0.0.1 -U ${POSTGRES.user} -d ${shQuote(database)}`
  );
  return res.stdout.trim();
}

async function postgresQuery(database: string, sql: string): Promise<string> {
  return psql(database, sql);
}

async function createPostgresDb(name: string): Promise<void> {
  await psql('postgres', `CREATE DATABASE "${name}" OWNER ${POSTGRES.user};`);
  pgDatabases.push(name);
  await psql(name, postgresSeedSql(20));
}

async function createMariaDb(name: string): Promise<void> {
  await mariadbCreateDatabase(name);
  mariaDatabases.push(name);
  await mariadbScript(name, mariadbSeedSql(20));
}

function volumeTemplate(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: `a1-vol-${id}`,
    sourceKind: 'local',
    serverId: null,
    sourceType: 'docker_volume',
    sourcePath: 'placeholder',
    destinationKind: 'local',
    destinationPath: `/backups/a1-vol-${id}`,
    schedule: '0 3 * * *',
    enabled: false,
    enableEncryption: false,
    enableDedup: false,
    deleteExtraneous: false,
    enableVersioning: false,
    enableFileRetention: false,
    ...overrides,
  };
}

function databaseTemplate(
  engine: 'postgres' | 'mariadb',
  destinationPath: string
): Record<string, unknown> {
  return {
    name: `a1-${engine}-${id}`,
    sourceKind: 'local',
    serverId: null,
    sourceType: 'database',
    sourcePath: 'placeholder',
    dbEngine: engine,
    dbClient: 'native',
    dbHost: engine === 'postgres' ? POSTGRES.host : MARIADB.host,
    dbPort: engine === 'postgres' ? POSTGRES.port : MARIADB.port,
    dbUser: engine === 'postgres' ? POSTGRES.user : MARIADB.user,
    dbPassword: engine === 'postgres' ? POSTGRES.password : MARIADB.password,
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

async function listConfigIds(): Promise<string[]> {
  const res = await lb.get<Array<{ id: string }>>('/api/backups');
  return res.data.map((item) => item.id);
}

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  id = idSuffix();
  browser = await connectBrowser();
}, TEST_TIMEOUT_MS);

afterAll(async () => {
  if (browser) await browser.close().catch(() => undefined);
  await removeCreatedResources(lb, { configIds, serverIds, sshKeyIds }).catch(() => undefined);
  for (const volume of volumes) await dockerVolumeRemove(volume).catch(() => undefined);
  for (const database of pgDatabases) {
    await psql('postgres', `DROP DATABASE IF EXISTS "${database}" WITH (FORCE);`).catch(
      () => undefined
    );
  }
  for (const database of mariaDatabases) {
    await mariadbDropDatabase(database).catch(() => undefined);
  }
  for (const directory of cleanupDirs) {
    await execInService(LB, `rm -rf ${shQuote(directory)}`, { allowFailure: true }).catch(
      () => undefined
    );
  }
}, TEST_TIMEOUT_MS);

describe('188 bulk backups (A1)', () => {
  test(
    'bulk-creates volume backups on ssh-docker/dind, runs and restores each byte for byte',
    async () => {
      const server = await createTestServer(lb, {
        name: `a1-vol-server-${id}`,
        host: SERVICES.sshDocker,
      });
      serverIds.push(server.serverId);
      sshKeyIds.push(server.sshKeyId);
      const probe = await lb.testServer(server.serverId);
      expect(probe.success, probe.message ?? '').toBe(true);
      expect(probe.dockerAvailable).toBe(true);

      const destination = `/backups/a1-vol-${id}`;
      cleanupDirs.push(destination);
      const originals: string[] = [];
      for (let index = 1; index <= 3; index += 1) {
        const volume = `lbt-a1-vol-${id}-${index}`;
        originals.push(volume);
        volumes.push(volume);
        await dockerVolumeCreate(volume);
        await dind(
          `docker run --rm -v ${shQuote(`${volume}:/v`)} alpine sh -c ${shQuote(
            `mkdir -p /v/app && printf 'volume ${index} ${id}\\n' >/v/app/file.txt && printf 'nested\\n' >/v/app/nested.txt`
          )}`
        );
      }
      const manifests = await Promise.all(originals.map((volume) => dockerVolumeManifest(volume)));

      const template = {
        ...volumeTemplate(),
        name: `a1-vol-${id}`,
        sourceKind: 'server',
        serverId: server.serverId,
      };
      const res = await lb.post<{
        count: number;
        created: Array<{
          id: string;
          name: string;
          sourcePath: string;
          destinationPath: string;
          sourceKind: string;
          sourceType: string;
          serverId: string;
        }>;
      }>('/api/backups/bulk', {
        template,
        items: originals.map((volumeName) => ({ volumeName })),
      });
      expect(res.status, res.text.slice(0, 1000)).toBe(201);
      expect(res.data.count).toBe(3);
      expect(res.data.created).toHaveLength(3);
      expect(res.data.created.map((item) => item.name)).toEqual(
        originals.map((volume) => `a1-vol-${id} - ${volume}`)
      );
      expect(res.data.created.map((item) => item.sourcePath)).toEqual(originals);
      expect(res.data.created.map((item) => item.destinationPath)).toEqual(
        originals.map((volume) => `${destination}/${volume}`)
      );
      for (const config of res.data.created) {
        configIds.push(config.id);
        expect(config.sourceKind).toBe('server');
        expect(config.sourceType).toBe('docker_volume');
        expect(config.serverId).toBe(server.serverId);
        const stored = await lb.get<Record<string, unknown>>(`/api/backups/${config.id}`);
        expect(stored.status).toBe(200);
        expect(stored.data.name).toBe(config.name);
        expect(stored.data.sourcePath).toBe(config.sourcePath);
        expect(stored.data.destinationPath).toBe(config.destinationPath);
      }

      for (let index = 0; index < originals.length; index += 1) {
        const config = res.data.created[index]!;
        const volume = originals[index]!;
        const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
        expect(run.status).toBe('success');
        expect(run.artifactPath).toBe(`${config.destinationPath}/${volume}.tar.gz`);

        const restoredVolume = `lbt-a1-restored-${id}-${index + 1}`;
        volumes.push(restoredVolume);
        const restored = await lb.restore(run.id, {
          volumeName: restoredVolume,
          allowRetarget: true,
        });
        expect(restored.success).toBe(true);
        compareManifests(
          manifests[index]!,
          await dockerVolumeManifest(restoredVolume),
          `bulk restored volume ${restoredVolume} vs ${volume}`
        );
      }
    },
    TIMEOUT
  );

  test(
    'database/list finds new PostgreSQL and MariaDB databases; bulk restore compares checksums',
    async () => {
      const pgA = `a1pg${id}a`;
      const pgB = `a1pg${id}b`;
      const mariaA = `a1mar${id}a`;
      const mariaB = `a1mar${id}b`;
      await createPostgresDb(pgA);
      await createPostgresDb(pgB);
      await createMariaDb(mariaA);
      await createMariaDb(mariaB);

      const pgList = await lb.post<{ databases: string[] }>('/api/backups/database/list', {
        sourceKind: 'local',
        dbEngine: 'postgres',
        dbClient: 'native',
        dbHost: POSTGRES.host,
        dbPort: POSTGRES.port,
        dbUser: POSTGRES.user,
        dbPassword: POSTGRES.password,
      });
      expect(pgList.status, pgList.text.slice(0, 600)).toBe(200);
      expect(pgList.data.databases).toContain(pgA);
      expect(pgList.data.databases).toContain(pgB);
      expect(pgList.data.databases).toContain('postgres');
      for (const hidden of ['template0', 'template1', 'information_schema', 'performance_schema']) {
        expect(pgList.data.databases).not.toContain(hidden);
      }

      const mariaList = await lb.post<{ databases: string[] }>('/api/backups/database/list', {
        sourceKind: 'local',
        dbEngine: 'mariadb',
        dbClient: 'native',
        dbHost: MARIADB.host,
        dbPort: MARIADB.port,
        dbUser: MARIADB.user,
        dbPassword: MARIADB.password,
      });
      expect(mariaList.status, mariaList.text.slice(0, 600)).toBe(200);
      expect(mariaList.data.databases).toContain(mariaA);
      expect(mariaList.data.databases).toContain(mariaB);
      for (const hidden of ['mysql', 'sys', 'information_schema', 'performance_schema']) {
        expect(mariaList.data.databases).not.toContain(hidden);
      }

      for (const entry of [
        {
          engine: 'postgres' as const,
          databases: [pgA, pgB],
          destination: `/backups/a1-pg-${id}`,
          checksum: (db: string) => postgresQuery(db, POSTGRES_CHECKSUM_SQL),
          mutate: async (db: string) => psql(db, 'DROP TABLE items;'),
        },
        {
          engine: 'mariadb' as const,
          databases: [mariaA, mariaB],
          destination: `/backups/a1-maria-${id}`,
          checksum: (db: string) => mariadbQuery(db, MARIADB_CHECKSUM_SQL),
          mutate: async (db: string) => mariadbScript(db, 'DROP TABLE items;'),
        },
      ]) {
        cleanupDirs.push(entry.destination);
        const original = new Map<string, string>();
        for (const db of entry.databases) {
          const sum = await entry.checksum(db);
          expect(sum).toMatch(/^[0-9a-f]{32}$/);
          original.set(db, sum);
        }

        const res = await lb.post<{
          count: number;
          created: Array<{
            id: string;
            name: string;
            sourcePath: string;
            destinationPath: string;
          }>;
        }>('/api/backups/bulk', {
          template: databaseTemplate(entry.engine, entry.destination),
          items: entry.databases.map((databaseName) => ({ databaseName })),
        });
        expect(res.status, res.text.slice(0, 800)).toBe(201);
        expect(res.data.count).toBe(2);
        expect(res.data.created.map((item) => item.name)).toEqual(
          entry.databases.map((db) => `a1-${entry.engine}-${id} - ${db}`)
        );
        expect(res.data.created.map((item) => item.sourcePath)).toEqual(entry.databases);
        expect(res.data.created.map((item) => item.destinationPath)).toEqual(
          entry.databases.map((db) => `${entry.destination}/${db}`)
        );

        for (const config of res.data.created) {
          configIds.push(config.id);
          const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
          expect(run.status).toBe('success');
          expect(run.artifactPath).toBe(`${config.destinationPath}/${config.sourcePath}.sql.gz`);
          await entry.mutate(config.sourcePath);
          const restored = await lb.restore(run.id, { allowRetarget: true });
          expect(restored.success).toBe(true);
          expect(restored.database).toBe(config.sourcePath);
          expect(await entry.checksum(config.sourcePath)).toBe(original.get(config.sourcePath)!);
        }
      }
    },
    TIMEOUT
  );

  test(
    'one bad item creates nothing and the error names the item',
    async () => {
      const before = await listConfigIds();
      const res = await lb.post<{ error: string }>(
        '/api/backups/bulk',
        {
          template: volumeTemplate({
            name: `a1-bad-${id}`,
            destinationPath: `/backups/a1-bad-${id}`,
          }),
          items: [{ volumeName: `good_vol_${id}` }, { volumeName: 'bad name' }],
        },
        { allowError: true }
      );
      expect(res.status).toBe(400);
      expect(res.data.error).toContain('Item 2');
      expect(res.data.error).toContain('bad name');
      const after = await listConfigIds();
      expect(after.sort()).toEqual(before.sort());
      const backups = await lb.get<Array<{ name: string }>>('/api/backups');
      expect(backups.data.some((item) => item.name.startsWith(`a1-bad-${id}`))).toBe(false);
    },
    TEST_TIMEOUT_MS
  );

  test(
    'UI: select several local volumes, badge for a covered one, save and see the toast',
    async () => {
      const uiVolumes = [`lbt-a1-ui-${id}-1`, `lbt-a1-ui-${id}-2`, `lbt-a1-ui-${id}-3`];
      for (const volume of uiVolumes) {
        volumes.push(volume);
        await dockerVolumeCreate(volume);
        await dind(
          `docker run --rm -v ${shQuote(`${volume}:/v`)} alpine sh -c ${shQuote(
            `printf '${volume}\\n' >/v/data.txt`
          )}`
        );
      }
      const coveredName = `a1-ui-cover-${id}`;
      const coverDest = `/backups/a1-ui-cover-${id}`;
      cleanupDirs.push(coverDest);
      const existing = await lb.createBackup({
        name: coveredName,
        sourceKind: 'local',
        sourceType: 'docker_volume',
        sourcePath: uiVolumes[0]!,
        destinationKind: 'local',
        destinationPath: coverDest,
        schedule: '0 3 * * *',
        enabled: false,
        enableEncryption: false,
        enableDedup: false,
        deleteExtraneous: false,
        enableVersioning: false,
        enableFileRetention: false,
      });
      configIds.push(existing.id);

      const templateName = `a1-ui-${id}`;
      const destination = `/backups/a1-ui-dest-${id}`;
      cleanupDirs.push(destination);

      await withLoggedInPage(browser, 'a1-bulk-volumes', async (page) => {
        await page.goto(`${LB_BROWSER_URL}/backups/new`, { waitUntil: 'domcontentloaded' });
        await page.locator('#from-local').click();
        await page.locator('#from-source-type').waitFor({ state: 'visible', timeout: 30_000 });
        await page.locator('#from-source-type').selectOption('docker_volume');
        await page.getByRole('button', { name: 'Select several', exact: true }).click();
        const first = page.locator(`#from-volume-multi-${uiVolumes[0]}`);
        await first.waitFor({ state: 'visible', timeout: 30_000 });
        for (const volume of uiVolumes) {
          await page
            .locator(`#from-volume-multi-${volume}`)
            .waitFor({ state: 'visible', timeout: 30_000 });
        }

        // Filter to this scenario's volumes (the shared dind has other volumes).
        await page.getByLabel('Filter list').fill(`lbt-a1-ui-${id}`);
        // Badge for the volume an existing config already covers.
        const coveredRow = page.locator('li', { has: first });
        await coveredRow
          .getByText(`Backed up by ${coveredName}`, { exact: false })
          .waitFor({ state: 'visible', timeout: 15_000 });

        // "Select the ones without a backup" ticks only the uncovered volumes.
        await page
          .getByRole('button', { name: 'Select the ones without a backup', exact: true })
          .click();
        expect(await first.isChecked()).toBe(false);
        expect(await page.locator(`#from-volume-multi-${uiVolumes[1]}`).isChecked()).toBe(true);
        expect(await page.locator(`#from-volume-multi-${uiVolumes[2]}`).isChecked()).toBe(true);

        await page.locator('#name').fill(templateName);
        await page.locator('#to-path').fill(destination);
        const preview = page.getByText('Will create 2 backups', { exact: false });
        await preview.waitFor({ state: 'visible', timeout: 15_000 });
        const previewText = normalizeText(await preview.locator('xpath=..').innerText());
        expect(previewText).toContain(`${templateName} - ${uiVolumes[1]}`);
        expect(previewText).toContain(`${destination}/${uiVolumes[1]}`);
        expect(previewText).toContain(`${templateName} - ${uiVolumes[2]}`);
        expect(previewText).not.toContain(uiVolumes[0]!);

        await page.getByRole('button', { name: 'Create backup', exact: true }).click();
        await page.waitForURL((url) => url.pathname === '/backups', { timeout: 30_000 });
        await page
          .getByText('Created 2 backups', { exact: false })
          .first()
          .waitFor({ state: 'visible', timeout: 15_000 });

        const list = await lb.get<
          Array<{ id: string; name: string; sourcePath: string; destinationPath: string }>
        >('/api/backups');
        const created = list.data.filter((item) => item.name.startsWith(`${templateName} - `));
        expect(created.map((item) => item.name).sort()).toEqual(
          [`${templateName} - ${uiVolumes[2]}`, `${templateName} - ${uiVolumes[1]}`].sort()
        );
        expect(created.map((item) => item.sourcePath).sort()).toEqual(
          [uiVolumes[1]!, uiVolumes[2]!].sort()
        );
        expect(created.map((item) => item.destinationPath).sort()).toEqual(
          [`${destination}/${uiVolumes[2]}`, `${destination}/${uiVolumes[1]}`].sort()
        );
        expect(created.some((item) => item.sourcePath === uiVolumes[0])).toBe(false);
        for (const config of created) configIds.push(config.id);
      });
    },
    TIMEOUT
  );
});
