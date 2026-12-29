/**
 * 155 — stored copies stay faithful, and a recovered instance does no harm.
 *
 *   - a plain S3 folder does not bring deleted files back and does not touch
 *     objects it did not write;
 *   - an "unchanged" upload is not skipped when the object is gone;
 *   - a damaged Git mirror cache is replaced, not backed up;
 *   - an instance restored by hand starts paused, and restores an artifact
 *     newer than its records only after an explicit confirmation;
 *   - backslash names, read-only folders and absolute symlinks survive.
 *
 * The instance recovery reuses `lb-rel-safety` (scenario 152) from scratch.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { compareManifests } from '../src/lib/assert';
import { sleep, waitFor } from '../src/lib/auth-notify';
import {
  addMinioProfile,
  addServer,
  describeRun,
  expectRestores,
  expectTree,
  filesOnly,
  historyRows,
  runOk,
  safetyBackup,
  sh,
  versionFolders,
  versionNameOf,
  waitAny,
} from '../src/lib/data-safety';
import {
  SQLITE_CHECKSUM_SQL,
  dind,
  dockerVolumeCreate,
  dockerVolumeManifest,
  dockerVolumeRemove,
  sqliteQuery,
  sqliteScript,
  sqliteSeedSql,
} from '../src/lib/docker-db';
import { LB_PASSWORD, MINIO, SERVICES, shQuote, testSshPrivateKey } from '../src/lib/env';
import { createDataset } from '../src/lib/fixtures';
import {
  REL,
  cleanupRelInstance,
  killRelInstance,
  resetRelInstance,
  runInRelInstance,
  startRelInstance,
} from '../src/lib/instances';
import { LbClient } from '../src/lib/lb';
import { uniqueSuffix } from '../src/lib/local-semantics';
import { mcRun, s3ObjectExists, s3ObjectSha256 } from '../src/lib/s3';
import { treeManifest } from '../src/lib/server-paths';

const TIMEOUT = 300_000;
const LB = SERVICES.lb;
const REL_LB = REL.safety;
const id = uniqueSuffix();

let lb: LbClient;
let keyId = '';
let profileId = '';
const volumes: string[] = [];

// Same deterministic 0–30 s jitter as the product's cron ticks (scenario 131).
function hashConfigId(configId: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < configId.length; i += 1) {
    hash ^= configId.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function jitterMs(configId: string): number {
  return hashConfigId(configId) % 30_001;
}

function sqliteBackup(extra: Record<string, unknown>): Record<string, unknown> {
  return {
    sourceKind: 'local',
    sourceType: 'database',
    dbEngine: 'sqlite',
    dbClient: 'native',
    schedule: '0 3 * * *',
    enabled: false,
    enableEncryption: false,
    enableDedup: false,
    enableVersioning: false,
    enableFileRetention: false,
    ...extra,
  };
}

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  keyId = (await lb.createSshKey(`art-${id}`, await testSshPrivateKey())).id;
  profileId = await addMinioProfile(lb, { name: `art-${id}`, bucket: MINIO.destinationBucket });
}, TIMEOUT);

afterAll(async () => {
  for (const volume of volumes) await dockerVolumeRemove(volume);
  await cleanupRelInstance(REL_LB);
}, TIMEOUT);

describe('155 stored copies', () => {
  test(
    'a plain S3 folder: a deleted file stays deleted, objects of others are left alone',
    async () => {
      const source = `/data/s3tree-${id}`;
      const prefix = `s3tree-${id}`;
      await createDataset(LB, source);
      const strangers = [`${prefix}/somebody-else.txt`, `${prefix}-neighbour/file.txt`];
      await mcRun(
        strangers
          .map((key) => `echo keep | mc pipe ${shQuote(`lbt/${MINIO.destinationBucket}/${key}`)} >/dev/null`)
          .join('\n')
      );
      const config = await lb.createBackup(
        safetyBackup({
          name: `s3tree-${id}`,
          source: { kind: 'local', path: source },
          destination: { kind: 's3', profileId, path: prefix },
        })
      );
      const before = await Promise.all(
        strangers.map((key) => s3ObjectSha256(MINIO.destinationBucket, key))
      );
      await runOk(lb, config.id);
      await sh(LB, `rm ${source}/remove-me.txt; rm -r ${source}/nested; echo v2 > ${source}/notes.txt`);
      const tree = await treeManifest(LB, source);
      const second = await runOk(lb, config.id);
      await expectRestores(lb, second, {
        service: LB,
        targetPath: `${source}-restored`,
        expected: tree,
        label: 'restore after deleting files at the source',
        contentOnly: true,
      });
      expect(
        await Promise.all(strangers.map((key) => s3ObjectSha256(MINIO.destinationBucket, key)))
      ).toEqual(before);
    },
    TIMEOUT
  );

  test(
    'an unchanged database whose S3 object was deleted by hand is uploaded again',
    async () => {
      const file = `/data/skipgone-${id}.db`;
      await sqliteScript(LB, file, sqliteSeedSql(100));
      const checksum = await sqliteQuery(LB, file, SQLITE_CHECKSUM_SQL);
      const config = await lb.createBackup(
        sqliteBackup({
          name: `skipgone-${id}`,
          sourcePath: file,
          destinationKind: 's3',
          destinationS3ProfileId: profileId,
          destinationPath: `skipgone-${id}`,
        })
      );
      const first = await runOk(lb, config.id);
      const skipped = await runOk(lb, config.id);
      expect(skipped.uploadSkipped, describeRun(skipped)).toBe(true);
      const key = first.artifactPath!.replace(`s3://${MINIO.destinationBucket}/`, '');
      await mcRun(`mc rm ${shQuote(`lbt/${MINIO.destinationBucket}/${key}`)}`);
      const again = await runOk(lb, config.id);
      expect(again.uploadSkipped ?? false).toBe(false);
      expect(await s3ObjectExists(MINIO.destinationBucket, key)).toBe(true);
      await sh(LB, `rm ${file}`);
      await lb.restore(again.id, {});
      expect(await sqliteQuery(LB, file, SQLITE_CHECKSUM_SQL)).toBe(checksum);
    },
    TIMEOUT
  );

  test(
    'a damaged pack in the Git mirror cache is replaced before it is backed up',
    async () => {
      const bare = `/srv/git/damaged-${id}.git`;
      const refs = async (service: string, dir: string) =>
        (await sh(service, `git --git-dir=${shQuote(dir)} for-each-ref --format='%(refname) %(objectname)' | LC_ALL=C sort`)).trim();
      await sh(
        SERVICES.sshA,
        `git init -q --bare -b main ${bare}
git clone -q ${bare} /tmp/work-${id} 2>/dev/null
cd /tmp/work-${id}
git config user.name 'LBT Test'; git config user.email 'lbt@example.test'
for n in 1 2 3; do head -c 40000 /dev/urandom > blob-$n; git add .; git commit -qm "commit $n"; done
git tag -a v1 -m v1; git push -q origin main --tags`
      );
      const expected = await refs(SERVICES.sshA, bare);
      const repo = await lb.post<{ id: string }>('/api/git-repos', {
        name: `damaged-${id}`,
        url: `ssh://root@ssh-a:22${bare}`,
        sshKeyId: keyId,
      });
      const mirror = async () =>
        (
          await sh(
            LB,
            `for d in /app/data/cache/git-mirrors/*/mirror.git; do if grep -q ${shQuote(`damaged-${id}.git`)} "$d/config"; then echo "$d"; fi; done`
          )
        ).trim();
      for (const enableDedup of [true, false]) {
        const label = enableDedup ? 'dedup' : 'archive';
        const config = await lb.createBackup({
          name: `damaged-${label}-${id}`,
          sourceKind: 'git',
          sourceGitRepoId: repo.data.id,
          sourceType: 'git_repo',
          sourcePath: '',
          destinationKind: 'local',
          destinationPath: `/backups/damaged-${label}-${id}`,
          schedule: '0 3 * * *',
          enabled: false,
          enableEncryption: false,
          enableDedup,
          enableVersioning: true,
          versionsToKeep: 5,
        });
        await runOk(lb, config.id);
        // Silent disk damage: same size and mtime, different bytes.
        const damaged = await sh(
          LB,
          `cd ${shQuote(await mirror())}
for p in objects/pack/*.pack; do
  touch -r "$p" /tmp/pack-ref; chmod u+w "$p"
  head -c 2000 /dev/zero | dd of="$p" bs=1 seek=30000 conv=notrunc 2>/dev/null
  touch -r /tmp/pack-ref "$p"; echo "$p"
done
if git --git-dir=. fsck >/dev/null 2>&1; then echo STILL-FINE; fi`
        );
        expect(damaged).toContain('.pack');
        expect(damaged).not.toContain('STILL-FINE');
        const run = await runOk(lb, config.id);
        const target = `/data/damaged-restored-${label}-${id}`;
        await lb.restore(run.id, { targetPath: target });
        await sh(LB, `git --git-dir=${target}/mirror.git fsck --strict --no-progress`);
        expect(await refs(LB, `${target}/mirror.git`)).toBe(expected);
        await sh(LB, `git --git-dir=${shQuote(await mirror())} fsck --no-progress`);
      }
    },
    TIMEOUT
  );

  test(
    'Docker volumes with a backslash name, a read-only folder and an absolute symlink are exact',
    async () => {
      const volume = `lbt-hard-${id}`;
      volumes.push(volume);
      await dockerVolumeCreate(volume);
      const script = `cd /v; mkdir -p 'dir\\sub' ro/inner
printf one > 'back\\slash.txt'; printf two > 'dir\\sub/new\\name'; printf three > ro/inner/file
ln -s /etc/hosts absolute; ln -s /v/ro/inner/file absolute-inside; ln -s 'back\\slash.txt' relative
chmod 444 ro/inner/file; chmod 555 ro/inner ro`;
      await dind(`docker run --rm -v ${volume}:/v alpine sh -ec ${shQuote(script)}`);
      const tree = await dockerVolumeManifest(volume);
      expect(tree.map((entry) => entry.path)).toContain('back\\slash.txt');
      expect(tree).toHaveLength(9);
      for (const enableDedup of [true, false]) {
        const config = await lb.createBackup({
          ...safetyBackup({
            name: `hard-${enableDedup}-${id}`,
            source: { kind: 'local', path: volume },
            destination: { kind: 'local', path: `/backups/hard-${enableDedup}-${id}` },
            enableDedup,
          }),
          sourceType: 'docker_volume',
        });
        const run = await runOk(lb, config.id);
        const restored = `${volume}-${enableDedup}`;
        volumes.push(restored);
        await lb.restore(run.id, { volumeName: restored });
        compareManifests(tree, await dockerVolumeManifest(restored), `volume, dedup=${enableDedup}`);
      }
    },
    TIMEOUT
  );

  test(
    'deduplicated folder: the same names, restored by a user that is not root',
    async () => {
      const server = await addServer(lb, {
        host: 'ssh-a',
        keyId,
        label: `hard-${id}`,
        username: 'lbt',
      });
      const home = `/data/hard-${id}`;
      const source = `${home}/source`;
      await sh(
        SERVICES.sshA,
        `mkdir -p ${source}/ro/inner '${source}/dir\\sub'; cd ${source}
printf one > 'back\\slash.txt'; printf two > 'dir\\sub/new\\name'; printf three > ro/inner/file
ln -s 'back\\slash.txt' relative
chmod 444 ro/inner/file; chmod 555 ro/inner ro; chown -Rh lbt:lbt ${home}`
      );
      const tree = await treeManifest(SERVICES.sshA, source);
      // Like rsync --safe-links, a folder restore leaves this one out and says so.
      await sh(SERVICES.sshA, `ln -s /etc/hosts ${source}/absolute; chown -h lbt:lbt ${source}/absolute`);
      const config = await lb.createBackup(
        safetyBackup({
          name: `hard-folder-${id}`,
          source: { kind: 'server', serverId: server, path: source },
          destination: { kind: 'local', path: `/backups/hard-folder-${id}` },
          enableDedup: true,
        })
      );
      const run = await runOk(lb, config.id);
      const result = await lb.restore(run.id, { targetPath: `${home}/restored` });
      await expectTree(SERVICES.sshA, `${home}/restored`, tree, 'folder restored by lbt');
      expect(result.log).toContain('absolute');
      expect(filesOnly(tree)).toHaveLength(3);
    },
    TIMEOUT
  );
});

describe('155 instance recovery by hand', () => {
  test(
    'starts paused, does not touch the destinations, and restores a newer dump only when told to',
    async () => {
      await resetRelInstance(REL_LB);
      let rel = await startRelInstance(REL_LB);
      await rel.bootstrap();
      const relKey = (await rel.createSshKey(`rec-${id}`, await testSshPrivateKey())).id;
      const sshB = await addServer(rel, { host: 'ssh-b', keyId: relKey, label: `rec-${id}` });

      const file = `/data/rec-${id}.db`;
      await sqliteScript(REL_LB, file, sqliteSeedSql(100));
      const dump = await rel.createBackup(
        sqliteBackup({
          name: `rec-db-${id}`,
          sourcePath: file,
          destinationKind: 'server',
          destinationServerId: sshB,
          destinationPath: `/data/rec-db-${id}`,
        })
      );
      const recorded = await runOk(rel, dump.id);

      const source = `/data/rec-tree-${id}`;
      const versionsPath = `/data/rec-versions-${id}`;
      await createDataset(REL_LB, source);
      const scheduled = await rel.createBackup(
        safetyBackup({
          name: `rec-cron-${id}`,
          source: { kind: 'local', path: source },
          destination: { kind: 'server', serverId: sshB, path: versionsPath },
          enableVersioning: true,
          versionsToKeep: 1,
          enabled: true,
          schedule: '* * * * *',
        })
      );
      const good = await runOk(rel, scheduled.id);
      // This version is still being written when the instance is copied, and the
      // original completes it afterwards.
      const slowSource = `/data/rec-slow-${id}`;
      const slowVersions = `/data/rec-slow-versions-${id}`;
      await createDataset(REL_LB, slowSource);
      const slow = await rel.createBackup(
        safetyBackup({
          name: `rec-slow-${id}`,
          source: { kind: 'local', path: slowSource },
          destination: { kind: 'server', serverId: sshB, path: slowVersions },
          enableVersioning: true,
          versionsToKeep: 5,
        })
      );
      await runOk(rel, slow.id);
      await sh(REL_LB, `head -c 20000000 /dev/urandom > ${slowSource}/new.bin`);
      const slowTree = await treeManifest(REL_LB, slowSource);
      await rel.put(`/api/backups/${slow.id}`, { bandwidthLimitKbps: 512 });
      const inFlight = await rel.runBackup(slow.id);
      await waitFor(async () => (await versionFolders(SERVICES.sshB, slowVersions)).length === 2, {
        label: 'the version being written',
      });

      const instance = await rel.createBackup({
        ...safetyBackup({
          name: `rec-instance-${id}`,
          source: { kind: 'local', path: '' },
          destination: { kind: 'local', path: `/backups/rec-instance-${id}` },
        }),
        sourceType: 'lazybackup_instance',
        sourcePath: 'lazybackup',
      });
      const archive = (await runOk(rel, instance.id)).artifactPath!;
      expect(archive).toEndWith('.tar.gz');

      expect((await rel.getHistory(inFlight)).status, 'copied while the run was going').toBe('running');
      const completed = await waitAny(rel, inFlight);
      expect(completed.status, describeRun(completed)).toBe('success');

      // The original goes on: a newer dump replaces the recorded one.
      await sqliteScript(REL_LB, file, "UPDATE items SET label = 'newer' WHERE id < 20; DELETE FROM items WHERE id > 80;");
      const newer = await sqliteQuery(REL_LB, file, SQLITE_CHECKSUM_SQL);
      await runOk(rel, dump.id);
      await killRelInstance(REL_LB);

      // A new machine: nothing but the database from the archive.
      const extracted = await runInRelInstance(
        REL_LB,
        `set -e; find /app/data -mindepth 1 -delete; mkdir /tmp/restored; tar -xzf ${shQuote(archive)} -C /tmp/restored
cd "$(dirname "$(find /tmp/restored -name data.db | head -n1)")"; cp data.db* /app/data/; chmod 600 /app/data/data.db*; ls /app/data`
      );
      expect(extracted.stdout).toContain('data.db');
      rel = await startRelInstance(REL_LB);
      await rel.login(LB_PASSWORD);

      const paused = await rel.get<{ paused: boolean }>('/api/scheduler');
      expect(paused.data.paused).toBe(true);
      const rowsBefore = await historyRows(rel, scheduled.id);
      const versionsBefore = await versionFolders(SERVICES.sshB, versionsPath);
      expect(versionsBefore).toHaveLength(1);

      // The stored dump is not the recorded one: refused, target untouched.
      await sqliteScript(REL_LB, file, 'DELETE FROM items;');
      const refused = await rel.post(
        `/api/history/${recorded.id}/restore?wait=1`,
        { confirm: true },
        { allowError: true }
      );
      expect(refused.status, refused.text.slice(0, 800)).toBe(409);
      expect(await sqliteQuery(REL_LB, file, 'SELECT count(*) FROM items;')).toBe('0');
      const accepted = await rel.post<{ success?: boolean }>(
        `/api/history/${recorded.id}/restore?wait=1`,
        { confirm: true, acceptChangedArtifact: true },
        { allowError: true }
      );
      expect(accepted.status, accepted.text.slice(0, 800)).toBe(200);
      expect(await sqliteQuery(REL_LB, file, SQLITE_CHECKSUM_SQL)).toBe(newer);

      // Wait past the next real cron tick plus this config's deterministic
      // jitter (0–30 s) and a 5 s margin: while paused nothing may run.
      const nextTick =
        Math.floor(Date.now() / 60_000) * 60_000 + 60_000 + jitterMs(scheduled.id) + 5_000;
      await sleep(Math.max(0, nextTick - Date.now()));
      expect(await historyRows(rel, scheduled.id)).toHaveLength(rowsBefore.length);
      expect(await versionFolders(SERVICES.sshB, versionsPath)).toEqual(versionsBefore);

      const unconfirmed = await rel.post('/api/scheduler/resume', {}, { allowError: true });
      expect(unconfirmed.status).toBe(400);
      expect((await rel.get<{ paused: boolean }>('/api/scheduler')).data.paused).toBe(true);
      const resumed = await rel.post<{ paused: boolean }>('/api/scheduler/resume', { confirm: true });
      expect(resumed.data.paused).toBe(false);
      const run = await waitFor(
        async () =>
          (await historyRows(rel, scheduled.id)).find(
            (row) =>
              row.status === 'success' &&
              row.id !== good.id &&
              !rowsBefore.some((old) => old.id === row.id)
          ),
        { timeoutMs: 120_000, label: 'the first scheduled run after resuming' }
      );
      await rel.put(`/api/backups/${scheduled.id}`, { enabled: false });
      expect(await versionFolders(SERVICES.sshB, versionsPath)).toContain(versionNameOf(run));
      expect(await versionFolders(SERVICES.sshB, versionsPath)).not.toContain(versionsBefore[0]!);
      expect((await rel.getHistory(inFlight)).status, 'unfinished in the snapshot').toBe('failed');
      await rel.put(`/api/backups/${slow.id}`, { bandwidthLimitKbps: null });
      await runOk(rel, slow.id);
      expect(await versionFolders(SERVICES.sshB, slowVersions)).toHaveLength(3);
      await expectTree(
        SERVICES.sshB,
        `${slowVersions}/${versionNameOf(completed)}`,
        slowTree,
        'the version the original completed after the snapshot'
      );
      await expectRestores(rel, run, {
        service: REL_LB,
        targetPath: `${source}-restored`,
        expected: await treeManifest(REL_LB, source),
        label: 'scheduled run after resuming',
      });
    },
    TIMEOUT + 60_000
  );
});
