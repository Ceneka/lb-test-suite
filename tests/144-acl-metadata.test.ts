/**
 * 144 — real POSIX ACLs + xattrs through preserveMetadata.
 *
 * The sshd fixture ships `acl` and `attr` (setfacl/getfacl, setfattr/
 * getfattr), so this scenario creates real ACL entries (access + default ACL)
 * and user xattrs on `ssh-a` and proves they survive:
 *   1. server→local (`ssh-a` → `lb` /backups) → restore to `ssh-b` and back to `ssh-a`
 *   2. server→server direct (`ssh-a` → `ssh-b`)
 *   3. selective restore (`includePaths` of one folder) with metadata, leaving
 *      the sibling folder out
 * Hard links, numeric uid/gid and sparse files are checked alongside.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execInService, SERVICES, shQuote } from '../src/lib/env';
import { readXattrHexInLb, readXattrInLb } from '../src/lib/fidelity';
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

const ACL_KEY = 'user.lbt_acl_meta';
const ACL_VALUE = 'lbt-acl-xattr';
const SPARSE_SIZE = 4 * 1024 * 1024;

let lb: LbClient;
let src: RootServer;
let dst: RootServer;
const configIds: string[] = [];
const cleanup: Array<{ service: string; path: string }> = [];

async function createAclSource(root: string): Promise<void> {
  const keep = `${root}/keep`;
  await execInService(
    SERVICES.sshA,
    `set -eu
rm -rf ${shQuote(root)}
mkdir -p ${shQuote(keep)} ${shQuote(`${keep}/dir`)} ${shQuote(`${root}/skip`)}
printf 'acl file\\n' > ${shQuote(`${keep}/file.txt`)}
chmod 640 ${shQuote(`${keep}/file.txt`)}
setfacl -m u:12345:rw- -m g:23456:r-- ${shQuote(`${keep}/file.txt`)}
printf 'inside\\n' > ${shQuote(`${keep}/dir/inner.txt`)}
chmod 750 ${shQuote(`${keep}/dir`)}
setfacl -m d:u:12345:r-x ${shQuote(`${keep}/dir`)}
printf 'hard\\n' > ${shQuote(`${keep}/hard-a.txt`)}
ln ${shQuote(`${keep}/hard-a.txt`)} ${shQuote(`${keep}/hard-b.txt`)}
printf 'owned\\n' > ${shQuote(`${keep}/owned.txt`)}
chown 12345:23456 ${shQuote(`${keep}/owned.txt`)}
printf 'selected plain\\n' > ${shQuote(`${keep}/plain.txt`)}
chmod 640 ${shQuote(`${keep}/plain.txt`)}
setfattr -n ${ACL_KEY} -v ${ACL_VALUE} ${shQuote(`${keep}/file.txt`)}
dd if=/dev/zero of=${shQuote(`${keep}/sparse.bin`)} bs=1 count=0 seek=${SPARSE_SIZE} 2>/dev/null
printf 'head' | dd of=${shQuote(`${keep}/sparse.bin`)} bs=1 seek=0 conv=notrunc 2>/dev/null
printf 'tail' | dd of=${shQuote(`${keep}/sparse.bin`)} bs=1 seek=$(( ${SPARSE_SIZE} - 4 )) conv=notrunc 2>/dev/null
printf 'skip me\\n' > ${shQuote(`${root}/skip/other.txt`)}`
  );
}

async function aclText(service: string, filePath: string): Promise<string> {
  return (await execInService(service, `getfacl -p ${shQuote(filePath)} 2>/dev/null`)).stdout;
}

async function xattrValue(service: string, filePath: string, key: string): Promise<string> {
  const res = await execInService(
    service,
    `getfattr --only-values -n ${shQuote(key)} ${shQuote(filePath)} 2>/dev/null`
  );
  return res.stdout;
}

async function assertTreeMetadata(service: string, root: string): Promise<void> {
  // Access ACL on file.txt.
  const fileAcl = await aclText(service, `${root}/file.txt`);
  expect(fileAcl, `access ACL on ${root}/file.txt:\n${fileAcl}`).toContain('user:12345:rw-');
  expect(fileAcl).toContain('group:23456:r--');
  // With an ACL the group bits show the mask, which `user:12345:rw-` widens.
  expect((await statPath(service, `${root}/file.txt`)).mode).toBe('660');
  expect((await statPath(service, `${root}/plain.txt`)).mode).toBe('640');
  // Default ACL on dir.
  const dirAcl = await aclText(service, `${root}/dir`);
  expect(dirAcl, `default ACL on ${root}/dir:\n${dirAcl}`).toContain('default:user:12345:r-x');
  expect((await statPath(service, `${root}/dir`)).mode).toBe('750');
  // User xattr.
  expect(await xattrValue(service, `${root}/file.txt`, ACL_KEY)).toBe(ACL_VALUE);
  // Hard links.
  const a = await statPath(service, `${root}/hard-a.txt`);
  const b = await statPath(service, `${root}/hard-b.txt`);
  expect(a.ino).toBe(b.ino);
  expect(a.links).toBe(2);
  // Numeric owner.
  const owned = await statPath(service, `${root}/owned.txt`);
  expect(owned.uid).toBe('12345');
  expect(owned.gid).toBe('23456');
  // Sparse file.
  const sparse = await statPath(service, `${root}/sparse.bin`);
  expect(sparse.size).toBe(SPARSE_SIZE);
  expect(sparse.blocks * 512).toBeLessThan(SPARSE_SIZE / 2);
  expect(
    (await execInService(service, `head -c 4 ${shQuote(`${root}/sparse.bin`)}`)).stdout
  ).toBe('head');
  expect(
    (await execInService(service, `tail -c 4 ${shQuote(`${root}/sparse.bin`)}`)).stdout
  ).toBe('tail');
}

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  const suffix = uniqueSuffix();
  src = await createRootServer(lb, SERVICES.sshA, `acl-src-${suffix}`);
  dst = await createRootServer(lb, SERVICES.sshB, `acl-dst-${suffix}`);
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

describe('144 ACL and xattr preservation', () => {
  test(
    'ACLs and xattrs survive server→local→server, server→server direct and a selective restore',
    async () => {
      const id = uniqueSuffix();
      const source = `/data/acl-src-${id}`;
      const localDest = `/backups/acl-local-${id}`;
      const restoredOnB = `/data/acl-restored-${id}`;
      const restoredOnA = `/data/acl-restored-src-${id}`;
      const directDest = `/data/acl-direct-${id}`;
      const selectiveRestored = `/data/acl-selective-${id}`;
      cleanup.push(
        { service: SERVICES.sshA, path: source },
        { service: SERVICES.lb, path: localDest },
        { service: SERVICES.sshB, path: restoredOnB },
        { service: SERVICES.sshA, path: restoredOnA },
        { service: SERVICES.sshB, path: directDest },
        { service: SERVICES.sshB, path: selectiveRestored }
      );

      await createAclSource(source);
      await assertTreeMetadata(SERVICES.sshA, `${source}/keep`);

      // --- server→local ----------------------------------------------------
      const localConfig = await lb.createBackup({
        ...pathBackupInput({
          name: `acl-local-${id}`,
          sourceKind: 'server',
          serverId: src.serverId,
          sourcePath: source,
          destinationKind: 'local',
          destinationPath: localDest,
        }),
        preserveMetadata: true,
      });
      configIds.push(localConfig.id);

      const validate = await lb.post<{
        ok: boolean;
        checks: Array<{ id: string; label: string; status: string; message: string }>;
      }>(`/api/backups/${localConfig.id}/validate`);
      expect(validate.data.ok).toBe(true);
      const metadataCheck = validate.data.checks.find((check) => check.id === 'preserve-metadata');
      expect(metadataCheck, JSON.stringify(validate.data.checks)).toBeDefined();
      expect(metadataCheck!.status).toBe('pass');
      expect(metadataCheck!.message).toContain('rsync supports ACLs and xattrs on all endpoints');

      const localRun = await lb.runBackupToCompletion(localConfig.id, {
        timeoutMs: RUN_TIMEOUT_MS,
      });
      expect(localRun.status).toBe('success');
      expect(localRun.artifactPath).toBe(localDest);

      // The local destination in `lb` kept the xattrs, ACLs and metadata.
      expect(await readXattrInLb(`${localDest}/keep/file.txt`, ACL_KEY)).toBe(ACL_VALUE);
      const aclHex = await readXattrHexInLb(
        `${localDest}/keep/file.txt`,
        'system.posix_acl_access'
      );
      expect(aclHex, 'system.posix_acl_access missing on lb local destination').toBeTruthy();
      expect(aclHex!.startsWith('02000000')).toBe(true);
      const dirAclHex = await readXattrHexInLb(
        `${localDest}/keep/dir`,
        'system.posix_acl_default'
      );
      expect(dirAclHex, 'system.posix_acl_default missing on lb local destination').toBeTruthy();
      const localHardA = await statPath(SERVICES.lb, `${localDest}/keep/hard-a.txt`);
      const localHardB = await statPath(SERVICES.lb, `${localDest}/keep/hard-b.txt`);
      expect(localHardA.ino).toBe(localHardB.ino);
      expect(localHardA.links).toBe(2);
      const localSparse = await statPath(SERVICES.lb, `${localDest}/keep/sparse.bin`);
      expect(localSparse.size).toBe(SPARSE_SIZE);
      expect(localSparse.blocks * 512).toBeLessThan(SPARSE_SIZE / 2);
      const localOwned = await statPath(SERVICES.lb, `${localDest}/keep/owned.txt`);
      expect(localOwned.uid).toBe('12345');
      expect(localOwned.gid).toBe('23456');
      expect((await statPath(SERVICES.lb, `${localDest}/keep/file.txt`)).mode).toBe('640');

      // --- restore local→server (ssh-b) ------------------------------------
      const restore = await lb.restore(localRun.id, {
        targetPath: restoredOnB,
        targetServerId: dst.serverId,
        allowRetarget: true,
      });
      expect(restore.success).toBe(true);
      expect(restore.targetPath).toBe(restoredOnB);
      expect(restore.log ?? '').toContain('Restore completed successfully.');
      expect(await pathExistsInService(SERVICES.sshB, restoredOnB)).toBe(true);
      await assertTreeMetadata(SERVICES.sshB, `${restoredOnB}/keep`);

      // --- restore local→server (back to ssh-a) -----------------------------
      const restoreHome = await lb.restore(localRun.id, {
        targetPath: restoredOnA,
        targetServerId: src.serverId,
        allowRetarget: true,
      });
      expect(restoreHome.success).toBe(true);
      expect(restoreHome.targetPath).toBe(restoredOnA);
      expect(restoreHome.log ?? '').toContain('Restore completed successfully.');
      await assertTreeMetadata(SERVICES.sshA, `${restoredOnA}/keep`);

      // --- server→server direct --------------------------------------------
      const directConfig = await lb.createBackup({
        ...pathBackupInput({
          name: `acl-direct-${id}`,
          sourceKind: 'server',
          serverId: src.serverId,
          sourcePath: source,
          destinationKind: 'server',
          destinationServerId: dst.serverId,
          destinationPath: directDest,
        }),
        preserveMetadata: true,
      });
      configIds.push(directConfig.id);

      const directRun = await lb.runBackupToCompletion(directConfig.id, {
        timeoutMs: RUN_TIMEOUT_MS,
      });
      expect(directRun.status).toBe('success');
      expect(directRun.artifactPath).toBe(directDest);
      const log = directRun.logOutput ?? '';
      expect(log).toMatch(/Transfer mode: (?:ephemeral \(direct source→dest\)|direct)/);
      expect(log).not.toContain('Transfer mode: relay');
      await assertTreeMetadata(SERVICES.sshB, `${directDest}/keep`);

      // --- selective restore with metadata (keep/ only, skip/ left out) -----
      const selective = await lb.restore(directRun.id, {
        includePaths: ['keep'],
        targetServerId: dst.serverId,
        targetPath: selectiveRestored,
        allowRetarget: true,
      });
      expect(selective.success).toBe(true);
      expect(selective.targetPath).toBe(selectiveRestored);
      expect(selective.log ?? '').toContain('Restore completed successfully.');
      expect(await pathExistsInService(SERVICES.sshB, `${selectiveRestored}/keep`)).toBe(true);
      expect(await pathExistsInService(SERVICES.sshB, `${selectiveRestored}/skip`)).toBe(false);
      expect(
        await pathExistsInService(SERVICES.sshB, `${selectiveRestored}/skip/other.txt`)
      ).toBe(false);
      expect(
        (
          await execInService(
            SERVICES.sshB,
            `cat ${shQuote(`${selectiveRestored}/keep/plain.txt`)}`
          )
        ).stdout
      ).toBe('selected plain\n');
      await assertTreeMetadata(SERVICES.sshB, `${selectiveRestored}/keep`);
    },
    TEST_TIMEOUT_MS
  );
});
