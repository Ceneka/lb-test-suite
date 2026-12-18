/**
 * P0-06 — Path local→S3 and S3→local.
 *
 * S3 can only store regular-file objects: LazyBackup uploads the tree
 * file-by-file, so symlinks are reported and skipped, empty directories and
 * modes never reach the bucket. This test documents exactly that contract and
 * verifies the parts that must survive: relative file names, sizes and bytes.
 *
 * - local→S3: create a dataset in `lb`, backup, compare the bucket objects
 *   (sha256/size) with the source's regular files, then restore the run back
 *   onto local disk and compare the restored contents. Modes are reset to 0600
 *   on download (lib/s3/index.ts downloadFile), which the test asserts.
 * - S3→local: seed a prefix in `lbt-src`, backup to a local directory, compare
 *   contents; then restore (for an S3 source the restore target is a *prefix*)
 *   and compare the objects written back to `lbt-src`.
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import { requireEntry } from '../src/lib/assert';
import { MINIO, SERVICES } from '../src/lib/env';
import { createDataset, manifest, pathExists } from '../src/lib/fixtures';
import { LbClient, type HistoryEntry } from '../src/lib/lb';
import {
  compareS3FileContents,
  s3Files,
  s3Manifest,
  seedS3Tree,
} from '../src/lib/s3';

let lb: LbClient;
/** lbt-dst profile (backup destination). */
let dstProfileId: string;
/** lbt-src profile (S3 sources and S3-source restores). */
let srcProfileId: string;

const RUN_TIMEOUT_MS = 240_000;
const TEST_TIMEOUT_MS = 300_000;

function uniqueSuffix(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function artifactPathOf(run: HistoryEntry): string {
  const artifactPath = run.artifactPath;
  if (typeof artifactPath !== 'string' || !artifactPath) {
    throw new Error(
      `Run ${run.id} finished with status ${run.status} but has no artifactPath.\n` +
        `--- LazyBackup logOutput ---\n${run.logOutput ?? '(empty)'}`
    );
  }
  return artifactPath;
}

type ConfigInput = Record<string, unknown> & { name: string };

function baseBackupInput(input: ConfigInput): Record<string, unknown> {
  return {
    schedule: '0 3 * * *',
    enabled: false,
    enableEncryption: false,
    enableDedup: false,
    deleteExtraneous: false,
    enableVersioning: false,
    enableFileRetention: false,
    retentionMaxAge: 30,
    retentionMaxAgeUnit: 'days',
    retentionMinKeep: 5,
    ...input,
  };
}

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();

  const suffix = uniqueSuffix();
  const dst = await lb.createS3Profile({
    name: `s3-path-dst-${suffix}`,
    endpoint: MINIO.endpoint,
    region: MINIO.region,
    bucket: MINIO.destinationBucket,
    accessKeyId: MINIO.accessKeyId,
    secretAccessKey: MINIO.secretAccessKey,
    forcePathStyle: true,
  });
  dstProfileId = dst.id;
  const src = await lb.createS3Profile({
    name: `s3-path-src-${suffix}`,
    endpoint: MINIO.endpoint,
    region: MINIO.region,
    bucket: MINIO.sourceBucket,
    accessKeyId: MINIO.accessKeyId,
    secretAccessKey: MINIO.secretAccessKey,
    forcePathStyle: true,
  });
  srcProfileId = src.id;

  expect((await lb.testS3Profile(dstProfileId)).success).toBe(true);
  expect((await lb.testS3Profile(srcProfileId)).success).toBe(true);
}, 120_000);

describe('30 path local <-> s3', () => {
  test(
    'local->s3 uploads regular files and restores their contents (modes/symlinks/empty dirs are not preserved)',
    async () => {
      const id = uniqueSuffix();
      const source = `/data/l2s-src-${id}`;
      const restored = `/data/l2s-restored-${id}`;
      const prefix = `path-local-to-s3-${id}`;

      await createDataset(SERVICES.lb, source);
      const before = await manifest(SERVICES.lb, source);
      expect(requireEntry(before, 'link-to-deep').type).toBe('symlink');
      expect(requireEntry(before, 'nested/link-up').type).toBe('symlink');
      expect(before.length).toBeGreaterThanOrEqual(15);

      const config = await lb.createBackup(
        baseBackupInput({
          name: `path-local-s3-${id}`,
          sourceKind: 'local',
          sourceType: 'path',
          sourcePath: source,
          destinationKind: 's3',
          destinationS3ProfileId: dstProfileId,
          destinationPath: prefix,
        })
      );

      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');
      const artifactPath = artifactPathOf(run);
      expect(artifactPath).toBe(`s3://${MINIO.destinationBucket}/${prefix}`);

      const objects = await s3Manifest(MINIO.destinationBucket, prefix);
      const uploaded = s3Files(objects);
      // Only the regular files are objects; symlinks were skipped, not
      // followed into duplicated content.
      compareS3FileContents(before, objects, `objects under ${artifactPath}`);
      expect(uploaded.length).toBe(s3Files(before).length);
      expect(objects.map((entry) => entry.path)).not.toContain('link-to-deep');
      expect(objects.map((entry) => entry.path)).not.toContain('nested/link-up');
      // Empty directories have no object at all.
      expect(objects.map((entry) => entry.path)).not.toContain('empty-dir');

      const log = run.logOutput ?? '';
      expect(log).toContain('WARNING: 2 symlink(s) were not uploaded');
      expect(log).toContain('link-to-deep');
      expect(log).toContain('nested/link-up');

      // Restore: S3 prefix -> download -> local tree.
      const restore = await lb.restore(run.id, {
        targetPath: restored,
        allowRetarget: true,
      });
      expect(restore.success).toBe(true);
      expect(restore.targetPath).toBe(restored);

      const after = await manifest(SERVICES.lb, restored);
      compareS3FileContents(before, after, `restored ${restored} vs source ${source}`);
      // S3 does not store modes: every downloaded file lands 0600 and rsync
      // preserves that download mode. These are the exact current semantics.
      expect(after.filter((entry) => entry.type === 'file').map((entry) => entry.mode)).toEqual(
        after.filter((entry) => entry.type === 'file').map(() => '600')
      );
      expect(requireEntry(after, 'run.sh').mode).toBe('600');
      expect(requireEntry(after, 'secret.txt').mode).toBe('600');
      // ... and symlinks/empty dirs never existed in the bucket.
      expect(await pathExists(SERVICES.lb, `${restored}/link-to-deep`)).toBe(false);
      expect(await pathExists(SERVICES.lb, `${restored}/empty-dir`)).toBe(false);
      expect(await pathExists(SERVICES.lb, `${restored}/empty-file`)).toBe(true);
    },
    TEST_TIMEOUT_MS
  );

  test(
    's3->local downloads the prefix byte-for-byte and restores it back to an S3 prefix',
    async () => {
      const id = uniqueSuffix();
      const prefix = `path-s3-to-local-${id}`;
      const destination = `/data/s3-pull-${id}`;
      const restorePrefix = `path-s3-restored-${id}`;

      const seeded = [
        { path: 'notes.txt', content: 'hello from s3\nsecond line\n' },
        { path: 'nested/deep/deep.txt', content: 'deep content\n' },
        { path: 'file with spaces.txt', content: 'spaces ok\n' },
        { path: 'café-☃.txt', content: 'unicode name\n' },
        { path: 'empty-file', content: '' },
        {
          path: 'binary.bin',
          content: Uint8Array.from({ length: 4096 }, (_, index) => (index * 31) % 256),
        },
      ];
      await seedS3Tree(MINIO.sourceBucket, prefix, seeded);

      const seededManifest = await s3Manifest(MINIO.sourceBucket, prefix);
      expect(s3Files(seededManifest).map((entry) => entry.path).sort()).toEqual(
        seeded.map((file) => file.path).sort()
      );
      for (const file of seeded) {
        expect(requireEntry(seededManifest, file.path).size).toBe(
          Buffer.from(file.content).length
        );
      }

      const config = await lb.createBackup(
        baseBackupInput({
          name: `path-s3-local-${id}`,
          sourceKind: 's3',
          sourceS3ProfileId: srcProfileId,
          sourceType: 'path',
          sourcePath: prefix,
          destinationKind: 'local',
          destinationPath: destination,
        })
      );

      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');
      expect(artifactPathOf(run)).toBe(destination);
      expect(run.logOutput ?? '').toContain(
        `S3 source: s3://${MINIO.sourceBucket}/${prefix}`
      );

      const downloaded = await manifest(SERVICES.lb, destination);
      compareS3FileContents(seededManifest, downloaded, `downloaded ${destination}`);
      // Content survives, modes do not (downloads are written 0600).
      expect(requireEntry(downloaded, 'notes.txt').mode).toBe('600');

      // For an S3 source, restore writes the artifact tree back to S3 and
      // `targetPath` is the destination prefix (restore-target.ts).
      const restore = await lb.restore(run.id, {
        targetPath: restorePrefix,
        allowRetarget: true,
      });
      expect(restore.success).toBe(true);
      expect(restore.targetPath).toBe(restorePrefix);

      const restoredObjects = await s3Manifest(MINIO.sourceBucket, restorePrefix);
      compareS3FileContents(
        seededManifest,
        restoredObjects,
        `restored S3 prefix ${restorePrefix}`
      );
      expect((restore.log ?? '').includes('Restore host: s3')).toBe(true);
    },
    TEST_TIMEOUT_MS
  );
});
