/**
 * 148 — selective restore from a server→server direct backup with
 * preserveMetadata: hard links, user xattrs, ACLs and numeric owners survive
 * both the direct transfer and the selective restore.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execInService, SERVICES, shQuote } from '../src/lib/env';
import { installPaxXattrFile } from '../src/lib/fidelity';
import { LbClient } from '../src/lib/lb';
import {
  createRootServer,
  pathBackupInput,
  RUN_TIMEOUT_MS,
  TEST_TIMEOUT_MS,
  uniqueSuffix,
  type RootServer,
} from '../src/lib/server-paths';
import { pathExistsInService, statPath } from '../src/lib/selective';

const XATTR_KEY = 'user.lbt_selmeta';
const XATTR_VALUE = 'lbt-selmeta-value';

let lb: LbClient;
let src: RootServer;
let dst: RootServer;
const configIds: string[] = [];
const cleanup: Array<{ service: string; path: string }> = [];

async function assertSelectedMetadata(service: string, root: string): Promise<void> {
  const a = await statPath(service, `${root}/keep/linked-a.txt`);
  const b = await statPath(service, `${root}/keep/linked-b.txt`);
  expect(a.ino).toBe(b.ino);
  expect(a.links).toBe(2);
  const owned = await statPath(service, `${root}/keep/owned.txt`);
  expect(owned.uid).toBe('12345');
  expect(owned.gid).toBe('23456');
  const xattr = (
    await execInService(
      service,
      `getfattr --only-values -n ${shQuote(XATTR_KEY)} ${shQuote(`${root}/keep/xattr.txt`)} 2>/dev/null`
    )
  ).stdout;
  expect(xattr).toBe(XATTR_VALUE);
  const acl = (
    await execInService(service, `getfacl -p ${shQuote(`${root}/keep/owned.txt`)} 2>/dev/null`)
  ).stdout;
  expect(acl).toContain('user:54321:r--');
}

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  const suffix = uniqueSuffix();
  src = await createRootServer(lb, SERVICES.sshA, `selmeta-src-${suffix}`);
  dst = await createRootServer(lb, SERVICES.sshB, `selmeta-dst-${suffix}`);
}, TEST_TIMEOUT_MS);

afterAll(async () => {
  for (const id of configIds) {
    await lb.del(`/api/backups/${id}`, { allowError: true }).catch(() => undefined);
  }
  for (const dir of cleanup) {
    await execInService(dir.service, `rm -rf ${shQuote(dir.path)}`, {
      allowFailure: true,
    }).catch(() => undefined);
  }
  for (const server of [src, dst]) {
    if (server?.serverId) {
      await lb.del(`/api/servers/${server.serverId}`, { allowError: true }).catch(() => undefined);
    }
    if (server?.keyId) {
      await lb.del(`/api/ssh-keys/${server.keyId}`, { allowError: true }).catch(() => undefined);
    }
  }
}, TEST_TIMEOUT_MS);

describe('148 selective restore + metadata server to server', () => {
  test(
    'direct server→server preserveMetadata and a selective restore keep hard links, xattr, ACL and owners',
    async () => {
      const id = uniqueSuffix();
      const source = `/data/selmeta-src-${id}`;
      const destination = `/data/selmeta-dest-${id}`;
      const restored = `/data/selmeta-restored-${id}`;
      cleanup.push(
        { service: SERVICES.sshA, path: source },
        { service: SERVICES.sshB, path: destination },
        { service: SERVICES.sshB, path: restored }
      );

      await execInService(
        SERVICES.sshA,
        `set -eu
rm -rf ${shQuote(source)}
mkdir -p ${shQuote(`${source}/keep`)} ${shQuote(`${source}/skip`)}
printf 'linked content\\n' > ${shQuote(`${source}/keep/linked-a.txt`)}
ln ${shQuote(`${source}/keep/linked-a.txt`)} ${shQuote(`${source}/keep/linked-b.txt`)}
printf 'owned content\\n' > ${shQuote(`${source}/keep/owned.txt`)}
chown 12345:23456 ${shQuote(`${source}/keep/owned.txt`)}
setfacl -m u:54321:r-- ${shQuote(`${source}/keep/owned.txt`)}
printf 'selected plain\\n' > ${shQuote(`${source}/keep/plain.txt`)}
printf 'skip me\\n' > ${shQuote(`${source}/skip/other.txt`)}`
      );
      await installPaxXattrFile(
        SERVICES.sshA,
        `${source}/keep`,
        'xattr.txt',
        'xattr content\n',
        XATTR_KEY,
        XATTR_VALUE
      );

      const config = await lb.createBackup({
        ...pathBackupInput({
          name: `selmeta-${id}`,
          sourceKind: 'server',
          serverId: src.serverId,
          sourcePath: source,
          destinationKind: 'server',
          destinationServerId: dst.serverId,
          destinationPath: destination,
        }),
        preserveMetadata: true,
      });
      configIds.push(config.id);

      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');
      expect(run.artifactPath).toBe(destination);
      const log = run.logOutput ?? '';
      expect(log).toMatch(/Transfer mode: (?:ephemeral \(direct source→dest\)|direct)/);
      expect(log).not.toContain('Transfer mode: relay');
      await assertSelectedMetadata(SERVICES.sshB, destination);

      // --- Selective restore from the direct server→server run -------------
      const restore = await lb.restore(run.id, {
        includePaths: ['keep'],
        targetServerId: dst.serverId,
        targetPath: restored,
        allowRetarget: true,
      });
      expect(restore.success).toBe(true);
      expect(restore.targetPath).toBe(restored);
      expect(restore.log ?? '').toContain('Restore completed successfully.');
      expect(await pathExistsInService(SERVICES.sshB, `${restored}/keep`)).toBe(true);
      expect(await pathExistsInService(SERVICES.sshB, `${restored}/skip`)).toBe(false);
      expect(await pathExistsInService(SERVICES.sshB, `${restored}/skip/other.txt`)).toBe(false);
      expect(
        (
          await execInService(
            SERVICES.sshB,
            `cat ${shQuote(`${restored}/keep/plain.txt`)}`
          )
        ).stdout
      ).toBe('selected plain\n');
      await assertSelectedMetadata(SERVICES.sshB, restored);
    },
    TEST_TIMEOUT_MS
  );
});
