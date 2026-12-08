/**
 * P1-03 — `--link-dest` between version folders.
 *
 * Two versioned local runs where only some files change. Unchanged files in
 * the new version must share the inode with the previous version (hard link,
 * nlink >= 2) instead of being copied, and changed files must get their own
 * inode. The second version still restores byte-for-byte.
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import { compareManifests, requireEntry } from '../src/lib/assert';
import { SERVICES } from '../src/lib/env';
import {
  createDataset,
  manifest,
  mutateDatasetToV2,
  pathExists,
} from '../src/lib/fixtures';
import { LbClient } from '../src/lib/lb';
import {
  artifactPathOf,
  localPathBackupInput,
  RUN_TIMEOUT_MS,
  statFile,
  TEST_TIMEOUT_MS,
  uniqueSuffix,
} from '../src/lib/local-semantics';

let lb: LbClient;

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
});

describe('12 versioning --link-dest hard links', () => {
  test(
    'unchanged files share inodes across versions; changed files do not',
    async () => {
      const id = uniqueSuffix();
      const source = `/data/link-src-${id}`;
      const destination = `/backups/link-dst-${id}`;
      const restored = `/data/link-restored-${id}`;

      await createDataset(SERVICES.lb, source);
      const v1 = await manifest(SERVICES.lb, source);

      const config = await lb.createBackup(
        localPathBackupInput({
          name: `link-dest-${id}`,
          sourcePath: source,
          destinationPath: destination,
          enableVersioning: true,
          versionsToKeep: 5,
        })
      );

      const run1 = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run1.status).toBe('success');
      const artifact1 = artifactPathOf(run1);

      // v2: notes.txt / nested/a/b/deep.txt change, remove-me.txt disappears,
      // new files appear. Everything else is untouched.
      await mutateDatasetToV2(SERVICES.lb, source);
      const v2 = await manifest(SERVICES.lb, source);
      expect(requireEntry(v2, 'notes.txt').sha256).not.toBe(
        requireEntry(v1, 'notes.txt').sha256
      );

      const run2 = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run2.status).toBe('success');
      const artifact2 = artifactPathOf(run2);
      expect(artifact2).not.toBe(artifact1);
      expect(await pathExists(SERVICES.lb, artifact1)).toBe(true);
      expect(await pathExists(SERVICES.lb, artifact2)).toBe(true);

      // Unchanged: same inode in both version folders, nlink >= 2.
      for (const relative of ['secret.txt', 'big-5mib.bin', 'run.sh', 'nested/nested.txt']) {
        const oldStat = await statFile(SERVICES.lb, `${artifact1}/${relative}`);
        const newStat = await statFile(SERVICES.lb, `${artifact2}/${relative}`);
        expect(
          newStat.inode,
          `${relative} should be hard-linked from v1: v1=${oldStat.raw} v2=${newStat.raw}`
        ).toBe(oldStat.inode);
        expect(
          oldStat.links,
          `${relative} in v1 should have nlink >= 2: ${oldStat.raw}`
        ).toBeGreaterThanOrEqual(2);
        expect(
          newStat.links,
          `${relative} in v2 should have nlink >= 2: ${newStat.raw}`
        ).toBeGreaterThanOrEqual(2);
      }

      // Changed: distinct inode (copied, not linked).
      for (const relative of ['notes.txt', 'nested/a/b/deep.txt']) {
        const oldStat = await statFile(SERVICES.lb, `${artifact1}/${relative}`);
        const newStat = await statFile(SERVICES.lb, `${artifact2}/${relative}`);
        expect(
          newStat.inode,
          `${relative} changed and must not share an inode: v1=${oldStat.raw} v2=${newStat.raw}`
        ).not.toBe(oldStat.inode);
      }

      // The run log documents the incremental link.
      const v1Name = artifact1.slice(artifact1.lastIndexOf('/') + 1);
      const run2Log = run2.logOutput ?? '';
      expect(run2Log).toContain('Incremental: unchanged files hard-linked from');
      expect(run2Log).toContain(v1Name);

      // And v2 restores to the exact v2 tree.
      const restoredRun = await lb.restore(run2.id, {
        targetPath: restored,
        allowRetarget: true,
      });
      expect(restoredRun.success).toBe(true);
      compareManifests(
        v2,
        await manifest(SERVICES.lb, restored),
        `restored v2 (${restored}) vs source ${source}`
      );
    },
    TEST_TIMEOUT_MS
  );
});
