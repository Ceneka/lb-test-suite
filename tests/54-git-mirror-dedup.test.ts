/**
 * 54 — Deduplicated Git bare-mirror backup + restore (`enableDedup`).
 *
 * Same fixture as scenario 50, with `enableDedup: true`: the per-URL mirror is
 * listed with the strict local adapter and streamed as `tar-member-fastcdc-v1`
 * members straight into the chunk store (`landGitMirrorDedup`, no temp tar).
 * Restoring the run must unpack `mirror.git` with every ref at the exact same
 * object id, and `git fsck --strict` must accept the result.
 *
 * The second test proves a deduplicated run is a point-in-time snapshot and
 * incremental: after a new commit + second run, the second run reuses more
 * catalogued mirror files than it fetches, restoring the first run still yields
 * the first refs and restoring the second run yields the new refs.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { SERVICES, execInService, shQuote } from '../src/lib/env';
import { createFixtureSshKey, uniqueId } from '../src/lib/git-crypto';
import { pathExists } from '../src/lib/fixtures';
import { LbClient } from '../src/lib/lb';
import type { HistoryEntry } from '../src/lib/lb';

let lb: LbClient;
const configIds: string[] = [];
const repoIds: string[] = [];
const keyIds: string[] = [];

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
});

afterAll(async () => {
  for (const id of configIds) {
    await lb.del(`/api/backups/${id}`, { allowError: true }).catch(() => undefined);
  }
  for (const id of repoIds) {
    await lb.del(`/api/git-repos/${id}`, { allowError: true }).catch(() => undefined);
  }
  for (const id of keyIds) {
    await lb.del(`/api/ssh-keys/${id}`, { allowError: true }).catch(() => undefined);
  }
}, 120_000);

const RUN_TIMEOUT_MS = 240_000;
const TEST_TIMEOUT_MS = 300_000;

/** `refname objectid` for every ref in a bare repo, byte-sorted. */
async function listRefs(service: string, gitDir: string): Promise<string> {
  const result = await execInService(
    service,
    `git --git-dir=${shQuote(gitDir)} for-each-ref --format='%(refname) %(objectname)' | LC_ALL=C sort`
  );
  return result.stdout.trim();
}

async function fsck(service: string, gitDir: string): Promise<void> {
  await execInService(
    service,
    `git --git-dir=${shQuote(gitDir)} fsck --no-progress --strict`
  );
}

/**
 * Create a bare repo with:
 * - main: 3 commits, tag v0 on the second
 * - feature: 1 commit, annotated tag v1
 */
async function createBareFixture(id: string): Promise<{ bare: string; work: string }> {
  const bare = `/srv/git/${id}.git`;
  const work = `/tmp/git-work-${id}`;
  await execInService(
    SERVICES.sshA,
    `
set -eu
rm -rf ${shQuote(work)} ${shQuote(bare)}
git init --bare -b main ${shQuote(bare)} >/dev/null
git clone ${shQuote(bare)} ${shQuote(work)} >/dev/null 2>&1
cd ${shQuote(work)}
git config user.name 'LBT Test'
git config user.email 'lbt@example.test'
echo one > a.txt
git add a.txt
git commit -qm 'first commit'
echo two > b.txt
git add b.txt
git commit -qm 'second commit'
git tag v0
git checkout -qb feature
echo feature > feature.txt
git add feature.txt
git commit -qm 'feature commit'
git tag -a v1 -m 'release v1'
git checkout -q main
echo three > c.txt
git add c.txt
git commit -qm 'third commit'
git push -q origin main feature
git push -q origin --tags
`
  );
  return { bare, work };
}

function gitBackupInput(options: {
  name: string;
  gitRepoId: string;
  destinationPath: string;
}) {
  return {
    name: options.name,
    sourceKind: 'git',
    sourceGitRepoId: options.gitRepoId,
    sourceType: 'git_repo',
    sourcePath: '',
    destinationKind: 'local',
    destinationPath: options.destinationPath,
    schedule: '0 3 * * *',
    enabled: false,
    enableEncryption: false,
    enableDedup: true,
    deleteExtraneous: false,
    enableVersioning: true,
    versionsToKeep: 10,
    enableFileRetention: false,
  };
}

function artifactPathOf(run: HistoryEntry): string {
  const artifactPath = run.artifactPath;
  if (typeof artifactPath !== 'string' || !artifactPath) {
    throw new Error(
      `Run ${run.id} finished with ${run.status} but has no artifactPath.\n${run.logOutput ?? ''}`
    );
  }
  return artifactPath;
}

describe('54 git mirror (dedup)', () => {
  test(
    'backup and restore reproduce every ref and pass git fsck',
    async () => {
      const id = uniqueId('git');
      const { bare } = await createBareFixture(id);
      const expectedRefs = await listRefs(SERVICES.sshA, bare);
      expect(expectedRefs).toContain('refs/heads/main ');
      expect(expectedRefs).toContain('refs/heads/feature ');
      expect(expectedRefs).toContain('refs/tags/v0 ');
      expect(expectedRefs).toContain('refs/tags/v1 ');
      expect(expectedRefs.split('\n')).toHaveLength(4);

      const keyId = await createFixtureSshKey(lb, `g5-git-key-${id}`);
      keyIds.push(keyId);

      // scp-like form (`root@host:/path`) — one of the two shapes accepted by
      // src/lib/git/mirror.ts. A second row checks the ssh:// form below.
      const repo = await lb.post<{ id: string; url: string }>('/api/git-repos', {
        name: `g5-git-repo-${id}`,
        url: `root@ssh-a:${bare}`,
        sshKeyId: keyId,
      });
      expect(repo.status).toBe(201);
      repoIds.push(repo.data.id);

      const sshUrlRepo = await lb.post<{ id: string }>('/api/git-repos', {
        name: `g5-git-repo-ssh-${id}`,
        url: `ssh://root@ssh-a:22${bare}`,
        sshKeyId: keyId,
      });
      expect(sshUrlRepo.status).toBe(201);
      repoIds.push(sshUrlRepo.data.id);

      const connection = await lb.get<{ success: boolean; refCount: number; message: string }>(
        `/api/git-repos/${repo.data.id}/test`
      );
      expect(connection.data.success).toBe(true);
      expect(connection.data.refCount).toBe(2); // ls-remote --heads: main + feature
      const connectionSsh = await lb.get<{ success: boolean; refCount: number }>(
        `/api/git-repos/${sshUrlRepo.data.id}/test`
      );
      expect(connectionSsh.data.success).toBe(true);
      expect(connectionSsh.data.refCount).toBe(2);

      const destination = `/backups/git-${id}`;
      const config = await lb.createBackup(
        gitBackupInput({
          name: `g5-git-backup-${id}`,
          gitRepoId: repo.data.id,
          destinationPath: destination,
        })
      );
      configIds.push(config.id);

      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');
      const artifact = artifactPathOf(run);
      expect(artifact.startsWith(`${destination}/`)).toBe(true);
      expect(artifact.endsWith('.tar.gz.chunks.json')).toBe(true);
      expect(run.logOutput ?? '').toContain('Archive built from mirror listing (tar-member-fastcdc-v1)');
      expect(await pathExists(SERVICES.lb, artifact)).toBe(true);
      // The run log reports how many refs the mirror contains.
      expect(run.logOutput ?? '').toMatch(/Refs: 4/);

      const restored = `/data/git-restore-${id}`;
      const restore = await lb.restore(run.id, {
        targetPath: restored,
        allowRetarget: true,
      });
      expect(restore.success).toBe(true);
      expect(restore.targetPath).toBe(restored);

      const mirror = `${restored}/mirror.git`;
      expect(await pathExists(SERVICES.lb, mirror)).toBe(true);
      const isBare = await execInService(
        SERVICES.lb,
        `git --git-dir=${shQuote(mirror)} rev-parse --is-bare-repository`
      );
      expect(isBare.stdout.trim()).toBe('true');

      const actualRefs = await listRefs(SERVICES.lb, mirror);
      expect(actualRefs).toBe(expectedRefs);
      await fsck(SERVICES.lb, mirror);
    },
    TEST_TIMEOUT_MS
  );

  test(
    'a later run does not change what an older history entry restores',
    async () => {
      const id = uniqueId('gitv');
      const { bare, work } = await createBareFixture(id);
      const refsV1 = await listRefs(SERVICES.sshA, bare);
      const keyId = await createFixtureSshKey(lb, `g5-gitv-key-${id}`);
      keyIds.push(keyId);
      const repo = await lb.post<{ id: string }>('/api/git-repos', {
        name: `g5-gitv-repo-${id}`,
        url: `ssh://root@ssh-a:22${bare}`,
        sshKeyId: keyId,
      });
      repoIds.push(repo.data.id);

      const destination = `/backups/gitv-${id}`;
      const config = await lb.createBackup(
        gitBackupInput({
          name: `g5-gitv-backup-${id}`,
          gitRepoId: repo.data.id,
          destinationPath: destination,
        })
      );
      configIds.push(config.id);

      const run1 = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run1.status).toBe('success');
      expect(run1.logOutput ?? '').toContain('Archive built from mirror listing (tar-member-fastcdc-v1)');
      const artifact1 = artifactPathOf(run1);

      // Move the source forward: a new commit on main and a new tag.
      await execInService(
        SERVICES.sshA,
        `
set -eu
cd ${shQuote(work)}
echo four > d.txt
git add d.txt
git commit -qm 'fourth commit'
git tag -a v2 -m 'release v2'
git push -q origin main
git push -q origin --tags
`
      );
      const refsV2 = await listRefs(SERVICES.sshA, bare);
      expect(refsV2).not.toBe(refsV1);
      expect(refsV2).toContain('refs/tags/v2 ');

      const run2 = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run2.status).toBe('success');
      const log2 = run2.logOutput ?? '';
      expect(log2).toContain('Archive built from mirror listing (tar-member-fastcdc-v1)');
      const m =
        /Incremental source: (\d+) entries listed, (\d+) files fetched \([^)]*\), (\d+) reused from catalog/.exec(
          log2
        );
      expect(m, `incremental source line in run 2 log:\n${log2.slice(-4000)}`).not.toBeNull();
      // The new commit adds a few objects/refs; most mirror files are reused.
      expect(Number(m![2])).toBeGreaterThan(0);
      expect(Number(m![3])).toBeGreaterThan(Number(m![2]));
      const artifact2 = artifactPathOf(run2);
      expect(artifact2).not.toBe(artifact1);
      expect(await pathExists(SERVICES.lb, artifact1)).toBe(true);
      expect(await pathExists(SERVICES.lb, artifact2)).toBe(true);

      // Restore the OLD run after the new one exists: it must still be v1.
      const restoredOld = `/data/gitv-restored-old-${id}`;
      const restoreOld = await lb.restore(run1.id, {
        targetPath: restoredOld,
        allowRetarget: true,
      });
      expect(restoreOld.success).toBe(true);
      const oldMirror = `${restoredOld}/mirror.git`;
      expect(await listRefs(SERVICES.lb, oldMirror)).toBe(refsV1);
      await fsck(SERVICES.lb, oldMirror);
      expect(await pathExists(SERVICES.lb, `${restoredOld}/mirror.git`)).toBe(true);

      // And the current run restores the new refs.
      const restoredNew = `/data/gitv-restored-new-${id}`;
      const restoreNew = await lb.restore(run2.id, {
        targetPath: restoredNew,
        allowRetarget: true,
      });
      expect(restoreNew.success).toBe(true);
      const newMirror = `${restoredNew}/mirror.git`;
      expect(await listRefs(SERVICES.lb, newMirror)).toBe(refsV2);
      await fsck(SERVICES.lb, newMirror);
    },
    TEST_TIMEOUT_MS
  );
});
