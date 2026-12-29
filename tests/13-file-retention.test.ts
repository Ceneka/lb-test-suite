/**
 * P1-04 — Age-based file retention (`enableFileRetention`).
 *
 * File retention inspects top-level *artifact files* matching
 * `.tar.gz|.sql.gz|.sqlite.gz(.age)` in the destination folder (see
 * `lib/backup/file-retention.ts` + `cleanupOldFiles` in
 * `lib/backup/index.ts`). A local `lazybackup_instance` backup lands one
 * timestamped `lazybackup-instance-<ts>.tar.gz` per run, so repeated runs of a
 * single config naturally leave several artifacts to age out.
 *
 * Covers:
 * - `retentionMinKeep=2` protects the newest two files even when one is older
 *   than `retentionMaxAge`,
 * - once a third file arrives, only the file beyond min-keep AND older than the
 *   cutoff is deleted,
 * - the pruned history is flagged `artifactRemoved` with the file-retention
 *   reason, while the surviving archive is still a valid, complete tarball.
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import { SERVICES, execInService, shQuote } from '../src/lib/env';
import { listDir, pathExists } from '../src/lib/fixtures';
import { LbClient } from '../src/lib/lb';
import {
  artifactPathOf,
  artifactRemoval,
  backdateMtime,
  instanceBackupInput,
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

async function waitForNextSecond(): Promise<void> {
  const current = Math.floor(Date.now() / 1000);
  while (Math.floor(Date.now() / 1000) === current) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe('13 age-based file retention', () => {
  test(
    'deletes only artifacts beyond min-keep and max age, newest kept',
    async () => {
      const id = uniqueSuffix();
      const destination = `/backups/fret-dst-${id}`;

      const config = await lb.createBackup(
        instanceBackupInput({
          name: `fret-${id}`,
          destinationPath: destination,
          enableFileRetention: true,
          retentionMaxAge: 1,
          retentionMaxAgeUnit: 'days',
          retentionMinKeep: 2,
        })
      );

      // Run 1: artifact A, then age it well past the 1-day cutoff.
      const runA = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(runA.status).toBe('success');
      const artifactA = artifactPathOf(runA);
      expect(artifactA.startsWith(`${destination}/`)).toBe(true);
      expect(artifactA).toMatch(/lazybackup-instance-.+\.tar\.gz$/);
      expect((await statFile(SERVICES.lb, artifactA)).size).toBeGreaterThan(0);
      await backdateMtime(SERVICES.lb, artifactA, 3);

      // Run 2: artifact B. minKeep=2 keeps A despite its age.
      // (Archive names are per-second; wait for the next second so B cannot overwrite A.)
      await waitForNextSecond();
      const runB = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(runB.status).toBe('success');
      const artifactB = artifactPathOf(runB);
      expect(artifactB).not.toBe(artifactA);
      expect(await pathExists(SERVICES.lb, artifactA), 'minKeep=2 must keep A').toBe(true);
      expect(await pathExists(SERVICES.lb, artifactB)).toBe(true);
      expect(artifactRemoval(await lb.getHistory(runA.id)).removed).toBe(false);

      // Age B too, then run 3: A is now beyond minKeep and too old.
      await backdateMtime(SERVICES.lb, artifactB, 2);
      await waitForNextSecond();
      const runC = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(runC.status).toBe('success');
      const artifactC = artifactPathOf(runC);
      expect(artifactC).not.toBe(artifactA);
      expect(artifactC).not.toBe(artifactB);

      expect(await pathExists(SERVICES.lb, artifactA), 'A must be deleted').toBe(false);
      expect(await pathExists(SERVICES.lb, artifactB), 'B (min-keep) must survive').toBe(true);
      expect(await pathExists(SERVICES.lb, artifactC), 'C is the newest').toBe(true);

      // Nothing else in the folder: exactly B and C remain.
      const remaining = (await listDir(SERVICES.lb, destination)).sort();
      const expected = [artifactB, artifactC]
        .map((artifact) => artifact.slice(artifact.lastIndexOf('/') + 1))
        .sort();
      expect(remaining).toEqual(expected);

      const removalA = artifactRemoval(await lb.getHistory(runA.id));
      expect(removalA.removed).toBe(true);
      expect(removalA.reason).toBe('removed by file retention');
      expect(artifactRemoval(await lb.getHistory(runB.id)).removed).toBe(false);

      // The run that pruned A logs exactly what it deleted.
      const runCLog = runC.logOutput ?? '';
      expect(runCLog).toContain('========== File Retention ==========');
      expect(runCLog).toContain('Deleted 1 file(s)');
      expect(runCLog).toContain(artifactA.slice(artifactA.lastIndexOf('/') + 1));

      // The surviving archive is intact and is a real instance bundle.
      await execInService(SERVICES.lb, `gzip -t ${shQuote(artifactC)}`);
      const listing = await execInService(
        SERVICES.lb,
        `tar tzf ${shQuote(artifactC)}`
      );
      for (const entry of ['manifest.json', 'data.db', 'age-vault.json', 'ssh-keys.json']) {
        expect(listing.stdout, `artifact ${artifactC} must contain ${entry}`).toContain(entry);
      }
    },
    TEST_TIMEOUT_MS
  );
});
