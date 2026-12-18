/**
 * P2-01: Docker volume "local" source. LazyBackup runs inside the `lb`
 * container but its Docker CLI points at the shared `dind` daemon; because
 * `lb` and `dind` mount the same named volume at /tmp, the alpine packer writes
 * the tar where the daemon sees it and the artifact can be landed.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { compareManifests } from '../src/lib/assert';
import {
  RUN_TIMEOUT_MS,
  TEST_TIMEOUT_MS,
  dockerVolumeCreate,
  dockerVolumeExists,
  dockerVolumeManifest,
  dockerVolumeRemove,
  removeCreatedResources,
  seedDockerVolume,
  uniqueSuffix,
} from '../src/lib/docker-db';
import { SERVICES } from '../src/lib/env';
import { pathExists } from '../src/lib/fixtures';
import { LbClient } from '../src/lib/lb';

let lb: LbClient;

const cleanup: {
  configIds: string[];
  serverIds: string[];
  sshKeyIds: string[];
  volumes: string[];
} = { configIds: [], serverIds: [], sshKeyIds: [], volumes: [] };

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
}, TEST_TIMEOUT_MS);

afterAll(async () => {
  for (const volume of cleanup.volumes) {
    await dockerVolumeRemove(volume).catch(() => undefined);
  }
  await removeCreatedResources(lb, cleanup);
}, TEST_TIMEOUT_MS);

describe('41 docker volume on the LazyBackup host', () => {
  test(
    'P2-01: local volume backup and restore (host Docker CLI → dind)',
    async () => {
      const id = uniqueSuffix();
      const volume = `lbt-g4-lvol-${id}`;
      const restoredVolume = `lbt-g4-lvol-restored-${id}`;
      const destination = `/backups/g4-lvol-${id}`;
      cleanup.volumes.push(volume, restoredVolume);

      await dockerVolumeCreate(volume);
      await seedDockerVolume(volume);
      const before = await dockerVolumeManifest(volume);
      expect(before.length).toBeGreaterThanOrEqual(15);

      // The local Docker inventory must see the daemon-backed volume.
      const volumesRes = await lb.get<{ volumes: string[] }>('/api/docker/volumes');
      expect(volumesRes.data.volumes).toContain(volume);

      const config = await lb.createBackup({
        name: `g4-lvol-${id}`,
        sourceKind: 'local',
        sourceType: 'docker_volume',
        sourcePath: volume,
        destinationKind: 'local',
        destinationPath: destination,
        schedule: '0 3 * * *',
        enabled: false,
        enableEncryption: false,
        enableDedup: false,
        deleteExtraneous: false,
        enableVersioning: false,
        enableFileRetention: false,
      });
      cleanup.configIds.push(config.id);

      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');
      expect(run.artifactPath).toBe(`${destination}/${volume}.tar.gz`);
      expect(run.logOutput ?? '').toContain(`Volume: ${volume}`);
      expect(await pathExists(SERVICES.lb, `${destination}/${volume}.tar.gz`)).toBe(true);

      const restored = await lb.restore(run.id, {
        volumeName: restoredVolume,
        allowRetarget: true,
      });
      expect(restored.success).toBe(true);
      expect(restored.volumeName).toBe(restoredVolume);
      expect(await dockerVolumeExists(restoredVolume)).toBe(true);
      compareManifests(
        before,
        await dockerVolumeManifest(restoredVolume),
        `restored local volume ${restoredVolume} vs original ${volume}`
      );

      // In-place restore after emptying the volume.
      await dockerVolumeRemove(volume);
      await dockerVolumeCreate(volume);
      const inPlace = await lb.restore(run.id, { allowRetarget: true });
      expect(inPlace.volumeName).toBe(volume);
      compareManifests(
        before,
        await dockerVolumeManifest(volume),
        `in-place restore of local volume ${volume}`
      );
    },
    TEST_TIMEOUT_MS
  );
});
