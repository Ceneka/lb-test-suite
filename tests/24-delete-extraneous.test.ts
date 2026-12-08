/**
 * P1-02 — `deleteExtraneous` on a local→ssh-b push.
 *
 * On: deleting a file in the source makes it disappear from the destination and
 * rsync reports `deleting <name>`. Off: the stale file stays at the
 * destination, while a fresh run still updates the rest of the tree.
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
    'deleteExtraneous=true removes a file deleted in the source',
    async () => {
      const id = uniqueSuffix();
      const sourcePath = `/data/del-on-src-${id}`;
      const destinationPath = `/data/del-on-dst-${id}`;

      await createDataset(SERVICES.lb, sourcePath);
      const before = await manifest(SERVICES.lb, sourcePath);
      expect(await pathExists(SERVICES.lb, `${sourcePath}/remove-me.txt`)).toBe(true);

      const config = await lb.createBackup(
        pathBackupInput({
          name: `delete-on-${id}`,
          sourceKind: 'local',
          sourcePath,
          destinationKind: 'server',
          destinationServerId: sshB.serverId,
          destinationPath,
          deleteExtraneous: true,
        })
      );
      expect(config.deleteExtraneous).toBe(true);

      const run1 = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run1.status).toBe('success');
      expect(artifactPathOf(run1)).toBe(destinationPath);
      compareManifests(
        before,
        await manifest(SERVICES.sshB, destinationPath),
        `first push ${destinationPath} vs source`
      );
      expect(await pathExists(SERVICES.sshB, `${destinationPath}/remove-me.txt`)).toBe(true);

      await removeFromSource(sourcePath);
      const afterDelete = await manifest(SERVICES.lb, sourcePath);
      expect(afterDelete.some((entry) => entry.path === 'remove-me.txt')).toBe(false);

      const run2 = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run2.status).toBe('success');
      const log2 = run2.logOutput ?? '';
      expect(log2).toMatch(/deleting\s+remove-me\.txt/);

      expect(
        await pathExists(SERVICES.sshB, `${destinationPath}/remove-me.txt`),
        'remove-me.txt must be deleted from the destination with --delete'
      ).toBe(false);
      compareManifests(
        afterDelete,
        await manifest(SERVICES.sshB, destinationPath),
        `second push ${destinationPath} vs source after deletion`
      );
    },
    TEST_TIMEOUT_MS
  );

  test(
    'deleteExtraneous=false keeps the file that no longer exists in the source',
    async () => {
      const id = uniqueSuffix();
      const sourcePath = `/data/del-off-src-${id}`;
      const destinationPath = `/data/del-off-dst-${id}`;

      await createDataset(SERVICES.lb, sourcePath);
      const before = await manifest(SERVICES.lb, sourcePath);

      const config = await lb.createBackup(
        pathBackupInput({
          name: `delete-off-${id}`,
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

      // The destination now equals the *first* run (source before deletion),
      // i.e. the rest of the tree was updated and nothing else was removed.
      const landed = await manifest(SERVICES.sshB, destinationPath);
      compareManifests(before, landed, `destination ${destinationPath} after no-delete rerun`);
    },
    TEST_TIMEOUT_MS
  );
});
