/**
 * Deduplicated storage (`enableDedup`) — local destination scenarios.
 *
 * Covers:
 * 1. Local path, versioned: chunk store under `<destination>/.lazybackup-chunks`
 *    (`packs/` + `index/`), manifests inside each version folder, a small
 *    change reuses chunks (second run's transferredSize is far below the
 *    first), both versions restore byte-for-byte and download yields a valid
 *    `.tar.gz`.
 * 2. PostgreSQL dump with dedup: two versioned dumps with a row change in
 *    between share chunks; restoring the older version in place yields the
 *    dumped checksum.
 * 3. Version retention (keep 2) + chunk GC: old manifests are pruned, dead
 *    packs/indexes older than the 1 h GC grace are removed (files are
 *    backdated in the container to exercise the real GC path instead of
 *    waiting an hour), the pack count stays bounded and the remaining versions
 *    restore byte-for-byte.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import path from 'node:path';
import { compareManifests } from '../src/lib/assert';
import {
  CHUNK_STORE_DIR,
  backdateChunkStore,
  chunkManifestFiles,
  chunkStoreFiles,
  localPathDedupInput,
  readChunkManifest,
  writeRandomFile,
} from '../src/lib/dedup';
import {
  POSTGRES_CHECKSUM_SQL,
  dindPsql,
  idSuffix,
  postgresSeedSql,
  removeDockerContainer,
  startDindPostgres,
} from '../src/lib/docker-db';
import { SERVICES } from '../src/lib/env';
import {
  createDataset,
  manifest,
  pathExists,
  writeTextFile,
} from '../src/lib/fixtures';
import { extractTarGz, hostManifest, withTempDir } from '../src/lib/git-crypto';
import { LbClient } from '../src/lib/lb';
import {
  artifactPathOf,
  RUN_TIMEOUT_MS,
  TEST_TIMEOUT_MS,
  uniqueSuffix,
} from '../src/lib/local-semantics';

const PG_PORT = 19432;
const PG_USER = 'lbt';
const PG_PASSWORD = 'lbtpass';
const PG_ADMIN_DB = 'postgres';
const VERSION_DIR_RE = /^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}(?:-\d+)?$/;
const PACK_NAME_RE = /^[0-9a-f]{64}\.pack$/;
const INDEX_NAME_RE = /^[0-9a-f]{64}\.idx$/;

let lb: LbClient;
let pgContainer = '';
const databases: string[] = [];
const configIds: string[] = [];

async function pgAdminSql(sql: string): Promise<string> {
  return dindPsql(pgContainer, PG_ADMIN_DB, sql, { user: PG_USER, tuples: true });
}

async function pgChecksum(database: string): Promise<string> {
  return dindPsql(pgContainer, database, POSTGRES_CHECKSUM_SQL, {
    user: PG_USER,
    tuples: true,
  });
}

async function pgQuery(database: string, sql: string): Promise<string> {
  return dindPsql(pgContainer, database, sql, { user: PG_USER, tuples: true });
}

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();

  pgContainer = `lbt-dedup-pg16-${idSuffix()}`;
  await startDindPostgres({
    name: pgContainer,
    image: 'postgres:16-alpine',
    user: PG_USER,
    password: PG_PASSWORD,
    database: PG_ADMIN_DB,
    port: PG_PORT,
  });
}, TEST_TIMEOUT_MS);

afterAll(async () => {
  for (const database of databases) {
    await pgAdminSql(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE);`).catch(
      () => undefined
    );
  }
  if (pgContainer) {
    await removeDockerContainer(pgContainer).catch(() => undefined);
  }
  for (const configId of configIds) {
    await lb.del(`/api/backups/${configId}`, { allowError: true }).catch(() => undefined);
  }
}, TEST_TIMEOUT_MS);

describe('94 dedup local', () => {
  test(
    'versioned local path dedup: chunk store, chunk reuse, restores and download',
    async () => {
      const id = uniqueSuffix();
      const source = `/data/dedup-local-src-${id}`;
      const destination = `/backups/dedup-local-dst-${id}`;
      const restoredV1 = `/data/dedup-local-restored-v1-${id}`;
      const restoredV2 = `/data/dedup-local-restored-v2-${id}`;
      const configName = `dedup-local-${id}`;
      const manifestName = `${configName}.tar.gz.chunks.json`;

      await createDataset(SERVICES.lb, source);
      const beforeV1 = await manifest(SERVICES.lb, source);

      const config = await lb.createBackup(
        localPathDedupInput({
          name: configName,
          sourcePath: source,
          destinationPath: destination,
          enableVersioning: true,
          versionsToKeep: 2,
        })
      );
      configIds.push(config.id);
      expect(config.enableDedup).toBe(true);

      const run1 = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run1.status).toBe('success');
      const log1 = run1.logOutput ?? '';
      expect(log1).toContain('Deduplicated storage:');
      expect(log1).toContain('Chunk manifest:');

      const artifact1 = artifactPathOf(run1);
      const rel1 = artifact1.slice(destination.length + 1).split('/');
      expect(rel1).toHaveLength(2);
      expect(rel1[0]).toMatch(VERSION_DIR_RE);
      expect(rel1[1]).toBe(manifestName);
      expect(await pathExists(SERVICES.lb, artifact1)).toBe(true);

      const manifest1 = await readChunkManifest(SERVICES.lb, artifact1);
      expect(manifest1.format).toBe('lazybackup-chunks');
      expect(manifest1.version).toBe(2);
      expect(manifest1.archive).toBe(`${configName}.tar.gz`);
      expect(manifest1.encryption).toBeNull();
      expect(manifest1.store).toBe(`../${CHUNK_STORE_DIR}`);
      expect(manifest1.packs.length).toBeGreaterThanOrEqual(1);
      expect(manifest1.chunks.length).toBeGreaterThan(manifest1.packs.length);
      expect(manifest1.rawSize).toBeGreaterThan(0);
      expect(manifest1.contentSha256).toMatch(/^[0-9a-f]{64}$/);

      // The chunk store lives at the destination base, with one index per pack.
      expect(await pathExists(SERVICES.lb, `${destination}/${CHUNK_STORE_DIR}/packs`)).toBe(
        true
      );
      expect(await pathExists(SERVICES.lb, `${destination}/${CHUNK_STORE_DIR}/index`)).toBe(
        true
      );
      const store1 = await chunkStoreFiles(SERVICES.lb, destination);
      expect(store1.packs.length).toBeGreaterThanOrEqual(1);
      expect(store1.indexes).toHaveLength(store1.packs.length);
      for (const pack of store1.packs) expect(pack.name).toMatch(PACK_NAME_RE);
      for (const index of store1.indexes) expect(index.name).toMatch(INDEX_NAME_RE);
      const packIds1 = store1.packs.map((pack) => pack.name.replace(/\.pack$/, ''));
      expect(store1.indexes.map((index) => index.name.replace(/\.idx$/, '')).sort()).toEqual(
        packIds1.slice().sort()
      );
      for (const packId of manifest1.packs) expect(packIds1).toContain(packId);
      expect(Number(run1.totalSize)).toBeGreaterThan(0);
      expect(Number(run1.transferredSize)).toBeGreaterThan(0);

      // Small in-place edit: most chunks must be reused.
      await writeTextFile(SERVICES.lb, `${source}/notes.txt`, 'hello lazybackup\nline TWO\n');
      const beforeV2 = await manifest(SERVICES.lb, source);

      const run2 = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run2.status).toBe('success');
      expect(run2.logOutput ?? '').toContain('Deduplicated storage:');
      const artifact2 = artifactPathOf(run2);
      expect(artifact2).not.toBe(artifact1);
      const rel2 = artifact2.slice(destination.length + 1).split('/');
      expect(rel2).toHaveLength(2);
      expect(rel2[0]).toMatch(VERSION_DIR_RE);
      expect(rel2[1]).toBe(manifestName);
      expect(await pathExists(SERVICES.lb, artifact1)).toBe(true);
      expect(await pathExists(SERVICES.lb, artifact2)).toBe(true);

      const manifest2 = await readChunkManifest(SERVICES.lb, artifact2);
      expect(manifest2.contentSha256).not.toBe(manifest1.contentSha256);
      const reused = manifest2.chunks.filter((chunkId) => manifest1.chunks.includes(chunkId));
      expect(reused.length).toBeGreaterThan(0);
      expect(reused.length).toBeLessThan(manifest2.chunks.length);

      const transferred1 = Number(run1.transferredSize);
      const transferred2 = Number(run2.transferredSize);
      expect(transferred1).toBeGreaterThan(0);
      expect(transferred2).toBeGreaterThan(0);
      expect(
        transferred2,
        `second dedup run transferred ${transferred2} vs first ${transferred1}`
      ).toBeLessThan(transferred1 / 4);

      // Restore both versions byte-for-byte from their own manifests.
      const restoreV1 = await lb.restore(run1.id, {
        targetPath: restoredV1,
        allowRetarget: true,
      });
      expect(restoreV1.success).toBe(true);
      compareManifests(
        beforeV1,
        await manifest(SERVICES.lb, restoredV1),
        `dedup local restore v1 ${restoredV1}`
      );

      const restoreV2 = await lb.restore(run2.id, {
        targetPath: restoredV2,
        allowRetarget: true,
      });
      expect(restoreV2.success).toBe(true);
      compareManifests(
        beforeV2,
        await manifest(SERVICES.lb, restoredV2),
        `dedup local restore v2 ${restoredV2}`
      );

      // Download materializes a valid `.tar.gz` of the chosen run.
      const download = await lb.download(run2.id);
      expect(download.filename ?? '').toMatch(/\.tar\.gz$/);
      expect(Array.from(download.bytes.slice(0, 2))).toEqual([0x1f, 0x8b]);
      await withTempDir('lbt-dedup-download', async (dir) => {
        const archivePath = path.join(dir, 'dedup-download.tar.gz');
        await Bun.write(archivePath, download.bytes);
        const tree = path.join(dir, 'tree');
        await extractTarGz(archivePath, tree);
        const sourceDirName = path.basename(source);
        compareManifests(
          beforeV2,
          await hostManifest(path.join(tree, sourceDirName)),
          'dedup local downloaded tar.gz contents'
        );
      });
    },
    TEST_TIMEOUT_MS
  );

  test(
    'deduplicated PostgreSQL dump: chunk sharing and restore of the older version',
    async () => {
      const id = uniqueSuffix();
      const database = `lbtdedup${idSuffix()}`;
      const destination = `/backups/dedup-db-${id}`;
      const configName = `dedup-db-${id}`;
      const manifestName = `${database}.sql.gz.chunks.json`;

      await pgAdminSql(`CREATE DATABASE "${database}" OWNER ${PG_USER};`);
      databases.push(database);
      await dindPsql(pgContainer, database, postgresSeedSql(3000), { user: PG_USER });
      const originalChecksum = await pgChecksum(database);
      expect(originalChecksum).toMatch(/^[0-9a-f]{32}$/);
      expect(await pgQuery(database, 'SELECT count(*) FROM items;')).toBe('3000');

      const config = await lb.createBackup({
        name: configName,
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
        enableDedup: true,
        enableVersioning: true,
        versionsToKeep: 2,
        enableFileRetention: false,
      });
      configIds.push(config.id);

      const run1 = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run1.status).toBe('success');
      expect(run1.logOutput ?? '').toContain('Deduplicated storage:');
      const artifact1 = artifactPathOf(run1);
      expect(artifact1.startsWith(`${destination}/`)).toBe(true);
      expect(artifact1.endsWith(`/${manifestName}`)).toBe(true);
      expect(await pathExists(SERVICES.lb, artifact1)).toBe(true);
      const manifest1 = await readChunkManifest(SERVICES.lb, artifact1);
      expect(manifest1.archive).toBe(`${database}.sql.gz`);
      expect(manifest1.encryption).toBeNull();
      expect(manifest1.store).toBe(`../${CHUNK_STORE_DIR}`);
      expect(manifest1.chunks.length).toBeGreaterThan(0);
      expect(manifest1.packs.length).toBeGreaterThan(0);
      expect(Number(run1.transferredSize)).toBeGreaterThan(0);

      // Change one early row and remove the tail, then dump again.
      await dindPsql(
        pgContainer,
        database,
        `UPDATE items SET label = 'mutated after dump' WHERE id = 1;
DELETE FROM items WHERE id > 2800;`,
        { user: PG_USER }
      );
      const changedChecksum = await pgChecksum(database);
      expect(changedChecksum).not.toBe(originalChecksum);
      expect(await pgQuery(database, 'SELECT count(*) FROM items;')).toBe('2800');

      const run2 = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run2.status).toBe('success');
      expect(run2.logOutput ?? '').toContain('Deduplicated storage:');
      const artifact2 = artifactPathOf(run2);
      expect(artifact2).not.toBe(artifact1);
      expect(artifact2.endsWith(`/${manifestName}`)).toBe(true);
      expect(await pathExists(SERVICES.lb, artifact1)).toBe(true);
      const manifest2 = await readChunkManifest(SERVICES.lb, artifact2);
      expect(manifest2.contentSha256).not.toBe(manifest1.contentSha256);
      expect(manifest2.chunks.some((chunkId) => manifest1.chunks.includes(chunkId))).toBe(
        true
      );
      expect(Number(run2.transferredSize)).toBeLessThan(Number(run1.totalSize));

      // Restore the OLDER dump in place over the changed database.
      const restored = await lb.restore(run1.id, { allowRetarget: true });
      expect(restored.success).toBe(true);
      expect(restored.database).toBe(database);
      expect(restored.log ?? '').toContain('Restore completed successfully.');
      expect(await pgChecksum(database)).toBe(originalChecksum);
      expect(await pgQuery(database, 'SELECT count(*) FROM items;')).toBe('3000');
      expect(await pgQuery(database, 'SELECT label FROM items WHERE id = 1;')).toBe(
        'fila 1 ñandú ☃ 日本語'
      );
    },
    TEST_TIMEOUT_MS
  );

  test(
    'version retention + chunk GC prunes manifests and dead packs, kept versions restore',
    async () => {
      const id = uniqueSuffix();
      const source = `/data/dedup-ret-src-${id}`;
      const destination = `/backups/dedup-ret-dst-${id}`;
      const configName = `dedup-ret-${id}`;
      const manifestName = `${configName}.tar.gz.chunks.json`;

      // The source holds one file that every run replaces with fresh random
      // bytes. Every run's archive is therefore all-new chunks, so each run
      // gets its own pack and a pack from a pruned version becomes fully dead
      // (no chunk-boundary shift can spread it into a later run's live pack).
      await writeRandomFile(SERVICES.lb, `${source}/fresh.bin`, 1572864);
      const config = await lb.createBackup(
        localPathDedupInput({
          name: configName,
          sourcePath: source,
          destinationPath: destination,
          enableVersioning: true,
          versionsToKeep: 2,
        })
      );
      configIds.push(config.id);

      const manifestsBeforeRun = [];
      const runs = [];
      const artifacts: string[] = [];
      let deadPackIds: string[] = [];

      for (let index = 1; index <= 4; index += 1) {
        // Each run overwrites fresh.bin with new random bytes, so all of its
        // archive chunks are new and land in that run's own pack.
        await writeRandomFile(SERVICES.lb, `${source}/fresh.bin`, 1572864);
        manifestsBeforeRun.push(await manifest(SERVICES.lb, source));

        // The chunk GC only deletes packs/indexes older than 1 hour. Backdate
        // the store before the fourth run so the dead pack from the version
        // pruned by that run is actually eligible for deletion.
        if (index === 4) {
          await backdateChunkStore(SERVICES.lb, destination, 2 * 60 * 60 * 1000);
        }

        const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
        expect(run.status).toBe('success');
        expect(run.logOutput ?? '').toContain('Deduplicated storage:');
        const artifact = artifactPathOf(run);
        expect(artifact.endsWith(`/${manifestName}`)).toBe(true);
        expect(relVersion(artifact, destination)).toMatch(VERSION_DIR_RE);
        expect(await pathExists(SERVICES.lb, artifact)).toBe(true);
        await readChunkManifest(SERVICES.lb, artifact);
        runs.push(run);
        artifacts.push(artifact);

        if (index === 3) {
          // After three runs with keep 2, version 1 is pruned and two
          // manifests remain; remember the dead pack id from version 2
          // (its fresh.bin chunks are not referenced by version 3).
          const [artifact1Now, artifact2Now, artifact3Now] = artifacts;
          expect((await chunkManifestFiles(SERVICES.lb, destination)).sort()).toEqual(
            [artifact2Now!, artifact3Now!].sort()
          );
          expect(await pathExists(SERVICES.lb, artifact1Now!)).toBe(false);
          const manifest2Now = await readChunkManifest(SERVICES.lb, artifact2Now!);
          const manifest3Now = await readChunkManifest(SERVICES.lb, artifact3Now!);
          deadPackIds = manifest2Now.packs.filter(
            (packId) => !manifest3Now.packs.includes(packId)
          );
          expect(deadPackIds.length).toBeGreaterThanOrEqual(1);
        }
      }

      const [run1, run2, run3, run4] = runs;
      const [artifact1, artifact2, artifact3, artifact4] = artifacts;

      const pruned1 = await lb.getHistory(run1!.id);
      expect(pruned1.artifactRemoved).toBe(true);
      expect(String(pruned1.artifactRemovedReason ?? '')).toContain('removed by version retention');

      // The fourth run prunes version 2 and its GC deletes the now-dead pack.
      expect((await chunkManifestFiles(SERVICES.lb, destination)).sort()).toEqual(
        [artifact3!, artifact4!].sort()
      );
      expect(await pathExists(SERVICES.lb, artifact2!)).toBe(false);
      const pruned2 = await lb.getHistory(run2!.id);
      expect(pruned2.artifactRemoved).toBe(true);
      expect(String(pruned2.artifactRemovedReason ?? '')).toContain('removed by version retention');
      expect(run4!.logOutput ?? '').toContain('Chunk GC: removed');
      expect(run4!.logOutput ?? '').not.toContain('Chunk GC: skipped');

      for (const packId of deadPackIds) {
        expect(await pathExists(SERVICES.lb, `${destination}/${CHUNK_STORE_DIR}/packs/${packId}.pack`)).toBe(
          false
        );
        expect(await pathExists(SERVICES.lb, `${destination}/${CHUNK_STORE_DIR}/index/${packId}.idx`)).toBe(
          false
        );
      }

      // Bounded store: two kept versions need at most the shared-chunk pack
      // plus one changed-data pack per kept version (small packs may be
      // repacked, so check the total count rather than specific ids).
      const storeAfter = await chunkStoreFiles(SERVICES.lb, destination);
      expect(storeAfter.packs.length).toBeLessThanOrEqual(3);
      expect(storeAfter.packs.length).toBeGreaterThanOrEqual(2);
      expect(storeAfter.indexes).toHaveLength(storeAfter.packs.length);
      for (const pack of storeAfter.packs) expect(pack.name).toMatch(PACK_NAME_RE);
      for (const index of storeAfter.indexes) expect(index.name).toMatch(INDEX_NAME_RE);

      // Pruned version 1 is refused; kept v3 and v4 restore byte-for-byte.
      const refused = await lb.post(
        `/api/history/${run1!.id}/restore?wait=1`,
        {
          confirm: true,
          allowRetarget: true,
          targetPath: `/data/dedup-ret-pruned-${id}`,
        },
        { allowError: true }
      );
      expect(refused.status).toBe(400);
      expect(JSON.stringify(refused.data)).toContain('removed by version retention');

      const restoredV3 = `/data/dedup-ret-restored-v3-${id}`;
      const restore3 = await lb.restore(run3!.id, {
        targetPath: restoredV3,
        allowRetarget: true,
      });
      expect(restore3.success).toBe(true);
      compareManifests(
        manifestsBeforeRun[2]!,
        await manifest(SERVICES.lb, restoredV3),
        `dedup retention restored v3 ${restoredV3}`
      );

      const restoredV4 = `/data/dedup-ret-restored-v4-${id}`;
      const restore4 = await lb.restore(run4!.id, {
        targetPath: restoredV4,
        allowRetarget: true,
      });
      expect(restore4.success).toBe(true);
      compareManifests(
        manifestsBeforeRun[3]!,
        await manifest(SERVICES.lb, restoredV4),
        `dedup retention restored v4 ${restoredV4}`
      );
      expect(run3!.status).toBe('success');
      expect(run4!.status).toBe('success');
    },
    TEST_TIMEOUT_MS
  );
});

function relVersion(artifactPath: string, destination: string): string {
  const relative = artifactPath.slice(destination.length + 1);
  return relative.split('/')[0] ?? '';
}
