/**
 * 113 — verify → repair cycle for an age-encrypted S3 (MinIO) destination.
 *
 * Three runs (single non-versioned manifest, each overwrites the previous
 * manifest) add random files (one new pack per run). In the store:
 * - pack P1 is replaced with same-size corrupted bytes;
 * - pack P2 is deleted;
 * - index P3.idx.age is truncated.
 *
 * A deep check detects all three (pack-corrupt, chunk-missing, index-invalid),
 * marks every affected history row, repair retires P1 and P3's index while
 * salvaging healthy chunks, a new backup re-uploads the lost chunks, a deep
 * check is clean again and the latest run restores byte-for-byte.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import path from 'node:path';
import { compareManifests } from '../src/lib/assert';
import {
  CHUNK_STORE_DIR,
  localPathDedupInput,
  parseChunkManifestText,
  s3ObjectText,
  writeRandomFile,
  type ChunkManifestJson,
} from '../src/lib/dedup';
import {
  getHistoryWithDamage,
  isRepairResult,
  repairAndWait,
  verifyAndWait,
  verifyPayloadOf,
  waitForHistoryDamage,
  type VerifyResultPayload,
} from '../src/lib/dedup-verify';
import { LB_PASSWORD, MINIO, SERVICES, shQuote } from '../src/lib/env';
import { manifest } from '../src/lib/fixtures';
import {
  minioDownload,
  minioList,
  minioMc,
  withTempDir,
} from '../src/lib/git-crypto';
import { ensureActiveAgeKey } from '../src/lib/git-crypto';
import { LbClient, type HistoryEntry } from '../src/lib/lb';
import {
  artifactPathOf,
  RUN_TIMEOUT_MS,
  TEST_TIMEOUT_MS,
  uniqueSuffix,
} from '../src/lib/local-semantics';

let lb: LbClient;
let s3ProfileId = '';
const configIds: string[] = [];
const cleanupPrefixes: Array<{ bucket: string; prefix: string }> = [];

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  await ensureActiveAgeKey(lb, LB_PASSWORD);
  const profile = await lb.createS3Profile({
    name: `dv-s3-profile-${uniqueSuffix()}`,
    endpoint: MINIO.endpoint,
    region: MINIO.region,
    bucket: MINIO.destinationBucket,
    accessKeyId: MINIO.accessKeyId,
    secretAccessKey: MINIO.secretAccessKey,
    forcePathStyle: true,
  });
  s3ProfileId = profile.id;
  expect((await lb.testS3Profile(s3ProfileId)).success).toBe(true);
}, 180_000);

afterAll(async () => {
  for (const configId of configIds) {
    await lb.del(`/api/backups/${configId}`, { allowError: true }).catch(() => undefined);
  }
  if (s3ProfileId) {
    await lb.del(`/api/s3-profiles/${s3ProfileId}`, { allowError: true }).catch(() => undefined);
  }
  for (const { bucket, prefix } of cleanupPrefixes) {
    await minioMc(
      `mc rm --recursive --force ${shQuote(`lbt/${bucket}/${prefix}`)} >/dev/null 2>&1 || true`
    ).catch(() => undefined);
  }
}, TEST_TIMEOUT_MS);

/** Download an S3 object, apply `transform`, upload it back to the same key. */
async function mutateS3Object(
  bucket: string,
  key: string,
  transform: (bytes: Uint8Array) => Uint8Array
): Promise<{ before: number; after: number }> {
  let before = 0;
  let after = 0;
  await withTempDir('lbt-dv-s3-mutate', async (dir) => {
    const local = await minioDownload(bucket, key, dir);
    const bytes = new Uint8Array(await Bun.file(local).arrayBuffer());
    before = bytes.byteLength;
    const changed = transform(bytes.slice());
    after = changed.byteLength;
    const uploaded = path.join(dir, 'changed-object.bin');
    await Bun.write(uploaded, changed);
    await minioMc(
      `mc cp /out/changed-object.bin ${shQuote(`lbt/${bucket}/${key}`)} >/dev/null`,
      dir
    );
  });
  return { before, after };
}

/** Delete one S3 object. */
async function deleteS3Object(bucket: string, key: string): Promise<void> {
  await minioMc(`mc rm ${shQuote(`lbt/${bucket}/${key}`)} >/dev/null`);
}

async function readManifestFromS3(
  bucket: string,
  prefix: string,
  relPath: string
): Promise<ChunkManifestJson> {
  return parseChunkManifestText(
    await s3ObjectText(bucket, `${prefix}/${relPath}`),
    `s3://${bucket}/${prefix}/${relPath}`
  );
}

describe('113 dedup verify/repair S3 encrypted', () => {
  test(
    'corrupt pack, deleted pack and truncated .idx.age are detected, repaired and healed by a new backup',
    async () => {
      const id = uniqueSuffix();
      const source = `/data/dv-s3-src-${id}`;
      const prefix = `dv-s3-${id}`;
      const configName = `dv-s3-${id}`;
      const manifestName = `${configName}.tar.gz.chunks.json`;
      const bucket = MINIO.destinationBucket;
      cleanupPrefixes.push({ bucket, prefix });

      const config = await lb.createBackup({
        ...localPathDedupInput({
          name: configName,
          sourcePath: source,
          destinationPath: prefix,
          enableEncryption: true,
        }),
        destinationKind: 's3',
        destinationS3ProfileId: s3ProfileId,
      });
      configIds.push(config.id);

      type RunData = {
        run: HistoryEntry;
        relPath: string;
        before: Awaited<ReturnType<typeof manifest>>;
        manifest: ChunkManifestJson;
      };
      const runs: RunData[] = [];
      const packIds: string[] = [];
      const files = ['one.bin', 'two.bin', 'three.bin'];
      for (let index = 0; index < files.length; index += 1) {
        await writeRandomFile(SERVICES.lb, `${source}/${files[index]}`, 1024 * 1024);
        const before = await manifest(SERVICES.lb, source);
        const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
        expect(run.status).toBe('success');
        const artifact = artifactPathOf(run);
        const artifactPrefix = `s3://${bucket}/${prefix}/`;
        expect(artifact.startsWith(artifactPrefix)).toBe(true);
        expect(artifact.endsWith(`/${manifestName}`)).toBe(true);
        const relPath = artifact.slice(artifactPrefix.length);
        const chunkManifest = await readManifestFromS3(bucket, prefix, relPath);
        expect(chunkManifest.encryption).toBe('age');
        expect(chunkManifest.packs.length).toBeGreaterThanOrEqual(index + 1);
        if (index > 0) {
          const previousPacks = runs[index - 1]!.manifest.packs;
          const added = chunkManifest.packs.filter((packId) => !previousPacks.includes(packId));
          expect(added, `new packs in run ${index + 1}`).toHaveLength(1);
          packIds.push(added[0]!);
        } else {
          expect(chunkManifest.packs.length).toBe(1);
          packIds.push(chunkManifest.packs[0]!);
        }
        runs.push({ run, relPath, before, manifest: chunkManifest });
      }
      const [p1, p2, p3] = packIds as [string, string, string];
      expect(new Set(packIds).size).toBe(3);
      // Run 3's manifest reuses the earlier packs' chunks.
      expect(runs[2]!.manifest.packs).toEqual(expect.arrayContaining([p1, p2, p3]));

      // Clean deep check first.
      const clean = await verifyAndWait(lb, config.id, true);
      expect(clean.status).toBe('ok');
      expect((clean.result as VerifyResultPayload).ok).toBe(true);

      const packKey = (packId: string) => `${prefix}/${CHUNK_STORE_DIR}/packs/${packId}.pack`;
      const indexKey = (packId: string) => `${prefix}/${CHUNK_STORE_DIR}/index/${packId}.idx.age`;

      // 1) P1: replace the object with same-size corrupted bytes.
      const flipped = await mutateS3Object(bucket, packKey(p1), (bytes) => {
        bytes[Math.floor(bytes.byteLength / 2)]! ^= 0xff;
        return bytes;
      });
      expect(flipped.before).toBeGreaterThan(0);
      expect(flipped.after).toBe(flipped.before);

      // 2) P2: delete the pack object entirely.
      await deleteS3Object(bucket, packKey(p2));
      const afterDelete = await minioList(bucket, prefix);
      expect(afterDelete).not.toContain(`${CHUNK_STORE_DIR}/packs/${p2}.pack`);

      // 3) P3: truncate its age-encrypted index.
      const truncated = await mutateS3Object(bucket, indexKey(p3), (bytes) =>
        bytes.slice(0, Math.max(1, Math.floor(bytes.byteLength / 2)))
      );
      expect(truncated.before).toBeGreaterThan(1);
      expect(truncated.after).toBeGreaterThan(0);
      expect(truncated.after).toBeLessThan(truncated.before);

      const deep = await verifyAndWait(lb, config.id, true);
      expect(deep.status).toBe('problems');
      const result = deep.result as VerifyResultPayload;
      expect(result.ok).toBe(false);
      expect(result.damage.packs).toContain(p1);
      expect(result.damage.indexes).toContain(`${p3}.idx.age`);
      const errorCodes = result.issues
        .filter((issue) => issue.severity === 'error')
        .map((issue) => issue.code);
      expect(errorCodes).toContain('pack-corrupt');
      expect(errorCodes).toContain('index-invalid');
      expect(errorCodes).toContain('chunk-missing');
      const damagedRels = result.damage.manifests.map((entry) => entry.relPath);
      for (const data of runs) expect(damagedRels).toContain(data.relPath);

      // The latest run owns the single live manifest; older runs were marked
      // superseded when the next non-versioned run replaced the manifest path.
      const latestRow = await getHistoryWithDamage(lb, runs[2]!.run.id);
      expect(latestRow.artifactDamage).not.toBeNull();
      expect(latestRow.artifactDamage!.verifyRunId).toBe(deep.id);
      for (const older of [runs[0]!, runs[1]!]) {
        const row = await getHistoryWithDamage(lb, older.run.id);
        expect(row.artifactRemoved).toBe(true);
        expect(row.artifactDamage ?? null).toBeNull();
      }

      // Repair: P1's pack and both damaged indexes (P1 and P3) are retired.
      const repaired = await repairAndWait(lb, config.id);
      expect(repaired.kind).toBe('repair');
      expect(repaired.status).toBe('problems');
      expect(isRepairResult(repaired.result)).toBe(true);
      const repairResult = repaired.result as {
        repair: {
          retiredPacks: string[];
          retiredIndexes: string[];
          salvagedChunks: number;
          lostChunks: number;
          skipped: Array<{ object: string; reason: string }>;
          writtenPacks: number;
        };
        verify: VerifyResultPayload;
      };
      expect(repairResult.repair.retiredPacks).toContain(p1);
      expect(repairResult.repair.retiredIndexes).toContain(`${p1}.idx.age`);
      expect(repairResult.repair.retiredIndexes).toContain(`${p3}.idx.age`);
      expect(repairResult.repair.salvagedChunks).toBeGreaterThanOrEqual(1);
      expect(repairResult.repair.lostChunks).toBeGreaterThanOrEqual(1);
      expect(repairResult.repair.writtenPacks).toBeGreaterThanOrEqual(1);
      expect(repairResult.repair.skipped).toEqual([]);

      const keysAfterRepair = await minioList(bucket, prefix);
      expect(keysAfterRepair).not.toContain(`${CHUNK_STORE_DIR}/index/${p1}.idx.age`);
      expect(keysAfterRepair).not.toContain(`${CHUNK_STORE_DIR}/index/${p3}.idx.age`);
      expect(keysAfterRepair).not.toContain(`${CHUNK_STORE_DIR}/packs/${p2}.pack`);

      const repairVerify = verifyPayloadOf(repaired.result)!;
      expect(repairVerify.ok).toBe(false);
      const repairDamagedRels = repairVerify.damage.manifests.map((entry) => entry.relPath);
      expect(repairDamagedRels).toContain(runs[2]!.relPath);

      await waitForHistoryDamage(
        lb,
        runs[2]!.run.id,
        (damage) => damage?.verifyRunId === repaired.id,
        `latest run marker synced from repair ${repaired.id}`
      );

      // New backup re-uploads the missing chunks.
      const run4 = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run4.status).toBe('success');
      const artifact4 = artifactPathOf(run4);
      const rel4 = artifact4.slice(`s3://${bucket}/${prefix}/`.length);
      const manifest4 = await readManifestFromS3(bucket, prefix, rel4);
      const packIdsFromKeys = (keys: string[]) =>
        keys
          .filter((key) => key.startsWith(`${CHUNK_STORE_DIR}/packs/`) && key.endsWith('.pack'))
          .map((key) => key.slice(`${CHUNK_STORE_DIR}/packs/`.length).replace(/\.pack$/, ''));
      const packsBeforeBackup = new Set(packIdsFromKeys(keysAfterRepair));
      const keysAfterBackup = await minioList(bucket, prefix);
      const packsAfterBackup = new Set(packIdsFromKeys(keysAfterBackup));
      const uploadedPacks = [...packsAfterBackup].filter((packId) => !packsBeforeBackup.has(packId));
      expect(uploadedPacks.length, 'new packs uploaded by the backup').toBeGreaterThanOrEqual(1);
      for (const packId of manifest4.packs) expect(packsAfterBackup.has(packId)).toBe(true);
      expect(manifest4.packs.some((packId) => !runs[2]!.manifest.packs.includes(packId))).toBe(
        true
      );
      expect(Number(run4.transferredSize)).toBeGreaterThan(0);

      // The new run superseded the damaged manifest path (older history rows are
      // marked removed, so no after-run check is queued); the manual deep check
      // covers the new live manifest.
      const superseded = await getHistoryWithDamage(lb, runs[2]!.run.id);
      expect(superseded.artifactRemoved).toBe(true);
      expect(superseded.artifactDamage ?? null).toBeNull();

      // Deep check is clean again; only orphan-pack/orphan-index warnings remain.
      const healed = await verifyAndWait(lb, config.id, true);
      expect(healed.status).toBe('ok');
      const healedResult = healed.result as VerifyResultPayload;
      expect(healedResult.ok).toBe(true);
      expect(healedResult.errorCount).toBe(0);
      expect(healedResult.damage.packs).toEqual([]);
      expect(healedResult.damage.indexes).toEqual([]);
      expect(healedResult.damage.manifests).toEqual([]);

      // The latest run restores byte-for-byte.
      const restoredLatest = `/data/dv-s3-restored-latest-${id}`;
      const restoreLatest = await lb.restore(run4.id, {
        targetPath: restoredLatest,
        allowRetarget: true,
      });
      expect(restoreLatest.success).toBe(true);
      compareManifests(
        runs[2]!.before,
        await manifest(SERVICES.lb, restoredLatest),
        `S3 healed latest restore ${restoredLatest}`
      );
    },
    TEST_TIMEOUT_MS
  );
});
