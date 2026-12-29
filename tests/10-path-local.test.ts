/**
 * Local -> local path backups: create a tree inside the `lb` container,
 * back it up, restore it, and compare a full manifest (names, types, modes,
 * sizes, sha256, symlink targets). Also checks that restore without
 * confirm=true is refused.
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import { compareManifests, requireEntry } from '../src/lib/assert';
import { SERVICES } from '../src/lib/env';
import { createDataset, manifest, pathExists } from '../src/lib/fixtures';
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

      const refused = await lb.post(`/api/history/${run.id}/restore?wait=1`, {}, {
        allowError: true,
      });
      expect(refused.status).toBe(400);
      expect((refused.data as { error?: string }).error).toContain('confirm=true');

      const restore = await lb.restore(run.id, {
        targetPath: restored,
        allowRetarget: true,
      });
      expect(restore.success).toBe(true);
      expect(restore.targetPath).toBe(restored);

      const after = await manifest(SERVICES.lb, restored);
      compareManifests(before, after, `restored tree ${restored} vs source ${source}`);
    },
    TEST_TIMEOUT_MS
  );
});
