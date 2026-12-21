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
  runExpectingFailure,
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

async function lbSql(sql: string): Promise<string> {
  const result = await execInService(SERVICES.lb, `sqlite3 /app/data/data.db ${shQuote(sql)}`);
  return result.stdout.trim();
}

/**
 * Seed an old fake success so the preflight has a (huge) size history. Without
 * `artifactPath` the row is not an archive run, so the abort rule ignores it.
 */
async function seedFakeSuccess(
  configId: string,
  options: { artifactPath?: string; artifactSize?: number } = {}
): Promise<void> {
  const start = Math.floor(Date.now() / 1000) - 86_400;
  const artifactPath = options.artifactPath ? `'${options.artifactPath}'` : 'NULL';
  const sql = `INSERT INTO backup_history (id, config_id, start_time, end_time, status, total_size, transferred_size, artifact_size, artifact_path) VALUES ('s7-fake-${configId}', '${configId}', ${start}, ${start + 60}, 'success', ${PIB}, 1024, ${options.artifactSize ?? 1024}, ${artifactPath});`;
  await lbSql(sql);
}

async function markerExists(marker: string): Promise<boolean> {
  const result = await execInService(SERVICES.lb, `test -e ${shQuote(marker)} && echo yes || echo no`);
  return result.stdout.trim() === 'yes';
}

const ABORT_PREFIX = 'Not enough disk space to start this run:';

function expectAbort(entry: { errorMessage?: string | null; logOutput?: string | null }, label: string) {
  const error = entry.errorMessage ?? '';
  expect(error, `${label}: error message`).toStartWith(ABORT_PREFIX);
  expect(error, label).toContain('1 PB');
  expect(error, label).toContain('Set DISK_PREFLIGHT=warn to only warn.');
  const log = entry.logOutput ?? '';
  // One failure message, no extra warning line.
  expect(log.split('\n').filter((line) => line.startsWith('Low disk space:')), label).toEqual([]);
  return error;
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

describe('106 disk preflight aborts runs that cannot fit', () => {
  test(
    'non-dedup volume → S3 aborts before pre-backup; with dedup the same config streams',
    async () => {
      const name = `s7-abort-s3-${uniqueSuffix()}`;
      const marker = `/data/${name}.pre-backup-ran`;
      const config = await lb.createBackup(
        volumeConfig(name, {
          destinationKind: 's3',
          destinationS3ProfileId: s3ProfileId,
          destinationPath: `lbt-s7/${name}`,
          preBackupCommands: `touch ${marker}`,
        })
      );
      cleanup.configIds.push(config.id);
      await seedFakeSuccess(config.id, { artifactPath: `s3://${MINIO.destinationBucket}/lbt-s7/${name}/${volume}.tar.gz` });

      const failed = await runExpectingFailure(lb, config.id);
      const error = expectAbort(failed.entry, 'S3 staged archive');
      expect(error).toContain('(temp dir) has');
      expect(error).toContain('the archive this run stages there needs about 1 PB (the size of the last archive)');
      expect(error).toContain('enable deduplicated storage');
      expect(await markerExists(marker), 'pre-backup command must not run').toBe(false);

      // Same config, same (huge) last archive: dedup streams, so it never aborts.
      await lb.put(`/api/backups/${config.id}`, { enableDedup: true });
      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');
      expect(run.logOutput ?? '').toContain('Deduplicated landing: streaming');
      expect(run.logOutput ?? '').not.toContain(ABORT_PREFIX);
      expect(await markerExists(marker), 'pre-backup command ran on the dedup run').toBe(true);
      await execInService(SERVICES.lb, `rm -f ${shQuote(marker)}`);
    },
    TEST_TIMEOUT_MS
  );

  test(
    'non-dedup volume → local destination aborts on the destination side',
    async () => {
      const name = `s7-abort-local-${uniqueSuffix()}`;
      const config = await lb.createBackup(volumeConfig(name, {}));
      cleanup.configIds.push(config.id);
      await seedFakeSuccess(config.id, {
        artifactPath: `/backups/${name}/${volume}.tar.gz`,
        artifactSize: PIB,
      });
      const failed = await runExpectingFailure(lb, config.id);
      const error = expectAbort(failed.entry, 'local archive destination');
      expect(error).toContain('(destination) has');
      expect(error).toContain('the archive written there needs about 1 PB');
    },
    TEST_TIMEOUT_MS
  );

  test(
    'archive linked copy aborts when the parent archive cannot be pulled into the temp dir',
    async () => {
      const name = `s7-abort-parent-${uniqueSuffix()}`;
      const parent = await lb.createBackup(
        volumeConfig(name, {
          destinationKind: 's3',
          destinationS3ProfileId: s3ProfileId,
          destinationPath: `lbt-s7/${name}`,
        })
      );
      cleanup.configIds.push(parent.id);
      // Disabled: the post-parent trigger skips it, Run now still works.
      const copy = await lb.createBackup({
        name: `${name}-copy`,
        copyOfConfigId: parent.id,
        destinationKind: 'local',
        destinationPath: `/backups/${name}-copy`,
        schedule: '0 3 * * *',
        enabled: false,
        enableEncryption: false,
        enableDedup: false,
        enableVersioning: false,
        enableFileRetention: false,
      });
      cleanup.configIds.unshift(copy.id);

      const parentRun = await lb.runBackupToCompletion(parent.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(parentRun.status).toBe('success');
      expect(parentRun.artifactPath ?? '').toMatch(/\.tar\.gz$/);

      // The real copy works with the real (small) parent archive.
      const okCopy = await lb.runBackupToCompletion(copy.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(okCopy.status).toBe('success');

      // Pretend the parent archive was 1 PiB: the copy must refuse to pull it.
      await lbSql(`UPDATE backup_history SET total_size = ${PIB} WHERE id = '${parentRun.id}';`);
      const failed = await runExpectingFailure(lb, copy.id);
      const error = expectAbort(failed.entry, 'linked copy');
      expect(error).toContain("the parent run's archive, pulled and decrypted there");
      const res = await lb.get<{ history: Array<{ id: string; status: string }> }>(
        `/api/history?configId=${encodeURIComponent(copy.id)}&limit=10`
      );
      const rows = res.data.history;
      expect(rows.map((row) => row.status).sort()).toEqual(['failed', 'success']);
    },
    TEST_TIMEOUT_MS
  );
});
