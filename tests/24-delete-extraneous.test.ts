/**
 * P1-02 — `deleteExtraneous` on a local→ssh-b push (one config, OFF→ON).
 *
 * Off: deleting a file in the source leaves the stale file at the destination
 * while a fresh run still updates the rest of the tree. After switching the
 * same config to ON with PUT, the next run removes the stale file and rsync
 * reports `deleting <name>`.
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import { compareManifests } from '../src/lib/assert';
import { execInService, SERVICES, shQuote } from '../src/lib/env';
import {
  createDataset,
  manifest,
  pathExists,
  readTextFile,
} from '../src/lib/fixtures';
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
  sshB = await createRootServer(lb, SERVICES.sshB, 'del');
});

async function removeFromSource(sourcePath: string): Promise<void> {
  await execInService(SERVICES.lb, `rm -f ${shQuote(`${sourcePath}/remove-me.txt`)}`);
}

describe('24 delete extraneous', () => {
  test(
    'deleteExtraneous=false keeps the stale file; switching it on removes it',
    async () => {
      const id = uniqueSuffix();
      const sourcePath = `/data/del-src-${id}`;
      const destinationPath = `/data/del-dst-${id}`;

      await createDataset(SERVICES.lb, sourcePath);
      const before = await manifest(SERVICES.lb, sourcePath);
      expect(await pathExists(SERVICES.lb, `${sourcePath}/remove-me.txt`)).toBe(true);

      const config = await lb.createBackup(
        pathBackupInput({
          name: `delete-${id}`,
          sourceKind: 'local',
          sourcePath,
          destinationKind: 'server',
          destinationServerId: sshB.serverId,
          destinationPath,
          deleteExtraneous: false,
        })
      );
      expect(config.deleteExtraneous).toBe(false);

      const run1 = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run1.status).toBe('success');
      expect(artifactPathOf(run1)).toBe(destinationPath);
      compareManifests(
        before,
        await manifest(SERVICES.sshB, destinationPath),
        `first push ${destinationPath} vs source`
      );

      await removeFromSource(sourcePath);
      const afterDelete = await manifest(SERVICES.lb, sourcePath);
      expect(afterDelete.some((entry) => entry.path === 'remove-me.txt')).toBe(false);

      // OFF: the stale file stays and the log does not report a delete.
      const run2 = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run2.status).toBe('success');
      expect(run2.logOutput ?? '').not.toMatch(/deleting\s+remove-me\.txt/);

      expect(
        await pathExists(SERVICES.sshB, `${destinationPath}/remove-me.txt`),
        'without --delete the stale destination file must remain'
      ).toBe(true);
      expect(await readTextFile(SERVICES.sshB, `${destinationPath}/remove-me.txt`)).toBe(
        'remove me in v2\n'
      );
      compareManifests(
        before,
        await manifest(SERVICES.sshB, destinationPath),
        `destination ${destinationPath} after no-delete rerun`
      );

      // ON: the next run deletes the stale file from the destination.
      const updated = await lb.put<{ deleteExtraneous?: boolean }>(
        `/api/backups/${config.id}`,
        { deleteExtraneous: true }
      );
      expect(updated.data.deleteExtraneous).toBe(true);

      const run3 = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run3.status).toBe('success');
      expect(run3.logOutput ?? '').toMatch(/deleting\s+remove-me\.txt/);

      expect(
        await pathExists(SERVICES.sshB, `${destinationPath}/remove-me.txt`),
        'remove-me.txt must be deleted from the destination with --delete'
      ).toBe(false);
      compareManifests(
        afterDelete,
        await manifest(SERVICES.sshB, destinationPath),
        `destination ${destinationPath} vs source after deletion`
      );
    },
    TEST_TIMEOUT_MS
  );
});
