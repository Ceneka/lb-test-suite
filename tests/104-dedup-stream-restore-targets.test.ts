/**
 * 104 — Deduplicated path/Git restores onto SSH hosts.
 *
 * - ssh-a path backup (dedup, local destination) restored onto ssh-b into a
 *   fresh folder (sibling temp dir + rename, no leftovers) and over an
 *   existing folder (merge: extra files kept);
 * - the same backup restored onto ssh-norsync (no rsync on the host: the
 *   stream needs only tar);
 * - a single-file path backup restored onto ssh-b at the exact target path;
 * - a deduplicated Git mirror restored onto ssh-b (refs + fsck), with no
 *   /tmp/lazybackup-git-* temp archive on the target.
 *
 * Every restore asserts the `Deduplicated restore: …` line the code promises
 * for the running image (`src/lib/dedup-modes.ts`): the default `auto` image
 * stages path restores when the temp dir has room for archive + tree, a
 * `DEDUP_ARCHIVE_STAGING=stream` image streams them (tar over SSH, sibling
 * temp dir + rename). The restore onto the host without rsync needs the
 * stream path, so it only runs when the restore streams.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { compareManifests } from '../src/lib/assert';
import { expectDedupReadModeLine } from '../src/lib/dedup-modes';
import { SERVICES, SSH, execInService, shQuote, testSshPrivateKey } from '../src/lib/env';
import { createDataset, manifest, readTextFile, writeTextFile } from '../src/lib/fixtures';
import { createFixtureSshKey, uniqueId } from '../src/lib/git-crypto';
import { LbClient } from '../src/lib/lb';
import {
  createRootServer,
  pathBackupInput,
  RUN_TIMEOUT_MS,
  TEST_TIMEOUT_MS,
  uniqueSuffix,
  type RootServer,
} from '../src/lib/server-paths';

let lb: LbClient;
let sshA: RootServer;
let sshB: RootServer;
let noRsyncServerId = '';
let noRsyncKeyId = '';
const configIds: string[] = [];
const repoIds: string[] = [];
const keyIds: string[] = [];
const PASSES = 'archive check pass, then extract pass';

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  sshA = await createRootServer(lb, SERVICES.sshA, 'sr-src');
  sshB = await createRootServer(lb, SERVICES.sshB, 'sr-dst');
  const key = await lb.createSshKey(`sr-norsync-key-${uniqueSuffix()}`, await testSshPrivateKey());
  const server = await lb.createServer({
    name: `sr-norsync-${uniqueSuffix()}`,
    host: SERVICES.sshNoRsync ?? 'ssh-norsync',
    port: SSH.port,
    username: SSH.root.username,
    authType: 'key',
    sshKeyId: key.id,
  });
  noRsyncServerId = server.id;
  noRsyncKeyId = key.id;
}, 120_000);

afterAll(async () => {
  for (const id of configIds) {
    await lb.del(`/api/backups/${id}`, { allowError: true }).catch(() => undefined);
  }
  for (const id of repoIds) {
    await lb.del(`/api/git-repos/${id}`, { allowError: true }).catch(() => undefined);
  }
  for (const id of [sshA?.serverId, sshB?.serverId, noRsyncServerId]) {
    if (id) await lb.del(`/api/servers/${id}`, { allowError: true }).catch(() => undefined);
  }
  for (const id of [sshA?.keyId, sshB?.keyId, noRsyncKeyId, ...keyIds]) {
    if (id) await lb.del(`/api/ssh-keys/${id}`, { allowError: true }).catch(() => undefined);
  }
}, TEST_TIMEOUT_MS);

async function leftovers(service: string, dir: string): Promise<string> {
  const result = await execInService(
    service,
    `ls -a ${shQuote(dir)} | grep -F '.lazybackup-restore-' || true; ls /tmp | grep -E '^lazybackup-git-' || true`,
    { allowFailure: true }
  );
  return result.stdout.trim();
}


describe('104 dedup stream restore onto SSH targets', () => {
  test(
    'path backup restores onto ssh-b (fresh + in place) and onto a host without rsync',
    async () => {
      const id = uniqueSuffix();
      const sourcePath = `/data/sr-src-${id}`;
      await createDataset(SERVICES.sshA, sourcePath);
      await execInService(
        SERVICES.sshA,
        `mkdir -p ${shQuote(`${sourcePath}/${'d'.repeat(120)}`)} && printf 'long\\n' > ${shQuote(`${sourcePath}/${'d'.repeat(120)}/${'f'.repeat(150)}`)}`
      );
      const before = await manifest(SERVICES.sshA, sourcePath);
      const config = await lb.createBackup({
        ...pathBackupInput({
          name: `sr-${id}`,
          sourceKind: 'server',
          serverId: sshA.serverId,
          sourcePath,
          destinationKind: 'local',
          destinationPath: `/backups/sr-${id}`,
        }),
        enableDedup: true,
      });
      configIds.push(config.id);
      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');
      expect(String(run.artifactPath)).toEndWith('.chunks.json');

      const fresh = `/data/sr-fresh-${id}/restored`;
      const restored = await lb.restore(run.id, { targetServerId: sshB.serverId, targetPath: fresh });
      expect(restored.success).toBe(true);
      const freshMode = await expectDedupReadModeLine(restored.log ?? '', {
        purpose: 'restore',
        streamPasses: PASSES,
        label: 'fresh path restore on ssh-b',
      });
      if (freshMode === 'stream') {
        expect(restored.log ?? '').toContain('Transfer: tar stream over SSH (no temporary archive)');
        expect(restored.log ?? '').toContain('Committed: extracted into');
      }
      compareManifests(before, await manifest(SERVICES.sshB, fresh), 'fresh restore on ssh-b');
      expect(await leftovers(SERVICES.sshB, `/data/sr-fresh-${id}`)).toBe('');

      const inPlace = `/data/sr-inplace-${id}`;
      await writeTextFile(SERVICES.sshB, `${inPlace}/keep-me.txt`, 'kept\n');
      await writeTextFile(SERVICES.sshB, `${inPlace}/notes.txt`, 'stale\n');
      const merged = await lb.restore(run.id, { targetServerId: sshB.serverId, targetPath: inPlace });
      expect(merged.success).toBe(true);
      const mergedMode = await expectDedupReadModeLine(merged.log ?? '', {
        purpose: 'restore',
        streamPasses: PASSES,
        label: 'in-place path restore on ssh-b',
      });
      if (mergedMode === 'stream') {
        expect(merged.log ?? '').toContain('In place: merged into the existing');
      }
      expect(await readTextFile(SERVICES.sshB, `${inPlace}/keep-me.txt`)).toBe('kept\n');
      const mergedManifest = (await manifest(SERVICES.sshB, inPlace)).filter(
        (entry) => entry.path !== 'keep-me.txt'
      );
      compareManifests(before, mergedManifest, 'in-place restore on ssh-b');

      if (freshMode === 'stream') {
        const noRsync = `/data/sr-norsync-${id}`;
        const viaTar = await lb.restore(run.id, { targetServerId: noRsyncServerId, targetPath: noRsync });
        expect(viaTar.success).toBe(true);
        expect(viaTar.log ?? '').toContain('Transfer: tar stream over SSH (no temporary archive)');
        compareManifests(before, await manifest('ssh-norsync', noRsync), 'restore on ssh-norsync');
      }
    },
    TEST_TIMEOUT_MS
  );

  test(
    'single-file path backup restores onto ssh-b at the exact target path',
    async () => {
      const id = uniqueSuffix();
      const sourceFile = `/data/sr-single-${id}.db`;
      await execInService(SERVICES.sshA, `head -c 300000 /dev/urandom > ${shQuote(sourceFile)} && chmod 640 ${shQuote(sourceFile)}`);
      const sha = (await execInService(SERVICES.sshA, `sha256sum ${shQuote(sourceFile)} | cut -d' ' -f1`)).stdout.trim();
      const config = await lb.createBackup({
        ...pathBackupInput({
          name: `sr-single-${id}`,
          sourceKind: 'server',
          serverId: sshA.serverId,
          sourcePath: sourceFile,
          destinationKind: 'local',
          destinationPath: `/backups/sr-single-${id}`,
        }),
        enableDedup: true,
      });
      configIds.push(config.id);
      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');
      const target = `/data/sr-single-out-${id}/restored.db`;
      const restored = await lb.restore(run.id, { targetServerId: sshB.serverId, targetPath: target });
      expect(restored.success).toBe(true);
      expect(restored.log ?? '').toContain('Single-file backup: restored to the exact target path');
      await expectDedupReadModeLine(restored.log ?? '', {
        purpose: 'restore',
        streamPasses: PASSES,
        label: 'single-file restore on ssh-b',
      });
      const got = (await execInService(SERVICES.sshB, `sha256sum ${shQuote(target)} | cut -d' ' -f1; stat -c %a ${shQuote(target)}`)).stdout.trim().split('\n');
      expect(got[0]).toBe(sha);
      expect(got[1]).toBe('640');
      expect(await leftovers(SERVICES.sshB, `/data/sr-single-out-${id}`)).toBe('');
    },
    TEST_TIMEOUT_MS
  );

  test(
    'deduplicated Git mirror restores onto ssh-b over SSH stdin',
    async () => {
      const id = uniqueId('srgit');
      const bare = `/srv/git/${id}.git`;
      const work = `/tmp/git-work-${id}`;
      await execInService(
        SERVICES.sshA,
        `set -eu
git init --bare -b main ${shQuote(bare)} >/dev/null
git clone ${shQuote(bare)} ${shQuote(work)} >/dev/null 2>&1
cd ${shQuote(work)}
git config user.name 'LBT Test'; git config user.email 'lbt@example.test'
echo one > a.txt; git add a.txt; git commit -qm first; git tag v0
echo two > b.txt; git add b.txt; git commit -qm second
git push -q origin main --tags`
      );
      const refs = async (service: string, dir: string) =>
        (await execInService(service, `git --git-dir=${shQuote(dir)} for-each-ref --format='%(refname) %(objectname)' | LC_ALL=C sort`)).stdout.trim();
      const expected = await refs(SERVICES.sshA, bare);
      const keyId = await createFixtureSshKey(lb, `sr-git-key-${id}`);
      keyIds.push(keyId);
      const repo = await lb.post<{ id: string }>('/api/git-repos', {
        name: `sr-git-${id}`,
        url: `root@ssh-a:${bare}`,
        sshKeyId: keyId,
      });
      repoIds.push(repo.data.id);
      const config = await lb.createBackup({
        name: `sr-git-backup-${id}`,
        sourceKind: 'git',
        sourceGitRepoId: repo.data.id,
        sourceType: 'git_repo',
        sourcePath: '',
        destinationKind: 'local',
        destinationPath: `/backups/sr-git-${id}`,
        schedule: '0 3 * * *',
        enabled: false,
        enableEncryption: false,
        enableDedup: true,
        deleteExtraneous: false,
        enableVersioning: false,
        enableFileRetention: false,
      });
      configIds.push(config.id);
      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');
      const target = `/data/sr-git-out-${id}`;
      const restored = await lb.restore(run.id, { targetServerId: sshB.serverId, targetPath: target });
      expect(restored.success).toBe(true);
      expect(restored.log ?? '').toContain('Transfer: tar stream over SSH (no temporary archive on the target)');
      expect(restored.log ?? '').toContain('Remote Git restore:');
      await expectDedupReadModeLine(restored.log ?? '', {
        purpose: 'restore',
        streamPasses: PASSES,
        label: 'Git restore on ssh-b',
      });
      expect(await refs(SERVICES.sshB, `${target}/mirror.git`)).toBe(expected);
      await execInService(SERVICES.sshB, `git --git-dir=${shQuote(`${target}/mirror.git`)} fsck --no-progress --strict`);
      expect(await leftovers(SERVICES.sshB, '/data')).toBe('');
    },
    TEST_TIMEOUT_MS
  );
});
