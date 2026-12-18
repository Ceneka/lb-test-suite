/**
 * v0.8 / A1 — superseded artifacts on non-versioned destinations.
 *
 * A Docker-volume backup without versioning writes a fixed
 * `<volume>.tar.gz`; a second run overwrites those bytes. The first history
 * row is therefore marked `artifactRemoved` with "Replaced by a newer run",
 * and its restore/download are refused instead of silently returning the
 * newer run's data. The newest run still restores.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { compareManifests } from '../src/lib/assert';
import {
  RUN_TIMEOUT_MS,
  TEST_TIMEOUT_MS,
  clearDockerVolume,
  dockerVolumeCreate,
  dockerVolumeManifest,
  dockerVolumeRemove,
  seedDockerVolume,
  uniqueSuffix,
} from '../src/lib/docker-db';
import { LbApiError, LbClient } from '../src/lib/lb';

const ARTIFACT_REMOVED_BY_NEWER_RUN = 'Replaced by a newer run';

let lb: LbClient;
let volume = '';
let destination = '';
let configId = '';

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  const id = uniqueSuffix();
  volume = `lbt-a1-vol-${id}`;
  destination = `/backups/a1-supersede-${id}`;
  await dockerVolumeCreate(volume);
  await seedDockerVolume(volume);

  const config = await lb.createBackup({
    name: `a1-supersede-${id}`,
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
  configId = config.id;
}, TEST_TIMEOUT_MS);

afterAll(async () => {
  await lb.del(`/api/backups/${configId}`, { allowError: true });
  await dockerVolumeRemove(volume).catch(() => undefined);
}, TEST_TIMEOUT_MS);

describe('87 superseded artifacts', () => {
  test(
    'the older run of a non-versioned volume is marked replaced and cannot be restored',
    async () => {
      const expectedArtifact = `${destination}/${volume}.tar.gz`;
      const before = await dockerVolumeManifest(volume);

      const first = await lb.runBackupToCompletion(configId, { timeoutMs: RUN_TIMEOUT_MS });
      expect(first.status).toBe('success');
      expect(first.artifactPath).toBe(expectedArtifact);

      const second = await lb.runBackupToCompletion(configId, { timeoutMs: RUN_TIMEOUT_MS });
      expect(second.status).toBe('success');
      expect(second.artifactPath).toBe(expectedArtifact);
      expect(second.id).not.toBe(first.id);

      // The older row now points at bytes the newer run replaced.
      const firstAfter = await lb.getHistory(first.id);
      expect(firstAfter.artifactRemoved).toBe(true);
      expect(firstAfter.artifactRemovedReason).toBe(ARTIFACT_REMOVED_BY_NEWER_RUN);
      const secondAfter = await lb.getHistory(second.id);
      expect(secondAfter.artifactRemoved ?? false).toBe(false);

      // Restoring the superseded run is refused with the reason.
      const refusedRestore = await lb.post<{ error?: string }>(
        `/api/history/${first.id}/restore?wait=1`,
        { confirm: true, volumeName: volume, allowRetarget: false },
        { allowError: true }
      );
      expect(refusedRestore.status).toBe(400);
      expect(String(refusedRestore.data.error ?? '')).toContain(
        `no longer available: ${ARTIFACT_REMOVED_BY_NEWER_RUN}`
      );

      // …and so is downloading it.
      let downloadError: LbApiError | null = null;
      try {
        await lb.download(first.id);
      } catch (error) {
        if (!(error instanceof LbApiError)) throw error;
        downloadError = error;
      }
      expect(downloadError, 'downloading a superseded artifact must fail').not.toBeNull();
      expect(downloadError!.status).toBe(400);
      expect(String((downloadError!.body as { error?: string }).error ?? '')).toContain(
        ARTIFACT_REMOVED_BY_NEWER_RUN
      );

      // The newest run still restores: empty the volume and load it back.
      await clearDockerVolume(volume);
      expect(await dockerVolumeManifest(volume)).toHaveLength(0);
      const restored = await lb.restore(second.id, {
        volumeName: volume,
        allowRetarget: false,
      });
      expect(restored.success).toBe(true);
      expect(restored.volumeName).toBe(volume);
      compareManifests(
        before,
        await dockerVolumeManifest(volume),
        `restore of the newest run ${second.id}`
      );
    },
    TEST_TIMEOUT_MS
  );
});
