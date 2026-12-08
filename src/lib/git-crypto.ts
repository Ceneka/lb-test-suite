/**
 * Helpers for the "git / crypto / instance" scenario group (P1-08, P1-01,
 * P1-09, P2-05).
 *
 * The interesting verifications happen *outside* LazyBackup: an instance
 * meta-backup and a recovery-recipient artifact must be decryptable with the
 * standard `age` CLI, and a disaster-recovery artifact must be pulled straight
 * from MinIO. Those checks run in a tiny throwaway Docker image (`lbt-age:dev`,
 * built from `alpine:latest` + `age` + `util-linux-misc`), never with the app's
 * own code.
 *
 * Everything here uses unique names/paths and only reads the shared fixtures.
 */
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  compose,
  shQuote,
  testSshPrivateKey,
  type CommandResult,
} from './env';
import type { ManifestEntry } from './fixtures';
import type { HistoryEntry, LbClient } from './lb';

const execFileAsync = promisify(execFile);

/** Small local image with the standard age CLI; built on first use. */
const AGE_IMAGE = 'lbt-age:dev';
const AGE_DOCKERFILE = 'FROM alpine:latest\nRUN apk add --no-cache age util-linux-misc\n';

export type EncryptionStatus = {
  configured: boolean;
  recipient: string | null;
  activeKeyId: string | null;
  keys: Array<{
    id: string;
    label: string;
    recipient: string;
    status: 'active' | 'retired' | 'compromised';
    exportAcknowledgedAt?: string | null;
  }>;
  recoveryRecipients: Array<{
    id: string;
    label: string;
    recipient: string;
  }>;
};

export type AgeKeyPair = {
  identity: string;
  recipient: string;
};

export function uniqueId(prefix = 'g5'): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

async function runProcess(
  file: string,
  args: string[],
  options: { allowFailure?: boolean; maxBuffer?: number } = {}
): Promise<CommandResult> {
  try {
    const { stdout, stderr } = await execFileAsync(file, args, {
      maxBuffer: options.maxBuffer ?? 32 * 1024 * 1024,
      encoding: 'utf8',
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

// ---------------------------------------------------------------------------
// age tooling (outside LazyBackup)
// ---------------------------------------------------------------------------

let ageImageReady: Promise<void> | null = null;

function hostUidGid(): string {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  const gid = typeof process.getgid === 'function' ? process.getgid() : 0;
  return `${uid}:${gid}`;
}

/**
 * Build the age helper image once. Docker caches the layers, so repeated test
 * runs (and the second idempotency run) reuse it instead of hitting the
 * network. Two test files may race here: losing the race is fine as long as
 * the tag exists afterwards.
 */
export async function ensureAgeImage(): Promise<void> {
  if (!ageImageReady) {
    ageImageReady = (async () => {
      const inspect = await runProcess('docker', ['image', 'inspect', AGE_IMAGE], {
        allowFailure: true,
      });
      if (inspect.code === 0) return;

      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbt-age-build-'));
      try {
        await fs.writeFile(path.join(dir, 'Dockerfile'), AGE_DOCKERFILE, 'utf8');
        const build = await runProcess('docker', ['build', '-t', AGE_IMAGE, dir], {
          allowFailure: true,
        });
        if (build.code !== 0) {
          const again = await runProcess('docker', ['image', 'inspect', AGE_IMAGE], {
            allowFailure: true,
          });
          if (again.code === 0) return;
          throw new Error(`Could not build ${AGE_IMAGE}:\n${build.output.trim()}`);
        }
      } finally {
        await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
      }
    })();
  }
  return ageImageReady;
}

async function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `${prefix}-`));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Run a shell script in the age image with `dir` mounted at /w as the caller. */
async function runAgeContainer(dir: string, script: string): Promise<CommandResult> {
  await ensureAgeImage();
  return runProcess('docker', [
    'run',
    '--rm',
    '-i',
    '--user',
    hostUidGid(),
    '-v',
    `${dir}:/w`,
    AGE_IMAGE,
    'sh',
    '-c',
    script,
  ]);
}

/** Generate a classic X25519 age keypair outside LazyBackup. */
export async function generateAgeKeyOutsideLb(): Promise<AgeKeyPair> {
  return withTempDir('lbt-age-key', async (dir) => {
    const result = await runAgeContainer(
      dir,
      [
        'set -eu',
        // age >= 1.3 generates post-quantum hybrid keys by default; force the
        // classic X25519 pair when the flag exists, fall back on older CLIs
        // where classic is already the default.
        'if ! age-keygen -pq=false -o /w/key.txt 2>/dev/null; then age-keygen -o /w/key.txt 2>/dev/null; fi',
        'chmod 600 /w/key.txt',
        'grep "^AGE-SECRET-KEY" /w/key.txt > /w/identity.txt',
        'age-keygen -y /w/identity.txt > /w/recipient.txt',
      ].join('\n')
    );
    const identity = (await fs.readFile(path.join(dir, 'identity.txt'), 'utf8')).trim();
    const recipient = (await fs.readFile(path.join(dir, 'recipient.txt'), 'utf8')).trim();
    if (!identity.startsWith('AGE-SECRET-KEY-')) {
      throw new Error(`age-keygen produced an unexpected identity:\n${result.output}`);
    }
    if (!recipient.startsWith('age1')) {
      throw new Error(`age-keygen produced an unexpected recipient:\n${result.output}`);
    }
    return { identity, recipient };
  });
}

/** Recipient (`age1…`) for an identity, computed by the age CLI. */
export async function recipientForIdentity(identity: string): Promise<string> {
  return withTempDir('lbt-age-recipient', async (dir) => {
    await fs.writeFile(path.join(dir, 'identity.txt'), `${identity.trim()}\n`, { mode: 0o600 });
    const result = await runAgeContainer(
      dir,
      'age-keygen -y /w/identity.txt'
    );
    return result.stdout.trim();
  });
}

/**
 * Decrypt an age file outside LazyBackup, either with a private identity or
 * with the passphrase used for instance archives. Returns the output path.
 */
export async function ageDecryptFile(options: {
  inputPath: string;
  outputPath: string;
  identity?: string;
  passphrase?: string;
}): Promise<void> {
  if (!options.identity && !options.passphrase) {
    throw new Error('ageDecryptFile needs an identity or a passphrase');
  }
  await withTempDir('lbt-age-decrypt', async (dir) => {
    await fs.copyFile(options.inputPath, path.join(dir, 'input.age'));
    let command: string;
    if (options.identity) {
      await fs.writeFile(path.join(dir, 'identity.txt'), `${options.identity.trim()}\n`, {
        mode: 0o600,
      });
      command = 'age -d -i /w/identity.txt -o /w/output /w/input.age';
    } else {
      // age reads passphrases from the terminal only; `script` provides a pty
      // and forwards the piped passphrase to it.
      command = `printf '%s\\n' ${shQuote(options.passphrase ?? '')} | script -qec 'age -d -o /w/output /w/input.age' /dev/null`;
    }

    const result = await runAgeContainer(dir, command);
    if (result.code !== 0) {
      throw new Error(`age decryption failed:\n${result.output.trim()}`);
    }
    const output = path.join(dir, 'output');
    await fs.access(output);
    await fs.copyFile(output, options.outputPath);
  });
}

/** Extract a `.tar.gz` with the host `tar`, preserving archived modes. */
export async function extractTarGz(archivePath: string, destination: string): Promise<void> {
  await fs.mkdir(destination, { recursive: true });
  await runProcess('tar', ['-xzpf', archivePath, '-C', destination]);
}

// ---------------------------------------------------------------------------
// manifests / hashes
// ---------------------------------------------------------------------------

export async function sha256File(filePath: string): Promise<string> {
  const hasher = new Bun.CryptoHasher('sha256');
  hasher.update(await Bun.file(filePath).arrayBuffer());
  return hasher.digest('hex');
}

/**
 * Manifest of a tree on the test runner host, same shape as
 * `fixtures.manifest()` so `compareManifests` can diff a decrypted archive
 * against the inside-the-container source.
 */
export async function hostManifest(root: string): Promise<ManifestEntry[]> {
  const entries: ManifestEntry[] = [];
  const stat = await fs.lstat(root);
  if (!stat.isDirectory()) {
    throw new Error(`hostManifest: not a directory: ${root}`);
  }

  async function walk(absDir: string, relDir: string): Promise<void> {
    const names = await fs.readdir(absDir);
    for (const name of names) {
      const abs = path.join(absDir, name);
      const rel = relDir ? `${relDir}/${name}` : name;
      const st = await fs.lstat(abs);
      const mode = (st.mode & 0o777).toString(8);
      if (st.isSymbolicLink()) {
        entries.push({
          path: rel,
          type: 'symlink',
          mode,
          size: 0,
          sha256: '',
          linkTarget: await fs.readlink(abs),
        });
      } else if (st.isDirectory()) {
        entries.push({ path: rel, type: 'dir', mode, size: 0, sha256: '', linkTarget: '' });
        await walk(abs, rel);
      } else if (st.isFile()) {
        entries.push({
          path: rel,
          type: 'file',
          mode,
          size: st.size,
          sha256: await sha256File(abs),
          linkTarget: '',
        });
      } else {
        entries.push({ path: rel, type: 'other', mode, size: st.size, sha256: '', linkTarget: '' });
      }
    }
  }

  await walk(root, '');
  return entries;
}

// ---------------------------------------------------------------------------
// LazyBackup API helpers
// ---------------------------------------------------------------------------

export async function encryptionStatus(lb: LbClient): Promise<EncryptionStatus> {
  const res = await lb.get<EncryptionStatus>('/api/encryption');
  return res.data;
}

/**
 * Make sure the vault has an active age key; returns it. Existing keys are
 * reused so the shared CI instance does not accumulate a key per test run.
 */
export async function ensureActiveAgeKey(
  lb: LbClient,
  currentPassword: string
): Promise<{ id: string; recipient: string; created: boolean }> {
  const status = await encryptionStatus(lb);
  const active = status.keys.find((key) => key.status === 'active');
  if (active) {
    return { id: active.id, recipient: active.recipient, created: false };
  }
  const res = await lb.post<{ id: string; recipient: string; identity: string }>(
    '/api/encryption',
    {
      action: 'generate',
      label: `lbt-g5-${uniqueId('key')}`,
      currentPassword,
    }
  );
  return { id: res.data.id, recipient: res.data.recipient, created: true };
}

export async function revealAgeIdentity(
  lb: LbClient,
  keyId: string,
  currentPassword: string
): Promise<string> {
  const res = await lb.post<{ identity: string }>('/api/encryption', {
    action: 'reveal',
    keyId,
    currentPassword,
  });
  return res.data.identity;
}

export async function generateAgeKeyViaVault(
  lb: LbClient,
  label: string,
  currentPassword: string
): Promise<AgeKeyPair & { id: string }> {
  const res = await lb.post<{ id: string; identity: string; recipient: string }>(
    '/api/encryption',
    { action: 'generate', label, currentPassword }
  );
  return res.data;
}

/** Poll a run until it leaves `running`, without throwing on failure. */
export async function waitForRunOutcome(
  lb: LbClient,
  historyId: string,
  timeoutMs = 240_000
): Promise<HistoryEntry> {
  const deadline = Date.now() + timeoutMs;
  let last: HistoryEntry | null = null;
  while (Date.now() < deadline) {
    last = await lb.getHistory(historyId);
    if (last.status !== 'running') return last;
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  throw new Error(
    `Run ${historyId} still running after ${timeoutMs}ms (last: ${last?.status ?? 'unknown'})`
  );
}

export async function downloadArtifact(
  lb: LbClient,
  historyId: string,
  destination: string
): Promise<{ bytes: Uint8Array; filename: string | null }> {
  const download = await lb.download(historyId);
  await Bun.write(destination, download.bytes);
  return { bytes: download.bytes, filename: download.filename };
}

export async function createFixtureSshKey(lb: LbClient, name: string): Promise<string> {
  const privateKey = await testSshPrivateKey();
  const key = await lb.createSshKey(name, privateKey);
  return key.id;
}

// ---------------------------------------------------------------------------
// MinIO / S3
// ---------------------------------------------------------------------------

export function parseS3ArtifactPath(artifactPath: string): { bucket: string; key: string } {
  const match = /^s3:\/\/([^/]+)\/(.+)$/.exec(artifactPath);
  if (!match) {
    throw new Error(`Not an S3 artifact path: ${artifactPath}`);
  }
  return { bucket: match[1], key: match[2] };
}

/**
 * Run `mc` (MinIO client) against the compose MinIO, optionally with a host
 * directory bind-mounted at /out. `minio-init` is the only service carrying
 * `mc`; its entrypoint is replaced for these ad-hoc calls.
 */
export async function minioMc(script: string, hostOutDir?: string): Promise<CommandResult> {
  const args = ['run', '--rm', '--no-deps', '--user', 'root'];
  if (hostOutDir) args.push('-v', `${hostOutDir}:/out`);
  args.push(
    '--entrypoint',
    '/bin/sh',
    'minio-init',
    '-c',
    `set -eu\nmc alias set lbt http://minio:9000 lbtadmin lbtadminsecret >/dev/null 2>&1\n${script}`
  );
  return compose(args);
}

/** List object keys under a bucket/prefix (recursive). */
export async function minioList(bucket: string, prefix: string): Promise<string[]> {
  const result = await minioMc(
    `mc ls --recursive --json ${shQuote(`lbt/${bucket}/${prefix}`)}`
  );
  const keys: string[] = [];
  for (const line of result.stdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as { key?: string };
      if (parsed.key) keys.push(parsed.key);
    } catch {
      // minio may print a non-JSON banner; ignore it.
      continue;
    }
  }
  return keys;
}

/** Download a single object from MinIO into `hostDir`; returns the local path. */
export async function minioDownload(
  bucket: string,
  key: string,
  hostDir: string
): Promise<string> {
  const base = path.basename(key);
  const local = path.join(hostDir, base);
  await minioMc(
    `mc cp ${shQuote(`lbt/${bucket}/${key}`)} ${shQuote(`/out/${base}`)}`,
    hostDir
  );
  return local;
}

// ---------------------------------------------------------------------------
// misc
// ---------------------------------------------------------------------------

export { withTempDir };
