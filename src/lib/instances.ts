/**
 * Private LazyBackup instances for the reliability scenarios (130–137, 152, 155).
 *
 * These scenarios stop, kill, upgrade and reconfigure a LazyBackup instance, so
 * they never touch the shared `lb` service. Each test file owns one of the
 * `lb-rel-*` compose services (declared in env/compose.yml behind the
 * `reliability` profile) with its own data/backups/source named volumes.
 *
 * Everything stays inside the compose project (`LBT_PROJECT`, default `lbt`):
 * containers are created by `docker compose --profile reliability up`, volumes
 * are declared in env/compose.yml, and `bin/lbt down` runs with the same
 * profile so containers and volumes are removed with the rest of the suite.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  compose,
  execInService,
  projectName,
  publishedPort,
  waitForHttp,
  type CommandResult,
  type ComposeOptions,
} from './env';
import { LbClient } from './lb';

const execFileAsync = promisify(execFile);

export const REL = {
  upgrade: 'lb-rel-upgrade',
  cron: 'lb-rel-cron',
  retry: 'lb-rel-retry',
  catchupOn: 'lb-rel-catchup-on',
  catchupOff: 'lb-rel-catchup-off',
  cuts: 'lb-rel-cuts',
  sched: 'lb-rel-sched',
  retention: 'lb-rel-retention',
  safety: 'lb-rel-safety',
  status: 'lb-status',
  nosocket: 'lb-nosocket',
  lan: 'lb-lan',
  reset: 'lb-reset',
} as const;

export type RelService = (typeof REL)[keyof typeof REL];

const VOLUME_KEYS: Record<RelService, string> = {
  'lb-rel-upgrade': 'rel-upgrade',
  'lb-rel-cron': 'rel-cron',
  'lb-rel-retry': 'rel-retry',
  'lb-rel-catchup-on': 'rel-catchup-on',
  'lb-rel-catchup-off': 'rel-catchup-off',
  'lb-rel-cuts': 'rel-cuts',
  'lb-rel-sched': 'rel-sched',
  'lb-rel-retention': 'rel-retention',
  'lb-rel-safety': 'rel-safety',
  'lb-status': 'rel-status',
  'lb-nosocket': 'rel-nosocket',
  'lb-lan': 'lb-lan',
  'lb-reset': 'lb-reset',
};

const VOLUME_PARTS = ['data', 'backups', 'src'] as const;

/** Run the host `docker` CLI (label checks / kill / volume removal only). */
async function dockerCli(args: string[], options: ComposeOptions = {}): Promise<CommandResult> {
  try {
    const { stdout, stderr } = await execFileAsync('docker', args, {
      maxBuffer: options.maxBuffer ?? 8 * 1024 * 1024,
      encoding: 'utf8',
      env: options.env ? { ...process.env, ...options.env } : process.env,
    });
    return { stdout, stderr, code: 0, output: `${stdout}${stderr}` };
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string; message?: string; code?: number | string };
    const stdout = String(err.stdout ?? '');
    const stderr = String(err.stderr ?? err.message ?? '');
    const code = typeof err.code === 'number' ? err.code : 1;
    const result = { stdout, stderr, code, output: `${stdout}${stderr}` };
    if (!options.allowFailure) {
      throw new Error(`docker ${args.join(' ')} failed (${code}):\n${result.output.trim()}`);
    }
    return result;
  }
}

async function composeRel(
  args: string[],
  options: ComposeOptions = {}
): Promise<CommandResult> {
  return compose(['--profile', 'reliability', ...args], options);
}

function volumeName(service: RelService, part: (typeof VOLUME_PARTS)[number]): string {
  // Compose names a declared volume `<project>_<key>`; keys are declared in
  // env/compose.yml as `rel-<name>-<part>`.
  return `${projectName()}_${VOLUME_KEYS[service]}-${part}`;
}

/** Ensure a Docker image is present locally (pulls only when missing). */
export async function ensureImage(image: string): Promise<void> {
  const inspect = await dockerCli(['image', 'inspect', image], { allowFailure: true });
  if (inspect.code === 0) return;
  await dockerCli(['pull', image], { maxBuffer: 32 * 1024 * 1024 });
}

/** Remove an instance's container and its declared volumes (project-scoped). */
export async function resetRelInstance(service: RelService): Promise<void> {
  await composeRel(['rm', '-sf', service], { allowFailure: true });
  for (const part of VOLUME_PARTS) {
    const name = volumeName(service, part);
    const inspect = await dockerCli(['volume', 'inspect', name], { allowFailure: true });
    if (inspect.code !== 0) continue;
    const info = JSON.parse(inspect.stdout) as Array<{ Labels?: Record<string, string> | null }>;
    const labels = info[0]?.Labels ?? {};
    if (labels['com.docker.compose.project'] !== projectName()) {
      throw new Error(
        `Refusing to remove volume ${name}: project label ${JSON.stringify(
          labels['com.docker.compose.project']
        )} != ${JSON.stringify(projectName())}`
      );
    }
    await dockerCli(['volume', 'rm', '-f', name]);
  }
}

export type StartRelOptions = {
  /** Only meaningful for `lb-rel-upgrade`: image to run this time. */
  image?: string;
  /** Recreate the container even when the image did not change. */
  forceRecreate?: boolean;
  timeoutMs?: number;
};

/** Start (or recreate) a reliability instance and wait until its API is healthy. */
export async function startRelInstance(
  service: RelService,
  options: StartRelOptions = {}
): Promise<LbClient> {
  const env: Record<string, string> = {};
  if (service === REL.upgrade) {
    env.LBT_REL_UPGRADE_IMAGE =
      options.image ?? process.env.LBT_REL_UPGRADE_IMAGE ?? 'lbt-lazybackup:dev';
  }
  const args = ['up', '-d', '--no-deps'];
  if (options.forceRecreate) args.push('--force-recreate');
  args.push(service);
  await composeRel(args, { env });
  return waitForRelInstance(service, options.timeoutMs);
}

/** Poll the instance's published port until /api/health answers, then return a client. */
export async function waitForRelInstance(
  service: RelService,
  timeoutMs = 120_000
): Promise<LbClient> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const port = await publishedPort(service, 3000);
      const url = `http://127.0.0.1:${port}`;
      await waitForHttp(`${url}/api/health`, Math.max(1000, deadline - Date.now()));
      return new LbClient(url);
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
  throw new Error(`Reliability instance ${service} did not become healthy: ${String(lastError)}`);
}

/** Stop the container, keeping the container and volumes for a later start. */
export async function stopRelInstance(service: RelService): Promise<void> {
  await composeRel(['stop', service]);
}

/** Restart the container without recreating it. */
export async function restartRelInstance(
  service: RelService,
  timeoutMs = 120_000
): Promise<LbClient> {
  await composeRel(['restart', service]);
  return waitForRelInstance(service, timeoutMs);
}

/** Stop and remove a service in the compose project before deleting volumes. */
export async function cleanupRelInstance(service: RelService): Promise<void> {
  await composeRel(['stop', service], { allowFailure: true });
}

function assertOwnedLabels(labels: Record<string, string>, service: RelService): void {
  if (labels['com.docker.compose.project'] !== projectName()) {
    throw new Error(
      `Container is not in compose project ${projectName()} (got ${JSON.stringify(
        labels['com.docker.compose.project']
      )})`
    );
  }
  if (labels['com.docker.compose.service'] !== service) {
    throw new Error(
      `Container service label ${JSON.stringify(labels['com.docker.compose.service'])} != ${service}`
    );
  }
}

/** Container id + labels of a reliability service (throws when missing). */
export async function relContainer(service: RelService): Promise<{
  id: string;
  status: string;
  labels: Record<string, string>;
}> {
  const idResult = await composeRel(['ps', '-q', service]);
  const id = idResult.stdout.trim().split(/\s+/)[0];
  if (!id) throw new Error(`No container for ${service}`);
  const inspect = await dockerCli([
    'inspect',
    '--format',
    '{{json .Config.Labels}}\t{{.State.Status}}',
    id,
  ]);
  const [labelsJson, status] = inspect.stdout.trim().split('\t');
  const labels = JSON.parse(labelsJson ?? '{}') as Record<string, string>;
  assertOwnedLabels(labels, service);
  return { id, status: status ?? '', labels };
}

/** SIGKILL a reliability instance (`docker kill`), after verifying its labels. */
export async function killRelInstance(service: RelService): Promise<string> {
  const { id } = await relContainer(service);
  await dockerCli(['kill', id]);
  return id;
}

/** Run a shell script inside a stopped instance's image with its volumes mounted. */
export async function runInRelInstance(
  service: RelService,
  script: string,
  options: { image?: string } = {}
): Promise<CommandResult> {
  const env: Record<string, string> = {};
  if (service === REL.upgrade && options.image) {
    env.LBT_REL_UPGRADE_IMAGE = options.image;
  }
  return composeRel(
    ['run', '--rm', '--no-deps', '--entrypoint', 'sh', service, '-c', script],
    { env, allowFailure: false }
  );
}

/** `exec -T` inside a running reliability instance (same helper as the suite). */
export async function execInRel(
  service: RelService,
  command: string,
  options: ComposeOptions = {}
): Promise<CommandResult> {
  return execInService(service, command, options);
}

/** Current files matching a glob under a directory inside a running instance. */
export async function installBaseResources(
  lb: LbClient,
  label: string,
  options: { key?: string } = {}
): Promise<{ sshKeyId: string; serverId: string }> {
  // Imported lazily so this module stays usable before test helpers load.
  const { testSshPrivateKey, SSH } = await import('./env');
  const key = await lb.createSshKey(`${label}-key`, options.key ?? (await testSshPrivateKey()));
  const server = await lb.createServer({
    name: `${label}-server`,
    host: 'ssh-a',
    port: SSH.port,
    username: SSH.root.username,
    authType: 'key',
    sshKeyId: key.id,
  });
  return { sshKeyId: key.id, serverId: server.id };
}
