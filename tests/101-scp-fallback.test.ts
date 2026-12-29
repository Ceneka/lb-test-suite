/**
 * Path server→local from a source host without rsync.
 *
 * `ssh-norsync` is the sshd image with rsync removed, like many small VPS and
 * web hosts. LazyBackup then copies the tree as one tar stream over SSH.
 * Covers (GitHub discussion #100):
 *   - the happy path: every regular file arrives byte for byte;
 *   - a path the SSH user cannot enter: validation says "Not readable by SSH
 *     user …" and the run fails with the remote error;
 *   - a folder with no regular files keeps its links and empty folders.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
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
const configIds: string[] = [];
const serverIds: string[] = [];
const cleanupPaths: Array<{ service: string; path: string }> = [];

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
  // The whole point of this host: no rsync, so backups use a tar stream over SSH.
  expect(tested.rsyncAvailable).toBe(false);
  expect(tested.scpAvailable).toBe(true);
  serverIds.push(server.id);
  return { serverId: server.id, serverName };
}

async function validate(configId: string): Promise<ValidateResult> {
  const res = await lb.post<ValidateResult>(`/api/backups/${configId}/validate`);
  return res.data;
}

function sourcePathCheck(result: ValidateResult) {
  return result.checks.find((check) => check.id === 'source-remote-path');
}

/** Regular files with their content. */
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

afterAll(async () => {
  for (const configId of configIds) {
    await lb.del(`/api/backups/${configId}`, { allowError: true }).catch(() => undefined);
  }
  for (const serverId of serverIds) {
    await lb.del(`/api/servers/${serverId}`, { allowError: true }).catch(() => undefined);
  }
  if (keyId) await lb.del(`/api/ssh-keys/${keyId}`, { allowError: true }).catch(() => undefined);
  for (const entry of cleanupPaths) {
    await execInService(entry.service, `rm -rf ${shQuote(entry.path)}`, {
      allowFailure: true,
    }).catch(() => undefined);
  }
}, TEST_TIMEOUT_MS);

describe('101 source without rsync', () => {
  test(
    'pulls every regular file byte-for-byte when rsync is missing on the source',
    async () => {
      const id = uniqueSuffix();
      const sourcePath = `/data/scp-src-${id}`;
      const destinationPath = `/backups/scp-dst-${id}`;
      cleanupPaths.push({ service: SERVICES.sshNoRsync, path: sourcePath });
      cleanupPaths.push({ service: SERVICES.lb, path: destinationPath });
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
      configIds.push(config.id);

      const validation = await validate(config.id);
      expect(sourcePathCheck(validation)).toMatchObject({
        status: 'pass',
        message: `Readable by root: ${sourcePath}`,
      });

      const run = await runToFinished(config.id);
      expect(run.status, `${run.errorMessage ?? ''}\n${run.logOutput ?? ''}`).toBe('success');
      expect(run.logOutput ?? '').toContain('SSH stream (no rsync on the server)');
      // Counted like rsync does: folders and links too.
      expect(Number(run.fileCount ?? 0)).toBeGreaterThanOrEqual(before.length);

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
      const destinationPath = `/backups/scp-locked-${id}`;
      cleanupPaths.push({ service: SERVICES.sshNoRsync, path: sourcePath });
      cleanupPaths.push({ service: SERVICES.lb, path: destinationPath });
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
          destinationPath,
        })
      );
      configIds.push(config.id);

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
      expect(message).toContain(`Cannot read ${sourcePath} with tar`);
      expect(message).toContain('Permission denied');
      expect(message).not.toContain('No files to copy');
    },
    TEST_TIMEOUT_MS
  );

  test(
    'a folder without regular files keeps its links and empty folders',
    async () => {
      const id = uniqueSuffix();
      const sourcePath = `/data/scp-links-${id}`;
      const destinationPath = `/backups/scp-links-${id}`;
      cleanupPaths.push({ service: SERVICES.sshNoRsync, path: sourcePath });
      cleanupPaths.push({ service: SERVICES.lb, path: destinationPath });
      await execInService(
        SERVICES.sshNoRsync,
        `set -eu; mkdir -p ${shQuote(`${sourcePath}/empty`)}; ln -s empty ${shQuote(`${sourcePath}/link`)}`
      );

      const { serverId } = await createNoRsyncServer(SSH.root.username, 'links');
      const config = await lb.createBackup(
        pathBackupInput({
          name: `scp-links-${id}`,
          sourceKind: 'server',
          serverId,
          sourcePath,
          destinationKind: 'local',
          destinationPath,
        })
      );
      configIds.push(config.id);

      const run = await runToFinished(config.id);
      expect(run.status, `${run.errorMessage ?? ''}\n${run.logOutput ?? ''}`).toBe('success');
      expect(await treeManifest(SERVICES.lb, destinationPath)).toEqual(
        await treeManifest(SERVICES.sshNoRsync, sourcePath)
      );
    },
    TEST_TIMEOUT_MS
  );
});
