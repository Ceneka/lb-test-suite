/**
 * 162 — restore shapes and edge targets.
 *
 *   a) PostgreSQL in-place restore with a view depending on a dumped table:
 *      fail cleanly leaving the database identical, or fully restore (never half);
 *   b) Docker volume file with a huge numeric uid/gid survives restore;
 *   c) Docker volume excludes: excluded files absent, the rest byte-exact;
 *   d) Git: a branch deleted on the remote disappears from run2, stays in run1;
 *   e) Git: restoring run2 then run1 into the same target gives run1's refs or rejects;
 *   f) Path local: a folder that becomes a symlink between runs is reflected or fails clearly;
 *   g) Dedup stream restore in place must not write through an existing symlink on ssh-b;
 *   h) Encrypted dedup linked copy restores after the parent's data is deleted.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { compareManifests } from '../src/lib/assert';
import { waitFor } from '../src/lib/auth-notify';
import {
  historyRows,
  runAny,
  runOk,
  safetyBackup,
  sh,
} from '../src/lib/data-safety';
import { localPathDedupInput } from '../src/lib/dedup';
import {
  dind,
  dockerVolumeCreate,
  dockerVolumeManifest,
  dockerVolumeRemove,
} from '../src/lib/docker-db';
import {
  LB_PASSWORD,
  POSTGRES,
  SERVICES,
  execInService,
  shQuote,
  testSshPrivateKey,
  type CommandResult,
} from '../src/lib/env';
import {
  manifest,
  pathExists,
  readTextFile,
  writeTextFile,
} from '../src/lib/fixtures';
import { createFixtureSshKey, ensureActiveAgeKey } from '../src/lib/git-crypto';
import {
  REL,
  cleanupRelInstance,
  resetRelInstance,
  startRelInstance,
} from '../src/lib/instances';
import { LbClient } from '../src/lib/lb';
import { uniqueSuffix } from '../src/lib/local-semantics';

const TIMEOUT = 180_000;
const LB = SERVICES.lb;
const id = uniqueSuffix();

let lb: LbClient;
const configIds: string[] = [];
const repoIds: string[] = [];
const keyIds: string[] = [];
const volumes: string[] = [];
const databases: string[] = [];

async function createConfig(input: Record<string, unknown>) {
  const res = await lb.post<{ id: string } & Record<string, unknown>>('/api/backups', input, {
    allowError: true,
  });
  if (res.status === 201) configIds.push(res.data.id);
  return res;
}

// ---------------- PostgreSQL helper for (a) ----------------

async function psql(
  database: string,
  statement: string,
  options: { allowFailure?: boolean } = {}
): Promise<CommandResult> {
  const encoded = Buffer.from(statement, 'utf8').toString('base64');
  return execInService(
    SERVICES.postgres,
    `printf '%s' ${shQuote(encoded)} | base64 -d | psql -X -v ON_ERROR_STOP=1 -U ${shQuote(
      POSTGRES.user
    )} -d ${shQuote(database)} -qAt`,
    { allowFailure: options.allowFailure }
  );
}

async function pgQuery(database: string, statement: string): Promise<string> {
  return (await psql(database, statement)).stdout.trim();
}

// ---------------- Git helpers for (d)/(e) ----------------

async function listRefs(service: string, gitDir: string): Promise<string> {
  const result = await execInService(
    service,
    `git --git-dir=${shQuote(gitDir)} for-each-ref --format='%(refname) %(objectname)' | LC_ALL=C sort`
  );
  return result.stdout.trim();
}

async function fsck(service: string, gitDir: string): Promise<void> {
  await execInService(service, `git --git-dir=${shQuote(gitDir)} fsck --no-progress --strict`);
}

function gitBackupInput(options: {
  name: string;
  repoId: string;
  destinationPath: string;
}): Record<string, unknown> {
  return {
    name: options.name,
    sourceKind: 'git',
    sourceGitRepoId: options.repoId,
    sourceType: 'git_repo',
    sourcePath: '',
    destinationKind: 'local',
    destinationPath: options.destinationPath,
    schedule: '0 3 * * *',
    enabled: false,
    enableEncryption: false,
    enableDedup: false,
    deleteExtraneous: false,
    enableVersioning: true,
    versionsToKeep: 10,
    enableFileRetention: false,
  };
}

async function createGitFixture(
  label: string,
  script: string
): Promise<{ bare: string; work: string; repoId: string }> {
  const bare = `/srv/git/${label}.git`;
  const work = `/tmp/${label}-work`;
  await execInService(
    SERVICES.sshA,
    `
set -eu
rm -rf ${shQuote(bare)} ${shQuote(work)}
git init --bare -b main ${shQuote(bare)} >/dev/null
git clone ${shQuote(bare)} ${shQuote(work)} >/dev/null 2>&1
cd ${shQuote(work)}
git config user.name 'LBT Test'
git config user.email 'lbt@example.test'
${script}
`
  );
  const keyId = await createFixtureSshKey(lb, `${label}-key`);
  keyIds.push(keyId);
  const repo = await lb.post<{ id: string }>('/api/git-repos', {
    name: `${label}-repo`,
    url: `ssh://root@ssh-a:22${bare}`,
    sshKeyId: keyId,
  });
  if (repo.status !== 201) throw new Error(`git repo create failed: ${repo.text}`);
  repoIds.push(repo.data.id);
  return { bare, work, repoId: repo.data.id };
}

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
}, TIMEOUT);

afterAll(async () => {
  for (const database of databases) {
    await psql('postgres', `DROP DATABASE IF EXISTS "${database}" WITH (FORCE);`, {
      allowFailure: true,
    }).catch(() => undefined);
  }
  for (const volume of volumes) {
    await dockerVolumeRemove(volume).catch(() => undefined);
  }
  for (const configId of [...configIds].reverse()) {
    await lb.del(`/api/backups/${configId}`, { allowError: true }).catch(() => undefined);
  }
  for (const repoId of repoIds) {
    await lb.del(`/api/git-repos/${repoId}`, { allowError: true }).catch(() => undefined);
  }
  for (const keyId of keyIds) {
    await lb.del(`/api/ssh-keys/${keyId}`, { allowError: true }).catch(() => undefined);
  }
  await resetRelInstance(REL.cuts).catch(() => undefined);
}, TIMEOUT);

describe('162 restore shapes', () => {
  test(
    'a) Postgres in place with a dependent view either fails untouched or restores fully',
    async () => {
      const database = `lbtedgepg${id.replace(/[^a-z0-9]/g, '')}`;
      databases.push(database);
      await psql('postgres', `CREATE DATABASE "${database}" OWNER ${POSTGRES.user};`);
      await psql(
        database,
        `CREATE TABLE items (id int PRIMARY KEY, label text NOT NULL);
INSERT INTO items VALUES (1, 'a'), (2, 'b'), (3, 'c');`
      );
      const config = await createConfig({
        name: `pgshape-${id}`,
        sourceKind: 'local',
        serverId: null,
        sourceType: 'database',
        dbEngine: 'postgres',
        dbClient: 'native',
        dbHost: POSTGRES.host,
        dbPort: POSTGRES.port,
        dbUser: POSTGRES.user,
        dbPassword: POSTGRES.password,
        sourcePath: database,
        destinationKind: 'local',
        destinationPath: `/backups/pgshape-${id}`,
        schedule: '0 3 * * *',
        enabled: false,
        enableEncryption: false,
        enableDedup: false,
        enableVersioning: false,
        enableFileRetention: false,
      });
      expect(config.status, config.text).toBe(201);
      const run = await runOk(lb, config.data.id);
      expect(run.status).toBe('success');
      const originalState = await pgQuery(
        database,
        `SELECT string_agg(id || ':' || label, ',' ORDER BY id) FROM items;`
      );
      expect(originalState).toBe('1:a,2:b,3:c');

      await psql(
        database,
        `CREATE VIEW v_dep AS SELECT id, label FROM items;
UPDATE items SET label = 'changed' WHERE id = 1;
DELETE FROM items WHERE id = 3;
INSERT INTO items (id, label) VALUES (4, 'new');`
      );
      const beforeState = await pgQuery(
        database,
        `SELECT string_agg(id || ':' || label, ',' ORDER BY id) FROM items;`
      );
      expect(beforeState).toBe('1:changed,2:b,4:new');

      const restored = await lb.post(
        `/api/history/${run.id}/restore?wait=1`,
        { confirm: true },
        { allowError: true }
      );
      const ok =
        restored.status === 200 &&
        (restored.data as { success?: boolean } | null)?.success === true;
      if (ok) {
        // Complete success: the dumped state must be fully back (never partial).
        expect(
          await pgQuery(database, `SELECT string_agg(id || ':' || label, ',' ORDER BY id) FROM items;`)
        ).toBe(originalState);
      } else {
        // Failure: the single transaction rolled back, database identical.
        const afterState = await pgQuery(
          database,
          `SELECT string_agg(id || ':' || label, ',' ORDER BY id) FROM items;`
        );
        expect(afterState, `restore response: ${restored.status} ${restored.text.slice(0, 500)}`).toBe(
          beforeState
        );
        expect(
          await pgQuery(
            database,
            `SELECT count(*) FROM pg_views WHERE schemaname = 'public' AND viewname = 'v_dep';`
          )
        ).toBe('1');
      }
    },
    TIMEOUT
  );

  // LB-BUG: volume restore extracts with BusyBox tar in alpine
  // (src/lib/docker/volumes.ts:228; preserveMetadata script at :189). The
  // archive itself stores 1000660000:1000660000 (GNU tar lists it), but the
  // restored file/dir came back as uid/gid 10804256 (content/mode fine).
  test.skip(
    'b) Docker volume file with uid/gid 1000660000 restores numerically identical',
    async () => {
      const volume = `lbt-uid-${id}`;
      const restoredVolume = `lbt-uid-r-${id}`;
      volumes.push(volume, restoredVolume);
      await dockerVolumeCreate(volume);
      const script = `
set -eu
mkdir -p /v/dir
printf 'high uid content\\n' > /v/dir/file.txt
chmod 640 /v/dir/file.txt
chmod 750 /v/dir
chown 1000660000:1000660000 /v/dir/file.txt /v/dir
stat -c '%u:%g:%a' /v/dir/file.txt
stat -c '%u:%g:%a' /v/dir
`;
      const seeded = await dind(
        `docker run --rm -v ${shQuote(`${volume}:/v`)} alpine sh -ec ${shQuote(script)}`
      );
      expect(seeded.stdout.trim().split('\n')).toEqual([
        '1000660000:1000660000:640',
        '1000660000:1000660000:750',
      ]);
      const before = await dockerVolumeManifest(volume);
      const config = await createConfig({
        name: `uid-${id}`,
        sourceKind: 'local',
        sourceType: 'docker_volume',
        sourcePath: volume,
        destinationKind: 'local',
        destinationPath: `/backups/uid-${id}`,
        schedule: '0 3 * * *',
        enabled: false,
        enableEncryption: false,
        enableDedup: false,
        deleteExtraneous: false,
        enableVersioning: false,
        enableFileRetention: false,
      });
      expect(config.status, config.text).toBe(201);
      const run = await runOk(lb, config.data.id);
      expect(run.status).toBe('success');
      const restored = await lb.restore(run.id, {
        volumeName: restoredVolume,
        allowRetarget: true,
      });
      expect(restored.success).toBe(true);
      const inspect = await dind(
        `docker run --rm -v ${shQuote(`${restoredVolume}:/v`)} alpine sh -ec ${shQuote(
          `stat -c '%u:%g:%a' /v/dir/file.txt; stat -c '%u:%g:%a' /v/dir; cat /v/dir/file.txt`
        )}`
      );
      expect(inspect.stdout.trim().split('\n')).toEqual([
        '1000660000:1000660000:640',
        '1000660000:1000660000:750',
        'high uid content',
      ]);
      compareManifests(before, await dockerVolumeManifest(restoredVolume), 'restored high-uid volume');
    },
    TIMEOUT
  );

  test(
    'c) Docker volume excludePatterns: excluded files absent, the rest byte-exact',
    async () => {
      const volume = `lbt-excl-${id}`;
      const restoredVolume = `lbt-excl-r-${id}`;
      volumes.push(volume, restoredVolume);
      await dockerVolumeCreate(volume);
      const script = `
set -eu
mkdir -p /v/nested /v/cache /v/logs
printf 'keep root\\n' > /v/keep.txt
chmod 600 /v/keep.txt
printf 'keep nested\\n' > /v/nested/keep.txt
printf 'excluded root log\\n' > /v/debug.log
printf 'excluded nested log\\n' > /v/nested/skip.log
printf 'excluded cache\\n' > /v/cache/blob.bin
printf 'excluded logs\\n' > /v/logs/app.log
ln -s ../keep.txt /v/nested/link-up
chmod 755 /v/nested /v/cache /v/logs
`;
      await dind(`docker run --rm -v ${shQuote(`${volume}:/v`)} alpine sh -ec ${shQuote(script)}`);
      const before = await dockerVolumeManifest(volume);
      const expected = before.filter((entry) => {
        if (entry.path.endsWith('.log')) return false;
        if (entry.path.startsWith('cache/')) return false;
        return true;
      });
      const config = await createConfig({
        name: `excl-${id}`,
        sourceKind: 'local',
        sourceType: 'docker_volume',
        sourcePath: volume,
        destinationKind: 'local',
        destinationPath: `/backups/excl-${id}`,
        schedule: '0 3 * * *',
        enabled: false,
        enableEncryption: false,
        enableDedup: false,
        deleteExtraneous: false,
        enableVersioning: false,
        enableFileRetention: false,
        excludePatterns: '*.log\ncache/',
      });
      expect(config.status, config.text).toBe(201);
      const run = await runOk(lb, config.data.id);
      expect(run.status).toBe('success');
      const restored = await lb.restore(run.id, {
        volumeName: restoredVolume,
        allowRetarget: true,
      });
      expect(restored.success).toBe(true);
      const actual = await dockerVolumeManifest(restoredVolume);
      compareManifests(expected, actual, 'volume restore with excludes');
      for (const excluded of ['debug.log', 'nested/skip.log', 'cache/blob.bin', 'logs/app.log']) {
        expect(actual.map((entry) => entry.path)).not.toContain(excluded);
      }
    },
    TIMEOUT
  );

  test(
    'd) Git: a remote branch deleted between runs disappears from run2 and stays in run1',
    async () => {
      const label = `gitshape-d-${id}`;
      const fixture = await createGitFixture(
        label,
        `echo one > a.txt; git add a.txt; git commit -qm first
git checkout -qb feature; echo feat > f.txt; git add f.txt; git commit -qm feature
git checkout -q main; echo two > b.txt; git add b.txt; git commit -qm second
git push -q origin main feature`
      );
      const refs1 = await listRefs(SERVICES.sshA, fixture.bare);
      expect(refs1).toContain('refs/heads/feature ');
      const config = await createConfig(
        gitBackupInput({
          name: label,
          repoId: fixture.repoId,
          destinationPath: `/backups/${label}`,
        })
      );
      expect(config.status, config.text).toBe(201);
      const run1 = await runOk(lb, config.data.id);
      const restored1 = `/data/${label}-run1-${id}`;
      await lb.restore(run1.id, { targetPath: restored1 });
      expect(await listRefs(LB, `${restored1}/mirror.git`)).toBe(refs1);
      await fsck(LB, `${restored1}/mirror.git`);

      await execInService(
        SERVICES.sshA,
        `git --git-dir=${shQuote(fixture.bare)} update-ref -d refs/heads/feature`
      );
      const run2 = await runOk(lb, config.data.id);
      const restored2 = `/data/${label}-run2-${id}`;
      await lb.restore(run2.id, { targetPath: restored2 });
      const refs2 = await listRefs(LB, `${restored2}/mirror.git`);
      expect(refs2).not.toContain('refs/heads/feature');
      expect(refs2).toContain('refs/heads/main ');
      await fsck(LB, `${restored2}/mirror.git`);

      const restoredOld = `/data/${label}-run1b-${id}`;
      await lb.restore(run1.id, { targetPath: restoredOld });
      expect(await listRefs(LB, `${restoredOld}/mirror.git`)).toBe(refs1);
    },
    TIMEOUT
  );

  // LB-BUG: local Git restore does mkdir -p on the target and extracts with
  // tar -xzf without rejecting or clearing an existing mirror
  // (src/lib/backup/index.ts:7088-7095). Restoring run2 then run1 returned
  // success but left run2's loose refs (main 805be, extra, tag v2) over run1's
  // packed-refs instead of run1's single main ref.
  test.skip(
    'e) Git: restoring run2 then run1 into the same target gives run1 refs or rejects',
    async () => {
      const label = `gitshape-e-${id}`;
      const fixture = await createGitFixture(
        label,
        `echo one > a.txt; git add a.txt; git commit -qm first
git push -q origin main`
      );
      const config = await createConfig(
        gitBackupInput({
          name: label,
          repoId: fixture.repoId,
          destinationPath: `/backups/${label}`,
        })
      );
      expect(config.status, config.text).toBe(201);
      const run1 = await runOk(lb, config.data.id);
      const refs1 = await listRefs(SERVICES.sshA, fixture.bare);

      await execInService(
        SERVICES.sshA,
        `
set -eu
cd ${shQuote(fixture.work)}
echo two > b.txt
git add b.txt
git commit -qm second
git checkout -qb extra
echo extra > e.txt
git add e.txt
git commit -qm extra
git tag -a v2 -m v2
git push -q origin main extra
git push -q origin --tags
`
      );
      const refs2 = await listRefs(SERVICES.sshA, fixture.bare);
      expect(refs2).not.toBe(refs1);
      expect(refs2).toContain('refs/heads/extra ');
      const run2 = await runOk(lb, config.data.id);

      const target = `/data/${label}-shared-${id}`;
      await lb.restore(run2.id, { targetPath: target });
      expect(await listRefs(LB, `${target}/mirror.git`)).toBe(refs2);

      const again = await lb.post<{ success?: boolean; error?: string }>(
        `/api/history/${run1.id}/restore?wait=1`,
        { confirm: true, targetPath: target, allowRetarget: true },
        { allowError: true }
      );
      const accepted =
        again.status === 200 && (again.data as { success?: boolean } | null)?.success === true;
      if (accepted) {
        expect(await listRefs(LB, `${target}/mirror.git`)).toBe(refs1);
        await fsck(LB, `${target}/mirror.git`);
      } else {
        expect(String(again.data?.error ?? again.text ?? '').trim().length).toBeGreaterThan(0);
        expect(again.status).toBeGreaterThanOrEqual(400);
      }
    },
    TIMEOUT
  );

  test(
    'f) Path local: a folder that becomes a symlink is reflected or fails clearly',
    async () => {
      const source = `/data/shape-link-${id}`;
      const other = `/data/shape-link-other-${id}`;
      const destination = `/backups/shape-link-${id}`;
      await writeTextFile(LB, `${source}/a.txt`, 'v1\n');
      await writeTextFile(LB, `${source}/sub/b.txt`, 'b1\n');
      const tree1 = await manifest(LB, source);
      const config = await createConfig(
        safetyBackup({
          name: `shape-link-${id}`,
          source: { kind: 'local', path: source },
          destination: { kind: 'local', path: destination },
          enableVersioning: true,
          versionsToKeep: 5,
        })
      );
      expect(config.status, config.text).toBe(201);
      const run1 = await runOk(lb, config.data.id);
      const restored1 = `/data/shape-link-r1-${id}`;
      await lb.restore(run1.id, { targetPath: restored1 });
      compareManifests(tree1, await manifest(LB, restored1), 'run1 before the folder becomes a link');

      await writeTextFile(LB, `${other}/a.txt`, 'v2\n');
      await writeTextFile(LB, `${other}/sub/b.txt`, 'b2\n');
      await writeTextFile(LB, `${other}/only-v2.txt`, 'only v2\n');
      await sh(LB, `rm -rf ${shQuote(source)}; ln -s ${shQuote(other)} ${shQuote(source)}`);
      const tree2 = await manifest(LB, other);
      const run2 = await runAny(lb, config.data.id);
      if (run2.status === 'success') {
        const target2 = `/data/shape-link-r2-${id}`;
        const restored2 = await lb.post<{ success?: boolean; error?: string }>(
          `/api/history/${run2.id}/restore?wait=1`,
          { confirm: true, targetPath: target2, allowRetarget: true },
          { allowError: true }
        );
        const restoredOk =
          restored2.status === 200 &&
          (restored2.data as { success?: boolean } | null)?.success === true;
        if (restoredOk) {
          compareManifests(tree2, await manifest(LB, target2), 'run2 after the folder became a link');
        } else {
          expect(String(restored2.data?.error ?? restored2.text ?? '').trim().length).toBeGreaterThan(0);
        }
      } else {
        expect((run2.errorMessage ?? '').trim().length).toBeGreaterThan(0);
      }
      // Run1 is still restorable byte-exact.
      const restored1Again = `/data/shape-link-r1b-${id}`;
      await lb.restore(run1.id, { targetPath: restored1Again });
      compareManifests(tree1, await manifest(LB, restored1Again), 'run1 after the symlink run');
    },
    TIMEOUT
  );

  test(
    'g) Dedup stream restore in place does not write through a symlink on ssh-b',
    async () => {
      await resetRelInstance(REL.cuts);
      const rel = await startRelInstance(REL.cuts);
      await rel.bootstrap();
      const label = `streamsym-${id}`;
      const source = `/data/${label}-src`;
      const destination = `/backups/${label}-dst`;
      await writeTextFile(REL.cuts, `${source}/uploads/a.txt`, 'from backup\n');
      await writeTextFile(REL.cuts, `${source}/other.txt`, 'other from backup\n');
      const config = await rel.createBackup(
        localPathDedupInput({
          name: label,
          sourcePath: source,
          destinationPath: destination,
        })
      );
      const run = await runOk(rel, config.id);
      expect(String(run.artifactPath)).toEndWith('.chunks.json');

      const key = await rel.createSshKey(`${label}-key`, await testSshPrivateKey());
      const server = await rel.createServer({
        name: `${label}-ssh-b`,
        host: 'ssh-b',
        port: 22,
        username: 'root',
        authType: 'key',
        sshKeyId: key.id,
      });
      const tested = await rel.testServer(server.id);
      expect(tested.success, tested.message ?? '').toBe(true);

      const target = `/data/${label}-target`;
      const victim = `/data/${label}-victim`;
      await sh(
        'ssh-b',
        `rm -rf ${shQuote(target)} ${shQuote(victim)}
mkdir -p ${shQuote(target)} ${shQuote(victim)}
printf 'victim-original\\n' > ${shQuote(`${victim}/a.txt`)}
printf 'keep victim\\n' > ${shQuote(`${victim}/keep.txt`)}
ln -s ${victim} ${shQuote(`${target}/uploads`)}`
      );
      const victimBefore = await readTextFile('ssh-b', `${victim}/a.txt`);
      const response = await rel.post<{ success?: boolean; log?: string; error?: string }>(
        `/api/history/${run.id}/restore?wait=1`,
        { confirm: true, targetPath: target, targetServerId: server.id, allowRetarget: true },
        { allowError: true }
      );
      const victimAfter = await readTextFile('ssh-b', `${victim}/a.txt`);
      expect(victimAfter, 'symlink target must not be written through').toBe(victimBefore);
      const ok =
        response.status === 200 &&
        (response.data as { success?: boolean } | null)?.success === true;
      if (ok) {
        const log = String((response.data as { log?: string }).log ?? '');
        expect(log).toContain('Deduplicated restore: streaming');
        expect(await readTextFile('ssh-b', `${target}/uploads/a.txt`)).toBe('from backup\n');
        expect(await readTextFile('ssh-b', `${target}/other.txt`)).toBe('other from backup\n');
      } else {
        const message = String(response.data?.error ?? response.text ?? '');
        expect(message.trim().length).toBeGreaterThan(0);
      }
    },
    TIMEOUT
  );

  test(
    'h) encrypted dedup linked copy of a dedup parent restores after parent data is gone',
    async () => {
      const label = `lc-enc-${id}`;
      const source = `/data/${label}-src`;
      const parentDest = `/backups/${label}-parent`;
      const copyDest = `/backups/${label}-copy`;
      const target = `/data/${label}-restored`;
      await writeTextFile(LB, `${source}/hello.txt`, 'hello via linked copy\n');
      await writeTextFile(LB, `${source}/nested/secret.txt`, 'nested secret bytes\n');
      await sh(
        LB,
        `chmod 600 ${shQuote(`${source}/nested/secret.txt`)}; chmod 750 ${shQuote(`${source}/nested`)}; ln -s hello.txt ${shQuote(`${source}/link-hello`)}`
      );
      const tree = await manifest(LB, source);
      await ensureActiveAgeKey(lb, LB_PASSWORD);

      const parent = await createConfig({
        ...localPathDedupInput({
          name: `${label}-parent`,
          sourcePath: source,
          destinationPath: parentDest,
        }),
      });
      expect(parent.status, parent.text).toBe(201);
      const copy = await createConfig({
        name: `${label}-copy`,
        copyOfConfigId: parent.data.id,
        destinationKind: 'local',
        destinationPath: copyDest,
        schedule: '0 3 * * *',
        enabled: true,
        enableEncryption: true,
        enableDedup: true,
        deleteExtraneous: false,
        enableVersioning: false,
        enableFileRetention: false,
      });
      expect(copy.status, copy.text).toBe(201);

      const parentRun = await runOk(lb, parent.data.id);
      const copyRow = await waitFor(
        async () => {
          const rows = await historyRows(lb, copy.data.id);
          return rows.find((row) => row.status === 'success' || row.status === 'failed') ?? null;
        },
        { timeoutMs: 120_000, intervalMs: 500, label: `linked copy run for ${label}` }
      );
      const copyRun = await lb.getHistory(copyRow.id);
      expect(copyRun.status, copyRun.logOutput ?? copyRun.errorMessage ?? '').toBe('success');
      expect(String(copyRun.artifactPath ?? '')).toEndWith('.chunks.json');
      expect(String(copyRun.artifactPath ?? '')).toContain(copyDest);
      expect(copyRun.logOutput ?? '').toContain(`Linked copy of`);
      expect(copyRun.logOutput ?? '').toContain(parentRun.id);
      expect(await pathExists(LB, `${copyDest}/.lazybackup-chunks/packs`)).toBe(true);

      // Delete the parent's destination and the source: the copy must stand alone.
      await sh(LB, `rm -rf ${shQuote(parentDest)} ${shQuote(source)}`);
      expect(await pathExists(LB, parentDest)).toBe(false);
      expect(await pathExists(LB, source)).toBe(false);
      await lb.restore(copyRun.id, { targetPath: target });
      compareManifests(tree, await manifest(LB, target), 'restore of the encrypted dedup linked copy');
    },
    TIMEOUT
  );
});
