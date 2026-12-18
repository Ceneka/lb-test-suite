/**
 * Path local→S3 with enableEncryption=true.
 *
 * A path backup with encryption is packed as one `.tar.gz`, encrypted with the
 * vault's active age key and landed as `<name>.tar.gz.age` in the bucket. The
 * test verifies the object really is age ciphertext (header
 * `age-encryption.org/v1`, no plaintext names inside), and that restoring the
 * run decrypts + extracts back to a byte-identical tree (modes/symlinks
 * included, because the tar preserves them).
 *
 * The age vault is global instance state; the helper reuses an active key and
 * only generates one when the vault is empty (idempotent for re-runs and safe
 * next to other test files).
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import { compareManifests, requireEntry } from '../src/lib/assert';
import { MINIO, SERVICES } from '../src/lib/env';
import { createDataset, manifest } from '../src/lib/fixtures';
import { LbClient, type HistoryEntry } from '../src/lib/lb';
import {
  ensureActiveAgeKey,
  s3Files,
  s3Manifest,
  s3ObjectHead,
} from '../src/lib/s3';

let lb: LbClient;
let profileId: string;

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

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  await ensureActiveAgeKey(lb);

  const suffix = uniqueSuffix();
  const profile = await lb.createS3Profile({
    name: `s3-enc-${suffix}`,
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

describe('33 encrypted archive to s3', () => {
  test(
    'encrypted path backup lands as an age object and restores byte-for-byte',
    async () => {
      const id = uniqueSuffix();
      const source = `/data/s3-enc-src-${id}`;
      const restored = `/data/s3-enc-restored-${id}`;
      const prefix = `encrypted-${id}`;

      await createDataset(SERVICES.lb, source);
      const before = await manifest(SERVICES.lb, source);

      const config = await lb.createBackup({
        name: `s3-encrypted-${id}`,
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

      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');
      const artifactPath = artifactPathOf(run);
      expect(artifactPath.startsWith(`s3://${MINIO.destinationBucket}/${prefix}/`)).toBe(true);
      expect(artifactPath.endsWith('.tar.gz.age')).toBe(true);
      expect(run.uploadSkipped).toBeFalsy();

      const objects = s3Files(await s3Manifest(MINIO.destinationBucket, prefix));
      expect(objects.length).toBe(1);
      expect(objects[0]!.path.endsWith('.tar.gz.age')).toBe(true);
      expect(objects[0]!.size).toBeGreaterThan(0);

      // age v1 ciphertext starts with the ASCII header; the archive's plaintext
      // names/content must not be visible in the object.
      const key = `${prefix}/${objects[0]!.path}`;
      const head = await s3ObjectHead(MINIO.destinationBucket, key, 64);
      expect(head.startsWith('age-encryption.org/v1')).toBe(true);
      expect(head).not.toContain('notes.txt');
      expect(head).not.toContain('hello lazybackup');

      const restore = await lb.restore(run.id, {
        targetPath: restored,
        allowRetarget: true,
      });
      expect(restore.success).toBe(true);

      const after = await manifest(SERVICES.lb, restored);
      compareManifests(before, after, `decrypted restore ${restored} vs ${source}`);
      expect(requireEntry(after, 'run.sh').mode).toBe('755');
      expect(requireEntry(after, 'secret.txt').mode).toBe('600');
      expect(requireEntry(after, 'link-to-deep').linkTarget).toBe('nested/a/b/deep.txt');
    },
    TEST_TIMEOUT_MS
  );
});
