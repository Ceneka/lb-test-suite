/**
 * P1-06 — Restore an old version after several newer ones.
 *
 * Three distinct versioned runs (v1, v2, v3). The *v1* history is restored to
 * a new target while the source still holds v3, then the original source tree
 * is deleted and v1 is restored onto the original path. The restored tree must
 * be exactly v1: v2/v3 files absent, v1 content back.
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import { compareManifests } from '../src/lib/assert';
import { SERVICES } from '../src/lib/env';
import {
  createDataset,
  manifest,
  pathExists,
  readTextFile,
  writeTextFile,
} from '../src/lib/fixtures';
import { LbClient } from '../src/lib/lb';
import {
  artifactPathOf,
  localPathBackupInput,
  removePath,
  RUN_TIMEOUT_MS,
  TEST_TIMEOUT_MS,
  uniqueSuffix,
} from '../src/lib/local-semantics';

let lb: LbClient;

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
});

describe('14 restore an old version onto the deleted original', () => {
  test(
    'v1 restored after v2/v3 reproduces v1 exactly',
    async () => {
      const id = uniqueSuffix();
      const source = `/data/oldver-src-${id}`;
      const destination = `/backups/oldver-dst-${id}`;

      await createDataset(SERVICES.lb, source);
      const v1 = await manifest(SERVICES.lb, source);

      const config = await lb.createBackup(
        localPathBackupInput({
          name: `oldver-${id}`,
          sourcePath: source,
          destinationPath: destination,
          enableVersioning: true,
          versionsToKeep: 10,
        })
      );

      const run1 = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run1.status).toBe('success');
      const artifact1 = artifactPathOf(run1);

      await writeTextFile(SERVICES.lb, `${source}/notes.txt`, 'v2 content\n');
      await writeTextFile(SERVICES.lb, `${source}/v2-only.txt`, 'only in v2\n');
      const v2 = await manifest(SERVICES.lb, source);
      const run2 = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run2.status).toBe('success');

      await writeTextFile(SERVICES.lb, `${source}/notes.txt`, 'v3 content\n');
      await writeTextFile(SERVICES.lb, `${source}/v3-only.txt`, 'only in v3\n');
      await removePath(SERVICES.lb, `${source}/v2-only.txt`);
      const v3 = await manifest(SERVICES.lb, source);
      const run3 = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run3.status).toBe('success');
      const artifact3 = artifactPathOf(run3);

      // All three versions still exist (retention did not prune them).
      for (const artifact of [artifact1, artifactPathOf(run2), artifact3]) {
        expect(await pathExists(SERVICES.lb, artifact)).toBe(true);
      }

      // Restore v1 to another target while the source still holds v3.
      const retargeted = `/data/oldver-v1-retarget-${id}`;
      const restoreOld = await lb.restore(run1.id, {
        targetPath: retargeted,
        allowRetarget: true,
      });
      expect(restoreOld.success).toBe(true);
      expect(restoreOld.targetPath).toBe(retargeted);
      compareManifests(
        v1,
        await manifest(SERVICES.lb, retargeted),
        `retargeted v1 tree ${retargeted} vs original v1 source ${source}`
      );

      // The restore target defaults to the original source path.
      const run1Detail = await lb.getHistory(run1.id);
      const restoreDefaults = run1Detail.restoreDefaults as
        | { targetPath?: string | null }
        | null
        | undefined;
      expect(restoreDefaults?.targetPath).toBe(source);

      // Original is gone: the restore must recreate it from the v1 artifact.
      await removePath(SERVICES.lb, source);
      expect(await pathExists(SERVICES.lb, source)).toBe(false);

      const restore = await lb.restore(run1.id);
      expect(restore.success).toBe(true);
      expect(restore.targetPath).toBe(source);

      const restored = await manifest(SERVICES.lb, source);
      compareManifests(v1, restored, `restored v1 (${source}) vs original v1 manifest`);
      expect(await readTextFile(SERVICES.lb, `${source}/notes.txt`)).toBe(
        'hello lazybackup\nline two\n'
      );
      expect(await pathExists(SERVICES.lb, `${source}/v2-only.txt`)).toBe(false);
      expect(await pathExists(SERVICES.lb, `${source}/v3-only.txt`)).toBe(false);
      expect(await readTextFile(SERVICES.lb, `${source}/remove-me.txt`)).toBe(
        'remove me in v2\n'
      );

      // Sanity: the manifests really describe different trees.
      expect(v1).not.toEqual(v2);
      expect(v2).not.toEqual(v3);
    },
    TEST_TIMEOUT_MS
  );
});
