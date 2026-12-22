/**
 * 107 — Full-tar fallback of deduplicated path backups (`enableDedup` +
 * `sourceType=path`) on sources the incremental listing cannot use.
 *
 * When the incremental source listing is unavailable (no GNU find/tar, source
 * not a directory, non-UTF-8 name, entry cap) LazyBackup streams ONE plain
 * `tar -cf -` from the source (gzip on the wire when the server has it),
 * re-emits every entry as `tar-member-fastcdc-v1` members and never writes a
 * temporary tree or archive (`lib/backup/full-tar-dedup-path.ts`).
 *
 * Covers (scenario 102 covers the BusyBox-find + GNU tar fallback itself):
 * 1. BusyBox **tar** on ssh-b (a `tar` wrapper in /usr/local/bin for this test
 *    only) with a hard link and a non-UTF-8 file name: the run logs the full-tar
 *    lines (`Hardlinks stored as separate files: 1`, `wire: gzip`), leaves no
 *    `lazybackup-path-*` / `lazybackup-enc-*` temp dir on the host, and the
 *    restore is byte-for-byte (odd name byte-exact, the hard link restored as
 *    an identical regular file).
 * 2. Single-file SSH source on ssh-a (not a directory): the documented
 *    `source path is not a directory` fallback, one tar member, and the restore
 *    lands the file at the exact target path with the same sha256.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { compareManifests } from '../src/lib/assert';
import { readChunkManifest } from '../src/lib/dedup';
import { SERVICES, execInService, shQuote } from '../src/lib/env';
import {
  createDataset,
  manifest,
  writeTextFile,
  type ManifestEntry,
} from '../src/lib/fixtures';
import { LbClient } from '../src/lib/lb';
import {
  artifactPathOf,
  createRootServer,
  pathBackupInput,
  RUN_TIMEOUT_MS,
  TEST_TIMEOUT_MS,
  uniqueSuffix,
} from '../src/lib/server-paths';

const CHUNKER_TAR_MEMBER = 'tar-member-fastcdc-v1';
const EXCLUDES = '*.log\ncache/';
const FULL_TAR_SUFFIX = 'streaming a full tar from the source (no temporary copy)';
const BUSYBOX_TAR_WRAPPER = '/usr/local/bin/tar';

let lb: LbClient;
let serverAId = '';
let keyAId = '';
let serverBId = '';
let keyBId = '';
const configIds: string[] = [];

/** Expected tree after rsync patterns `*.log` and `cache/`. */
function withoutExcluded(entries: ManifestEntry[]): ManifestEntry[] {
  return entries.filter((entry) => {
    const base = entry.path.split('/').pop() ?? '';
    if (base.endsWith('.log')) return false;
    if (entry.path === 'cache' || entry.path.startsWith('cache/')) return false;
    return true;
  });
}

async function seedTree(service: string, root: string): Promise<void> {
  await createDataset(service, root);
  await writeTextFile(service, `${root}/keep.log.txt`, 'not a .log file\n');
  await writeTextFile(service, `${root}/debug.log`, 'root-level noise\n');
  await writeTextFile(service, `${root}/cache/blob.bin`, 'cached payload\n');
}

async function tmpLeftovers(): Promise<string> {
  const result = await execInService(
    SERVICES.lb,
    `ls -1 "\${TMPDIR:-/tmp}" 2>/dev/null | grep -E '^lazybackup-(path|enc)-' || true`,
    { allowFailure: true }
  );
  return result.stdout.trim();
}

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  const rootA = await createRootServer(lb, SERVICES.sshA, `dedup-ft-a-${uniqueSuffix()}`);
  serverAId = rootA.serverId;
  keyAId = rootA.keyId;
  const rootB = await createRootServer(lb, SERVICES.sshB, `dedup-ft-b-${uniqueSuffix()}`);
  serverBId = rootB.serverId;
  keyBId = rootB.keyId;
  // Never leave a wrapper from an aborted earlier run behind.
  await execInService(SERVICES.sshB, `rm -f ${BUSYBOX_TAR_WRAPPER}`);
}, 180_000);

afterAll(async () => {
  await execInService(SERVICES.sshB, `rm -f ${BUSYBOX_TAR_WRAPPER}`, {
    allowFailure: true,
  }).catch(() => undefined);
  for (const configId of configIds) {
    await lb.del(`/api/backups/${configId}`, { allowError: true }).catch(() => undefined);
  }
  for (const serverId of [serverAId, serverBId]) {
    if (serverId) {
      await lb.del(`/api/servers/${serverId}`, { allowError: true }).catch(() => undefined);
    }
  }
  for (const keyId of [keyAId, keyBId]) {
    if (keyId) {
      await lb.del(`/api/ssh-keys/${keyId}`, { allowError: true }).catch(() => undefined);
    }
  }
}, TEST_TIMEOUT_MS);

describe('107 dedup full-tar fallback', () => {
  test(
    'BusyBox tar on ssh-b with a hard link and a non-UTF-8 name streams a full tar and restores byte-for-byte',
    async () => {
      const id = uniqueSuffix();
      const sourcePath = `/data/dedup-ft-bb-src-${id}`;
      const destinationPath = `/backups/dedup-ft-bb-dst-${id}`;
      const restorePath = `/data/dedup-ft-bb-restored-${id}`;
      const configName = `dedup-ft-bb-${id}`;
      await seedTree(SERVICES.sshB, sourcePath);
      await execInService(
        SERVICES.sshB,
        `cd ${shQuote(sourcePath)} && ln nested/a/b/deep.txt hard-deep.txt && printf 'odd name\\n' > "$(printf 'odd-\\377\\376.txt')"`
      );

      // Force BusyBox tar for this test only (ssh-b ships GNU tar otherwise).
      await execInService(
        SERVICES.sshB,
        `printf '#!/bin/sh\\nexec busybox tar "$@"\\n' > ${BUSYBOX_TAR_WRAPPER} && chmod 755 ${BUSYBOX_TAR_WRAPPER}`
      );
      try {
        const probe = await execInService(
          SERVICES.sshB,
          `ssh_path=$(command -v tar); echo "$ssh_path"; tar --version 2>&1 | head -1 || true`,
          { allowFailure: true }
        );
        expect(probe.stdout).toContain(BUSYBOX_TAR_WRAPPER);
        expect(probe.stdout).not.toMatch(/GNU tar/);

        const config = await lb.createBackup({
          ...pathBackupInput({
            name: configName,
            sourceKind: 'server',
            serverId: serverBId,
            sourcePath,
            destinationKind: 'local',
            destinationPath,
            excludePatterns: EXCLUDES,
          }),
          enableDedup: true,
        });
        configIds.push(config.id);
        const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
        expect(run.status).toBe('success');
        const log = run.logOutput ?? '';
        expect(log).toMatch(new RegExp(`Incremental source listing unavailable.*; ${FULL_TAR_SUFFIX.replace(/[()]/g, '\\$&')}`));
        expect(log).toContain(`Archive built from a full source tar stream (${CHUNKER_TAR_MEMBER})`);
        expect(log).toContain('Hardlinks stored as separate files: 1');
        expect(log).toMatch(/Full source tar: \d+ entries, \d+ files \(.+\) read, \d+ excluded.*; wire: gzip/);
        expect(await tmpLeftovers()).toBe('');

        const manifestData = await readChunkManifest(SERVICES.lb, artifactPathOf(run));
        expect(manifestData.archive).toBe(`${configName}.tar.gz`);
        expect((manifestData.chunker as { algorithm?: string } | undefined)?.algorithm).toBe(
          CHUNKER_TAR_MEMBER
        );

        const restore = await lb.restore(run.id, { targetPath: restorePath, allowRetarget: true });
        expect(restore.success).toBe(true);
        const expected = withoutExcluded(await manifest(SERVICES.sshB, sourcePath));
        expect(expected.some((entry) => entry.path === 'hard-deep.txt')).toBe(true);
        const restored = await manifest(SERVICES.sshB, restorePath);
        compareManifests(expected, restored, `busybox full-tar restore ${restorePath}`);
        const odd = await execInService(
          SERVICES.sshB,
          `cat "${restorePath}/$(printf 'odd-\\377\\376.txt')" && test -f ${shQuote(`${restorePath}/hard-deep.txt`)} && test ! -L ${shQuote(`${restorePath}/hard-deep.txt`)} && cmp ${shQuote(`${restorePath}/hard-deep.txt`)} ${shQuote(`${sourcePath}/nested/a/b/deep.txt`)} && echo SAME`
        );
        expect(odd.stdout).toContain('odd name');
        expect(odd.stdout).toContain('SAME');
      } finally {
        await execInService(SERVICES.sshB, `rm -f ${BUSYBOX_TAR_WRAPPER}`);
      }
    },
    TEST_TIMEOUT_MS
  );

  test(
    'single-file SSH source (ssh-a, not a directory) lands via the full tar and restores at the exact path',
    async () => {
      const id = uniqueSuffix();
      const sourcePath = `/data/dedup-ft-single-${id}.bin`;
      const destinationPath = `/backups/dedup-ft-single-dst-${id}`;
      const restorePath = `/data/dedup-ft-single-restored-${id}/restored.bin`;
      const configName = `dedup-ft-single-${id}`;
      await execInService(
        SERVICES.sshA,
        `head -c 3000000 /dev/urandom > ${shQuote(sourcePath)} && chmod 640 ${shQuote(sourcePath)}`
      );
      const sum = (
        await execInService(SERVICES.sshA, `sha256sum ${shQuote(sourcePath)} | cut -d' ' -f1`)
      ).stdout.trim();
      const config = await lb.createBackup({
        ...pathBackupInput({
          name: configName,
          sourceKind: 'server',
          serverId: serverAId,
          sourcePath,
          destinationKind: 'local',
          destinationPath,
        }),
        enableDedup: true,
      });
      configIds.push(config.id);
      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');
      const log = run.logOutput ?? '';
      expect(log).toContain(
        `Incremental source listing unavailable: source path is not a directory; ${FULL_TAR_SUFFIX}`
      );
      expect(log).toMatch(/Full source tar: 1 entries, 1 files/);

      const restore = await lb.restore(run.id, { targetPath: restorePath, allowRetarget: true });
      expect(restore.success).toBe(true);
      expect(restore.log ?? '').toContain('Single-file backup: restored to the exact target path');
      const got = (
        await execInService(
          SERVICES.sshA,
          `test -f ${shQuote(restorePath)} && sha256sum ${shQuote(restorePath)} | cut -d' ' -f1 && stat -c %a ${shQuote(restorePath)}`
        )
      ).stdout
        .trim()
        .split('\n');
      expect(got[0]).toBe(sum);
      expect(got[1]).toBe('640');
    },
    TEST_TIMEOUT_MS
  );
});
