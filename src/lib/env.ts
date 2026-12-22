/**
 * Docker/compose plumbing and constants shared by every scenario.
 *
 * The suite assumes `bin/lbt up` already started the compose project. Helpers
 * here shell out to `docker compose` (never `docker` directly, except for
 * inspect-style calls) and expose the in-network hostnames/credentials.
 */
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const REPO_ROOT = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
export const COMPOSE_FILE = path.join(REPO_ROOT, 'env', 'compose.yml');
export const KEYS_DIR = path.join(REPO_ROOT, 'env', 'keys');
export const SSH_KEY_PATH = path.join(KEYS_DIR, 'id_ed25519');
export const SSH_PUBLIC_KEY_PATH = path.join(KEYS_DIR, 'id_ed25519.pub');

/** Compose project name; keep several environments isolated in parallel. */
export function projectName(): string {
  return process.env.LBT_PROJECT?.trim() || 'lbt';
}

/** Service names exactly as declared in env/compose.yml. */
export const SERVICES = {
  lb: 'lb',
  lbPeer: 'lb-peer',
  lbDr: 'lb-dr',
  lazyBroDr: 'lazybro-dr',
  lbPasskey: 'lb-passkey',
  lbUi: 'lb-ui',
  mysql8: 'mysql8',
  lazybro: 'lazybro',
  playwright: 'playwright',
  sshA: 'ssh-a',
  sshB: 'ssh-b',
  sshNoRsync: 'ssh-norsync',
  sshDocker: 'ssh-docker',
  dind: 'dind',
  minio: 'minio',
  minioInit: 'minio-init',
  postgres: 'postgres',
  mariadb: 'mariadb',
} as const;

export type ServiceName = (typeof SERVICES)[keyof typeof SERVICES];

/** App password used by LbClient.bootstrap; deep enough for the 12-char rule. */
export const LB_PASSWORD = process.env.LBT_PASSWORD?.trim() || 'lbt-test-password-123';

/**
 * Endpoint credentials/hostnames from LazyBackup's point of view (inside the
 * compose network). Tests create server/S3 rows with these values.
 */
export const SSH = {
  port: 22,
  root: { username: 'root' },
  /** Password-only user created by env/images/sshd/entrypoint.sh. */
  passwordUser: { username: 'lbt', password: 'lbtpass' },
} as const;

export const MINIO = {
  endpoint: 'http://minio:9000',
  region: 'us-east-1',
  accessKeyId: 'lbtadmin',
  secretAccessKey: 'lbtadminsecret',
  sourceBucket: 'lbt-src',
  destinationBucket: 'lbt-dst',
} as const;

export const POSTGRES = {
  host: 'postgres',
  port: 5432,
  user: 'lbt',
  password: 'lbtpass',
  database: 'lbtdb',
} as const;

export const MYSQL8 = {
  host: 'mysql8',
  port: 3306,
  rootUser: 'root',
  rootPassword: 'rootpass',
  user: 'lbt',
  password: 'lbtpass',
  database: 'lbtdb',
} as const;

export const MARIADB = {
  host: 'mariadb',
  port: 3306,
  user: 'lbt',
  password: 'lbtpass',
  database: 'lbtdb',
} as const;

export type CommandResult = {
  stdout: string;
  stderr: string;
  code: number;
  /** Combined stdout+stderr, handy in assertion messages. */
  output: string;
};

export type ComposeOptions = {
  /** Return a result instead of throwing on a non-zero exit. */
  allowFailure?: boolean;
  /** Max captured output per stream (default 32 MiB). */
  maxBuffer?: number;
  /** Extra environment variables for the child process (merged over process.env). */
  env?: Record<string, string>;
};

/** Run `docker compose -f env/compose.yml -p <project> <args...>`. */
export async function compose(
  args: string[],
  options: ComposeOptions = {}
): Promise<CommandResult> {
  return runProcess(
    'docker',
    ['compose', '-f', COMPOSE_FILE, '-p', projectName(), ...args],
    options
  );
}

async function runProcess(
  file: string,
  args: string[],
  options: ComposeOptions = {}
): Promise<CommandResult> {
  try {
    const { stdout, stderr } = await execFileAsync(file, args, {
      maxBuffer: options.maxBuffer ?? 32 * 1024 * 1024,
      encoding: 'utf8',
      env: options.env ? { ...process.env, ...options.env } : process.env,
    });
    return { stdout, stderr, code: 0, output: `${stdout}${stderr}` };
  } catch (error) {
    const err = error as {
      stdout?: string;
      stderr?: string;
      message?: string;
      code?: number | string;
    };
    const stdout = String(err.stdout ?? '');
    const stderr = String(err.stderr ?? err.message ?? '');
    const code = typeof err.code === 'number' ? err.code : 1;
    const result = { stdout, stderr, code, output: `${stdout}${stderr}` };
    if (!options.allowFailure) {
      throw new Error(
        `Command failed (${code}): ${file} ${args.join(' ')}\n${result.output.trim()}`
      );
    }
    return result;
  }
}

/**
 * Run a shell command inside a compose service (`exec -T` = no TTY).
 * The command runs through `sh -c`, so quote interpolated values with
 * {@link shQuote}. Throws with full output on non-zero exit by default.
 */
export async function execInService(
  service: ServiceName | string,
  command: string,
  options: ComposeOptions & { user?: string; env?: Record<string, string> } = {}
): Promise<CommandResult> {
  const args = ['exec', '-T'];
  if (options.user) args.push('--user', options.user);
  for (const [key, value] of Object.entries(options.env ?? {})) {
    args.push('-e', `${key}=${value}`);
  }
  args.push(service, 'sh', '-c', command);
  return compose(args, options);
}

/** Single-quote a value for POSIX sh. */
export function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** `docker compose cp <local> <service>:<path>`. */
export async function copyToService(
  service: ServiceName | string,
  localPath: string,
  servicePath: string,
  options: ComposeOptions = {}
): Promise<CommandResult> {
  return compose(['cp', localPath, `${service}:${servicePath}`], options);
}

/** `docker compose cp <service>:<path> <local>`. */
export async function copyFromService(
  service: ServiceName | string,
  servicePath: string,
  localPath: string,
  options: ComposeOptions = {}
): Promise<CommandResult> {
  return compose(['cp', `${service}:${servicePath}`, localPath], options);
}

/** Host port published for a compose service (`docker compose port`). */
export async function publishedPort(
  service: ServiceName | string,
  containerPort: number
): Promise<string> {
  const result = await compose(['port', service, String(containerPort)]);
  const raw = result.stdout.trim();
  // 127.0.0.1:32768 or [::1]:32768
  const port = raw.slice(raw.lastIndexOf(':') + 1);
  if (!port) {
    throw new Error(`No published port for ${service}:${containerPort} (got ${JSON.stringify(raw)})`);
  }
  return port;
}

const baseUrlCache = new Map<string, string>();

/** Drop a cached published URL (e.g. after a container restart changed it). */
export function clearBaseUrlCache(service?: string): void {
  if (service) baseUrlCache.delete(service);
  else baseUrlCache.clear();
}

/** Base URL of a LazyBackup instance reachable from the test runner. */
export async function baseUrlFor(service: string = 'lb'): Promise<string> {
  const cached = baseUrlCache.get(service);
  if (cached) return cached;
  const port = await publishedPort(service, 3000);
  const url = `http://127.0.0.1:${port}`;
  baseUrlCache.set(service, url);
  return url;
}

export async function waitForHttp(url: string, timeoutMs = 180_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
      lastError = new Error(`HTTP ${res.status}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`Timed out waiting for ${url}: ${String(lastError)}`);
}

/** Tail of a service's logs, for assertion messages. */
export async function serviceLogs(service: string, tail = 200): Promise<string> {
  const result = await compose(['logs', '--no-color', '--tail', String(tail), service], {
    allowFailure: true,
  });
  return result.output;
}

/** Read the generated test SSH private key from env/keys. */
export async function testSshPrivateKey(): Promise<string> {
  return fs.readFile(SSH_KEY_PATH, 'utf8');
}

export async function testSshPublicKey(): Promise<string> {
  return fs.readFile(SSH_PUBLIC_KEY_PATH, 'utf8');
}
