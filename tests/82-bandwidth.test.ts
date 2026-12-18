/**
 * v0.8 — per-backup bandwidth limit (`bandwidthLimitKbps`, KiB/s).
 *
 * The API stores an optional integer cap; the run logs it once
 * (`Bandwidth limit: <x> MB/s`) and the transfer paths honour it. Timing is
 * explicitly not asserted (a loaded CI box would make that flaky); this
 * scenario proves the value round-trips through the API, reaches both a path
 * copy to an SSH destination and an archive upload to MinIO, and that clearing
 * it (PUT null) goes back to unlimited.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { compareManifests } from '../src/lib/assert';
import {
  dockerVolumeCreate,
  dockerVolumeRemove,
  seedDockerVolume,
  uniqueSuffix,
} from '../src/lib/docker-db';
import { MINIO, SERVICES } from '../src/lib/env';
import { createDataset, manifest } from '../src/lib/fixtures';
import { LbClient } from '../src/lib/lb';
import {
  RUN_TIMEOUT_MS,
  TEST_TIMEOUT_MS,
} from '../src/lib/local-semantics';
import { createRootServer, pathBackupInput } from '../src/lib/server-paths';
import { s3ListChildren } from '../src/lib/s3';

const BANDWIDTH_PATH_KBPS = 2560; // 2.5 MB/s
const BANDWIDTH_ARCHIVE_KBPS = 4096; // 4 MB/s

let lb: LbClient;
let s3ProfileId = '';
let serverId = '';
let keyId = '';
let volume = '';
const configIds: string[] = [];
const volumes: string[] = [];

function bandwidthOf(config: Record<string, unknown>): unknown {
  return config.bandwidthLimitKbps;
}

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();

  const id = uniqueSuffix();
  const server = await createRootServer(lb, SERVICES.sshB, 'bw-ssh-b');
  serverId = server.serverId;
  keyId = server.keyId;

  const profile = await lb.createS3Profile({
    name: `bw-minio-${id}`,
    endpoint: MINIO.endpoint,
    region: MINIO.region,
    bucket: MINIO.destinationBucket,
    accessKeyId: MINIO.accessKeyId,
    secretAccessKey: MINIO.secretAccessKey,
    forcePathStyle: true,
  });
  s3ProfileId = profile.id;
  expect((await lb.testS3Profile(s3ProfileId)).success).toBe(true);

  volume = `lbt-bw-vol-${id}`;
  volumes.push(volume);
  await dockerVolumeCreate(volume);
  await seedDockerVolume(volume);
}, TEST_TIMEOUT_MS);

afterAll(async () => {
  for (const configId of configIds) {
    await lb.del(`/api/backups/${configId}`, { allowError: true });
  }
  await lb.del(`/api/servers/${serverId}`, { allowError: true });
  await lb.del(`/api/ssh-keys/${keyId}`, { allowError: true });
  await lb.del(`/api/s3-profiles/${s3ProfileId}`, { allowError: true });
  for (const name of volumes) await dockerVolumeRemove(name).catch(() => undefined);
}, TEST_TIMEOUT_MS);

describe('82 bandwidth limit', () => {
  test(
    'a path copy to ssh-b round-trips the limit and still lands every byte',
    async () => {
      const id = uniqueSuffix();
      const source = `/data/bw-src-${id}`;
      const destination = `/data/bw-dst-${id}`;
      await createDataset(SERVICES.lb, source);
      const before = await manifest(SERVICES.lb, source);

      const created = await lb.createBackup({
        ...pathBackupInput({
          name: `bw-path-${id}`,
          sourceKind: 'local',
          sourcePath: source,
          destinationKind: 'server',
          destinationServerId: serverId,
          destinationPath: destination,
        }),
        bandwidthLimitKbps: BANDWIDTH_PATH_KBPS,
      });
      const configId = created.id;
      configIds.push(configId);
      expect(bandwidthOf(created as unknown as Record<string, unknown>)).toBe(
        BANDWIDTH_PATH_KBPS
      );

      const fetched = await lb.get<Record<string, unknown>>(`/api/backups/${configId}`);
      expect(bandwidthOf(fetched.data)).toBe(BANDWIDTH_PATH_KBPS);

      const run = await lb.runBackupToCompletion(configId, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');
      expect(run.logOutput ?? '').toContain('Bandwidth limit: 2.5 MB/s');

      const pushed = await manifest(SERVICES.sshB, destination);
      compareManifests(before, pushed, `bandwidth-limited push ${destination} on ssh-b`);
    },
    TEST_TIMEOUT_MS
  );

  test(
    'an archive upload to MinIO honours the limit and PUT null clears it',
    async () => {
      const id = uniqueSuffix();
      const prefix = `bw-archive-${id}`;

      const config = await lb.createBackup({
        name: `bw-archive-${id}`,
        sourceKind: 'local',
        sourceType: 'docker_volume',
        sourcePath: volume,
        destinationKind: 's3',
        destinationS3ProfileId: s3ProfileId,
        destinationPath: prefix,
        bandwidthLimitKbps: BANDWIDTH_ARCHIVE_KBPS,
        schedule: '0 3 * * *',
        enabled: false,
        enableEncryption: false,
        enableDedup: false,
        deleteExtraneous: false,
        enableVersioning: false,
        enableFileRetention: false,
      });
      configIds.push(config.id);
      expect(bandwidthOf(config as unknown as Record<string, unknown>)).toBe(
        BANDWIDTH_ARCHIVE_KBPS
      );

      const fetched = await lb.get<Record<string, unknown>>(`/api/backups/${config.id}`);
      expect(bandwidthOf(fetched.data)).toBe(BANDWIDTH_ARCHIVE_KBPS);

      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');
      expect(run.logOutput ?? '').toContain('Bandwidth limit: 4 MB/s');
      expect(run.artifactPath).toMatch(new RegExp(`^s3://[^/]+/${prefix}/.+\\.tar\\.gz$`));

      // Placement is per config prefix: exactly the one archive file.
      const objects = (await s3ListChildren(MINIO.destinationBucket, prefix)).filter(
        (entry) => entry.type === 'file'
      );
      expect(objects).toHaveLength(1);
      expect(objects[0]!.name).toBe(`${volume}.tar.gz`);

      // Clearing the field goes back to unlimited, and is persisted.
      const cleared = await lb.put<Record<string, unknown>>(`/api/backups/${config.id}`, {
        bandwidthLimitKbps: null,
      });
      expect(bandwidthOf(cleared.data)).toBeNull();
      const after = await lb.get<Record<string, unknown>>(`/api/backups/${config.id}`);
      expect(bandwidthOf(after.data)).toBeNull();
    },
    TEST_TIMEOUT_MS
  );
});
