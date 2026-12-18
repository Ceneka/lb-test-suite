/**
 * v0.8 — backup-time integrity checks (`lib/backup/verify-artifact.ts`,
 * `lib/backup/land-file.ts`).
 *
 * A packed archive is only trusted after it has been read back:
 * - every Docker volume / database / Git / instance / encrypted-path archive is
 *   stream-tested on the plaintext before it is encrypted or landed
 *   (`Verified: archive self-test ok (tar.gz, N members, M bytes)`);
 * - an S3 upload sends a SHA-256 checksum and HEADs the object, logging
 *   `Verified: S3 SHA-256 checksum ok (size N bytes)`;
 * - a file pushed to an SSH destination is re-hashed there
 *   (`Verified: remote SHA-256 matches`).
 *
 * This scenario seeds one Docker volume and runs it to all three destination
 * kinds, then checks the exact log lines plus the landed bytes (object size /
 * sha256 on MinIO, sha256 inside ssh-b).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  RUN_TIMEOUT_MS,
  TEST_TIMEOUT_MS,
  dockerVolumeRemove,
  seedDockerVolume,
  dockerVolumeCreate,
  uniqueSuffix,
} from '../src/lib/docker-db';
import { MINIO, SERVICES, execInService, shQuote } from '../src/lib/env';
import { LbClient, type HistoryEntry } from '../src/lib/lb';
import { mcRun, s3KeyPath, s3ObjectExists, s3ObjectSha256 } from '../src/lib/s3';
import { createRootServer } from '../src/lib/server-paths';

let lb: LbClient;
let s3ProfileId = '';
let sshServerId = '';
let volume = '';
let sshDestination = '';

const cleanup: {
  configIds: string[];
  serverIds: string[];
  sshKeyIds: string[];
  volumes: string[];
} = { configIds: [], serverIds: [], sshKeyIds: [], volumes: [] };

const SELF_TEST_TAR_GZ =
  /Verified: archive self-test ok \(tar\.gz, \d+ members?, (\d+) bytes\)/;
const S3_CHECKSUM = /Verified: S3 SHA-256 checksum ok \(size (\d+) bytes\)/;
const SSH_CHECKSUM = 'Verified: remote SHA-256 matches';

function stringField(run: HistoryEntry, field: string): string {
  const value = run[field];
  if (typeof value !== 'string' || !value) {
    throw new Error(`Run ${run.id} has no ${field}.\n${run.logOutput ?? '(empty)'}`);
  }
  return value;
}

/** Key inside the artifact path (`s3://bucket/key`). */
function s3KeyOf(artifactPath: string): string {
  const match = /^s3:\/\/[^/]+\/(.+)$/.exec(artifactPath);
  if (!match?.[1]) throw new Error(`Not an s3 artifact path: ${artifactPath}`);
  return match[1];
}

async function s3ObjectSize(bucket: string, key: string): Promise<number> {
  const result = await mcRun(
    `mc cat ${shQuote(`lbt/${s3KeyPath(bucket, key)}`)} | wc -c`
  );
  const size = Number(result.stdout.trim());
  if (!Number.isSafeInteger(size) || size < 0) {
    throw new Error(`Could not read size of ${bucket}/${key}: ${JSON.stringify(result.stdout)}`);
  }
  return size;
}

function volumeConfig(options: {
  name: string;
  destinationKind: 'local' | 's3' | 'server';
  destinationPath: string;
  destinationS3ProfileId?: string;
  destinationServerId?: string;
}) {
  return {
    name: options.name,
    sourceKind: 'local',
    sourceType: 'docker_volume',
    sourcePath: volume,
    destinationKind: options.destinationKind,
    destinationPath: options.destinationPath,
    destinationS3ProfileId: options.destinationS3ProfileId ?? null,
    destinationServerId: options.destinationServerId ?? null,
    schedule: '0 3 * * *',
    enabled: false,
    enableEncryption: false,
    enableDedup: false,
    deleteExtraneous: false,
    enableVersioning: false,
    enableFileRetention: false,
  };
}

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();

  const id = uniqueSuffix();
  volume = `lbt-int-vol-${id}`;
  sshDestination = `/data/int-ssh-${id}`;
  cleanup.volumes.push(volume);
  await dockerVolumeCreate(volume);
  await seedDockerVolume(volume);

  const profile = await lb.createS3Profile({
    name: `int-minio-${id}`,
    endpoint: MINIO.endpoint,
    region: MINIO.region,
    bucket: MINIO.destinationBucket,
    accessKeyId: MINIO.accessKeyId,
    secretAccessKey: MINIO.secretAccessKey,
    forcePathStyle: true,
  });
  s3ProfileId = profile.id;
  expect((await lb.testS3Profile(s3ProfileId)).success).toBe(true);

  const server = await createRootServer(lb, SERVICES.sshB, 'int-ssh-b');
  sshServerId = server.serverId;
  cleanup.serverIds.push(server.serverId);
  cleanup.sshKeyIds.push(server.keyId);
}, TEST_TIMEOUT_MS);

afterAll(async () => {
  for (const configId of cleanup.configIds) {
    await lb.del(`/api/backups/${configId}`, { allowError: true });
  }
  for (const serverId of cleanup.serverIds) {
    await lb.del(`/api/servers/${serverId}`, { allowError: true });
  }
  for (const keyId of cleanup.sshKeyIds) {
    await lb.del(`/api/ssh-keys/${keyId}`, { allowError: true });
  }
  await lb.del(`/api/s3-profiles/${s3ProfileId}`, { allowError: true });
  for (const name of cleanup.volumes) {
    await dockerVolumeRemove(name).catch(() => undefined);
  }
}, TEST_TIMEOUT_MS);

describe('80 archive integrity checks', () => {
  test(
    'an archive landed locally passes the streaming self-test and is a valid tarball',
    async () => {
      const id = uniqueSuffix();
      const destination = `/backups/int-local-${id}`;

      const config = await lb.createBackup(
        volumeConfig({
          name: `int-local-${id}`,
          destinationKind: 'local',
          destinationPath: destination,
        })
      );
      cleanup.configIds.push(config.id);

      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');

      const log = run.logOutput ?? '';
      expect(log).toContain(`Volume: ${volume}`);
      expect(log).toMatch(SELF_TEST_TAR_GZ);
      // No failed check in the same run.
      expect(log).not.toContain('Archive self-test failed');

      const artifact = `${destination}/${volume}.tar.gz`;
      expect(run.artifactPath).toBe(artifact);

      // The self-test line describes the archive that really landed.
      const match = SELF_TEST_TAR_GZ.exec(log);
      const bytes = Number(match?.[1]);
      const size = (
        await execInService(SERVICES.lb, `stat -c %s ${shQuote(artifact)}`)
      ).stdout.trim();
      expect(Number(size)).toBe(bytes);

      const listing = await execInService(
        SERVICES.lb,
        `tar tzf ${shQuote(artifact)} | wc -l`
      );
      expect(Number(listing.stdout.trim())).toBeGreaterThanOrEqual(15);
    },
    TEST_TIMEOUT_MS
  );

  test(
    'an archive uploaded to MinIO is checksum-verified (size + sha256 on the object)',
    async () => {
      const id = uniqueSuffix();
      const prefix = `int-s3-${id}`;

      const config = await lb.createBackup(
        volumeConfig({
          name: `int-s3-${id}`,
          destinationKind: 's3',
          destinationS3ProfileId: s3ProfileId,
          destinationPath: prefix,
        })
      );
      cleanup.configIds.push(config.id);

      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');
      const artifactPath = stringField(run, 'artifactPath');
      expect(artifactPath.startsWith(`s3://${MINIO.destinationBucket}/${prefix}/`)).toBe(true);
      expect(artifactPath.endsWith(`${volume}.tar.gz`)).toBe(true);

      const log = run.logOutput ?? '';
      expect(log).toMatch(SELF_TEST_TAR_GZ);
      const match = S3_CHECKSUM.exec(log);
      expect(match, `S3 checksum line missing:\n${log}`).not.toBeNull();
      const verifiedSize = Number(match?.[1]);

      // The object exists, is exactly as large as the verified upload and the
      // verification is about the bytes LazyBackup recorded as the artifact.
      const key = s3KeyOf(artifactPath);
      expect(await s3ObjectExists(MINIO.destinationBucket, key)).toBe(true);
      expect(await s3ObjectSize(MINIO.destinationBucket, key)).toBe(verifiedSize);
      expect(await s3ObjectSha256(MINIO.destinationBucket, key)).toBe(
        stringField(run, 'artifactSha256')
      );
    },
    TEST_TIMEOUT_MS
  );

  test(
    'an archive pushed to an SSH destination is re-hashed there (remote sha256)',
    async () => {
      const id = uniqueSuffix();
      const destination = `${sshDestination}-${id}`;

      const config = await lb.createBackup(
        volumeConfig({
          name: `int-server-${id}`,
          destinationKind: 'server',
          destinationServerId: sshServerId,
          destinationPath: destination,
        })
      );
      cleanup.configIds.push(config.id);

      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');

      const artifact = `${destination}/${volume}.tar.gz`;
      expect(run.artifactPath).toBe(artifact);
      const sha256 = stringField(run, 'artifactSha256');

      const log = run.logOutput ?? '';
      expect(log).toMatch(SELF_TEST_TAR_GZ);
      expect(log).toContain(SSH_CHECKSUM);
      expect(log).not.toContain('Remote checksum not verified');

      // The bytes on ssh-b are the artifact LazyBackup recorded.
      const remote = await execInService(
        SERVICES.sshB,
        `sha256sum ${shQuote(artifact)} | cut -d' ' -f1`
      );
      expect(remote.stdout.trim()).toBe(sha256);
      const remoteSize = await execInService(
        SERVICES.sshB,
        `stat -c %s ${shQuote(artifact)}`
      );
      const localBytes = /Packed size: (\d+) bytes/.exec(log);
      expect(localBytes, `pack size line missing:\n${log}`).not.toBeNull();
      expect(Number(remoteSize.stdout.trim())).toBe(Number(localBytes?.[1]));
      await execInService(SERVICES.sshB, `gzip -t ${shQuote(artifact)}`);
    },
    TEST_TIMEOUT_MS
  );
});
