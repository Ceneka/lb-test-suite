/**
 * P0-03 — Path server→local (pull rsync), excludes, and restore retargeting.
 *
 * The dataset is created *inside ssh-a* and pulled into lb's `/backups`:
 * - restore back onto ssh-a at a different path, refuse a different server
 *   without `allowRetarget`, then retarget the same run onto ssh-b with it;
 * - a second ssh-a→local config with `excludePatterns` drops `*.log` files
 *   and `cache/` while keeping the rest identical.
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import { compareManifests, requireEntry } from '../src/lib/assert';
import { SERVICES } from '../src/lib/env';
import { createDataset, manifest, writeTextFile } from '../src/lib/fixtures';
import type { ManifestEntry } from '../src/lib/fixtures';
import { LbClient } from '../src/lib/lb';
import {
  artifactPathOf,
  createRootServer,
  pathBackupInput,
  RUN_TIMEOUT_MS,
  TEST_TIMEOUT_MS,
  treeManifest,
  uniqueSuffix,
  type RootServer,
} from '../src/lib/server-paths';

let lb: LbClient;
let sshA: RootServer;
let sshB: RootServer;

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  sshA = await createRootServer(lb, SERVICES.sshA, 'path-src');
  sshB = await createRootServer(lb, SERVICES.sshB, 'path-retarget');
}, TEST_TIMEOUT_MS);

/** Expected tree after rsync patterns `*.log` and `cache/`. */
function withoutExcluded(entries: ManifestEntry[]): ManifestEntry[] {
  return entries.filter((entry) => {
    const base = entry.path.split('/').pop() ?? '';
    if (base.endsWith('.log')) return false; // `*.log` matches basenames at any depth
    if (entry.path === 'cache' || entry.path.startsWith('cache/')) return false; // `cache/` dir
    return true;
  });
}

describe('20 path server to local', () => {
  test(
    'pulls an ssh-a tree, restores it to another ssh-a path and retargets it onto ssh-b',
    async () => {
      const id = uniqueSuffix();
      const sourcePath = `/data/pull-src-${id}`;
      const destinationPath = `/backups/pull-dst-${id}`;
      const restorePath = `/data/pull-restored-${id}`;
      const retargetPath = `/data/pull-retargeted-${id}`;

      await createDataset(SERVICES.sshA, sourcePath);
      const before = await manifest(SERVICES.sshA, sourcePath);
      expect(before.length).toBeGreaterThanOrEqual(15);
      expect(requireEntry(before, 'run.sh').mode).toBe('755');
      expect(requireEntry(before, 'secret.txt').mode).toBe('600');
      expect(requireEntry(before, 'link-to-deep').type).toBe('symlink');

      const { serverId, serverName } = sshA;
      const config = await lb.createBackup(
        pathBackupInput({
          name: `server-local-${id}`,
          sourceKind: 'server',
          serverId,
          sourcePath,
          destinationKind: 'local',
          destinationPath,
        })
      );

      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');

      const artifactPath = artifactPathOf(run);
      expect(artifactPath).toBe(destinationPath);
      const fileCount = Number(run.fileCount ?? 0);
      const transferredSize = Number(run.transferredSize ?? 0);
      expect(fileCount, `fileCount should be > 0: ${JSON.stringify(run)}`).toBeGreaterThan(0);
      expect(
        transferredSize,
        `transferredSize should be > 0: ${JSON.stringify(run)}`
      ).toBeGreaterThan(0);

      const log = run.logOutput ?? '';
      // rsync --stats lines prove the pull used rsync (not an scp fallback).
      expect(log).toContain('Number of files:');
      expect(log).toContain('Total transferred file size:');
      expect(log).not.toContain('SCP Backup Summary');

      // The artifact on this host is the exact pulled tree, not an archive.
      const pulled = await treeManifest(SERVICES.lb, destinationPath);
      compareManifests(before, pulled, `pulled tree ${destinationPath} vs ssh-a source`);

      // Restore onto the same server at a different directory.
      const restore = await lb.restore(run.id, {
        targetPath: restorePath,
        targetServerId: serverId,
        allowRetarget: true,
      });
      expect(restore.success).toBe(true);
      expect(restore.targetPath).toBe(restorePath);
      const restoreLog = restore.log ?? '';
      expect(restoreLog).toContain('Remote restore:');
      expect(restoreLog).toContain(`Host: ${serverName}`);
      expect(restoreLog).toContain('Transfer: rsync');

      const restored = await manifest(SERVICES.sshA, restorePath);
      compareManifests(before, restored, `restored tree ${restorePath} vs ssh-a source`);

      // Without allowRetarget the host change must be refused before any
      // transfer. Keep the default target path so the path guard (which also
      // requires allowRetarget for a different directory) does not answer first.
      const denied = await lb.post<{ error?: string }>(
        `/api/history/${run.id}/restore?wait=1`,
        {
          confirm: true,
          allowRetarget: false,
          targetServerId: sshB.serverId,
        },
        { allowError: true }
      );
      expect(denied.status).toBe(400);
      expect(String(denied.data.error ?? '')).toContain(
        'Refusing to restore to a different server'
      );

      const retarget = await lb.restore(run.id, {
        targetServerId: sshB.serverId,
        targetPath: retargetPath,
        allowRetarget: true,
      });
      expect(retarget.success).toBe(true);
      expect(retarget.targetPath).toBe(retargetPath);
      const retargetLog = retarget.log ?? '';
      expect(retargetLog).toContain('Remote restore:');
      expect(retargetLog).toContain(`Host: ${sshB.serverName}`);
      expect(retargetLog).toContain('Transfer: rsync');
      compareManifests(
        before,
        await manifest(SERVICES.sshB, retargetPath),
        `retargeted tree ${retargetPath} on ssh-b vs ssh-a source`
      );
    },
    TEST_TIMEOUT_MS
  );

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

      const config = await lb.createBackup(
        pathBackupInput({
          name: `excludes-${id}`,
          sourceKind: 'server',
          serverId: sshA.serverId,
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

      const log = run.logOutput ?? '';
      expect(log).not.toContain('debug.log');
      expect(log).not.toContain('trace.log');
      expect(log).not.toContain('cache/blob.bin');
    },
    TEST_TIMEOUT_MS
  );
});
