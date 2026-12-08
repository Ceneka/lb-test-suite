/**
 * P0-04 — Path local→server (push via rsync) and P1-19 — restore from an SSH
 * destination.
 *
 * The tree is created in the lb container, pushed to `ssh-b:/data/...`, then
 * restored to a fresh local directory. Restoring that run requires pulling the
 * artifact *back* from the SSH destination with key auth, which the run log
 * must report ("Materialized artifact on this host for restore").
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
  uniqueSuffix,
} from '../src/lib/server-paths';

let lb: LbClient;

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
});

describe('21 path local to server', () => {
  test(
    'pushes a local tree to ssh-b and restores it by pulling from that SSH destination',
    async () => {
      const id = uniqueSuffix();
      const sourcePath = `/data/push-src-${id}`;
      const destinationPath = `/data/push-dst-${id}`;
      const restorePath = `/data/push-restored-${id}`;

      await createDataset(SERVICES.lb, sourcePath);
      const before = await manifest(SERVICES.lb, sourcePath);
      expect(before.length).toBeGreaterThanOrEqual(15);
      expect(requireEntry(before, 'run.sh').mode).toBe('755');
      expect(requireEntry(before, 'secret.txt').mode).toBe('600');

      const { serverId, serverName } = await createRootServer(
        lb,
        SERVICES.sshB,
        `push-${id}`
      );

      const config = await lb.createBackup(
        pathBackupInput({
          name: `local-server-${id}`,
          sourceKind: 'local',
          sourcePath,
          destinationKind: 'server',
          destinationServerId: serverId,
          destinationPath,
        })
      );

      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');

      const artifactPath = artifactPathOf(run);
      expect(artifactPath).toBe(destinationPath);
      expect(Number(run.fileCount ?? 0)).toBeGreaterThan(0);
      expect(Number(run.transferredSize ?? 0)).toBeGreaterThan(0);

      const log = run.logOutput ?? '';
      // Push reports rsync stats; an scp fallback would say "SCP Backup Summary".
      expect(log).toContain('Number of files:');
      expect(log).not.toContain('SCP Backup Summary');

      // The bytes really landed on ssh-b.
      const pushed = await manifest(SERVICES.sshB, destinationPath);
      compareManifests(before, pushed, `pushed tree ${destinationPath} on ssh-b vs source`);
      expect(await readTextFile(SERVICES.sshB, `${destinationPath}/notes.txt`)).toBe(
        'hello lazybackup\nline two\n'
      );

      // P1-19: sourceKind=local restores to this host by default; the artifact
      // lives on ssh-b and must be pulled with the configured key.
      const restore = await lb.restore(run.id, {
        targetPath: restorePath,
        allowRetarget: true,
      });
      expect(restore.success).toBe(true);
      expect(restore.targetPath).toBe(restorePath);

      const restoreLog = restore.log ?? '';
      expect(restoreLog).toContain('Materialized artifact on this host for restore');
      expect(restoreLog).toContain(`Local restore:`);

      const restored = await manifest(SERVICES.lb, restorePath);
      compareManifests(before, restored, `restored tree ${restorePath} vs source`);
      expect(await readTextFile(SERVICES.lb, `${restorePath}/notes.txt`)).toBe(
        'hello lazybackup\nline two\n'
      );
      expect(requireEntry(restored, 'link-to-deep').linkTarget).toBe('nested/a/b/deep.txt');
      expect(serverName.length).toBeGreaterThan(0);
    },
    TEST_TIMEOUT_MS
  );
});
