/**
 * Versioning + version retention on an S3 destination.
 *
 * With enableVersioning=true each run lands under `<prefix>/<YYYY-MM-DD_HH-mm-ss>`
 * (createUniqueS3VersionPrefix). Keeping the newest 2 versions deletes the
 * oldest prefix, marks its history row `artifactRemoved` with the version
 * retention reason, and makes restoring that run fail with 400 while the
 * retained versions restore their own contents.
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import { MINIO, SERVICES } from '../src/lib/env';
import { manifest, writeTextFile } from '../src/lib/fixtures';
import { LbClient, type HistoryEntry } from '../src/lib/lb';
import { compareS3FileContents, s3Manifest, s3VersionNames } from '../src/lib/s3';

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

function versionOf(artifactPath: string): string {
  return artifactPath.slice(artifactPath.lastIndexOf('/') + 1);
}

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();

  const suffix = uniqueSuffix();
  const profile = await lb.createS3Profile({
    name: `s3-version-${suffix}`,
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

describe('35 s3 versioning and version retention', () => {
  test(
    'three runs keep only the newest two prefixes and mark the pruned run',
    async () => {
      const id = uniqueSuffix();
      const source = `/data/s3-ver-src-${id}`;
      const basePrefix = `versioned-${id}`;
      const restoredV2 = `/data/s3-ver-v2-${id}`;

      const writeV = async (version: number) => {
        await writeTextFile(SERVICES.lb, `${source}/notes.txt`, `version ${version}\n`);
        await writeTextFile(SERVICES.lb, `${source}/keep.txt`, 'unchanged across versions\n');
        if (version === 1) {
          await writeTextFile(SERVICES.lb, `${source}/nested/one.txt`, 'one\n');
        }
        if (version >= 2) {
          await writeTextFile(SERVICES.lb, `${source}/nested/two.txt`, `two in v${version}\n`);
        }
        if (version >= 3) {
          await writeTextFile(SERVICES.lb, `${source}/added-v3.txt`, 'added in v3\n');
        }
      };

      await writeV(1);
      const v1 = await manifest(SERVICES.lb, source);

      const config = await lb.createBackup({
        name: `s3-versioned-${id}`,
        sourceKind: 'local',
        sourceType: 'path',
        sourcePath: source,
        destinationKind: 's3',
        destinationS3ProfileId: profileId,
        destinationPath: basePrefix,
        schedule: '0 3 * * *',
        enabled: false,
        enableEncryption: false,
        enableDedup: false,
        deleteExtraneous: false,
        enableVersioning: true,
        versionsToKeep: 2,
        enableFileRetention: false,
        retentionMaxAge: 30,
        retentionMaxAgeUnit: 'days',
        retentionMinKeep: 5,
      });

      const run1 = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run1.status).toBe('success');
      const artifact1 = artifactPathOf(run1);
      expect(artifact1.startsWith(`s3://${MINIO.destinationBucket}/${basePrefix}/`)).toBe(true);
      const version1 = versionOf(artifact1);
      compareS3FileContents(
        v1,
        await s3Manifest(MINIO.destinationBucket, `${basePrefix}/${version1}`),
        `objects of ${artifact1}`
      );

      await writeV(2);
      const v2 = await manifest(SERVICES.lb, source);
      const run2 = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run2.status).toBe('success');
      const artifact2 = artifactPathOf(run2);
      const version2 = versionOf(artifact2);
      expect(version2).not.toBe(version1);
      compareS3FileContents(
        v2,
        await s3Manifest(MINIO.destinationBucket, `${basePrefix}/${version2}`),
        `objects of ${artifact2}`
      );

      await writeV(3);
      const v3 = await manifest(SERVICES.lb, source);
      const run3 = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run3.status).toBe('success');
      const artifact3 = artifactPathOf(run3);
      const version3 = versionOf(artifact3);
      expect(version3).not.toBe(version2);
      compareS3FileContents(
        v3,
        await s3Manifest(MINIO.destinationBucket, `${basePrefix}/${version3}`),
        `objects of ${artifact3}`
      );

      // Exactly the newest two version prefixes remain, and the oldest
      // (version 1) was pruned from the bucket.
      const versions = await s3VersionNames(MINIO.destinationBucket, basePrefix);
      expect(versions).toEqual([version2, version3].sort());
      expect(
        (await s3Manifest(MINIO.destinationBucket, `${basePrefix}/${version1}`)).filter(
          (entry) => entry.type === 'file'
        ).length
      ).toBe(0);

      const history1 = await lb.getHistory(run1.id);
      expect(history1.artifactRemoved).toBe(true);
      expect(String(history1.artifactRemovedReason)).toContain('version retention');
      const history2 = await lb.getHistory(run2.id);
      expect(history2.artifactRemoved).toBeFalsy();
      const history3 = await lb.getHistory(run3.id);
      expect(history3.artifactRemoved).toBeFalsy();

      // Restoring the pruned run is refused...
      const refused = await lb.post(
        `/api/history/${run1.id}/restore?wait=1`,
        { confirm: true, targetPath: restoredV2, allowRetarget: true },
        { allowError: true }
      );
      expect(refused.status).toBe(400);
      expect(String((refused.data as { error?: string }).error)).toContain(
        'artifact removed by retention'
      );

      // ...while the retained v2 restores its own contents.
      const restore = await lb.restore(run2.id, { targetPath: restoredV2, allowRetarget: true });
      expect(restore.success).toBe(true);
      const restored = await manifest(SERVICES.lb, restoredV2);
      compareS3FileContents(v2, restored, `restored ${restoredV2} vs v2 source`);
      expect(restored.map((entry) => entry.path)).not.toContain('added-v3.txt');
      expect(
        restored.filter((entry) => entry.type === 'file').map((entry) => entry.path).sort()
      ).toEqual(['keep.txt', 'nested/one.txt', 'nested/two.txt', 'notes.txt'].sort());
      expect(
        v3.filter((entry) => entry.type === 'file').map((entry) => entry.path)
      ).toContain('added-v3.txt');
    },
    TEST_TIMEOUT_MS
  );
});
