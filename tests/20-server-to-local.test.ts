/**
 * P0-03 — Path server→local (pull rsync), then restore back onto the same
 * SSH host at a different path.
 *
 * The dataset is created *inside ssh-a*; the backup pulls it into the lb
 * container's `/backups`, and the restore pushes it back to a new directory on
 * ssh-a. Both the local artifact and the restored tree are compared to the
 * source manifest (names, types, modes, sizes, sha256, symlink targets).
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import { compareManifests, requireEntry } from '../src/lib/assert';
import { SERVICES } from '../src/lib/env';
import { createDataset, manifest, readTextFile } from '../src/lib/fixtures';
import { LbClient } from '../src/lib/lb';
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

describe('20 path server to local', () => {
  test(
    'pulls an ssh-a tree and restores it to another ssh-a path byte-for-byte',
    async () => {
      const id = uniqueSuffix();
      const sourcePath = `/data/pull-src-${id}`;
      const destinationPath = `/backups/pull-dst-${id}`;
      const restorePath = `/data/pull-restored-${id}`;

      await createDataset(SERVICES.sshA, sourcePath);
      const before = await manifest(SERVICES.sshA, sourcePath);
      expect(before.length).toBeGreaterThanOrEqual(15);
      expect(requireEntry(before, 'run.sh').mode).toBe('755');
      expect(requireEntry(before, 'secret.txt').mode).toBe('600');
      expect(requireEntry(before, 'link-to-deep').type).toBe('symlink');

      const { serverId, serverName } = await createRootServer(
        lb,
        SERVICES.sshA,
        `pull-${id}`
      );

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
      expect(await readTextFile(SERVICES.sshA, `${restorePath}/notes.txt`)).toBe(
        'hello lazybackup\nline two\n'
      );
      expect(requireEntry(restored, 'link-to-deep').linkTarget).toBe('nested/a/b/deep.txt');
    },
    TEST_TIMEOUT_MS
  );
});
