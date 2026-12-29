/**
 * Pre-backup commands on a local source (one config, success then failure):
 * - a command that writes a file into the source runs *before* the copy, so
 *   the file is present in the backup;
 * - after switching to a command exiting non-zero, the run aborts
 *   (status=failed), the destination is left untouched, and the run log keeps
 *   the command output.
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import { compareManifests } from '../src/lib/assert';
import { SERVICES } from '../src/lib/env';
import { createDataset, manifest, pathExists, readTextFile } from '../src/lib/fixtures';
import { LbClient } from '../src/lib/lb';
import {
  artifactPathOf,
  localPathBackupInput,
  RUN_TIMEOUT_MS,
  TEST_TIMEOUT_MS,
  treeManifest,
  uniqueSuffix,
  waitForRunOutcome,
} from '../src/lib/local-semantics';

let lb: LbClient;

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
});

describe('17 pre-backup commands', () => {
  test(
    'a successful pre-backup command runs before the copy, and a failing one aborts before touching the destination',
    async () => {
      const id = uniqueSuffix();
      const source = `/data/pre-src-${id}`;
      const destination = `/backups/pre-dst-${id}`;
      const failedDestination = `/backups/pre-fail-dst-${id}`;
      const marker = `${source}/from-pre-backup.txt`;

      await createDataset(SERVICES.lb, source);
      expect(await pathExists(SERVICES.lb, marker)).toBe(false);

      const config = await lb.createBackup(
        localPathBackupInput({
          name: `pre-ok-${id}`,
          sourcePath: source,
          destinationPath: destination,
          preBackupCommands: `printf 'written by pre-backup\\n' > ${marker}`,
        })
      );

      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');
      const log = run.logOutput ?? '';
      expect(log).toContain('========== Pre-Backup Commands ==========');
      expect(log).toContain('$ printf');
      expect(log).toContain('exit code: 0');

      // The command wrote into the source before rsync, so the backup has it.
      const backedUp = artifactPathOf(run);
      expect(backedUp).toBe(destination);
      expect(await pathExists(SERVICES.lb, `${destination}/from-pre-backup.txt`)).toBe(true);
      expect(await readTextFile(SERVICES.lb, `${destination}/from-pre-backup.txt`)).toBe(
        'written by pre-backup\n'
      );

      // Everything else matches the source as it was at run time.
      compareManifests(
        await manifest(SERVICES.lb, source),
        await treeManifest(SERVICES.lb, destination),
        `pre-backup destination ${destination} vs source ${source}`
      );

      // Switch the same config to a failing command and a fresh destination.
      await lb.put(`/api/backups/${config.id}`, {
        destinationPath: failedDestination,
        preBackupCommands: `printf 'pre-backup boom\\n' >&2; exit 7`,
      });
      const historyId = await lb.runBackup(config.id);
      const failed = await waitForRunOutcome(lb, historyId);
      expect(failed.status).toBe('failed');

      const errorMessage = typeof failed.errorMessage === 'string' ? failed.errorMessage : '';
      expect(errorMessage).toContain('Pre-backup command failed (exit 7)');
      expect(errorMessage).toContain('pre-backup boom');

      const failedLog = failed.logOutput ?? '';
      expect(failedLog).toContain('========== Pre-Backup Commands ==========');
      expect(failedLog).toContain('$ printf');
      expect(failedLog).toContain('exit code: 7');
      expect(failedLog).toContain('--- stderr ---');
      expect(failedLog).toContain('pre-backup boom');

      // No destination work happened: the directory was never created and the
      // run records no artifact.
      expect(await pathExists(SERVICES.lb, failedDestination)).toBe(false);
      expect(failed.artifactPath ?? null).toBeNull();
    },
    TEST_TIMEOUT_MS
  );
});
