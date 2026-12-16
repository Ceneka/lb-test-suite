/**
 * P0-07 — Versioning + count-based retention.
 *
 * Four runs against a versioned local destination with `versionsToKeep=2`,
 * mutating the source between runs. After the fourth run:
 * - exactly the two newest `YYYY-MM-DD_HH-mm-ss` folders remain,
 * - the pruned histories are flagged `artifactRemoved` with the version
 *   retention reason,
 * - restoring a pruned run is refused with a clear 400,
 * - the newest run still restores byte-for-byte.
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import { compareManifests } from '../src/lib/assert';
import { SERVICES } from '../src/lib/env';
import {
  createDataset,
  listDir,
  manifest,
  pathExists,
  readTextFile,
  writeTextFile,
} from '../src/lib/fixtures';
import { LbClient } from '../src/lib/lb';
import {
  artifactPathOf,
  artifactRemoval,
  localPathBackupInput,
  RUN_TIMEOUT_MS,
  TEST_TIMEOUT_MS,
  uniqueSuffix,
} from '../src/lib/local-semantics';

const VERSION_DIR_RE = /^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}(?:-\d+)?$/;

let lb: LbClient;

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
});

function versionNames(entries: string[]): string[] {
  return entries.filter((name) => VERSION_DIR_RE.test(name));
}

describe('11 versioning + version retention', () => {
  test(
    'keeps exactly the newest N versions and flags pruned histories',
    async () => {
      const id = uniqueSuffix();
      const source = `/data/ver-ret-src-${id}`;
      const destination = `/backups/ver-ret-dst-${id}`;
      const restoredLatest = `/data/ver-ret-restored-${id}`;
      const prunedRestoreTarget = `/data/ver-ret-pruned-${id}`;

      await createDataset(SERVICES.lb, source);
      const v1 = await manifest(SERVICES.lb, source);

      const config = await lb.createBackup(
        localPathBackupInput({
          name: `ver-ret-${id}`,
          sourcePath: source,
          destinationPath: destination,
          enableVersioning: true,
          versionsToKeep: 2,
        })
      );

      const run1 = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run1.status).toBe('success');
      const artifact1 = artifactPathOf(run1);
      expect(await pathExists(SERVICES.lb, artifact1)).toBe(true);

      await writeTextFile(SERVICES.lb, `${source}/notes.txt`, 'version two\n');
      await writeTextFile(SERVICES.lb, `${source}/run2-only.txt`, 'added in run 2\n');
      const v2 = await manifest(SERVICES.lb, source);
      const run2 = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run2.status).toBe('success');
      const artifact2 = artifactPathOf(run2);

      await writeTextFile(SERVICES.lb, `${source}/notes.txt`, 'version three\n');
      await writeTextFile(SERVICES.lb, `${source}/run3-only.txt`, 'added in run 3\n');
      const v3 = await manifest(SERVICES.lb, source);
      const run3 = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run3.status).toBe('success');
      const artifact3 = artifactPathOf(run3);

      await writeTextFile(SERVICES.lb, `${source}/notes.txt`, 'version four\n');
      await writeTextFile(SERVICES.lb, `${source}/run4-only.txt`, 'added in run 4\n');
      const v4 = await manifest(SERVICES.lb, source);
      const run4 = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run4.status).toBe('success');
      const artifact4 = artifactPathOf(run4);

      const artifacts = [artifact1, artifact2, artifact3, artifact4];
      expect(new Set(artifacts).size, `version folders collide: ${artifacts.join(', ')}`).toBe(4);
      for (const artifact of artifacts) {
        expect(artifact.startsWith(`${destination}/`)).toBe(true);
      }

      // Exactly two version folders remain, and they are the newest two.
      const remaining = versionNames(await listDir(SERVICES.lb, destination));
      expect(
        remaining,
        `expected exactly 2 version folders, got ${JSON.stringify(remaining)}`
      ).toHaveLength(2);
      const newestTwo = artifacts
        .slice(-2)
        .map((artifact) => artifact.slice(destination.length + 1))
        .sort();
      expect(remaining.sort()).toEqual(newestTwo);

      // Pruned folders are gone from disk; the newest two are intact.
      expect(await pathExists(SERVICES.lb, artifact1)).toBe(false);
      expect(await pathExists(SERVICES.lb, artifact2)).toBe(false);
      expect(await pathExists(SERVICES.lb, artifact3)).toBe(true);
      expect(await pathExists(SERVICES.lb, artifact4)).toBe(true);

      // Their histories are flagged, with the retention reason.
      const pruned1 = await lb.getHistory(run1.id);
      const pruned2 = await lb.getHistory(run2.id);
      for (const [label, row] of [
        ['run1', pruned1],
        ['run2', pruned2],
      ] as const) {
        const removal = artifactRemoval(row);
        expect(removal.removed, `${label} must be marked artifactRemoved`).toBe(true);
        expect(removal.reason, `${label} removal reason`).toBe('removed by version retention');
      }
      const kept4 = artifactRemoval(await lb.getHistory(run4.id));
      expect(kept4.removed).toBe(false);

      // Restoring a pruned version fails clearly and writes nothing.
      const prunedRestore = await lb.post(
        `/api/history/${run1.id}/restore?wait=1`,
        { confirm: true, allowRetarget: true, targetPath: prunedRestoreTarget },
        { allowError: true }
      );
      expect(prunedRestore.status).toBe(400);
      const prunedError = (prunedRestore.data as { error?: string }).error ?? '';
      expect(prunedError).toContain('artifact removed by retention');
      expect(prunedError).toContain('removed by version retention');
      expect(await pathExists(SERVICES.lb, prunedRestoreTarget)).toBe(false);

      // The surviving newest version is still a correct backup.
      const restoreLatest = await lb.restore(run4.id, {
        targetPath: restoredLatest,
        allowRetarget: true,
      });
      expect(restoreLatest.success).toBe(true);
      compareManifests(
        v4,
        await manifest(SERVICES.lb, restoredLatest),
        `restored v4 (${restoredLatest}) vs source ${source}`
      );
      expect(await readTextFile(SERVICES.lb, `${restoredLatest}/notes.txt`)).toBe(
        'version four\n'
      );
      // Keep the v2/v3 manifests referenced so a future edit does not silently
      // drop the "content changed every run" precondition.
      expect(v1).not.toEqual(v2);
      expect(v2).not.toEqual(v3);
      expect(v3).not.toEqual(v4);
    },
    TEST_TIMEOUT_MS
  );
});
