/**
 * 195 — A2: stop containers while backing up a path/Docker volume and always
 * start them again.
 *
 * Every throwaway container runs inside the suite's `dind` (via ssh-docker),
 * never on the host Docker:
 * - volume backup of a running app over SSH stops it during the transfer,
 *   starts it again, and the restored volume matches;
 * - a failing destination, a user cancel and the per-run time limit all leave
 *   it running;
 * - two overlapping backups sharing a container start it only after the last;
 * - killing the LazyBackup container (`docker kill`) and starting it again
 *   brings the app container back at startup;
 * - an AutoRemove container is refused before anything is stopped and stays up;
 * - the SSH host briefly unreachable at the end (upload done, start retried)
 *   still gets it started;
 * - when the SSH host stays unreachable past the retries the run succeeds with
 *   a warning and the `backup.containers_not_started` webhook fires.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { compareManifests } from '../src/lib/assert';
import {
  clearWebhookRequests,
  readWebhookRequests,
  restoreSettings,
  setSettings,
  sleep,
  snapshotSettings,
  uniqueSuffix,
  waitFor,
  waitForRunTerminal,
  webhookUrl,
  type WebhookRequest,
} from '../src/lib/auth-notify';
import {
  createTestServer,
  dind,
  dockerVolumeCreate,
  dockerVolumeManifest,
  dockerVolumeRemove,
  seedDockerVolume,
} from '../src/lib/docker-db';
import {
  LB_PASSWORD,
  SERVICES,
  clearBaseUrlCache,
  compose,
  execInService,
  projectName,
  shQuote,
} from '../src/lib/env';
import { writeTextFile } from '../src/lib/fixtures';
import { LbClient, type HistoryEntry, type LbResponse } from '../src/lib/lb';
import { waitForContainerHealthy } from '../src/lib/recovery';
import { createRootServer } from '../src/lib/server-paths';

const execFileAsync = promisify(execFile);
const TIMEOUT = 600_000;

let lb: LbClient;
let id = '';
let sourceServerId = '';
let sourceKeyId = '';
let destServerId = '';
let destKeyId = '';
let settingsSnapshot: Awaited<ReturnType<typeof snapshotSettings>> = {};
const configIds: string[] = [];
const sshDirs: string[] = [];
const sshHostDirs: string[] = [];
const hostFiles: string[] = [];
const appContainers: string[] = [];
const dindVolumes: string[] = [];

function parseBody(request: WebhookRequest): Record<string, unknown> {
  try {
    return JSON.parse(request.body) as Record<string, unknown>;
  } catch {
    return {};
  }
}

async function containerRunning(name: string): Promise<boolean> {
  const res = await dind(`docker inspect -f '{{.State.Running}}' ${shQuote(name)}`, {
    allowFailure: true,
  });
  return res.code === 0 && res.stdout.trim() === 'true';
}

async function containerStartedAt(name: string): Promise<string> {
  const res = await dind(`docker inspect -f '{{.State.StartedAt}}' ${shQuote(name)}`);
  return res.stdout.trim();
}

async function makeApp(options: {
  volume: string;
  container: string;
  autoRemove?: boolean;
  randomBytes?: number;
}): Promise<void> {
  dindVolumes.push(options.volume);
  appContainers.push(options.container);
  await dockerVolumeCreate(options.volume);
  await seedDockerVolume(options.volume);
  if (options.randomBytes && options.randomBytes > 0) {
    await dind(
      `docker run --rm -v ${shQuote(`${options.volume}:/v`)} alpine sh -c ${shQuote(
        `head -c ${options.randomBytes} /dev/urandom >/v/big-random.bin`
      )}`
    );
  }
  await dind(
    `docker run -d ${options.autoRemove ? '--rm ' : ''}--name ${shQuote(
      options.container
    )} -v ${shQuote(`${options.volume}:/data`)} alpine sh -c 'sleep 900'`
  );
  expect(await containerRunning(options.container)).toBe(true);
}

function backupBody(options: {
  label: string;
  volume: string;
  destinationDir: string;
  bandwidthLimitKbps?: number;
  runTimeoutMinutes?: number;
  destinationLocalPath?: string;
}): Record<string, unknown> {
  if (options.destinationDir) sshDirs.push(options.destinationDir);
  return {
    name: `a2-${options.label}-${id}`,
    sourceKind: 'server',
    serverId: sourceServerId,
    sourceType: 'docker_volume',
    sourcePath: options.volume,
    stopContainers: null,
    stopVolumeContainers: true,
    destinationKind: options.destinationLocalPath ? 'local' : 'server',
    destinationServerId: options.destinationLocalPath ? null : destServerId,
    destinationPath: options.destinationLocalPath ?? options.destinationDir,
    schedule: '0 3 * * *',
    enabled: false,
    enableEncryption: false,
    enableDedup: false,
    deleteExtraneous: false,
    enableVersioning: false,
    enableFileRetention: false,
    ...(options.bandwidthLimitKbps !== undefined
      ? { bandwidthLimitKbps: options.bandwidthLimitKbps }
      : {}),
    ...(options.runTimeoutMinutes !== undefined
      ? { runTimeoutMinutes: options.runTimeoutMinutes }
      : {}),
  };
}

function pathBackupBody(options: {
  label: string;
  sourcePath: string;
  container: string;
  destinationDir?: string;
  destinationLocalPath?: string;
  bandwidthLimitKbps?: number;
}): Record<string, unknown> {
  if (options.destinationDir) sshDirs.push(options.destinationDir);
  return {
    name: `a2-path-${options.label}-${id}`,
    sourceKind: 'server',
    serverId: sourceServerId,
    sourceType: 'path',
    sourcePath: options.sourcePath,
    stopContainers: [options.container],
    stopVolumeContainers: false,
    destinationKind: options.destinationLocalPath ? 'local' : 'server',
    destinationServerId: options.destinationLocalPath ? null : destServerId,
    destinationPath: options.destinationLocalPath ?? options.destinationDir,
    schedule: '0 3 * * *',
    enabled: false,
    enableEncryption: false,
    enableDedup: false,
    deleteExtraneous: false,
    enableVersioning: false,
    enableFileRetention: false,
    ...(options.bandwidthLimitKbps !== undefined
      ? { bandwidthLimitKbps: options.bandwidthLimitKbps }
      : {}),
  };
}

async function observeRun(
  historyId: string,
  container: string,
  timeoutMs: number
): Promise<{ entry: HistoryEntry; sawStopped: boolean }> {
  let sawStopped = false;
  let lastCheck = 0;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const entry = await lb.getHistory(historyId).catch(() => null);
    if (Date.now() - lastCheck > 500) {
      lastCheck = Date.now();
      const running = await containerRunning(container).catch(() => true);
      if (!running) sawStopped = true;
    }
    if (entry && entry.status !== 'running') {
      // One last check after the row settled (container release happens first).
      if (!(await containerRunning(container).catch(() => true))) sawStopped = true;
      return { entry, sawStopped };
    }
    await sleep(150);
  }
  throw new Error(`run ${historyId} did not settle within ${timeoutMs}ms`);
}

async function waitUntilStopped(container: string, timeoutMs = 30_000): Promise<void> {
  await waitFor(async () => !(await containerRunning(container)), {
    timeoutMs,
    intervalMs: 100,
    label: `container ${container} to be stopped`,
  });
}

async function cancelWhenActive(historyId: string): Promise<LbResponse> {
  const deadline = Date.now() + 20_000;
  let last: LbResponse | null = null;
  while (Date.now() < deadline) {
    const response = await lb.post(`/api/history/${historyId}/cancel`, undefined, {
      allowError: true,
    });
    if (response.status === 200) return response;
    if (response.status !== 404) {
      throw new Error(`cancel answered ${response.status}: ${response.text.slice(0, 300)}`);
    }
    last = response;
    await sleep(200);
  }
  throw new Error(`run ${historyId} never became cancellable: ${last?.text ?? ''}`);
}

async function waitForPartialFile(destDir: string, timeoutMs = 30_000): Promise<void> {
  // rsync writes its own hidden temp file inside the destination directory
  // while the upload is in flight (the final .partial name only appears at
  // the end), so any file there means the source volume was already read.
  await waitFor(
    async () => {
      const res = await execInService(
        SERVICES.sshA,
        `if [ -d ${shQuote(destDir)} ]; then find ${shQuote(destDir)} -maxdepth 1 -type f | head -1; fi`,
        { allowFailure: true }
      );
      return res.stdout.trim().length > 0;
    },
    { timeoutMs, intervalMs: 150, label: `upload activity in ${destDir}` }
  );
}

async function waitForFinalArtifact(destDir: string, timeoutMs = 60_000): Promise<void> {
  await waitFor(
    async () => {
      const res = await execInService(
        SERVICES.sshA,
        `if [ -d ${shQuote(destDir)} ]; then find ${shQuote(destDir)} -maxdepth 1 -type f \\( -name '*.tar.gz' -o -name '*.chunks.json' \\) | head -1; fi`,
        { allowFailure: true }
      );
      return res.stdout.trim().length > 0;
    },
    { timeoutMs, intervalMs: 200, label: `final artifact in ${destDir}` }
  );
}

async function sshDockerContainerId(): Promise<string> {
  const ps = await compose(['ps', '-aq', 'ssh-docker']);
  const containerId = ps.stdout.trim().split(/\s+/)[0];
  if (!containerId) throw new Error('ssh-docker container not found');
  return containerId;
}

async function stopSshDocker(): Promise<void> {
  const containerId = await sshDockerContainerId();
  const inspect = await execFileAsync('docker', [
    'inspect',
    '-f',
    '{{index .Config.Labels "com.docker.compose.project"}}',
    containerId,
  ]);
  if (inspect.stdout.trim() !== projectName()) {
    throw new Error(`Refusing to stop ssh-docker of another project: ${inspect.stdout.trim()}`);
  }
  await compose(['stop', 'ssh-docker']);
}

async function startSshDocker(): Promise<void> {
  await compose(['start', 'ssh-docker']);
  await waitForContainerHealthy('ssh-docker', 60_000);
}

async function lbContainerId(): Promise<string> {
  const ps = await compose(['ps', '-aq', 'lb']);
  const containerId = ps.stdout.trim().split(/\s+/)[0];
  if (!containerId) throw new Error('lb container not found');
  return containerId;
}

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  id = uniqueSuffix();

  const source = await createTestServer(lb, {
    name: `a2-src-${id}`,
    host: SERVICES.sshDocker,
  });
  sourceServerId = source.serverId;
  sourceKeyId = source.sshKeyId;
  const probe = await lb.testServer(sourceServerId);
  expect(probe.success, probe.message ?? '').toBe(true);
  expect(probe.dockerAvailable).toBe(true);

  const dest = await createRootServer(lb, SERVICES.sshA, 'a2-dst');
  destServerId = dest.serverId;
  destKeyId = dest.keyId;

  settingsSnapshot = await snapshotSettings(lb, [
    'failureWebhookUrl',
    'failureWebhookMethod',
    'failureWebhookHeaders',
    'failureWebhookBody',
  ]);
  await clearWebhookRequests();
}, 180_000);

afterAll(async () => {
  // Make sure ssh-docker and the shared lb are running again even after a failure.
  await startSshDocker().catch(() => undefined);
  for (const name of appContainers) {
    await dind(`docker rm -f ${shQuote(name)}`, { allowFailure: true }).catch(() => undefined);
  }
  for (const volume of dindVolumes) {
    await dockerVolumeRemove(volume).catch(() => undefined);
  }
  for (const configId of configIds) {
    await lb.del(`/api/backups/${configId}`, { allowError: true }).catch(() => undefined);
  }
  if (sourceServerId) await lb.del(`/api/servers/${sourceServerId}`, { allowError: true }).catch(() => undefined);
  if (sourceKeyId) await lb.del(`/api/ssh-keys/${sourceKeyId}`, { allowError: true }).catch(() => undefined);
  if (destServerId) await lb.del(`/api/servers/${destServerId}`, { allowError: true }).catch(() => undefined);
  if (destKeyId) await lb.del(`/api/ssh-keys/${destKeyId}`, { allowError: true }).catch(() => undefined);
  await restoreSettings(lb, settingsSnapshot).catch(() => undefined);
  for (const dir of sshDirs) {
    await execInService(SERVICES.sshA, `rm -rf ${shQuote(dir)}`, { allowFailure: true }).catch(() => undefined);
  }
  for (const dir of sshHostDirs) {
    await execInService(SERVICES.sshDocker, `rm -rf ${shQuote(dir)}`, { allowFailure: true }).catch(() => undefined);
  }
  for (const file of hostFiles) {
    await execInService(SERVICES.lb, `rm -f ${shQuote(file)}`, { allowFailure: true }).catch(() => undefined);
  }
  await clearWebhookRequests().catch(() => undefined);
}, 180_000);

describe('195 stop containers during backups (A2)', () => {
  test(
    'volume backup of a running app over SSH stops it, restarts it and restores byte for byte',
    async () => {
      const volume = `lbt-a2-vol1-${id}`;
      const app = `lbt-a2-app1-${id}`;
      const restored = `lbt-a2-rest1-${id}`;
      dindVolumes.push(restored);
      await makeApp({ volume, container: app, randomBytes: 160 * 1024 });
      const before = await dockerVolumeManifest(volume);

      const config = await lb.createBackup(
        backupBody({
          label: 'success',
          volume,
          destinationDir: `/data/a2-dst-success-${id}`,
          bandwidthLimitKbps: 64,
        })
      );
      configIds.push(config.id);
      const historyId = await lb.runBackup(config.id);
      const { entry, sawStopped } = await observeRun(historyId, app, 120_000);
      expect(entry.status).toBe('success');
      expect(sawStopped, 'container must be stopped while the volume is copied').toBe(true);
      expect(await containerRunning(app), 'container must be started again').toBe(true);
      const log = entry.logOutput ?? '';
      expect(log).toContain(`Stopping container ${app}`);
      expect(log).toContain(`Stopped container ${app}`);
      expect(log).toContain(`Started container ${app}`);

      const restoredRun = await lb.restore(entry.id, {
        volumeName: restored,
        allowRetarget: true,
      });
      expect(restoredRun.success).toBe(true);
      compareManifests(before, await dockerVolumeManifest(restored), 'restored volume');
    },
    TIMEOUT
  );

  test(
    'path backup on the SSH Docker host stops its configured container, restarts it and copies the files',
    async () => {
      const volume = `lbt-a2-pathvol-${id}`;
      const app = `lbt-a2-pathapp-${id}`;
      await makeApp({ volume, container: app });
      const pathDir = `/data/a2-path-${id}`;
      sshHostDirs.push(pathDir);
      await execInService(
        SERVICES.sshDocker,
        `mkdir -p ${shQuote(pathDir)} && printf 'hello a2 path\\n' > ${shQuote(
          `${pathDir}/note.txt`
        )} && head -c 393216 /dev/urandom > ${shQuote(`${pathDir}/random.bin`)}`
      );
      const sourceHash = (
        await execInService(
          SERVICES.sshDocker,
          `sha256sum ${shQuote(`${pathDir}/random.bin`)} | cut -d' ' -f1`
        )
      ).stdout.trim();
      expect(sourceHash).toMatch(/^[0-9a-f]{64}$/);

      const destinationDir = `/data/a2-dst-path-${id}`;
      const config = await lb.createBackup(
        pathBackupBody({
          label: 'success',
          sourcePath: pathDir,
          container: app,
          destinationDir,
          bandwidthLimitKbps: 48,
        })
      );
      configIds.push(config.id);
      const historyId = await lb.runBackup(config.id);
      const { entry, sawStopped } = await observeRun(historyId, app, 120_000);
      expect(entry.status).toBe('success');
      expect(sawStopped, 'container must be stopped while the path is copied').toBe(true);
      expect(await containerRunning(app), 'container must be started again').toBe(true);
      const log = entry.logOutput ?? '';
      expect(log).toContain(`Stopping container ${app}`);
      expect(log).toContain(`Stopped container ${app}`);
      expect(log).toContain(`Started container ${app}`);

      const destHash = (
        await execInService(
          SERVICES.sshA,
          `sha256sum ${shQuote(`${destinationDir}/random.bin`)} | cut -d' ' -f1`
        )
      ).stdout.trim();
      expect(destHash).toBe(sourceHash);
      expect(
        (await execInService(SERVICES.sshA, `cat ${shQuote(`${destinationDir}/note.txt`)}`)).stdout
      ).toBe('hello a2 path\n');
    },
    TIMEOUT
  );

  test(
    'failed path backup on the SSH Docker host still starts its configured container again',
    async () => {
      const volume = `lbt-a2-pathfailvol-${id}`;
      const app = `lbt-a2-pathfailapp-${id}`;
      await makeApp({ volume, container: app });
      const pathDir = `/data/a2-pathfail-${id}`;
      sshHostDirs.push(pathDir);
      await execInService(
        SERVICES.sshDocker,
        `mkdir -p ${shQuote(pathDir)} && printf 'data\\n' > ${shQuote(`${pathDir}/file.txt`)}`
      );
      const blocker = `/backups/a2-path-blocker-${id}`;
      hostFiles.push(blocker);
      await writeTextFile(SERVICES.lb, blocker, 'not a directory\n');

      const config = await lb.createBackup(
        pathBackupBody({
          label: 'fail-dest',
          sourcePath: pathDir,
          container: app,
          destinationLocalPath: `${blocker}/sub`,
        })
      );
      configIds.push(config.id);
      const failed = await waitForRunTerminal(lb, await lb.runBackup(config.id), {
        timeoutMs: 120_000,
      });
      expect(failed.status).toBe('failed');
      const log = failed.logOutput ?? '';
      expect(log).toContain(`Stopped container ${app}`);
      expect(log).toContain(`Started container ${app}`);
      expect(await containerRunning(app), 'failed path run must still start the container').toBe(
        true
      );
    },
    180_000
  );

  test(
    'failing destination leaves the container running',
    async () => {
      const volume = `lbt-a2-volfail-${id}`;
      const app = `lbt-a2-appfail-${id}`;
      await makeApp({ volume, container: app });
      const blocker = `/backups/a2-blocker-${id}`;
      const blockedTarget = `${blocker}/sub`;
      hostFiles.push(blocker);
      await writeTextFile(SERVICES.lb, blocker, 'not a directory\n');

      const config = await lb.createBackup(
        backupBody({
          label: 'fail-dest',
          volume,
          destinationDir: '',
          destinationLocalPath: blockedTarget,
        })
      );
      configIds.push(config.id);
      const failed = await waitForRunTerminal(lb, await lb.runBackup(config.id), {
        timeoutMs: 120_000,
      });
      expect(failed.status).toBe('failed');
      expect(failed.logOutput ?? '').toContain(`Stopped container ${app}`);
      expect(await containerRunning(app), 'failed run must still start the container').toBe(true);
    },
    180_000
  );

  test(
    'user cancel leaves the container running',
    async () => {
      const volume = `lbt-a2-volcancel-${id}`;
      const app = `lbt-a2-appcancel-${id}`;
      await makeApp({ volume, container: app, randomBytes: 128 * 1024 });
      const config = await lb.createBackup(
        backupBody({
          label: 'cancel',
          volume,
          destinationDir: `/data/a2-dst-cancel-${id}`,
          bandwidthLimitKbps: 32,
        })
      );
      configIds.push(config.id);
      const historyId = await lb.runBackup(config.id);
      await waitUntilStopped(app);
      const cancelled = await cancelWhenActive(historyId);
      expect(cancelled.status).toBe(200);
      const run = await waitForRunTerminal(lb, historyId, { timeoutMs: 120_000 });
      expect(run.status).toBe('failed');
      expect(run.errorMessage).toBe('Cancelled by user');
      await waitFor(async () => containerRunning(app), {
        timeoutMs: 15_000,
        intervalMs: 200,
        label: 'container started after cancel',
      });
    },
    180_000
  );

  test(
    'run time limit leaves the container running',
    async () => {
      const volume = `lbt-a2-voltimeout-${id}`;
      const app = `lbt-a2-apptimeout-${id}`;
      await makeApp({ volume, container: app, randomBytes: 3 * 1024 * 1024 });
      const config = await lb.createBackup(
        backupBody({
          label: 'timeout',
          volume,
          destinationDir: `/data/a2-dst-timeout-${id}`,
          bandwidthLimitKbps: 40,
          runTimeoutMinutes: 1,
        })
      );
      configIds.push(config.id);
      const startedAt = Date.now();
      const historyId = await lb.runBackup(config.id);
      const { entry, sawStopped } = await observeRun(historyId, app, 140_000);
      expect(entry.status).toBe('failed');
      expect(entry.errorMessage).toBe('Cancelled: run exceeded its time limit of 1 min');
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(55_000);
      expect(sawStopped).toBe(true);
      expect(await containerRunning(app), 'time-limit run must still start the container').toBe(
        true
      );
    },
    240_000
  );

  test(
    'two overlapping backups sharing a container start it only after the last one',
    async () => {
      const volume = `lbt-a2-volshare-${id}`;
      const app = `lbt-a2-appshare-${id}`;
      await makeApp({ volume, container: app, randomBytes: 160 * 1024 });
      const config1 = await lb.createBackup(
        backupBody({
          label: 'share1',
          volume,
          destinationDir: `/data/a2-dst-share1-${id}`,
          bandwidthLimitKbps: 48,
        })
      );
      // The second run is much slower so it is still holding the container
      // when the first one finishes (no race with a fast release).
      const config2 = await lb.createBackup(
        backupBody({
          label: 'share2',
          volume,
          destinationDir: `/data/a2-dst-share2-${id}`,
          bandwidthLimitKbps: 16,
        })
      );
      configIds.push(config1.id, config2.id);

      const run1 = await lb.runBackup(config1.id);
      await waitUntilStopped(app);
      await sleep(300);
      const run2 = await lb.runBackup(config2.id);

      // The second run joins the hold instead of stopping a second time.
      await waitFor(
        async () => {
          const history = await lb.getHistory(run2).catch(() => null);
          return (history?.logOutput ?? '').includes('held by another backup');
        },
        { timeoutMs: 20_000, intervalMs: 200, label: 'second run to log the shared hold' }
      );

      const first = await waitForRunTerminal(lb, run1, { timeoutMs: 120_000 });
      expect(first.status).toBe('success');
      const secondDuring = await lb.getHistory(run2);
      expect(secondDuring.status, 'second run should still be running').toBe('running');
      expect(
        await containerRunning(app),
        'container must stay stopped while the second backup still holds it'
      ).toBe(false);

      const second = await waitForRunTerminal(lb, run2, { timeoutMs: 120_000 });
      expect(second.status).toBe('success');
      expect(second.logOutput ?? '').toContain('held by another backup');
      expect(await containerRunning(app), 'container starts after the last hold ends').toBe(true);
    },
    240_000
  );

  test(
    'killing the LazyBackup container mid-run and starting it again brings the app container back',
    async () => {
      const volume = `lbt-a2-volkill-${id}`;
      const app = `lbt-a2-appkill-${id}`;
      await makeApp({ volume, container: app, randomBytes: 200 * 1024 });
      const config = await lb.createBackup(
        backupBody({
          label: 'kill',
          volume,
          destinationDir: `/data/a2-dst-kill-${id}`,
          bandwidthLimitKbps: 32,
        })
      );
      configIds.push(config.id);

      const historyId = await lb.runBackup(config.id);
      await waitUntilStopped(app);
      const containerId = await lbContainerId();
      await execFileAsync('docker', ['kill', containerId]);

      await waitFor(
        async () => {
          const res = await execFileAsync('docker', [
            'inspect',
            '-f',
            '{{.State.Status}}',
            containerId,
          ]).catch(() => ({ stdout: '' }));
          return res.stdout.trim() === 'exited';
        },
        { timeoutMs: 20_000, intervalMs: 200, label: 'lb container to stop after docker kill' }
      );
      await compose(['start', 'lb']);
      // Docker may bind a fresh ephemeral host port when the container starts again.
      clearBaseUrlCache('lb');
      const restarted = await LbClient.create('lb');
      await waitFor(
        async () => {
          try {
            const res = await fetch(`${restarted.baseUrl}/api/health`);
            return res.ok;
          } catch {
            return false;
          }
        },
        { timeoutMs: 120_000, intervalMs: 500, label: 'lb to answer health after restart' }
      );
      await restarted.bootstrap();
      lb = restarted;

      await waitFor(async () => containerRunning(app), {
        timeoutMs: 60_000,
        intervalMs: 500,
        label: 'startup recovery to start the app container',
      });
      const run = await lb.getHistory(historyId);
      expect(run.status).toBe('failed');
    },
    240_000
  );

  test(
    'an AutoRemove container is refused before stopping anything and stays up',
    async () => {
      const volume = `lbt-a2-volrm-${id}`;
      const app = `lbt-a2-apprm-${id}`;
      await makeApp({ volume, container: app, autoRemove: true });
      const startedAt = await containerStartedAt(app);
      const config = await lb.createBackup(
        backupBody({
          label: 'autoremove',
          volume,
          destinationDir: `/data/a2-dst-autoremove-${id}`,
        })
      );
      configIds.push(config.id);

      const failed = await waitForRunTerminal(lb, await lb.runBackup(config.id), {
        timeoutMs: 60_000,
      });
      expect(failed.status).toBe('failed');
      const detail = `${failed.errorMessage ?? ''}\n${failed.logOutput ?? ''}`;
      expect(detail).toContain('AutoRemove');
      expect(detail).toContain(app);
      expect(detail).not.toContain(`Stopping container ${app}`);
      expect(await containerRunning(app), 'AutoRemove container must stay running').toBe(true);
      expect(await containerStartedAt(app), 'container must not have been restarted').toBe(
        startedAt
      );
    },
    120_000
  );

  test(
    'SSH host briefly unreachable at the end still gets the container started',
    async () => {
      const volume = `lbt-a2-volssh-${id}`;
      const app = `lbt-a2-appssh-${id}`;
      await makeApp({ volume, container: app });
      const destDir = `/data/a2-dst-ssh-${id}`;
      const config = await lb.createBackup(
        backupBody({
          label: 'ssh-brief',
          volume,
          destinationDir: destDir,
          bandwidthLimitKbps: 32,
        })
      );
      configIds.push(config.id);
      const historyId = await lb.runBackup(config.id);
      await waitUntilStopped(app);
      // The partial upload file means the source volume was already read.
      await waitForPartialFile(destDir);
      await stopSshDocker();
      await waitForFinalArtifact(destDir);
      // Let the first start attempt fail, then bring the SSH host back for a retry.
      await sleep(800);
      await startSshDocker();
      const run = await waitForRunTerminal(lb, historyId, { timeoutMs: 120_000 });
      expect(run.status).toBe('success');
      expect(run.logOutput ?? '').toContain(`Started container ${app}`);
      await waitFor(async () => containerRunning(app), {
        timeoutMs: 20_000,
        intervalMs: 300,
        label: 'container started after SSH host returns',
      });
    },
    240_000
  );

  test(
    'SSH host unreachable past the retries: success with warning and backup.containers_not_started webhook',
    async () => {
      const hookPath = `/a2-containers-webhook-${id}`;
      await setSettings(lb, {
        failureWebhookUrl: await webhookUrl(hookPath),
        failureWebhookMethod: 'POST',
        failureWebhookHeaders: '',
        failureWebhookBody: '',
      });
      await clearWebhookRequests();

      const volume = `lbt-a2-volhook-${id}`;
      const app = `lbt-a2-apphook-${id}`;
      await makeApp({ volume, container: app });
      const destDir = `/data/a2-dst-hook-${id}`;
      const config = await lb.createBackup(
        backupBody({
          label: 'ssh-down',
          volume,
          destinationDir: destDir,
          bandwidthLimitKbps: 32,
        })
      );
      configIds.push(config.id);
      try {
        const historyId = await lb.runBackup(config.id);
        await waitUntilStopped(app);
        await waitForPartialFile(destDir);
        await stopSshDocker();
        await waitForFinalArtifact(destDir);
        const run = await waitForRunTerminal(lb, historyId, { timeoutMs: 150_000 });
        expect(run.status, 'the backup data itself landed').toBe('success');
        expect(run.hasWarnings, 'start failure warning marks the run').toBe(true);
        expect(run.logOutput ?? '').toContain(`WARNING: Containers not started`);
        expect(run.logOutput ?? '').toContain(app);
        expect(await containerRunning(app), 'container is still stopped').toBe(false);

        const request = await waitFor(
          async () => {
            const logs = await readWebhookRequests();
            return logs.find(
              (entry) =>
                entry.path === hookPath &&
                parseBody(entry).event === 'backup.containers_not_started' &&
                parseBody(entry).historyId === historyId
            );
          },
          { timeoutMs: 20_000, intervalMs: 300, label: 'containers_not_started webhook' }
        );
        const payload = parseBody(request);
        expect(payload.event).toBe('backup.containers_not_started');
        expect(payload.backupName).toBe(`a2-ssh-down-${id}`);
        expect(String(payload.containers)).toContain(app);
        expect(String(payload.errorMessage)).toContain(app);
        expect(String(payload.errorMessage)).toContain('server');
      } finally {
        await startSshDocker().catch(() => undefined);
        await dind(`docker start ${shQuote(app)}`, { allowFailure: true }).catch(() => undefined);
      }
    },
    300_000
  );
});
