/**
 * P1-05 — Restore retarget onto a different host (ssh-a backup → ssh-b).
 *
 * The backup pulls `ssh-a:/data/src` into the lb host. Restoring that run with
 * `targetServerId=ssh-b` must push the local artifact to ssh-b, report the
 * remote restore in the log, and reproduce the source byte-for-byte. The same
 * request without `allowRetarget` must be refused with 400.
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import { compareManifests } from '../src/lib/assert';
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
  type RootServer,
} from '../src/lib/server-paths';

let lb: LbClient;
let sshB: RootServer;

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  sshB = await createRootServer(lb, SERVICES.sshB, 'retarget');
});

describe('25 restore retarget', () => {
  test(
    'restores an ssh-a backup onto ssh-b and refuses retarget without allowRetarget',
    async () => {
      const id = uniqueSuffix();
      const sourcePath = `/data/rt-src-${id}`;
      const destinationPath = `/backups/rt-dst-${id}`;
      const retargetPath = `/data/rt-restored-${id}`;

      await createDataset(SERVICES.sshA, sourcePath);
      const before = await manifest(SERVICES.sshA, sourcePath);

      const { serverId: sourceServerId } = await createRootServer(
        lb,
        SERVICES.sshA,
        `rt-src-${id}`
      );
      const config = await lb.createBackup(
        pathBackupInput({
          name: `retarget-${id}`,
          sourceKind: 'server',
          serverId: sourceServerId,
          sourcePath,
          destinationKind: 'local',
          destinationPath,
        })
      );

      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');
      expect(artifactPathOf(run)).toBe(destinationPath);

      // Without allowRetarget the host change must be refused before any
      // transfer. Keep the default target path so the path guard (which also
      // requires allowRetarget for a different directory) is not the one that
      // answers first.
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
      expect(String((denied.data as { error?: string }).error)).toContain(
        'Refusing to restore to a different server'
      );

      const restore = await lb.restore(run.id, {
        targetServerId: sshB.serverId,
        targetPath: retargetPath,
        allowRetarget: true,
      });
      expect(restore.success).toBe(true);
      expect(restore.targetPath).toBe(retargetPath);

      const restoreLog = restore.log ?? '';
      expect(restoreLog).toContain('Remote restore:');
      expect(restoreLog).toContain(`Host: ${sshB.serverName}`);
      expect(restoreLog).toContain('Transfer: rsync');

      const restored = await manifest(SERVICES.sshB, retargetPath);
      compareManifests(before, restored, `retargeted tree ${retargetPath} on ssh-b vs ssh-a source`);
      expect(await readTextFile(SERVICES.sshB, `${retargetPath}/notes.txt`)).toBe(
        'hello lazybackup\nline two\n'
      );
    },
    TEST_TIMEOUT_MS
  );
});
