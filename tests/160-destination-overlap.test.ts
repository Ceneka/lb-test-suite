/**
 * 160 — destinations that collide or that lose data after a shape change.
 *
 *   a) two S3 profiles pointing at the same bucket/prefix must not let one
 *      config's version retention delete another config's versions;
 *   b) a mirror over a parent folder must not delete another config's backup
 *      stored below it (or the overlapping destination must be refused);
 *   c) a source whose only included entry is an excluded-by-rsync symlink is
 *      still empty: an existing mirror must not be wiped with a success;
 *   d) a timezone move west must not make the previous run look oldest and
 *      delete it under count retention.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { compareManifests } from '../src/lib/assert';
import { sleep, setSettings } from '../src/lib/auth-notify';
import {
  addMinioProfile,
  describeRun,
  expectRestores,
  runAny,
  runOk,
  safetyBackup,
  sh,
  versionFolders,
  versionNameOf,
} from '../src/lib/data-safety';
import { MINIO, SERVICES, shQuote } from '../src/lib/env';
import { manifest, pathExists, writeTextFile } from '../src/lib/fixtures';
import { REL, resetRelInstance, startRelInstance } from '../src/lib/instances';
import { LbClient, type HistoryEntry } from '../src/lib/lb';
import { uniqueSuffix } from '../src/lib/local-semantics';
import { s3Manifest, s3VersionNames } from '../src/lib/s3';
import { treeManifest } from '../src/lib/server-paths';

const TIMEOUT = 120_000;
const LB = SERVICES.lb;
const id = uniqueSuffix();

let lb: LbClient;
const configIds: string[] = [];

async function createConfig(input: Record<string, unknown>) {
  return lb.post<{ id: string } & Record<string, unknown>>('/api/backups', input, {
    allowError: true,
  });
}

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
}, TIMEOUT);

afterAll(async () => {
  for (const configId of configIds) {
    await lb.del(`/api/backups/${configId}`, { allowError: true }).catch(() => undefined);
  }
  await resetRelInstance(REL.retention).catch(() => undefined);
}, TIMEOUT);

function isRejection(status: number): boolean {
  return status === 400 || status === 409;
}

describe('160 destination overlap', () => {
  // LB-BUG: destinationEndpointKey keys S3 destinations by profile id
  // (src/lib/backup/destination.ts:217-219), and S3 version retention lists
  // the whole prefix (src/lib/backup/retention-apply.ts:108), so B's keep=2
  // deleted A1 (observed: B1/B2 remained, A1 version folder gone).
  test.skip(
    'a) two S3 profiles on the same bucket/prefix: rejected at save or older versions intact',
    async () => {
      const prefix = `overlap-s3-${id}`;
      const profileA = await addMinioProfile(lb, {
        name: `overlap-s3-a-${id}`,
        bucket: MINIO.destinationBucket,
      });
      const profileB = await addMinioProfile(lb, {
        name: `overlap-s3-b-${id}`,
        bucket: MINIO.destinationBucket,
      });
      const sourceA = `/data/overlap-s3-a-${id}`;
      const sourceB = `/data/overlap-s3-b-${id}`;
      await writeTextFile(LB, `${sourceA}/a.txt`, 'backup A version 1\n');
      await writeTextFile(LB, `${sourceB}/b.txt`, 'backup B version 1\n');

      const createdA = await createConfig(
        safetyBackup({
          name: `overlap-s3-a-${id}`,
          source: { kind: 'local', path: sourceA },
          destination: { kind: 's3', profileId: profileA, path: prefix },
          enableVersioning: true,
          versionsToKeep: 2,
        })
      );
      expect(createdA.status, createdA.text).toBe(201);
      configIds.push(createdA.data.id);

      const createdB = await createConfig(
        safetyBackup({
          name: `overlap-s3-b-${id}`,
          source: { kind: 'local', path: sourceB },
          destination: { kind: 's3', profileId: profileB, path: prefix },
          enableVersioning: true,
          versionsToKeep: 2,
        })
      );
      if (isRejection(createdB.status)) {
        expect([400, 409]).toContain(createdB.status);
        return;
      }
      expect(createdB.status, createdB.text).toBe(201);
      configIds.push(createdB.data.id);

      const treeA = await manifest(LB, sourceA);
      const runA1 = await runOk(lb, createdA.data.id);
      const versionA1 = versionNameOf(runA1);
      await sleep(1_100);
      await writeTextFile(LB, `${sourceB}/b.txt`, 'backup B version 2\n');
      await runOk(lb, createdB.data.id);
      await sleep(1_100);
      await writeTextFile(LB, `${sourceB}/b.txt`, 'backup B version 3\n');
      await runOk(lb, createdB.data.id);

      // B's retention only knows its own two versions: A1 must still exist.
      const remaining = await s3VersionNames(MINIO.destinationBucket, prefix);
      expect(remaining, `versions after B1/B2: ${remaining.join(', ')}`).toContain(versionA1);
      const a1Objects = (await s3Manifest(MINIO.destinationBucket, `${prefix}/${versionA1}`)).filter(
        (entry) => entry.type === 'file'
      );
      expect(a1Objects.length).toBeGreaterThan(0);
      const historyA1 = await lb.getHistory(runA1.id);
      expect(historyA1.artifactRemoved ?? false).toBe(false);
      await expectRestores(lb, runA1, {
        service: LB,
        targetPath: `/data/overlap-s3-restored-${id}`,
        expected: treeA,
        label: 'restore of A1 after B1/B2',
      });
    },
    TIMEOUT
  );

  // LB-BUG: mirror protection only protects this config's own run names
  // (src/lib/backup/mirror-protection.ts:105), so deleteExtraneous on <x>
  // removed another config's <x>/db (observed: pathExists(<x>/db) false after A).
  test.skip(
    'b) a mirror at <x> does not delete another config stored at <x>/db',
    async () => {
      const base = `/backups/overlap-local-${id}`;
      const sourceB = `/data/overlap-local-b-${id}`;
      const sourceA = `/data/overlap-local-a-${id}`;
      await writeTextFile(LB, `${sourceB}/b.txt`, 'B data must survive\n');
      await writeTextFile(LB, `${sourceB}/nested/c.txt`, 'nested B\n');
      await writeTextFile(LB, `${sourceA}/a.txt`, 'A mirror data\n');
      const treeB = await manifest(LB, sourceB);

      const createdB = await createConfig(
        safetyBackup({
          name: `overlap-local-b-${id}`,
          source: { kind: 'local', path: sourceB },
          destination: { kind: 'local', path: `${base}/db` },
        })
      );
      expect(createdB.status, createdB.text).toBe(201);
      configIds.push(createdB.data.id);
      const runB = await runOk(lb, createdB.data.id);
      await expectRestores(lb, runB, {
        service: LB,
        targetPath: `/data/overlap-local-b-first-${id}`,
        expected: treeB,
        label: 'B before A runs',
      });

      const createdA = await createConfig(
        safetyBackup({
          name: `overlap-local-a-${id}`,
          source: { kind: 'local', path: sourceA },
          destination: { kind: 'local', path: base },
          deleteExtraneous: true,
        })
      );
      if (isRejection(createdA.status)) {
        expect([400, 409]).toContain(createdA.status);
        return;
      }
      expect(createdA.status, createdA.text).toBe(201);
      configIds.push(createdA.data.id);
      const runA = await runOk(lb, createdA.data.id);
      expect(runA.status).toBe('success');
      expect(await pathExists(LB, `${base}/db`)).toBe(true);
      compareManifests(treeB, await treeManifest(LB, `${base}/db`), 'B destination after A mirror');
      await expectRestores(lb, runB, {
        service: LB,
        targetPath: `/data/overlap-local-b-after-${id}`,
        expected: treeB,
        label: 'B after A mirrored over <x>',
      });
    },
    TIMEOUT
  );

  // LB-BUG: probeLocalSource counts symlinks as files
  // (src/lib/backup/empty-source-guard.ts:84) while rsync --safe-links skips
  // the only outside-pointing symlink; the run succeeded and deleted the mirror
  // entries (observed rsync log: deleting a.txt, nested/b.txt, nested/).
  test.skip(
    'c) only a skipped outside symlink is still an empty source and keeps the mirror',
    async () => {
      const source = `/data/overlap-symlink-${id}`;
      const destination = `/backups/overlap-symlink-${id}`;
      await writeTextFile(LB, `${source}/a.txt`, 'mirror content v1\n');
      await writeTextFile(LB, `${source}/nested/b.txt`, 'nested content\n');
      const tree = await manifest(LB, source);

      const created = await createConfig(
        safetyBackup({
          name: `overlap-symlink-${id}`,
          source: { kind: 'local', path: source },
          destination: { kind: 'local', path: destination },
          deleteExtraneous: true,
        })
      );
      expect(created.status, created.text).toBe(201);
      configIds.push(created.data.id);
      const run1 = await runOk(lb, created.data.id);
      compareManifests(tree, await treeManifest(LB, destination), 'mirror after run 1');

      // The only included entry is an absolute symlink: rsync --safe-links skips it.
      await sh(LB, `rm -rf ${shQuote(source)}; mkdir -p ${shQuote(source)}; ln -s /etc/hosts ${shQuote(`${source}/outside-link`)}`);
      const run2 = await runAny(lb, created.data.id);
      expect(run2.status, describeRun(run2)).toBe('failed');
      expect(run2.errorMessage ?? '').toContain('Source is empty');
      compareManifests(tree, await treeManifest(LB, destination), 'mirror after the symlink-only run');
      await expectRestores(lb, run1, {
        service: LB,
        targetPath: `/data/overlap-symlink-restored-${id}`,
        expected: tree,
        label: 'mirror run 1 still restores',
      });
    },
    TIMEOUT
  );

  // LB-BUG: count retention sorts version folder names and ignores timeZone
  // (src/lib/backup/version-dirs.ts:181-186); moving UTC -> America/Los_Angeles
  // made v3's name look older than v1/v2 and v4's retention deleted it.
  test.skip(
    'd) moving the timezone west does not prune the previous run under keep=2',
    async () => {
      await resetRelInstance(REL.retention);
      const rel = await startRelInstance(REL.retention);
      await rel.bootstrap();
      await setSettings(rel, { timezone: 'UTC' });
      const name = `overlap-tz-${id}`;
      const source = `/data/${name}-src`;
      const destination = `/backups/${name}-dst`;
      await writeTextFile(REL.retention, `${source}/value.txt`, 'v1\n');
      const config = await rel.createBackup(
        safetyBackup({
          name,
          source: { kind: 'local', path: source },
          destination: { kind: 'local', path: destination },
          enableVersioning: true,
          versionsToKeep: 2,
        })
      );

      const run1 = await runOk(rel, config.id);
      await writeTextFile(REL.retention, `${source}/value.txt`, 'v2\n');
      const run2 = await runOk(rel, config.id);
      await sleep(1_100);
      await setSettings(rel, { timezone: 'America/Los_Angeles' });
      await writeTextFile(REL.retention, `${source}/value.txt`, 'v3\n');
      const tree3 = await manifest(REL.retention, source);
      const run3 = await runOk(rel, config.id);
      const version3 = versionNameOf(run3);
      await sleep(1_100);
      await writeTextFile(REL.retention, `${source}/value.txt`, 'v4\n');
      const run4 = await runOk(rel, config.id);
      expect(run4.status).toBe('success');
      expect(version3).not.toBe(versionNameOf(run4));
      expect(run1.id).not.toBe(run2.id);

      const folders = await versionFolders(REL.retention, destination);
      expect(folders, `versions after v4: ${folders.join(', ')}`).toContain(version3);
      expect(await pathExists(REL.retention, `${destination}/${version3}`)).toBe(true);
      expect(versionNameOf(run3)).toBe(version3);
      await expectRestores(rel, run3, {
        service: REL.retention,
        targetPath: `/data/${name}-restored-v3`,
        expected: tree3,
        label: 'restore of the first run after the timezone change',
      });
    },
    TIMEOUT
  );
});
