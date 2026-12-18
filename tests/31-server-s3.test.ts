/**
 * P1-18 — server→S3 and S3→server.
 *
 * - ssh-a:/data/... -> s3://lbt-dst/<prefix>: LazyBackup pulls the tree to a
 *   relay dir on this host and uploads each regular file (symlinks are
 *   reported/skipped by design). Verified against the bucket objects.
 * - s3://lbt-src/<prefix> -> ssh-b:/data/...: LazyBackup downloads the prefix
 *   and rsyncs it onto the destination server. Verified against a manifest
 *   captured on ssh-b (file names/sizes/sha256).
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import { requireEntry } from '../src/lib/assert';
import { MINIO, SERVICES, SSH, testSshPrivateKey } from '../src/lib/env';
import { createDataset, manifest } from '../src/lib/fixtures';
import { LbClient, type HistoryEntry } from '../src/lib/lb';
import {
  compareS3FileContents,
  s3Manifest,
  seedS3Tree,
} from '../src/lib/s3';

let lb: LbClient;
let sshAId: string;
let sshBId: string;
let dstProfileId: string;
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

function baseBackupInput(input: Record<string, unknown> & { name: string }) {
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
  const key = await lb.createSshKey(`s3-server-key-${suffix}`, await testSshPrivateKey());
  const sshA = await lb.createServer({
    name: `s3-server-a-${suffix}`,
    host: SERVICES.sshA,
    port: SSH.port,
    username: SSH.root.username,
    authType: 'key',
    sshKeyId: key.id,
  });
  sshAId = sshA.id;
  const sshB = await lb.createServer({
    name: `s3-server-b-${suffix}`,
    host: SERVICES.sshB,
    port: SSH.port,
    username: SSH.root.username,
    authType: 'key',
    sshKeyId: key.id,
  });
  sshBId = sshB.id;
  expect((await lb.testServer(sshAId)).rsyncAvailable).toBe(true);
  expect((await lb.testServer(sshBId)).rsyncAvailable).toBe(true);

  const dst = await lb.createS3Profile({
    name: `s3-server-dst-${suffix}`,
    endpoint: MINIO.endpoint,
    region: MINIO.region,
    bucket: MINIO.destinationBucket,
    accessKeyId: MINIO.accessKeyId,
    secretAccessKey: MINIO.secretAccessKey,
    forcePathStyle: true,
  });
  dstProfileId = dst.id;
  const src = await lb.createS3Profile({
    name: `s3-server-src-${suffix}`,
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
}, 180_000);

describe('31 server <-> s3', () => {
  test(
    'server->s3 pulls from ssh-a and uploads the regular files to MinIO',
    async () => {
      const id = uniqueSuffix();
      const source = `/data/srv-to-s3-${id}`;
      const prefix = `server-to-s3-${id}`;

      await createDataset(SERVICES.sshA, source);
      const before = await manifest(SERVICES.sshA, source);

      const config = await lb.createBackup(
        baseBackupInput({
          name: `server-s3-${id}`,
          sourceKind: 'server',
          serverId: sshAId,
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

      const log = run.logOutput ?? '';
      expect(log).toContain(`Remote source: ${source}`);
      expect(log).toContain(`S3: ${artifactPath}`);
      expect(log).toContain('WARNING: 2 symlink(s) were not uploaded');

      const objects = await s3Manifest(MINIO.destinationBucket, prefix);
      compareS3FileContents(before, objects, `objects under ${artifactPath}`);
      expect(objects.map((entry) => entry.path)).not.toContain('link-to-deep');
      expect(objects.map((entry) => entry.path)).not.toContain('nested/link-up');
      expect(requireEntry(objects, 'nested/a/b/deep.txt').size).toBeGreaterThan(0);
    },
    TEST_TIMEOUT_MS
  );

  test(
    's3->server downloads the prefix and rsyncs it onto ssh-b',
    async () => {
      const id = uniqueSuffix();
      const prefix = `s3-to-server-${id}`;
      const destination = `/data/s3-pushed-${id}`;

      await seedS3Tree(MINIO.sourceBucket, prefix, [
        { path: 'readme.txt', content: 'from object storage\n' },
        { path: 'sub/dir/data.txt', content: 'nested object\n' },
        { path: 'with space.txt', content: 'spaces\n' },
        {
          path: 'bytes.bin',
          content: Uint8Array.from({ length: 2048 }, (_, index) => (index * 17) % 251),
        },
      ]);
      const seededManifest = await s3Manifest(MINIO.sourceBucket, prefix);

      const config = await lb.createBackup(
        baseBackupInput({
          name: `s3-server-${id}`,
          sourceKind: 's3',
          sourceS3ProfileId: srcProfileId,
          sourceType: 'path',
          sourcePath: prefix,
          destinationKind: 'server',
          destinationServerId: sshBId,
          destinationPath: destination,
        })
      );

      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');
      expect(artifactPathOf(run)).toBe(destination);

      const log = run.logOutput ?? '';
      expect(log).toContain(`S3 source: s3://${MINIO.sourceBucket}/${prefix}`);
      expect(log).toContain(`Remote path: ${destination}`);

      const pushed = await manifest(SERVICES.sshB, destination);
      compareS3FileContents(
        seededManifest,
        pushed,
        `ssh-b:${destination} vs s3://${MINIO.sourceBucket}/${prefix}`
      );
      expect(requireEntry(pushed, 'sub/dir/data.txt').size).toBeGreaterThan(0);
    },
    TEST_TIMEOUT_MS
  );
});
