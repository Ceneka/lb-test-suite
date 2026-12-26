/**
 * 151 — folder copies end up exactly where, and exactly what, they should be.
 *
 *   - paths with spaces, quotes, `$`, `*`, `[1]` and unicode, in both directions
 *     over SSH, next to a similarly named sibling the remote shell would match;
 *   - servers without rsync: excludes, no extra folder level, no writes through
 *     a symlink planted at the destination or at the restore target;
 *   - restores repair files damaged without a size or mtime change;
 *   - a destination inside the source does not back itself up;
 *   - a source that is one file, restored in place;
 *   - files deleted while the run is reading them;
 *   - encrypted folders: symlinked source, exclude equal to the source's name.
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import { uniqueSuffix } from '../src/lib/auth-notify';
import {
  addMinioProfile,
  addServer,
  describeRun,
  expectRestores,
  expectTree,
  runAny,
  runOk,
  safetyBackup,
  sh,
  versionNameOf,
  type SafetyEndpoint,
} from '../src/lib/data-safety';
import { MINIO, SERVICES, shQuote, testSshPrivateKey } from '../src/lib/env';
import { createDataset, readTextFile, writeTextFile } from '../src/lib/fixtures';
import { ensureAgeVault } from '../src/lib/bro';
import { LbClient } from '../src/lib/lb';
import { restoreTestWaitTrue } from '../src/lib/restore-test';
import { s3Files, s3Manifest } from '../src/lib/s3';
import { treeManifest } from '../src/lib/server-paths';

const TIMEOUT = 300_000;
const LB = SERVICES.lb;
const id = uniqueSuffix();

/** `[1]` matches `1` and `*` matches anything: the sibling is what a glob would hit. */
const ODD = `it's "odd" $HOME \`x\` [1] * ñ☃`;
const SIBLING = `it's "odd" $HOME \`x\` 1 zz ñ☃`;

let lb: LbClient;
let s3 = '';
const servers: Record<string, string> = {};

function at(service: string, path: string): SafetyEndpoint {
  return service === LB
    ? { kind: 'local', path }
    : { kind: 'server', path, serverId: servers[service]! };
}

/** Small tree with the file names people really have. */
async function seedOdd(service: string, root: string, marker: string): Promise<void> {
  const files: Array<[string, string]> = [
    ['photo[1].jpg', `bracket ${marker}\n`],
    ['photo1.jpg', `one ${marker}\n`],
    ['a * b?.txt', `star ${marker}\n`],
    ["quote's $PATH \"x\".txt", `quote ${marker}\n`],
    ['-rf', `dash ${marker}\n`],
    [`sub [x]/ñandú ☃.txt`, `deep ${marker}\n`],
  ];
  for (const [name, content] of files) await writeTextFile(service, `${root}/${name}`, content);
}

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  await ensureAgeVault(lb);
  const keyId = (await lb.createSshKey(`copy-key-${id}`, await testSshPrivateKey())).id;
  for (const host of ['ssh-a', 'ssh-b', 'ssh-norsync']) {
    servers[host] = await addServer(lb, { host, keyId, label: `copy-${host}-${id}` });
  }
  s3 = await addMinioProfile(lb, { name: `copy-s3-${id}`, bucket: MINIO.destinationBucket });
}, TIMEOUT);

describe('151 special characters in remote paths', () => {
  const routes: Array<[string, string]> = [
    ['ssh-a', LB],
    ['ssh-norsync', LB],
    [LB, 'ssh-a'],
    [LB, 'ssh-norsync'],
    ['ssh-a', 'ssh-b'],
    ['ssh-a', 'ssh-norsync'],
  ];
  for (const [from, to] of routes) {
    test(
      `${from} → ${to}: the literal folder is copied and its sibling is never touched`,
      async () => {
        const base = `/data/odd-${from}-${to}-${id}`;
        const source = `${base}-src/${ODD}`;
        const destination = `${base}-dst/${ODD}`;
        const target = `${base}-restore/${ODD}`;
        await seedOdd(from, source, 'wanted');
        await seedOdd(from, `${base}-src/${SIBLING}`, 'other');
        await seedOdd(to, `${base}-dst/${SIBLING}`, 'unrelated');
        await seedOdd(from, `${base}-restore/${SIBLING}`, 'unrelated');
        const tree = await treeManifest(from, source);
        const destinationSibling = await treeManifest(to, `${base}-dst/${SIBLING}`);
        const targetSibling = await treeManifest(from, `${base}-restore/${SIBLING}`);

        const config = await lb.createBackup(
          safetyBackup({
            name: `odd-${from}-${to}-${id}`,
            source: at(from, source),
            destination: at(to, destination),
            deleteExtraneous: true,
          })
        );
        const run = await runOk(lb, config.id);
        await expectTree(to, destination, tree, 'backup of the odd folder');
        await expectTree(to, `${base}-dst/${SIBLING}`, destinationSibling, 'destination sibling');

        await expectRestores(lb, run, {
          service: from,
          targetPath: target,
          expected: tree,
          label: 'restore to an odd folder',
        });
        await expectTree(from, `${base}-restore/${SIBLING}`, targetSibling, 'restore sibling');
        expect(await sh(from, `ls -1A ${shQuote(`${base}-restore`)} | wc -l`)).toMatch(/^\s*2\s*$/);
      },
      TIMEOUT
    );
  }

  test(
    'an encrypted archive lands in and restores from an odd folder',
    async () => {
      const source = `/data/odd-age-src-${id}/${ODD}`;
      const base = `/data/odd-age-dst-${id}`;
      await seedOdd(LB, source, 'secret');
      await seedOdd('ssh-b', `${base}/${SIBLING}`, 'unrelated');
      const tree = await treeManifest(LB, source);
      const sibling = await treeManifest('ssh-b', `${base}/${SIBLING}`);
      const config = await lb.createBackup(
        safetyBackup({
          name: `odd-age-${id}`,
          source: at(LB, source),
          destination: at('ssh-b', `${base}/${ODD}`),
          enableEncryption: true,
        })
      );
      const run = await runOk(lb, config.id);
      const landed = await treeManifest('ssh-b', `${base}/${ODD}`);
      expect(landed.map((entry) => entry.path)).toEqual([`odd-age-${id}.tar.gz.age`]);
      await expectTree('ssh-b', `${base}/${SIBLING}`, sibling, 'archive sibling');
      await expectRestores(lb, run, {
        service: LB,
        targetPath: `/data/odd-age-restored-${id}`,
        expected: tree,
        label: 'restore of the encrypted archive',
      });
    },
    TIMEOUT
  );
});

describe('151 servers without rsync', () => {
  for (const from of [LB, 'ssh-a']) {
    test(
      `push from ${from}: excludes, no extra level, nothing written through planted symlinks`,
      async () => {
        const source = `/data/plant-src-${id}`;
        const destination = `/data/plant-dst-${from}-${id}`;
        const target = `/data/plant-target-${from}-${id}`;
        const victim = `/data/plant-victim-${from}-${id}`;
        const host = 'ssh-norsync';
        await createDataset(from, source);
        const kept = await treeManifest(from, source);
        await writeTextFile(from, `${source}/skip.log`, 'excluded\n');
        await writeTextFile(from, `${source}/nested/skip.log`, 'excluded\n');
        await writeTextFile(from, `${source}/cache/blob`, 'excluded\n');

        await writeTextFile(host, `${victim}/dir/a/b/deep.txt`, 'do not touch\n');
        await writeTextFile(host, `${victim}/notes.txt`, 'do not touch\n');
        const victimTree = await treeManifest(host, victim);
        const plant = (root: string) =>
          sh(
            host,
            `mkdir -p ${shQuote(root)}
ln -s ${shQuote(`${victim}/dir`)} ${shQuote(`${root}/nested`)}
ln -s ${shQuote(`${victim}/notes.txt`)} ${shQuote(`${root}/notes.txt`)}`
          );
        await plant(destination);
        await plant(target);

        const config = await lb.createBackup(
          safetyBackup({
            name: `plant-${from}-${id}`,
            source: at(from, source),
            destination: at(host, destination),
            excludePatterns: '*.log\ncache/',
          })
        );
        const run = await runOk(lb, config.id);
        await expectTree(host, victim, victimTree, 'folder behind the planted symlinks');
        await expectTree(host, destination, kept, 'pushed tree');
        expect(Number(run.fileCount ?? 0), 'the run counts its files').toBeGreaterThan(0);

        // A second run used to add another level (and, relayed, a new folder each time).
        const second = await runOk(lb, config.id);
        await expectTree(host, destination, kept, 'pushed tree after a second run');

        await expectRestores(lb, second, {
          service: host,
          targetPath: target,
          targetServerId: servers[host]!,
          expected: kept,
          label: 'restore onto a server without rsync',
        });
        await expectTree(host, victim, victimTree, 'folder behind the target symlinks');
      },
      TIMEOUT
    );
  }
});

describe('151 restores repair', () => {
  for (const host of [LB, 'ssh-a', 'ssh-norsync']) {
    test(
      `${host}: files damaged with the same size and mtime come back`,
      async () => {
        const source = `/data/repair-${host}-${id}`;
        await createDataset(host, source);
        const tree = await treeManifest(host, source);
        const config = await lb.createBackup(
          safetyBackup({
            name: `repair-${host}-${id}`,
            source: at(host, source),
            destination: { kind: 'local', path: `/backups/repair-${host}-${id}` },
          })
        );
        const run = await runOk(lb, config.id);
        await sh(
          host,
          `cd ${shQuote(source)}
for f in notes.txt nested/a/b/deep.txt big-5mib.bin; do
  touch -r "$f" /tmp/repair-ref
  size=$(stat -c %s "$f")
  head -c "$size" /dev/zero | tr '\\0' X > "$f"
  touch -r /tmp/repair-ref "$f"
  [ "$(stat -c %s "$f")" = "$size" ]
done`
        );
        expect((await treeManifest(host, source)).filter((e) => tree.every((t) => t.sha256 !== e.sha256))).toHaveLength(3);
        await lb.restore(run.id, { targetPath: source });
        await expectTree(host, source, tree, `in-place restore on ${host}`);
      },
      TIMEOUT
    );
  }
});

describe('151 changes within one second', () => {
  test(
    'a file changed again in the same second, with the same size, is copied by the next version',
    async () => {
      const source = `/data/same-second-${id}`;
      const file = `${source}/state.txt`;
      await writeTextFile(LB, file, 'state-0\n');
      await sh('lb', `touch -d @1767225600.1 ${file} 2>/dev/null || bun -e 'require("fs").utimesSync("${file}", 1767225600.1, 1767225600.1)'`);
      const config = await lb.createBackup(
        safetyBackup({
          name: `same-second-${id}`,
          source: at(LB, source),
          destination: at(LB, `/backups/same-second-${id}`),
          enableVersioning: true,
          versionsToKeep: 5,
        })
      );
      await runOk(lb, config.id);
      await writeTextFile(LB, file, 'state-1\n');
      await sh('lb', `touch -d @1767225600.8 ${file} 2>/dev/null || bun -e 'require("fs").utimesSync("${file}", 1767225600.8, 1767225600.8)'`);
      const second = await runOk(lb, config.id);
      expect(await readTextFile(LB, `${second.artifactPath}/state.txt`)).toBe('state-1\n');
    },
    TIMEOUT
  );
});

describe('151 restore test', () => {
  test(
    'a folder on an SSH server with spaces in its names passes its restore test',
    async () => {
      const source = `/data/spaces src-${id}`;
      await createDataset(LB, source);
      await writeTextFile(LB, `${source}/a folder/two  spaces .txt`, 'spaces\n');
      const config = await lb.createBackup(
        safetyBackup({
          name: `spaces-${id}`,
          source: at(LB, source),
          destination: at('ssh-b', `/data/spaces dst-${id}`),
        })
      );
      await runOk(lb, config.id);
      const tested = await restoreTestWaitTrue(lb, config.id);
      expect(tested.status, tested.logOutput ?? tested.errorMessage ?? '').toBe('ok');
    },
    TIMEOUT
  );
});

describe('151 destination inside the source', () => {
  for (const host of [LB, 'ssh-a']) {
    test(
      `${host}: plain versions hold the data once`,
      async () => {
        const source = `/data/inside-${host}-${id}`;
        await createDataset(host, source);
        const tree = await treeManifest(host, source);
        const config = await lb.createBackup(
          safetyBackup({
            name: `inside-${host}-${id}`,
            source: at(host, source),
            destination: at(host, `${source}/my backups [1]`),
            enableVersioning: true,
            versionsToKeep: 5,
          })
        );
        let last = '';
        for (let i = 0; i < 3; i += 1) {
          const run = await runOk(lb, config.id);
          expect(run.logOutput ?? '').toContain('is inside the source: excluded');
          last = run.id;
          await expectTree(
            host,
            `${source}/my backups [1]/${versionNameOf(run)}`,
            tree,
            `version ${i + 1}`
          );
        }
        await expectRestores(lb, { id: last }, {
          service: host,
          targetPath: `${source}-restored`,
          expected: tree,
          label: 'restore of the third version',
        });
      },
      TIMEOUT
    );
  }

  for (const host of [LB, 'ssh-a']) {
    test(
      `${host}: a mirror kept inside its emptied source is not wiped`,
      async () => {
        const source = `/data/inside-mirror-${host}-${id}`;
        await createDataset(host, source);
        const tree = await treeManifest(host, source);
        const config = await lb.createBackup(
          safetyBackup({
            name: `inside-mirror-${host}-${id}`,
            source: at(host, source),
            destination: at(host, `${source}/copy`),
            deleteExtraneous: true,
          })
        );
        const good = await runOk(lb, config.id);
        await sh(host, `find ${shQuote(source)} -mindepth 1 -maxdepth 1 ! -name copy -exec rm -rf {} +`);
        const run = await runAny(lb, config.id);
        expect(run.status, describeRun(run)).toBe('failed');
        expect(run.errorMessage ?? '').toContain('Source is empty');
        await expectTree(host, `${source}/copy`, tree, 'the copy after the empty run');
        await lb.restore(good.id, { targetPath: `${source}-restored` });
        await expectTree(host, `${source}-restored`, tree, 'restore of the surviving copy');
      },
      TIMEOUT
    );
  }

  test(
    'an encrypted archive never contains the earlier archives',
    async () => {
      const source = `/data/inside-age-${id}`;
      await createDataset(LB, source);
      const tree = await treeManifest(LB, source);
      const config = await lb.createBackup(
        safetyBackup({
          name: `inside-age-${id}`,
          source: at(LB, source),
          destination: at(LB, `${source}/backups`),
          enableEncryption: true,
          enableVersioning: true,
          versionsToKeep: 5,
        })
      );
      const sizes: number[] = [];
      let last = '';
      for (let i = 0; i < 3; i += 1) {
        const run = await runOk(lb, config.id);
        sizes.push(Number(run.artifactSize));
        last = run.id;
      }
      expect(sizes[0]).toBeGreaterThan(5_000_000);
      expect(Math.max(...sizes) - Math.min(...sizes), sizes.join(', ')).toBeLessThan(4096);
      await expectRestores(lb, { id: last }, {
        service: LB,
        targetPath: `/data/inside-age-restored-${id}`,
        expected: tree,
        label: 'restore of the third encrypted archive',
      });
    },
    TIMEOUT
  );
});

describe('151 a source that is one file', () => {
  const cases: Array<[string, string]> = [
    [LB, LB],
    [LB, 'ssh-b'],
    [LB, 's3'],
    ['ssh-a', LB],
    ['ssh-norsync', LB],
  ];
  for (const [from, to] of cases) {
    test(
      `${from} → ${to}: stored under its name and restored in place`,
      async () => {
        const name = `db [1] dump's.sql`;
        const dir = `/data/single-${from}-${to}-${id}`;
        const file = `${dir}/${name}`;
        const content = `-- dump ${from} ${to}\n${'row\n'.repeat(5_000)}`;
        await writeTextFile(from, file, content);
        await writeTextFile(from, `${dir}/neighbour.txt`, 'mine\n');
        await sh(from, `chmod 640 ${shQuote(file)}`);
        const before = await treeManifest(from, dir);
        const out = `/data/single-out-${from}-${to}-${id}`;
        const config = await lb.createBackup(
          safetyBackup({
            name: `single-${from}-${to}-${id}`,
            source: at(from, file),
            destination:
              to === 's3' ? { kind: 's3', path: out.slice(1), profileId: s3 } : at(to, out),
          })
        );
        const run = await runOk(lb, config.id);
        const stored =
          to === 's3'
            ? s3Files(await s3Manifest(MINIO.destinationBucket, out.slice(1)))
            : await treeManifest(to, out);
        const want = before.find((entry) => entry.path === name)!;
        expect(stored.map(({ path, sha256 }) => ({ path, sha256 }))).toEqual([
          { path: name, sha256: want.sha256 },
        ]);

        await sh(from, `printf broken > ${shQuote(file)}`);
        await lb.restore(run.id, { targetPath: file });
        expect(await readTextFile(from, file)).toBe(content);
        await sh(from, `rm ${shQuote(file)}`);
        await lb.restore(run.id, { targetPath: file });
        // S3 keeps content only, so the mode comes back only from file systems.
        await expectTree(from, dir, before, 'folder of the restored file', {
          contentOnly: to === 's3',
        });
      },
      TIMEOUT
    );
  }
});

describe('151 files that disappear during the run', () => {
  test(
    'two vanished files are a warning, deletes still work and the next run is exact',
    async () => {
      const source = `/data/vanish-${id}`;
      const destination = `/backups/vanish-${id}`;
      await sh(
        'ssh-a',
        `mkdir -p ${source}
head -c 6000000 /dev/urandom > ${source}/a-big.bin
i=10; while [ $i -lt 70 ]; do echo "file $i" > ${source}/z-$i.txt; i=$((i+1)); done
echo old > ${source}/removed-before.txt`
      );
      const config = await lb.createBackup(
        safetyBackup({
          name: `vanish-${id}`,
          source: at('ssh-a', source),
          destination: { kind: 'local', path: destination },
          deleteExtraneous: true,
          bandwidthLimitKbps: 1024,
        })
      );
      await runOk(lb, config.id);
      await sh(
        'ssh-a',
        `cd ${source}; rm removed-before.txt
head -c 6000000 /dev/urandom > a-big.bin
for f in z-*.txt; do echo "second $f" > $f; done`
      );

      const historyId = await lb.runBackup(config.id);
      // a-big.bin takes about 6 s at 1 MiB/s; the z-files are listed but not read yet.
      const cut = await sh(
        LB,
        `i=0; while [ $i -lt 400 ]; do
  f=$(find ${destination} -maxdepth 1 -name '.a-big.bin.*' | head -n 1)
  if [ -n "$f" ]; then echo started; exit 0; fi
  i=$((i+1)); sleep 0.05
done; echo missed`
      );
      expect(cut.trim()).toBe('started');
      await sh('ssh-a', `rm ${source}/z-68.txt ${source}/z-69.txt`);
      const run = await lb.waitForRun(historyId);
      expect(run.status, describeRun(run)).toBe('success');
      expect(run.logOutput ?? '').toMatch(/WARNING.*vanished/);
      expect(run.logOutput ?? '').toContain('z-69.txt');

      const left = await treeManifest('ssh-a', source);
      const stored = await treeManifest(LB, destination);
      for (const entry of left) {
        expect(stored.find((s) => s.path === entry.path)?.sha256, entry.path).toBe(entry.sha256);
      }
      expect(stored.map((entry) => entry.path)).not.toContain('removed-before.txt');

      await lb.put(`/api/backups/${config.id}`, { bandwidthLimitKbps: null });
      await runOk(lb, config.id);
      await expectTree(LB, destination, left, 'mirror after the next run');
    },
    TIMEOUT
  );
});

describe('151 encrypted folders', () => {
  for (const dedup of [true, false]) {
    test(
      `a symlinked source folder is followed (encryption${dedup ? ' + dedup' : ''})`,
      async () => {
        const real = `/data/link-real-${dedup}-${id}`;
        const link = `/data/link-${dedup}-${id}`;
        await createDataset(LB, real);
        await sh(LB, `ln -s ${real} ${link}`);
        const tree = await treeManifest(LB, real);
        const config = await lb.createBackup(
          safetyBackup({
            name: `link-${dedup}-${id}`,
            source: at(LB, link),
            destination: { kind: 'local', path: `/backups/link-${dedup}-${id}` },
            enableEncryption: true,
            enableDedup: dedup,
          })
        );
        await expectRestores(lb, await runOk(lb, config.id), {
          service: LB,
          targetPath: `/data/link-restored-${dedup}-${id}`,
          expected: tree,
          label: 'restore of a symlinked source',
        });
      },
      TIMEOUT
    );
  }

  test(
    "an exclude equal to the source folder's own name only applies below it",
    async () => {
      const name = `media-${id}`;
      const source = `/data/exclude-self-${id}/${name}`;
      await createDataset(LB, source);
      const tree = await treeManifest(LB, source);
      await writeTextFile(LB, `${source}/nested-extra/${name}/inner.txt`, 'excluded\n');
      const config = await lb.createBackup(
        safetyBackup({
          name: `exclude-self-${id}`,
          source: at(LB, source),
          destination: { kind: 'local', path: `/backups/exclude-self-${id}` },
          enableEncryption: true,
          excludePatterns: name,
        })
      );
      const run = await runAny(lb, config.id);
      expect(run.status, describeRun(run)).toBe('success');
      const target = `/data/exclude-self-restored-${id}`;
      await lb.restore(run.id, { targetPath: target });
      const restored = await treeManifest(LB, target);
      expect(restored.filter((entry) => entry.path !== 'nested-extra')).toEqual(tree);
      expect(restored.map((entry) => entry.path)).toContain('nested-extra');
    },
    TIMEOUT
  );
});
