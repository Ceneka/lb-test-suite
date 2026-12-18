/**
 * P1-10 — unchanged-skip on an S3 archive destination.
 *
 * Conditions (lib/backup/unchanged-skip.ts): destination s3, no file
 * retention, not an instance archive, and the previous *finished* run must be
 * a delivered success with the same pre-encryption archive hash for the same
 * object slot uploaded < 7 days ago. Encryption is on so the upload skip cannot
 * be explained by identical ciphertext (age output is randomized): the skip is
 * decided on `sourceSha256` (the plaintext tarball), verified end to end here.
 *
 * run 1 → upload; run 2 unchanged → uploadSkipped=true / transferredSize=0 /
 * same object key+hashes/timestamp reused; mutate source → run 3 uploads a new
 * object and records a new artifactSha256.
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import { MINIO, SERVICES } from '../src/lib/env';
import { writeTextFile } from '../src/lib/fixtures';
import { LbClient, type HistoryEntry } from '../src/lib/lb';
import {
  ensureActiveAgeKey,
  s3Files,
  s3Manifest,
  s3ObjectExists,
  s3ObjectSha256,
} from '../src/lib/s3';

let lb: LbClient;
let profileId: string;

const RUN_TIMEOUT_MS = 240_000;
const TEST_TIMEOUT_MS = 300_000;

function uniqueSuffix(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function stringField(run: HistoryEntry, field: string): string {
  const value = run[field];
  if (typeof value !== 'string' || !value) {
    throw new Error(`Run ${run.id} has no ${field}.\n${run.logOutput ?? '(empty)'}`);
  }
  return value;
}

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  await ensureActiveAgeKey(lb);

  const suffix = uniqueSuffix();
  const profile = await lb.createS3Profile({
    name: `s3-skip-${suffix}`,
    endpoint: MINIO.endpoint,
    region: MINIO.region,
    bucket: MINIO.destinationBucket,
    accessKeyId: MINIO.accessKeyId,
    secretAccessKey: MINIO.secretAccessKey,
    forcePathStyle: true,
  });
  profileId = profile.id;
  expect((await lb.testS3Profile(profileId)).success).toBe(true);
}, 120_000);

describe('34 unchanged skip on s3', () => {
  test(
    'second unchanged run skips the upload and a source change uploads again',
    async () => {
      const id = uniqueSuffix();
      const source = `/data/skip-src-${id}`;
      const prefix = `unchanged-${id}`;

      await writeTextFile(SERVICES.lb, `${source}/a.txt`, 'alpha\n');
      await writeTextFile(SERVICES.lb, `${source}/nested/b.txt`, 'beta\n');
      await writeTextFile(SERVICES.lb, `${source}/nested/c.bin`, 'x'.repeat(2048));

      const config = await lb.createBackup({
        name: `s3-unchanged-${id}`,
        sourceKind: 'local',
        sourceType: 'path',
        sourcePath: source,
        destinationKind: 's3',
        destinationS3ProfileId: profileId,
        destinationPath: prefix,
        schedule: '0 3 * * *',
        enabled: false,
        enableEncryption: true,
        enableDedup: false,
        deleteExtraneous: false,
        enableVersioning: false,
        enableFileRetention: false,
        retentionMaxAge: 30,
        retentionMaxAgeUnit: 'days',
        retentionMinKeep: 5,
      });

      // ---- run 1: fresh upload ---------------------------------------------
      const run1 = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run1.status).toBe('success');
      expect(run1.uploadSkipped).toBeFalsy();
      const artifact1 = stringField(run1, 'artifactPath');
      const sourceSha1 = stringField(run1, 'sourceSha256');
      const artifactSha1 = stringField(run1, 'artifactSha256');
      const uploadedAt1 = stringField(run1, 'artifactUploadedAt');
      expect(artifact1.startsWith(`s3://${MINIO.destinationBucket}/${prefix}/`)).toBe(true);
      expect(artifact1.endsWith('.tar.gz.age')).toBe(true);

      const objects1 = s3Files(await s3Manifest(MINIO.destinationBucket, prefix));
      expect(objects1.length).toBe(1);
      const key1 = `${prefix}/${objects1[0]!.path}`;
      expect(await s3ObjectExists(MINIO.destinationBucket, key1)).toBe(true);
      expect(await s3ObjectSha256(MINIO.destinationBucket, key1)).toBe(artifactSha1);

      // ---- run 2: nothing changed → reuse the object -----------------------
      const run2 = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run2.status).toBe('success');
      expect(run2.uploadSkipped).toBe(true);
      expect(run2.transferredSize).toBe(0);
      expect(run2.artifactPath).toBe(artifact1);
      expect(run2.artifactSha256).toBe(artifactSha1);
      expect(run2.sourceSha256).toBe(sourceSha1);
      // The stored object's real upload time is kept, not refreshed.
      expect(run2.artifactUploadedAt).toBe(uploadedAt1);
      expect(run2.logOutput ?? '').toContain('Unchanged since the last upload');
      expect(run2.logOutput ?? '').toContain('upload skipped');

      const objects2 = s3Files(await s3Manifest(MINIO.destinationBucket, prefix));
      expect(objects2.length).toBe(1);
      expect(await s3ObjectSha256(MINIO.destinationBucket, key1)).toBe(artifactSha1);

      // ---- run 3: changed source → new upload ------------------------------
      await writeTextFile(SERVICES.lb, `${source}/a.txt`, 'alpha changed\n');
      const run3 = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run3.status).toBe('success');
      expect(run3.uploadSkipped).toBeFalsy();
      const artifactSha3 = stringField(run3, 'artifactSha256');
      expect(artifactSha3).not.toBe(artifactSha1);
      expect(run3.sourceSha256).not.toBe(sourceSha1);
      expect(run3.artifactPath).toBe(artifact1);
      expect(await s3ObjectSha256(MINIO.destinationBucket, key1)).toBe(artifactSha3);

      const objects3 = s3Files(await s3Manifest(MINIO.destinationBucket, prefix));
      expect(objects3.length).toBe(1);
    },
    TEST_TIMEOUT_MS
  );
});
