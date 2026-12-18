/**
 * P2-03 — S3→S3.
 *
 * LazyBackup relays through the host (download the source prefix, then upload
 * every file under the destination prefix); there is no direct S3-to-S3
 * server-side copy. The test seeds `lbt-src`, runs the backup into `lbt-dst`
 * and compares object names/sizes/sha256 with a manifest of the source prefix
 * captured before the run.
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import { requireEntry } from '../src/lib/assert';
import { MINIO } from '../src/lib/env';
import { LbClient, type HistoryEntry } from '../src/lib/lb';
import { compareS3FileContents, s3Manifest, seedS3Tree } from '../src/lib/s3';

let lb: LbClient;
let srcProfileId: string;
let dstProfileId: string;

const RUN_TIMEOUT_MS = 240_000;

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

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();

  const suffix = uniqueSuffix();
  const src = await lb.createS3Profile({
    name: `s3-s3-src-${suffix}`,
    endpoint: MINIO.endpoint,
    region: MINIO.region,
    bucket: MINIO.sourceBucket,
    accessKeyId: MINIO.accessKeyId,
    secretAccessKey: MINIO.secretAccessKey,
    forcePathStyle: true,
  });
  srcProfileId = src.id;
  const dst = await lb.createS3Profile({
    name: `s3-s3-dst-${suffix}`,
    endpoint: MINIO.endpoint,
    region: MINIO.region,
    bucket: MINIO.destinationBucket,
    accessKeyId: MINIO.accessKeyId,
    secretAccessKey: MINIO.secretAccessKey,
    forcePathStyle: true,
  });
  dstProfileId = dst.id;
  expect((await lb.testS3Profile(srcProfileId)).success).toBe(true);
  expect((await lb.testS3Profile(dstProfileId)).success).toBe(true);
}, 120_000);

describe('32 s3 to s3', () => {
  test(
    's3->s3 relays through LazyBackup and copies every object',
    async () => {
      const id = uniqueSuffix();
      const sourcePrefix = `s3-s3-source-${id}`;
      const destPrefix = `s3-s3-dest-${id}`;

      await seedS3Tree(MINIO.sourceBucket, sourcePrefix, [
        { path: 'root.txt', content: 'relay through the host\n' },
        { path: 'nested/one.txt', content: 'one\n' },
        { path: 'nested/deeper/two.txt', content: 'two\n' },
        { path: 'empty-file', content: '' },
        { path: 'spaces and ñ.txt', content: 'unicode relay\n' },
        {
          path: 'payload.bin',
          content: Uint8Array.from({ length: 8192 }, (_, index) => index % 256),
        },
      ]);
      const sourceManifest = await s3Manifest(MINIO.sourceBucket, sourcePrefix);

      const config = await lb.createBackup({
        name: `s3-s3-${id}`,
        sourceKind: 's3',
        sourceS3ProfileId: srcProfileId,
        sourceType: 'path',
        sourcePath: sourcePrefix,
        destinationKind: 's3',
        destinationS3ProfileId: dstProfileId,
        destinationPath: destPrefix,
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
      });

      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');
      const artifactPath = artifactPathOf(run);
      expect(artifactPath).toBe(`s3://${MINIO.destinationBucket}/${destPrefix}`);

      const log = run.logOutput ?? '';
      expect(log).toContain(`S3 source: s3://${MINIO.sourceBucket}/${sourcePrefix}`);
      expect(log).toContain(`S3 dest: ${artifactPath}`);
      expect(log).toContain(`Downloaded: ${sourceManifest.filter((e) => e.type === 'file').length} files`);
      expect(log).toContain(`Uploaded: ${sourceManifest.filter((e) => e.type === 'file').length} files`);

      const destManifest = await s3Manifest(MINIO.destinationBucket, destPrefix);
      compareS3FileContents(sourceManifest, destManifest, `objects under ${artifactPath}`);
      expect(requireEntry(destManifest, 'payload.bin').size).toBe(8192);

      // The source prefix is untouched.
      const sourceAfter = await s3Manifest(MINIO.sourceBucket, sourcePrefix);
      compareS3FileContents(sourceManifest, sourceAfter, `source prefix ${sourcePrefix}`);
    },
    300_000
  );
});
