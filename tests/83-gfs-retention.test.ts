/**
 * v0.8 — smart version retention (grandfather-father-son, `lib/backup/gfs-retention.ts`).
 *
 * A versioned local path backup with `versionRetentionMode: 'gfs'` and
 * `keepDaily=2` (weekly/monthly off) must keep the newest copy of each of the
 * last two days that have versions. Older folders are fabricated with past
 * `YYYY-MM-DD_HH-mm-ss` names inside the destination (the suite cannot move the
 * clock), then real runs are compared against the selection:
 *
 * - run 1: today + the most recent fabricated day survive, older days are
 *   deleted;
 * - run 2 (same day): its folder replaces run 1's (one version per day), the
 *   pruned history row is flagged `removed by smart retention`, and the kept
 *   folder still restores byte-for-byte.
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import { compareManifests } from '../src/lib/assert';
import { SERVICES, execInService } from '../src/lib/env';
import { createDataset, listDir, manifest, pathExists } from '../src/lib/fixtures';
import { LbClient } from '../src/lib/lb';
import {
  artifactPathOf,
  artifactRemoval,
  localPathBackupInput,
  RUN_TIMEOUT_MS,
  TEST_TIMEOUT_MS,
  treeManifest,
  uniqueSuffix,
} from '../src/lib/local-semantics';

let lb: LbClient;

const VERSION_DIR_RE = /^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}(?:-\d+)?$/;

function versionNames(entries: string[]): string[] {
  return entries.filter((name) => VERSION_DIR_RE.test(name)).sort();
}

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
});

describe('83 smart (GFS) version retention', () => {
  test(
    'keeps the newest version of the last N days and prunes the rest',
    async () => {
      const id = uniqueSuffix();
      const source = `/data/gfs-src-${id}`;
      const destination = `/backups/gfs-dst-${id}`;
      const restored = `/data/gfs-restored-${id}`;

      await createDataset(SERVICES.lb, source);
      const before = await manifest(SERVICES.lb, source);

      // Three older "days" with real version-folder names. The newest run and
      // the most recent of these make up the two daily buckets.
      const olderDays = [
        '2020-01-01_00-00-00',
        '2020-01-02_00-00-00',
        '2020-01-03_00-00-00',
      ];
      for (const name of olderDays) {
        await execInService(
          SERVICES.lb,
          `mkdir -p ${destination}/${name} && printf 'old copy\\n' > ${destination}/${name}/old.txt`
        );
      }

      const config = await lb.createBackup({
        ...localPathBackupInput({
          name: `gfs-${id}`,
          sourcePath: source,
          destinationPath: destination,
          enableVersioning: true,
          // count mode is irrelevant in gfs mode, but the field still validates.
          versionsToKeep: 5,
        }),
        versionRetentionMode: 'gfs',
        gfsKeepDaily: 2,
        gfsKeepWeekly: 0,
        gfsKeepMonthly: 0,
      });
      expect(config.versionRetentionMode).toBe('gfs');

      const run1 = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run1.status).toBe('success');
      const artifact1 = artifactPathOf(run1);
      const folder1 = artifact1.slice(destination.length + 1);
      expect(folder1).toMatch(VERSION_DIR_RE);

      // today + 2020-01-03 (the newest older day) survive; the other two days
      // are beyond `keepDaily=2` and are deleted.
      let remaining = versionNames(await listDir(SERVICES.lb, destination));
      expect(remaining).toEqual([olderDays[2]!, folder1].sort());
      expect(await pathExists(SERVICES.lb, `${destination}/${olderDays[0]}`)).toBe(false);
      expect(await pathExists(SERVICES.lb, `${destination}/${olderDays[1]}`)).toBe(false);
      expect(await pathExists(SERVICES.lb, `${destination}/${olderDays[2]}/old.txt`)).toBe(true);
      compareManifests(
        before,
        await treeManifest(SERVICES.lb, artifact1),
        `GFS run 1 folder ${artifact1}`
      );

      // run 2 on the same day: the newest copy of today wins, run 1 is pruned.
      const run2 = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run2.status).toBe('success');
      const artifact2 = artifactPathOf(run2);
      const folder2 = artifact2.slice(destination.length + 1);
      expect(folder2).toMatch(VERSION_DIR_RE);
      expect(folder2).not.toBe(folder1);

      remaining = versionNames(await listDir(SERVICES.lb, destination));
      expect(remaining).toEqual([olderDays[2]!, folder2].sort());
      expect(await pathExists(SERVICES.lb, artifact1)).toBe(false);
      expect(await pathExists(SERVICES.lb, artifact2)).toBe(true);

      const removal1 = artifactRemoval(await lb.getHistory(run1.id));
      expect(removal1.removed).toBe(true);
      expect(removal1.reason).toBe('removed by smart retention');
      const removal2 = artifactRemoval(await lb.getHistory(run2.id));
      expect(removal2.removed).toBe(false);

      // The surviving (newest) folder restores byte-for-byte.
      const restore = await lb.restore(run2.id, { targetPath: restored, allowRetarget: true });
      expect(restore.success).toBe(true);
      compareManifests(
        before,
        await manifest(SERVICES.lb, restored),
        `GFS newest-version restore ${restored}`
      );
      expect(await pathExists(SERVICES.lb, `${destination}/${olderDays[2]}/old.txt`)).toBe(true);
    },
    TEST_TIMEOUT_MS
  );
});
