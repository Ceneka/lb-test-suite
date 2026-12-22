/**
 * 144 — real POSIX ACLs + xattrs through preserveMetadata.
 *
 * The sshd fixture now ships `acl` and `attr` (setfacl/getfacl, setfattr/
 * getfattr), so this scenario creates real ACL entries (access + default ACL)
 * and user xattrs on `ssh-a` and proves they survive:
 *   1. server→local (`ssh-a` → `lb` /backups) → restore to `ssh-b`
 *   2. server→server direct (`ssh-a` → `ssh-b`)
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
  await execInService(
    SERVICES.sshA,
    `set -eu
rm -rf ${shQuote(root)}
mkdir -p ${shQuote(`${root}/dir`)}
printf 'acl file\\n' > ${shQuote(`${root}/file.txt`)}
chmod 640 ${shQuote(`${root}/file.txt`)}
setfacl -m u:12345:rw- -m g:23456:r-- ${shQuote(`${root}/file.txt`)}
printf 'inside\\n' > ${shQuote(`${root}/dir/inner.txt`)}
setfacl -m d:u:12345:r-x ${shQuote(`${root}/dir`)}
printf 'hard\\n' > ${shQuote(`${root}/hard-a.txt`)}
ln ${shQuote(`${root}/hard-a.txt`)} ${shQuote(`${root}/hard-b.txt`)}
printf 'owned\\n' > ${shQuote(`${root}/owned.txt`)}
chown 12345:23456 ${shQuote(`${root}/owned.txt`)}
setfattr -n ${ACL_KEY} -v ${ACL_VALUE} ${shQuote(`${root}/file.txt`)}
dd if=/dev/zero of=${shQuote(`${root}/sparse.bin`)} bs=1 count=0 seek=${SPARSE_SIZE} 2>/dev/null
printf 'head' | dd of=${shQuote(`${root}/sparse.bin`)} bs=1 seek=0 conv=notrunc 2>/dev/null
printf 'tail' | dd of=${shQuote(`${root}/sparse.bin`)} bs=1 seek=$(( ${SPARSE_SIZE} - 4 )) conv=notrunc 2>/dev/null`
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
  // Default ACL on dir.
  const dirAcl = await aclText(service, `${root}/dir`);
  expect(dirAcl, `default ACL on ${root}/dir:\n${dirAcl}`).toContain('default:user:12345:r-x');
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
    'ACLs and xattrs survive server→local→server and server→server direct',
    async () => {
      const id = uniqueSuffix();
      const source = `/data/acl-src-${id}`;
      const localDest = `/backups/acl-local-${id}`;
      const restoredOnB = `/data/acl-restored-${id}`;
      const directDest = `/data/acl-direct-${id}`;
      cleanup.push(
        { service: SERVICES.sshA, path: source },
        { service: SERVICES.lb, path: localDest },
        { service: SERVICES.sshB, path: restoredOnB },
        { service: SERVICES.sshB, path: directDest }
      );

      await createAclSource(source);
      await assertTreeMetadata(SERVICES.sshA, source);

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
        checks: Array<{ id: string; status: string; message: string }>;
      }>(`/api/backups/${localConfig.id}/validate`);
      expect(validate.data.ok).toBe(true);
      const metadataCheck = validate.data.checks.find((check) => check.id === 'preserve-metadata');
      expect(metadataCheck?.status).toBe('pass');

      const localRun = await lb.runBackupToCompletion(localConfig.id, {
        timeoutMs: RUN_TIMEOUT_MS,
      });
      expect(localRun.status).toBe('success');
      expect(localRun.artifactPath).toBe(localDest);

      // The local destination in `lb` kept the xattr and the POSIX ACL xattr.
      expect(await readXattrInLb(`${localDest}/file.txt`, ACL_KEY)).toBe(ACL_VALUE);
      const aclHex = await readXattrHexInLb(`${localDest}/file.txt`, 'system.posix_acl_access');
      expect(aclHex, 'system.posix_acl_access missing on lb local destination').toBeTruthy();
      expect(aclHex!.startsWith('02000000')).toBe(true);
      const dirAclHex = await readXattrHexInLb(
        `${localDest}/dir`,
        'system.posix_acl_default'
      );
      expect(dirAclHex, 'system.posix_acl_default missing on lb local destination').toBeTruthy();
      const localHardA = await statPath(SERVICES.lb, `${localDest}/hard-a.txt`);
      const localHardB = await statPath(SERVICES.lb, `${localDest}/hard-b.txt`);
      expect(localHardA.ino).toBe(localHardB.ino);

      // --- restore local→server (ssh-b) ------------------------------------
      const restore = await lb.restore(localRun.id, {
        targetPath: restoredOnB,
        targetServerId: dst.serverId,
        allowRetarget: true,
      });
      expect(restore.success).toBe(true);
      expect(await pathExistsInService(SERVICES.sshB, restoredOnB)).toBe(true);
      await assertTreeMetadata(SERVICES.sshB, restoredOnB);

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
      await assertTreeMetadata(SERVICES.sshB, directDest);
    },
    TEST_TIMEOUT_MS
  );
});
