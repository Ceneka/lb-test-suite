/**
 * P0-08 — Excludes on a server→local path backup.
 *
 * The source carries extra `*.log` files (root and nested), a `cache/`
 * directory and a `keep.log.txt` decoy that must NOT match `*.log`. The
 * destination manifest is compared against the source manifest minus exactly
 * the excluded paths, so any over- or under-exclusion shows up with names.
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import { compareManifests } from '../src/lib/assert';
import { SERVICES } from '../src/lib/env';
import { createDataset, manifest, pathExists, writeTextFile } from '../src/lib/fixtures';
import { LbClient } from '../src/lib/lb';
import type { ManifestEntry } from '../src/lib/fixtures';
import {
  artifactPathOf,
  createRootServer,
  pathBackupInput,
  RUN_TIMEOUT_MS,
  TEST_TIMEOUT_MS,
  treeManifest,
  uniqueSuffix,
} from '../src/lib/server-paths';

let lb: LbClient;

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
});

/** Expected tree after rsync patterns `*.log` and `cache/`. */
function withoutExcluded(entries: ManifestEntry[]): ManifestEntry[] {
  return entries.filter((entry) => {
    const base = entry.path.split('/').pop() ?? '';
    if (base.endsWith('.log')) return false; // `*.log` matches basenames at any depth
    if (entry.path === 'cache' || entry.path.startsWith('cache/')) return false; // `cache/` dir
    return true;
  });
}

describe('23 excludes', () => {
  test(
    'rsync excludes drop *.log files and cache/ but keep the rest identical',
    async () => {
      const id = uniqueSuffix();
      const sourcePath = `/data/excl-src-${id}`;
      const destinationPath = `/backups/excl-dst-${id}`;

      await createDataset(SERVICES.sshA, sourcePath);
      await writeTextFile(SERVICES.sshA, `${sourcePath}/debug.log`, 'root-level noise\n');
      await writeTextFile(SERVICES.sshA, `${sourcePath}/nested/trace.log`, 'nested noise\n');
      await writeTextFile(SERVICES.sshA, `${sourcePath}/cache/blob.bin`, 'cached payload\n');
      await writeTextFile(SERVICES.sshA, `${sourcePath}/keep.log.txt`, 'not a .log file\n');

      const before = await manifest(SERVICES.sshA, sourcePath);
      const expected = withoutExcluded(before);
      // Sanity: the fixture really contains the excluded + decoy entries.
      expect(before.some((entry) => entry.path === 'debug.log')).toBe(true);
      expect(before.some((entry) => entry.path === 'nested/trace.log')).toBe(true);
      expect(before.some((entry) => entry.path === 'cache/blob.bin')).toBe(true);
      expect(before.some((entry) => entry.path === 'keep.log.txt')).toBe(true);
      expect(expected.length).toBe(before.length - 4); // debug.log, trace.log, cache dir, cache/blob.bin

      const { serverId } = await createRootServer(lb, SERVICES.sshA, `excl-${id}`);
      const config = await lb.createBackup(
        pathBackupInput({
          name: `excludes-${id}`,
          sourceKind: 'server',
          serverId,
          sourcePath,
          destinationKind: 'local',
          destinationPath,
          excludePatterns: '*.log\ncache/',
        })
      );

      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');
      expect(artifactPathOf(run)).toBe(destinationPath);

      const landed = await treeManifest(SERVICES.lb, destinationPath);
      compareManifests(expected, landed, `excluded tree ${destinationPath} vs filtered source`);

      // Explicit spot checks (a manifest diff names all problems; these make
      // the intent readable and catch an accidental full-tree copy).
      expect(await pathExists(SERVICES.lb, `${destinationPath}/debug.log`)).toBe(false);
      expect(await pathExists(SERVICES.lb, `${destinationPath}/nested/trace.log`)).toBe(false);
      expect(await pathExists(SERVICES.lb, `${destinationPath}/cache`)).toBe(false);
      expect(await pathExists(SERVICES.lb, `${destinationPath}/keep.log.txt`)).toBe(true);
      expect(await pathExists(SERVICES.lb, `${destinationPath}/notes.txt`)).toBe(true);
      expect(await pathExists(SERVICES.lb, `${destinationPath}/nested/a/b/deep.txt`)).toBe(true);

      const log = run.logOutput ?? '';
      expect(log).not.toContain('debug.log');
      expect(log).not.toContain('trace.log');
      expect(log).not.toContain('cache/blob.bin');
    },
    TEST_TIMEOUT_MS
  );
});
