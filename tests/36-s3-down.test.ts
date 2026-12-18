/**
 * P1-16 — S3 endpoint down.
 *
 * Stops this project's MinIO, runs a local→S3 backup and asserts a clear failed
 * run (no artifact), then starts MinIO again and proves the same config works
 * with the expected objects. MinIO is restored in a finally block and in
 * afterAll, so a failed assertion can never leave the environment without S3.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { MINIO, SERVICES } from '../src/lib/env';
import { manifest, writeTextFile } from '../src/lib/fixtures';
import { LbClient, type HistoryEntry } from '../src/lib/lb';
import {
  compareS3FileContents,
  s3Manifest,
  startMinio,
  stopMinio,
  waitForMinio,
} from '../src/lib/s3';

let lb: LbClient;
let profileId: string;

const RUN_TIMEOUT_MS = 240_000;
const TEST_TIMEOUT_MS = 300_000;

function uniqueSuffix(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Run a config and return the finished history row without throwing on failure. */
async function runToFinished(configId: string): Promise<HistoryEntry> {
  const historyId = await lb.runBackup(configId);
  const deadline = Date.now() + RUN_TIMEOUT_MS;
  let last: HistoryEntry | null = null;
  while (Date.now() < deadline) {
    last = await lb.getHistory(historyId);
    if (last.status === 'success' || last.status === 'failed') return last;
    await sleep(500);
  }
  throw new Error(
    `run ${historyId} did not finish within ${RUN_TIMEOUT_MS}ms ` +
      `(last status: ${last?.status ?? 'never fetched'})`
  );
}

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();

  const suffix = uniqueSuffix();
  const profile = await lb.createS3Profile({
    name: `s3-down-${suffix}`,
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

afterAll(async () => {
  // Belt and braces: never leave MinIO stopped for the next test file.
  await startMinio().catch(() => undefined);
  await waitForMinio().catch(() => undefined);
}, 120_000);

describe('36 s3 endpoint down', () => {
  test(
    'a stopped MinIO fails the run clearly and recovers after start',
    async () => {
      const id = uniqueSuffix();
      const source = `/data/s3-down-src-${id}`;
      const prefix = `s3-down-${id}`;
      await writeTextFile(SERVICES.lb, `${source}/a.txt`, 'still here\n');
      await writeTextFile(SERVICES.lb, `${source}/nested/b.txt`, 'nested\n');
      const before = await manifest(SERVICES.lb, source);

      const config = await lb.createBackup({
        name: `s3-down-${id}`,
        sourceKind: 'local',
        sourceType: 'path',
        sourcePath: source,
        destinationKind: 's3',
        destinationS3ProfileId: profileId,
        destinationPath: prefix,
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

      await stopMinio();
      try {
        const failed = await runToFinished(config.id);
        expect(failed.status).toBe('failed');
        expect(failed.artifactPath ?? null).toBeNull();
        const message = `${failed.errorMessage ?? ''}\n${failed.logOutput ?? ''}`;
        // The SDK reports a DNS/connection error; the run must surface it
        // instead of a generic "backup failed". (Current LB behaviour is the
        // raw SDK message, e.g. "getaddrinfo ENOTFOUND", without the endpoint.)
        expect(message).toMatch(
          /getaddrinfo|ENOTFOUND|ECONNREFUSED|EAI_AGAIN|NetworkingError|Connection|connect/i
        );
        expect(message.length).toBeGreaterThan(10);
      } finally {
        await startMinio();
        await waitForMinio();
      }

      // Same config, endpoint back: a normal upload.
      const ok = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(ok.status).toBe('success');
      expect(ok.artifactPath).toBe(`s3://${MINIO.destinationBucket}/${prefix}`);
      const objects = await s3Manifest(MINIO.destinationBucket, prefix);
      compareS3FileContents(before, objects, 'objects after MinIO restart');
    },
    TEST_TIMEOUT_MS
  );
});
