/**
 * Local -> local path backups: create a tree inside the `lb` container,
 * back it up, restore it, and compare a full manifest (names, types, modes,
 * sizes, sha256, symlink targets).
 *
 * The second test covers version folders: after a v2 run, restoring the v1
 * history entry must reproduce v1 exactly, not the current source.
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import { compareManifests, requireEntry } from '../src/lib/assert';
import { SERVICES } from '../src/lib/env';
import {
  createDataset,
  listDir,
  manifest,
  mutateDatasetToV2,
  pathExists,
  readTextFile,
} from '../src/lib/fixtures';
import { LbClient } from '../src/lib/lb';
import type { HistoryEntry } from '../src/lib/lb';

let lb: LbClient;

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
});

function uniqueSuffix(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function artifactPathOf(run: HistoryEntry): string {
  const artifactPath = run.artifactPath;
  if (typeof artifactPath !== 'string' || !artifactPath) {
    throw new Error(
      `Run ${run.id} finished with status ${run.status} but has no artifactPath.\n` +
        `--- LazyBackup logOutput ---\n${run.logOutput ?? '(empty)'}`
    );
  }
  return artifactPath;
}

function pathBackupInput(options: {
  name: string;
  sourcePath: string;
  destinationPath: string;
  versioning: boolean;
}) {
  return {
    name: options.name,
    sourceKind: 'local',
    destinationKind: 'local',
    sourceType: 'path',
    sourcePath: options.sourcePath,
    destinationPath: options.destinationPath,
    schedule: '0 3 * * *',
    enabled: false,
    enableEncryption: false,
    deleteExtraneous: false,
    enableVersioning: options.versioning,
    versionsToKeep: 5,
    enableFileRetention: false,
    retentionMaxAge: 30,
    retentionMaxAgeUnit: 'days',
    retentionMinKeep: 5,
  };
}

const RUN_TIMEOUT_MS = 240_000;
const TEST_TIMEOUT_MS = 300_000;

describe('10 path local', () => {
  test(
    'backup and restore a local tree byte-for-byte',
    async () => {
      const id = uniqueSuffix();
      const source = `/data/path-src-${id}`;
      const destination = `/backups/path-dst-${id}`;
      const restored = `/data/path-restored-${id}`;

      await createDataset(SERVICES.lb, source);
      const before = await manifest(SERVICES.lb, source);
      expect(before.length).toBeGreaterThanOrEqual(15);
      expect(requireEntry(before, 'run.sh').mode).toBe('755');
      expect(requireEntry(before, 'secret.txt').mode).toBe('600');
      expect(requireEntry(before, 'link-to-deep').type).toBe('symlink');

      const config = await lb.createBackup(
        pathBackupInput({
          name: `path-local-${id}`,
          sourcePath: source,
          destinationPath: destination,
          versioning: false,
        })
      );

      const run = await lb.runBackupToCompletion(config.id, {
        timeoutMs: RUN_TIMEOUT_MS,
      });
      expect(run.status).toBe('success');
      const artifactPath = artifactPathOf(run);
      expect(await pathExists(SERVICES.lb, artifactPath)).toBe(true);

      const restore = await lb.restore(run.id, {
        targetPath: restored,
        allowRetarget: true,
      });
      expect(restore.success).toBe(true);
      expect(restore.targetPath).toBe(restored);

      const after = await manifest(SERVICES.lb, restored);
      compareManifests(before, after, `restored tree ${restored} vs source ${source}`);

      expect(await readTextFile(SERVICES.lb, `${restored}/notes.txt`)).toBe(
        'hello lazybackup\nline two\n'
      );
      expect(await pathExists(SERVICES.lb, `${restored}/empty-dir`)).toBe(true);
      expect(await pathExists(SERVICES.lb, `${restored}/empty-file`)).toBe(true);
    },
    TEST_TIMEOUT_MS
  );

  test(
    'versioned runs: restoring the old history entry reproduces the old state',
    async () => {
      const id = uniqueSuffix();
      const source = `/data/ver-src-${id}`;
      const destination = `/backups/ver-dst-${id}`;
      const restoredV1 = `/data/ver-restored-v1-${id}`;
      const restoredV2 = `/data/ver-restored-v2-${id}`;

      await createDataset(SERVICES.lb, source);
      const v1 = await manifest(SERVICES.lb, source);

      const config = await lb.createBackup(
        pathBackupInput({
          name: `path-versioned-${id}`,
          sourcePath: source,
          destinationPath: destination,
          versioning: true,
        })
      );

      const run1 = await lb.runBackupToCompletion(config.id, {
        timeoutMs: RUN_TIMEOUT_MS,
      });
      expect(run1.status).toBe('success');
      const artifact1 = artifactPathOf(run1);
      expect(await pathExists(SERVICES.lb, artifact1)).toBe(true);
      // Versioning puts each run under its own timestamped folder.
      expect(artifact1.startsWith(`${destination}/`)).toBe(true);

      await mutateDatasetToV2(SERVICES.lb, source);
      const v2 = await manifest(SERVICES.lb, source);
      expect(requireEntry(v2, 'notes.txt').sha256).not.toBe(
        requireEntry(v1, 'notes.txt').sha256
      );

      const run2 = await lb.runBackupToCompletion(config.id, {
        timeoutMs: RUN_TIMEOUT_MS,
      });
      expect(run2.status).toBe('success');
      const artifact2 = artifactPathOf(run2);
      expect(artifact2.startsWith(`${destination}/`)).toBe(true);
      expect(artifact2).not.toBe(artifact1);
      expect(await pathExists(SERVICES.lb, artifact1)).toBe(true);
      expect(await pathExists(SERVICES.lb, artifact2)).toBe(true);

      // Restore the FIRST run after the second one exists (and hard-linked
      // unchanged files from the first). It must still be v1.
      const restoreOld = await lb.restore(run1.id, {
        targetPath: restoredV1,
        allowRetarget: true,
      });
      expect(restoreOld.success).toBe(true);

      const oldManifest = await manifest(SERVICES.lb, restoredV1);
      compareManifests(
        v1,
        oldManifest,
        `restored v1 tree ${restoredV1} vs original v1 source ${source}`
      );
      expect(await readTextFile(SERVICES.lb, `${restoredV1}/notes.txt`)).toBe(
        'hello lazybackup\nline two\n'
      );
      expect(await pathExists(SERVICES.lb, `${restoredV1}/remove-me.txt`)).toBe(true);
      expect(await pathExists(SERVICES.lb, `${restoredV1}/added-v2.txt`)).toBe(false);

      // The current version restores to the current state.
      const restoreNew = await lb.restore(run2.id, {
        targetPath: restoredV2,
        allowRetarget: true,
      });
      expect(restoreNew.success).toBe(true);
      const newManifest = await manifest(SERVICES.lb, restoredV2);
      compareManifests(
        v2,
        newManifest,
        `restored v2 tree ${restoredV2} vs current source ${source}`
      );
      expect(await readTextFile(SERVICES.lb, `${restoredV2}/notes.txt`)).toBe(
        'hello lazybackup v2\n'
      );

      // No accidental flattening: the restore target contains the tree, not
      // the source directory name.
      const entries = await listDir(SERVICES.lb, restoredV1);
      expect(entries).toContain('notes.txt');
      expect(entries).toContain('empty-dir');
    },
    TEST_TIMEOUT_MS
  );

  test('restore refuses to run without confirm=true', async () => {
    const id = uniqueSuffix();
    const source = `/data/refuse-src-${id}`;
    const destination = `/backups/refuse-dst-${id}`;
    await createDataset(SERVICES.lb, source);
    const config = await lb.createBackup(
      pathBackupInput({
        name: `path-refuse-${id}`,
        sourcePath: source,
        destinationPath: destination,
        versioning: false,
      })
    );
    const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });

    const res = await lb.post(`/api/history/${run.id}/restore?wait=1`, {}, { allowError: true });
    expect(res.status).toBe(400);
    expect((res.data as { error?: string }).error).toContain('confirm=true');
  }, TEST_TIMEOUT_MS);
});
