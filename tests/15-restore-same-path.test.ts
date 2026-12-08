/**
 * P0-10 — Restore a path backup onto the same original path.
 *
 * The source is modified after the backup (content overwritten, a file
 * deleted, a mode loosened, an extra file added) and then restored in place
 * with the default target (the run's original `sourcePath`). The tree must go
 * back to the backed-up state.
 *
 * Extra files that did not exist at backup time are *preserved*: the restore
 * pipeline runs plain rsync without `--delete` (see
 * `localPathCopy`/`restorePathBackupUnlocked` in
 * `src/lib/backup/index.ts`), so this test asserts that documented behavior.
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import { compareManifests, requireEntry } from '../src/lib/assert';
import { SERVICES, execInService, shQuote } from '../src/lib/env';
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

const EXTRA_FILE = 'extra-after-backup.txt';

let lb: LbClient;

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
});

describe('15 restore over the original path', () => {
  test(
    'overwrites modified content, recreates deleted files, keeps extras',
    async () => {
      const id = uniqueSuffix();
      const source = `/data/samepath-src-${id}`;
      const destination = `/backups/samepath-dst-${id}`;

      await createDataset(SERVICES.lb, source);
      const before = await manifest(SERVICES.lb, source);

      const config = await lb.createBackup(
        localPathBackupInput({
          name: `samepath-${id}`,
          sourcePath: source,
          destinationPath: destination,
        })
      );
      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');
      expect(await pathExists(SERVICES.lb, artifactPathOf(run))).toBe(true);

      // Diverge from the backup in every way the restore must (and must not)
      // repair: overwrite, delete, chmod, add.
      await writeTextFile(SERVICES.lb, `${source}/notes.txt`, 'mutated after backup\n');
      await removePath(SERVICES.lb, `${source}/run.sh`);
      await execInService(SERVICES.lb, `chmod 777 ${shQuote(`${source}/notes.txt`)}`);
      await writeTextFile(
        SERVICES.lb,
        `${source}/${EXTRA_FILE}`,
        'this file did not exist at backup time\n'
      );
      const diverged = await manifest(SERVICES.lb, source);
      expect(requireEntry(diverged, 'notes.txt').sha256).not.toBe(
        requireEntry(before, 'notes.txt').sha256
      );
      expect(diverged.some((entry) => entry.path === 'run.sh')).toBe(false);
      expect(diverged.some((entry) => entry.path === EXTRA_FILE)).toBe(true);

      // No targetPath: restore defaults to the run's original source path.
      const restore = await lb.restore(run.id);
      expect(restore.success).toBe(true);
      expect(restore.targetPath).toBe(source);

      const log = restore.log ?? '';
      expect(log).toContain('Restore host: local');
      expect(log).toContain('Local restore:');
      expect(log).toContain('Restore completed successfully.');

      // Everything the backup contains is back, byte/mode for byte/mode …
      const after = await manifest(SERVICES.lb, source);
      const restoredView = after.filter((entry) => entry.path !== EXTRA_FILE);
      compareManifests(before, restoredView, `restored in place (${source}) vs backup`);
      expect(await readTextFile(SERVICES.lb, `${source}/notes.txt`)).toBe(
        'hello lazybackup\nline two\n'
      );
      expect(requireEntry(after, 'run.sh').mode).toBe('755');

      // … while the extra file that was never backed up survives (no --delete).
      expect(after.some((entry) => entry.path === EXTRA_FILE)).toBe(true);
      expect(await readTextFile(SERVICES.lb, `${source}/${EXTRA_FILE}`)).toBe(
        'this file did not exist at backup time\n'
      );
    },
    TEST_TIMEOUT_MS
  );
});
