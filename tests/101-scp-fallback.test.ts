/**
 * Path server→local through the SCP fallback (source host without rsync).
 *
 * `ssh-norsync` is the sshd image with rsync removed, like many small VPS and
 * web hosts. LazyBackup then lists the source with `cd <path> && find . -type f`
 * and copies each regular file with scp. Covers (GitHub discussion #100):
 *   - the happy path: every regular file arrives byte for byte;
 *   - a path the SSH user cannot enter: validation says "Not readable by SSH
 *     user …" and the run fails with the remote `cd` error, never the old
 *     misleading "No files to copy, skipping backup";
 *   - a folder with no regular files: the failure explains what the fallback
 *     skips and suggests installing rsync.
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import { SERVICES, SSH, execInService, shQuote, testSshPrivateKey } from '../src/lib/env';
import { createDataset, manifest, type ManifestEntry } from '../src/lib/fixtures';
import { LbClient, type HistoryEntry } from '../src/lib/lb';
import {
  pathBackupInput,
  RUN_TIMEOUT_MS,
  TEST_TIMEOUT_MS,
  treeManifest,
  uniqueSuffix,
} from '../src/lib/server-paths';

type ValidateResult = {
  ok: boolean;
  checks: Array<{ id: string; label: string; status: string; message: string }>;
};

let lb: LbClient;
let keyId: string;

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/** Like runBackupToCompletion, but returns failed runs instead of throwing. */
async function runToFinished(configId: string): Promise<HistoryEntry> {
  const historyId = await lb.runBackup(configId);
  const deadline = Date.now() + RUN_TIMEOUT_MS;
  let last: HistoryEntry | null = null;
  while (Date.now() < deadline) {
    last = await lb.getHistory(historyId);
    if (last.status === 'success' || last.status === 'failed') return last;
    await sleep(500);
  }
  throw new Error(
    `run ${historyId} did not finish within ${RUN_TIMEOUT_MS}ms ` +
      `(last status: ${last?.status ?? 'never fetched'})`
  );
}

async function createNoRsyncServer(username: string, label: string) {
  const serverName = `norsync-${label}-${uniqueSuffix()}`;
  const server = await lb.createServer({
    name: serverName,
    host: SERVICES.sshNoRsync,
    port: SSH.port,
    username,
    authType: 'key',
    sshKeyId: keyId,
  });
  const tested = await lb.testServer(server.id);
  expect(tested.success, tested.message ?? '').toBe(true);
  // The whole point of this host: no rsync, so backups use scp.
  expect(tested.rsyncAvailable).toBe(false);
  expect(tested.scpAvailable).toBe(true);
  return { serverId: server.id, serverName };
}

async function validate(configId: string): Promise<ValidateResult> {
  const res = await lb.post<ValidateResult>(`/api/backups/${configId}/validate`);
  return res.data;
}

function sourcePathCheck(result: ValidateResult) {
  return result.checks.find((check) => check.id === 'source-remote-path');
}

/** The SCP fallback copies regular files only (content, not modes/symlinks). */
function regularFiles(entries: ManifestEntry[]) {
  return entries
    .filter((entry) => entry.type === 'file')
    .map(({ path, size, sha256 }) => ({ path, size, sha256 }))
    .sort((a, b) => a.path.localeCompare(b.path));
}

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  const key = await lb.createSshKey(`norsync-key-${uniqueSuffix()}`, await testSshPrivateKey());
  keyId = key.id;
});

describe('101 SCP fallback (source without rsync)', () => {
  test(
    'pulls every regular file byte-for-byte when rsync is missing on the source',
    async () => {
      const id = uniqueSuffix();
      const sourcePath = `/data/scp-src-${id}`;
      const destinationPath = `/backups/scp-dst-${id}`;
      await createDataset(SERVICES.sshNoRsync, sourcePath);
      const before = regularFiles(await manifest(SERVICES.sshNoRsync, sourcePath));
      expect(before.length).toBeGreaterThanOrEqual(10);

      const { serverId } = await createNoRsyncServer(SSH.root.username, 'ok');
      const config = await lb.createBackup(
        pathBackupInput({
          name: `scp-ok-${id}`,
          sourceKind: 'server',
          serverId,
          sourcePath,
          destinationKind: 'local',
          destinationPath,
        })
      );

      const validation = await validate(config.id);
      expect(sourcePathCheck(validation)).toMatchObject({
        status: 'pass',
        message: `Readable by root: ${sourcePath}`,
      });

      const run = await runToFinished(config.id);
      expect(run.status, `${run.errorMessage ?? ''}\n${run.logOutput ?? ''}`).toBe('success');
      expect(run.logOutput ?? '').toContain('SCP Backup Summary');
      expect(Number(run.fileCount ?? 0)).toBe(before.length);

      const pulled = regularFiles(await treeManifest(SERVICES.lb, destinationPath));
      expect(pulled).toEqual(before);
    },
    TEST_TIMEOUT_MS
  );

  test(
    'a path the SSH user cannot enter fails validation and the run with the real error',
    async () => {
      const id = uniqueSuffix();
      const sourcePath = `/data/scp-locked-${id}`;
      await createDataset(SERVICES.sshNoRsync, sourcePath);
      // Root-owned and 0700: the `lbt` user can see it exists but not enter it,
      // like a server entry whose SSH user differs from the folder's owner.
      await execInService(SERVICES.sshNoRsync, `chown root:root ${shQuote(sourcePath)} && chmod 700 ${shQuote(sourcePath)}`);

      const { serverId } = await createNoRsyncServer(SSH.passwordUser.username, 'locked');
      const config = await lb.createBackup(
        pathBackupInput({
          name: `scp-locked-${id}`,
          sourceKind: 'server',
          serverId,
          sourcePath,
          destinationKind: 'local',
          destinationPath: `/backups/scp-locked-${id}`,
        })
      );

      const validation = await validate(config.id);
      const check = sourcePathCheck(validation);
      expect(check?.status).toBe('fail');
      expect(check?.message).toContain(
        `Not readable by SSH user ${SSH.passwordUser.username}: ${sourcePath}`
      );
      expect(check?.message).toContain('Permission denied');
      expect(validation.ok).toBe(false);

      const run = await runToFinished(config.id);
      expect(run.status).toBe('failed');
      const message = `${run.errorMessage ?? ''}\n${run.logOutput ?? ''}`;
      expect(message).toContain(
        `Cannot list source path ${sourcePath} on `
      );
      expect(message).toContain(`(SSH user ${SSH.passwordUser.username})`);
      expect(message).toContain('Permission denied');
      expect(message).not.toContain('No files to copy');
    },
    TEST_TIMEOUT_MS
  );

  test(
    'a folder without regular files explains what the SCP fallback skips',
    async () => {
      const id = uniqueSuffix();
      const sourcePath = `/data/scp-links-${id}`;
      await execInService(
        SERVICES.sshNoRsync,
        `set -eu; mkdir -p ${shQuote(`${sourcePath}/empty`)}; ln -s /etc/hostname ${shQuote(`${sourcePath}/link`)}`
      );

      const { serverId } = await createNoRsyncServer(SSH.root.username, 'links');
      const config = await lb.createBackup(
        pathBackupInput({
          name: `scp-links-${id}`,
          sourceKind: 'server',
          serverId,
          sourcePath,
          destinationKind: 'local',
          destinationPath: `/backups/scp-links-${id}`,
        })
      );

      const run = await runToFinished(config.id);
      expect(run.status).toBe('failed');
      const message = `${run.errorMessage ?? ''}\n${run.logOutput ?? ''}`;
      expect(message).toContain(`No regular files found in ${sourcePath} on `);
      expect(message).toContain('no symlinks or empty folders');
      expect(message).toContain('install rsync on the source server');
      expect(message).not.toContain('No files to copy');
    },
    TEST_TIMEOUT_MS
  );
});
