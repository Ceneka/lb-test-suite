/**
 * Docker volume backups from a remote Docker endpoint (`ssh-docker` drives the
 * shared `dind` daemon).
 *
 * Covers:
 * - P0-11: pack the volume with the alpine helper over SSH, land the
 *   `.tar.gz` locally, restore it and compare a full manifest (names, types,
 *   modes, sha256, symlink targets) read back through a container.
 * - P1-07: restore into a NEW volume name, leaving the original untouched;
 *   then restore the original volume in place after emptying and mutating it.
 * - P0-12: a missing volume must fail the run with a clear message and must
 *   not create the volume as a side effect of `docker run -v`.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { compareManifests } from '../src/lib/assert';
import {
  RUN_TIMEOUT_MS,
  TEST_TIMEOUT_MS,
  clearDockerVolume,
  createTestServer,
  dind,
  dockerVolumeCreate,
  dockerVolumeExists,
  dockerVolumeManifest,
  dockerVolumeRemove,
  removeCreatedResources,
  runExpectingFailure,
  seedDockerVolume,
  uniqueSuffix,
} from '../src/lib/docker-db';
import { SERVICES, shQuote } from '../src/lib/env';
import { pathExists } from '../src/lib/fixtures';
import { LbClient } from '../src/lib/lb';

let lb: LbClient;
let serverId = '';
let sshKeyId = '';
let serverName = '';

const cleanup: {
  configIds: string[];
  serverIds: string[];
  sshKeyIds: string[];
  volumes: string[];
} = { configIds: [], serverIds: [], sshKeyIds: [], volumes: [] };

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();

  const id = uniqueSuffix();
  const server = await createTestServer(lb, {
    name: `g4-vol-server-${id}`,
    host: SERVICES.sshDocker,
  });
  serverId = server.serverId;
  sshKeyId = server.sshKeyId;
  serverName = server.serverName;
  cleanup.serverIds.push(serverId);
  cleanup.sshKeyIds.push(sshKeyId);

  const probe = await lb.testServer(serverId);
  if (!probe.success || !probe.dockerAvailable) {
    throw new Error(
      `ssh-docker server probe failed: success=${probe.success} dockerAvailable=${probe.dockerAvailable} ` +
        `message=${probe.message ?? '(none)'}. The dind wiring is required for volume backups.`
    );
  }
}, TEST_TIMEOUT_MS);

afterAll(async () => {
  for (const volume of cleanup.volumes) {
    await dockerVolumeRemove(volume).catch(() => undefined);
  }
  await removeCreatedResources(lb, cleanup);
}, TEST_TIMEOUT_MS);

function volumeConfig(options: {
  name: string;
  volume: string;
  destinationPath: string;
}) {
  return {
    name: options.name,
    sourceKind: 'server',
    serverId,
    sourceType: 'docker_volume',
    sourcePath: options.volume,
    destinationKind: 'local',
    destinationPath: options.destinationPath,
    schedule: '0 3 * * *',
    enabled: false,
    enableEncryption: false,
    enableDedup: false,
    deleteExtraneous: false,
    enableVersioning: false,
    enableFileRetention: false,
  };
}

describe('40 docker volume on a remote Docker endpoint', () => {
  test(
    'P0-11/P1-07: volume backup, restore to a new volume and back onto the original',
    async () => {
      const id = uniqueSuffix();
      const volume = `lbt-g4-vol-${id}`;
      const restoredVolume = `lbt-g4-vol-restored-${id}`;
      const destination = `/backups/g4-vol-${id}`;
      cleanup.volumes.push(volume, restoredVolume);

      await dockerVolumeCreate(volume);
      await seedDockerVolume(volume);
      const before = await dockerVolumeManifest(volume);
      expect(before.length).toBeGreaterThanOrEqual(15);
      expect(before.find((entry) => entry.path === 'run.sh')?.mode).toBe('755');
      expect(before.find((entry) => entry.path === 'secret.txt')?.mode).toBe('600');
      expect(before.find((entry) => entry.path === 'link-to-deep')?.type).toBe('symlink');

      const config = await lb.createBackup(
        volumeConfig({ name: `g4-vol-${id}`, volume, destinationPath: destination })
      );
      cleanup.configIds.push(config.id);

      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');
      expect(run.artifactPath).toBe(`${destination}/${volume}.tar.gz`);
      expect(await pathExists(SERVICES.lb, `${destination}/${volume}.tar.gz`)).toBe(true);
      // Archive runs record a single file whose size is the landed archive.
      expect(Number(run.fileCount)).toBe(1);
      expect(Number(run.totalSize)).toBeGreaterThan(0);
      expect(Number(run.transferredSize)).toBeGreaterThan(0);

      // P1-07: restore into a brand-new volume.
      const restored = await lb.restore(run.id, {
        volumeName: restoredVolume,
        allowRetarget: true,
      });
      expect(restored.success).toBe(true);
      expect(restored.volumeName).toBe(restoredVolume);
      expect(restored.log).toContain('Restore completed successfully.');
      expect(restored.log).toContain(`Volume: ${restoredVolume}`);
      expect(await dockerVolumeExists(restoredVolume)).toBe(true);

      const restoredManifest = await dockerVolumeManifest(restoredVolume);
      compareManifests(
        before,
        restoredManifest,
        `restored volume ${restoredVolume} vs original ${volume}`
      );

      // The original volume is untouched by a restore into another name.
      compareManifests(
        before,
        await dockerVolumeManifest(volume),
        `original volume ${volume} after restoring into ${restoredVolume}`
      );

      // Restore in place: empty the volume and mutate remaining files first,
      // so every entry has to come back from the archive.
      await clearDockerVolume(volume);
      await dind(
        `docker run --rm -v ${shQuote(`${volume}:/v`)} alpine sh -c ${shQuote(
          'mkdir -p /v/nested/a/b && printf mutated > /v/nested/a/b/deep.txt'
        )}`
      );
      const mutated = await dockerVolumeManifest(volume);
      expect(mutated.find((entry) => entry.path === 'notes.txt')).toBeUndefined();

      const inPlace = await lb.restore(run.id, { allowRetarget: true });
      expect(inPlace.success).toBe(true);
      expect(inPlace.volumeName).toBe(volume);
      compareManifests(
        before,
        await dockerVolumeManifest(volume),
        `in-place restore of volume ${volume}`
      );
    },
    TEST_TIMEOUT_MS
  );

  test(
    'P0-12: a missing volume fails the run and is not created as a side effect',
    async () => {
      const id = uniqueSuffix();
      const volume = `lbt-g4-vol-missing-${id}`;
      const destination = `/backups/g4-vol-missing-${id}`;
      cleanup.volumes.push(volume);

      const config = await lb.createBackup(
        volumeConfig({ name: `g4-vol-missing-${id}`, volume, destinationPath: destination })
      );
      cleanup.configIds.push(config.id);

      const failure = await runExpectingFailure(lb, config.id);
      const expected = `Docker volume "${volume}" was not found`;
      expect(failure.message).toContain(expected);
      // The host label is the configured server name, not a bare hostname.
      expect(failure.message).toContain(serverName);
      expect(String(failure.entry.errorMessage ?? '')).toContain(expected);
      expect(failure.entry.artifactPath ?? null).toBeNull();

      // The run must not have created the volume (docker run -v auto-create
      // hazard) nor landed an artifact.
      expect(await dockerVolumeExists(volume)).toBe(false);
      expect(await pathExists(SERVICES.lb, `${destination}/${volume}.tar.gz`)).toBe(false);
    },
    TEST_TIMEOUT_MS
  );
});
