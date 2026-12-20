/**
 * 106 — The disk-space preflight follows the run's shape (`planRunDiskUse`).
 *
 * A fake previous success with a huge `total_size` (1 PiB) and a tiny
 * `artifact_size`/`transferred_size` is seeded for each config. The old rule
 * (2 × last totalSize on the temp dir and any local destination) warned on
 * every run; now:
 *
 * - a deduplicated Docker volume backup streams: no `Low disk space:` line at
 *   all (temp needs 256 MiB, the destination 2 × the new dedup data);
 * - a non-deduplicated volume → S3 still stages and still warns on the temp
 *   dir with the 2 × last-run rule;
 * - a non-deduplicated volume → unencrypted local destination never touches
 *   the temp dir: only the destination line (archive rule) remains.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  RUN_TIMEOUT_MS,
  TEST_TIMEOUT_MS,
  dockerVolumeCreate,
  dockerVolumeRemove,
  removeCreatedResources,
  seedDockerVolume,
  uniqueSuffix,
} from '../src/lib/docker-db';
import { MINIO, SERVICES, execInService, shQuote } from '../src/lib/env';
import { LbClient } from '../src/lib/lb';

const PIB = 1024 ** 5;

let lb: LbClient;
let volume = '';
let s3ProfileId = '';

const cleanup: {
  configIds: string[];
  serverIds: string[];
  sshKeyIds: string[];
} = { configIds: [], serverIds: [], sshKeyIds: [] };

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  volume = `lbt-s7-pre-${uniqueSuffix()}`;
  await dockerVolumeCreate(volume);
  await seedDockerVolume(volume);
  const profile = await lb.createS3Profile({
    name: `s7-pre-dst-${uniqueSuffix()}`,
    endpoint: MINIO.endpoint,
    region: MINIO.region,
    bucket: MINIO.destinationBucket,
    accessKeyId: MINIO.accessKeyId,
    secretAccessKey: MINIO.secretAccessKey,
    forcePathStyle: true,
  });
  s3ProfileId = profile.id;
}, TEST_TIMEOUT_MS);

afterAll(async () => {
  await removeCreatedResources(lb, cleanup);
  if (s3ProfileId) {
    await lb.del(`/api/s3-profiles/${s3ProfileId}`, { allowError: true }).catch(() => undefined);
  }
  if (volume) await dockerVolumeRemove(volume).catch(() => undefined);
}, TEST_TIMEOUT_MS);

/** Seed an old fake success so the preflight has a (huge) size history. */
async function seedFakeSuccess(configId: string): Promise<void> {
  const start = Math.floor(Date.now() / 1000) - 86_400;
  const sql = `INSERT INTO backup_history (id, config_id, start_time, end_time, status, total_size, transferred_size, artifact_size) VALUES ('s7-fake-${configId}', '${configId}', ${start}, ${start + 60}, 'success', ${PIB}, 1024, 1024);`;
  await execInService(SERVICES.lb, `sqlite3 /app/data/data.db ${shQuote(sql)}`);
}

function volumeConfig(name: string, overrides: Record<string, unknown>) {
  return {
    name,
    sourceKind: 'local',
    sourceType: 'docker_volume',
    sourcePath: volume,
    destinationKind: 'local',
    destinationPath: `/backups/${name}`,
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

async function runWithHistory(input: Record<string, unknown>) {
  const config = await lb.createBackup(input);
  cleanup.configIds.push(config.id);
  await seedFakeSuccess(config.id);
  const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
  expect(run.status).toBe('success');
  const lowLines = (run.logOutput ?? '')
    .split('\n')
    .filter((line) => line.startsWith('Low disk space:'));
  return { run, lowLines };
}

describe('106 disk preflight follows the run shape', () => {
  test(
    'deduplicated volume backup streams: no Low disk space line',
    async () => {
      const name = `s7-pre-dedup-${uniqueSuffix()}`;
      const { run, lowLines } = await runWithHistory(volumeConfig(name, { enableDedup: true }));
      expect(run.logOutput ?? '').toContain('Deduplicated landing: streaming');
      expect(lowLines).toEqual([]);
    },
    TEST_TIMEOUT_MS
  );

  test(
    'non-deduplicated volume → S3 stages and still warns on the temp dir',
    async () => {
      const name = `s7-pre-s3-${uniqueSuffix()}`;
      const { lowLines } = await runWithHistory(
        volumeConfig(name, {
          destinationKind: 's3',
          destinationS3ProfileId: s3ProfileId,
          destinationPath: `lbt-s7/${name}`,
        })
      );
      expect(lowLines).toHaveLength(1);
      expect(lowLines[0]).toContain('/tmp');
      expect(lowLines[0]).toContain('2× the last successful run (1 PB)');
      expect(lowLines[0]).toContain('this run stages its archive there before uploading');
      expect(lowLines[0]).toContain('Point TMPDIR at a larger disk');
    },
    TEST_TIMEOUT_MS
  );

  test(
    'non-deduplicated volume → plain local destination skips the temp dir',
    async () => {
      const name = `s7-pre-local-${uniqueSuffix()}`;
      const { lowLines } = await runWithHistory(volumeConfig(name, {}));
      expect(lowLines).toHaveLength(1);
      expect(lowLines[0]).toContain('the destination needs room for the new data of this run');
      expect(lowLines[0]).not.toContain('stages its archive');
      expect(lowLines[0]).not.toContain('share this disk');
    },
    TEST_TIMEOUT_MS
  );
});
