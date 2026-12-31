/**
 * 187 — local Docker CLI, container paths and storage-root hints.
 *
 * - The runner image has a working `docker` CLI; with the suite's dind
 *   (DOCKER_HOST on `lb`) GET /api/docker/volumes lists volumes and a local
 *   Docker-volume backup + restore still works.
 * - On a clean instance without DOCKER_HOST and without a mounted socket
 *   (`lb-nosocket`), GET /api/docker/volumes fails with the message telling
 *   the operator to mount /var/run/docker.sock.
 * - GET /api/backups/storage-root reports inContainer: true,
 *   pathOnMountedVolume true for /backups/... and false for /srv/none.
 * - Validate of a local path backup with a missing source explains that the
 *   folder is inside the LazyBackup container and must be mounted.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { compareManifests } from '../src/lib/assert';
import { uniqueSuffix } from '../src/lib/auth-notify';
import {
  dockerVolumeCreate,
  dockerVolumeManifest,
  dockerVolumeRemove,
  seedDockerVolume,
} from '../src/lib/docker-db';
import {
  SERVICES,
  execInService,
  shQuote,
} from '../src/lib/env';
import {
  REL,
  resetRelInstance,
  startRelInstance,
} from '../src/lib/instances';
import { LbClient } from '../src/lib/lb';
import { RUN_TIMEOUT_MS, TEST_TIMEOUT_MS } from '../src/lib/server-paths';

const LB = SERVICES.lb;

let lb: LbClient;
let id = '';
const configIds: string[] = [];
const volumes: string[] = [];
const cleanupDirs: string[] = [];

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  id = uniqueSuffix();
  await resetRelInstance(REL.nosocket);
}, TEST_TIMEOUT_MS);

afterAll(async () => {
  for (const configId of configIds) {
    await lb.del(`/api/backups/${configId}`, { allowError: true }).catch(() => undefined);
  }
  for (const directory of cleanupDirs) {
    await execInService(LB, `rm -rf ${shQuote(directory)}`, { allowFailure: true }).catch(
      () => undefined
    );
  }
  for (const volume of volumes) {
    await dockerVolumeRemove(volume).catch(() => undefined);
  }
  await resetRelInstance(REL.nosocket).catch(() => undefined);
}, TEST_TIMEOUT_MS);

describe('187 local Docker, storage-root and container hints', () => {
  test(
    'the runner image has docker CLI; local volumes list, back up and restore through dind',
    async () => {
      const version = await execInService(LB, 'docker --version');
      expect(version.code).toBe(0);
      expect(version.stdout).toMatch(/Docker version/i);

      const volume = `lbt-187-vol-${id}`;
      const restoredVolume = `lbt-187-restored-${id}`;
      const destination = `/backups/lbt-187-dst-${id}`;
      volumes.push(volume, restoredVolume);
      cleanupDirs.push(destination);

      await dockerVolumeCreate(volume);
      await seedDockerVolume(volume);
      const before = await dockerVolumeManifest(volume);
      expect(before.length).toBeGreaterThan(10);

      const listed = await lb.get<{ volumes: string[] }>('/api/docker/volumes');
      expect(listed.status).toBe(200);
      expect(listed.data.volumes).toContain(volume);

      const config = await lb.createBackup({
        name: `lbt-187-local-volume-${id}`,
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
      configIds.push(config.id);

      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');
      expect(run.artifactPath).toBe(`${destination}/${volume}.tar.gz`);
      expect(run.logOutput ?? '').toContain(`Volume: ${volume}`);

      const restored = await lb.restore(run.id, {
        volumeName: restoredVolume,
        allowRetarget: true,
      });
      expect(restored.success).toBe(true);
      expect(restored.volumeName).toBe(restoredVolume);
      compareManifests(
        before,
        await dockerVolumeManifest(restoredVolume),
        `restored local volume ${restoredVolume}`
      );
    },
    TEST_TIMEOUT_MS
  );

  test(
    'without DOCKER_HOST or a socket, GET /api/docker/volumes explains how to mount /var/run/docker.sock',
    async () => {
      const noSocket = await startRelInstance(REL.nosocket, { timeoutMs: 180_000 });
      await noSocket.bootstrap();
      try {
        const res = await noSocket.get<{ error?: string; code?: string }>(
          '/api/docker/volumes',
          { allowError: true }
        );
        expect(res.status).toBe(400);
        const error = String(res.data?.error ?? '');
        expect(error).toContain('/var/run/docker.sock');
        expect(error).toMatch(/mount/i);
        expect(error).toMatch(/container/i);
        expect(res.data?.code).toBe('docker_unreachable');
      } finally {
        await resetRelInstance(REL.nosocket).catch(() => undefined);
      }
    },
    TEST_TIMEOUT_MS
  );

  test(
    'storage-root reports mounted volumes and Validate explains a missing local source inside the container',
    async () => {
      const root = await lb.get<{
        storageRoot?: string;
        inContainer?: boolean;
      }>('/api/backups/storage-root');
      expect(root.status).toBe(200);
      expect(root.data.inContainer).toBe(true);

      const onVolume = await lb.get<{ pathOnMountedVolume?: boolean | null }>(
        `/api/backups/storage-root?path=${encodeURIComponent('/backups/x')}`
      );
      expect(onVolume.status).toBe(200);
      expect(onVolume.data.pathOnMountedVolume).toBe(true);

      const outside = await lb.get<{ pathOnMountedVolume?: boolean | null }>(
        `/api/backups/storage-root?path=${encodeURIComponent(`/srv/none-${id}`)}`
      );
      expect(outside.status).toBe(200);
      expect(outside.data.pathOnMountedVolume).toBe(false);

      const missingSource = `/srv/missing-lbt-187-${id}`;
      const destination = `/backups/lbt-187-validate-${id}`;
      cleanupDirs.push(destination);
      const config = await lb.createBackup({
        name: `lbt-187-validate-${id}`,
        sourceKind: 'local',
        sourceType: 'path',
        sourcePath: missingSource,
        destinationKind: 'local',
        destinationPath: destination,
        schedule: '0 3 * * *',
        enabled: false,
        enableEncryption: false,
        enableDedup: false,
        deleteExtraneous: false,
        enableVersioning: false,
        enableFileRetention: false,
        allowEmptySource: false,
      });
      configIds.push(config.id);

      const validated = await lb.post<{
        ok?: boolean;
        checks?: Array<{ id: string; status: string; message: string }>;
      }>(`/api/backups/${config.id}/validate`);
      expect(validated.status, validated.text.slice(0, 1000)).toBe(200);
      expect(validated.data.ok).toBe(false);
      const sourceCheck = validated.data.checks?.find((check) => check.id === 'source-path');
      expect(sourceCheck, JSON.stringify(validated.data.checks)).toBeDefined();
      expect(sourceCheck!.status).toBe('fail');
      expect(sourceCheck!.message).toContain(`Not accessible: ${missingSource}`);
      expect(sourceCheck!.message).toMatch(/LazyBackup container/i);
      expect(sourceCheck!.message).toMatch(/mount/i);
    },
    TEST_TIMEOUT_MS
  );
});
