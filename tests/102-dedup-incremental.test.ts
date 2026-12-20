/**
 * 102 — Incremental deduplicated path backups (`enableDedup` + `sourceType=path`).
 *
 * A deduplicated path backup from this host or a source server lists the source,
 * reuses catalogued files whose metadata and chunks still match, fetches only
 * new/changed regular files and builds a deterministic tar archive chunked with
 * `tar-member-fastcdc-v1` (no full-tree temp copy).
 *
 * Covers:
 * 1. Server (ssh-a, GNU findutils + GNU tar) path source -> local destination
 *    with `enableDedup`, a rich tree (5 MiB binary, nested dirs, spaces,
 *    >100-byte filename, symlink, empty file, excluded dir/files): the full
 *    incremental sequence (run 1 fetches everything, run 2 reuses all files
 *    and fetches 0, run 3 modifies/adds/deletes and fetches exactly 2) and a
 *    byte-for-byte restore (excluded paths absent, symlink preserved).
 * 2. Server (ssh-b, BusyBox find): the run logs the documented GNU-tools
 *    fallback line, streams one full source `tar -cf -` (gzip on the wire)
 *    re-emitted as `tar-member-fastcdc-v1` members (no temporary copy) and
 *    restores byte-for-byte. (An excluded chmod 000 directory is skipped because the
 *    SSH fixtures log in as root and root reads through 000 modes.)
 * 3. Local path source -> local destination with `enableDedup` and excludes:
 *    run 1 uses `tar-member-fastcdc-v1` and fetches every regular file; run 2
 *    with no changes fetches 0 files, reuses every file and adds at most 3
 *    structural chunks; run 3 (one modified, one added, one deleted file)
 *    fetches exactly 2 files and reuses the rest; restoring run 3 reproduces
 *    the expected tree byte-for-byte (excluded dir/files absent, symlink
 *    preserved, deleted file absent).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { compareManifests, requireEntry } from '../src/lib/assert';
import {
  CHUNK_STORE_DIR,
  localPathDedupInput,
  readChunkManifest,
  type ChunkManifestJson,
} from '../src/lib/dedup';
import { SERVICES, execInService, shQuote } from '../src/lib/env';
import {
  createDataset,
  manifest,
  pathExists,
  readTextFile,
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
const CHUNKER_MIN = 64 * 1024;
const CHUNKER_AVG = 128 * 1024;
const CHUNKER_MAX = 512 * 1024;
const EXCLUDES = '*.log\ncache/';
const LONG_FILE = `long-${'n'.repeat(110)}.txt`; // 119-byte basename (> 100)
const BIG_FILE = 'big-5mib.bin';
const BIG_FILE_SIZE = 5 * 1024 * 1024;

type ChunkerInfo = { algorithm: string; min: number; avg: number; max: number };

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

function chunkerOf(manifestData: ChunkManifestJson): ChunkerInfo {
  const chunker = manifestData.chunker as ChunkerInfo | undefined;
  if (!chunker) throw new Error('Chunk manifest is missing chunker metadata');
  return chunker;
}

function parseIncrementalLine(log: string): {
  listed: number;
  fetched: number;
  fetchedBytes: string;
  reused: number;
  skippedSpecial: number;
} {
  const match =
    /Incremental source: (\d+) entries listed, (\d+) files fetched \(([^)]*)\), (\d+) reused from catalog(?:, (\d+) special files skipped)?/.exec(
      log
    );
  if (!match) {
    throw new Error(`Run log has no incremental source summary line:\n${log.slice(-4000)}`);
  }
  return {
    listed: Number(match[1]),
    fetched: Number(match[2]),
    fetchedBytes: match[3] ?? '',
    reused: Number(match[4]),
    skippedSpecial: Number(match[5] ?? 0),
  };
}

function parseDedupLine(log: string): {
  chunks: number;
  newChunks: number;
  stored: string;
  reused: number;
} {
  const match =
    /Deduplicated storage: (\d+) chunks, (\d+) new \(([^)]*?) stored\), (\d+) reused/.exec(
      log
    );
  if (!match) {
    throw new Error(`Run log has no deduplicated storage summary line:\n${log.slice(-4000)}`);
  }
  return {
    chunks: Number(match[1]),
    newChunks: Number(match[2]),
    stored: match[3] ?? '',
    reused: Number(match[4]),
  };
}

/** Seed the rich tree plus excluded files/dir and return its full manifest. */
async function seedRichTree(service: string, root: string): Promise<ManifestEntry[]> {
  await createDataset(service, root);
  await writeTextFile(service, `${root}/${LONG_FILE}`, 'long filename payload\n');
  await writeTextFile(service, `${root}/keep.log.txt`, 'not a .log file\n');
  await writeTextFile(service, `${root}/debug.log`, 'root-level noise\n');
  await writeTextFile(service, `${root}/nested/trace.log`, 'nested noise\n');
  await writeTextFile(service, `${root}/cache/blob.bin`, 'cached payload\n');
  return manifest(service, root);
}

/** Sanity-check the fixture and return the number of kept regular files. */
function expectRichTree(before: ManifestEntry[], expected: ManifestEntry[]): number {
  expect(requireEntry(before, BIG_FILE).size).toBe(BIG_FILE_SIZE);
  expect(requireEntry(before, LONG_FILE).type).toBe('file');
  expect(Buffer.byteLength(LONG_FILE)).toBeGreaterThan(100);
  expect(requireEntry(before, 'file with spaces.txt').type).toBe('file');
  expect(requireEntry(before, 'nested/a/b/deep.txt').type).toBe('file');
  expect(requireEntry(before, 'empty-file')).toMatchObject({ type: 'file', size: 0 });
  expect(requireEntry(before, 'link-to-deep')).toMatchObject({
    type: 'symlink',
    linkTarget: 'nested/a/b/deep.txt',
  });
  expect(requireEntry(before, 'nested/link-up').type).toBe('symlink');
  for (const excluded of ['debug.log', 'nested/trace.log', 'cache', 'cache/blob.bin']) {
    expect(before.some((entry) => entry.path === excluded), `source lacks ${excluded}`).toBe(true);
    expect(
      expected.some((entry) => entry.path === excluded),
      `expected tree contains excluded ${excluded}`
    ).toBe(false);
  }
  expect(requireEntry(expected, 'keep.log.txt').type).toBe('file');
  expect(requireEntry(expected, LONG_FILE).type).toBe('file');
  expect(expected.length).toBeLessThan(before.length);
  return expected.filter((entry) => entry.type === 'file').length;
}

/**
 * Full incremental sequence for an incremental source (local, or SSH when the
 * source server has GNU find/tar): run 1, no-change run 2, changed run 3 and a
 * byte-for-byte restore of run 3.
 */
async function assertIncrementalSequence(options: {
  service: string;
  /** Host where the default restore lands: local for local sources, the source server for SSH sources. */
  restoreService: string;
  sourcePath: string;
  configId: string;
  destinationPath: string;
  configName: string;
  restorePath: string;
}): Promise<void> {
  const {
    service,
    restoreService,
    sourcePath,
    configId,
    destinationPath,
    configName,
    restorePath,
  } = options;
  const before = await manifest(service, sourcePath);
  const expected = withoutExcluded(before);
  const regularCount = expectRichTree(before, expected);

  // --- Run 1: everything fetched, tar-member chunker, incremental log line.
  const run1 = await lb.runBackupToCompletion(configId, { timeoutMs: RUN_TIMEOUT_MS });
  expect(run1.status).toBe('success');
  const log1 = run1.logOutput ?? '';
  expect(log1).toContain(`Archive built from source listing (${CHUNKER_TAR_MEMBER})`);
  const inc1 = parseIncrementalLine(log1);
  expect(inc1.listed).toBeGreaterThan(regularCount);
  expect(inc1.fetched).toBe(regularCount);
  expect(inc1.reused).toBe(0);
  const dedup1 = parseDedupLine(log1);
  expect(dedup1.newChunks).toBeGreaterThan(0);
  expect(dedup1.reused).toBe(0);

  const artifact1 = artifactPathOf(run1);
  expect(artifact1).toBe(`${destinationPath}/${configName}.tar.gz.chunks.json`);
  expect(await pathExists(SERVICES.lb, `${destinationPath}/${CHUNK_STORE_DIR}/packs`)).toBe(true);
  const manifest1 = await readChunkManifest(SERVICES.lb, artifact1);
  expect(manifest1.archive).toBe(`${configName}.tar.gz`);
  expect(manifest1.encryption).toBeNull();
  expect(manifest1.store).toBe(CHUNK_STORE_DIR);
  expect(manifest1.chunks.length).toBeGreaterThan(0);
  expect(manifest1.packs.length).toBeGreaterThanOrEqual(1);
  expect(chunkerOf(manifest1)).toEqual({
    algorithm: CHUNKER_TAR_MEMBER,
    min: CHUNKER_MIN,
    avg: CHUNKER_AVG,
    max: CHUNKER_MAX,
  });

  // --- Run 2: no changes -> 0 files fetched, all reused, no new chunks.
  const run2 = await lb.runBackupToCompletion(configId, { timeoutMs: RUN_TIMEOUT_MS });
  expect(run2.status).toBe('success');
  const log2 = run2.logOutput ?? '';
  expect(log2).toContain(`Archive built from source listing (${CHUNKER_TAR_MEMBER})`);
  const inc2 = parseIncrementalLine(log2);
  expect(inc2.listed).toBe(inc1.listed);
  expect(inc2.fetched).toBe(0);
  expect(inc2.reused).toBe(regularCount);
  const dedup2 = parseDedupLine(log2);
  expect(dedup2.newChunks).toBeLessThanOrEqual(3);
  expect(dedup2.reused).toBeGreaterThan(0);
  const manifest2 = await readChunkManifest(SERVICES.lb, artifactPathOf(run2));
  expect(manifest2.chunks).toEqual(manifest1.chunks);
  expect(manifest2.contentSha256).toBe(manifest1.contentSha256);
  expect(chunkerOf(manifest2).algorithm).toBe(CHUNKER_TAR_MEMBER);

  // --- Run 3: modify one small file, add one file, delete one file.
  await writeTextFile(
    service,
    `${sourcePath}/notes.txt`,
    'hello lazybackup v3\nchanged in run 3\n'
  );
  await writeTextFile(service, `${sourcePath}/added-run3.txt`, 'added in run 3\n');
  await execInService(service, `rm -f ${shQuote(`${sourcePath}/remove-me.txt`)}`);
  const before3 = await manifest(service, sourcePath);
  const expected3 = withoutExcluded(before3);
  const regularCount3 = expectRichTree(before3, expected3);
  expect(regularCount3).toBe(regularCount); // one added, one deleted
  expect(requireEntry(before3, 'added-run3.txt').type).toBe('file');
  expect(before3.some((entry) => entry.path === 'remove-me.txt')).toBe(false);

  const run3 = await lb.runBackupToCompletion(configId, { timeoutMs: RUN_TIMEOUT_MS });
  expect(run3.status).toBe('success');
  const log3 = run3.logOutput ?? '';
  expect(log3).toContain(`Archive built from source listing (${CHUNKER_TAR_MEMBER})`);
  const inc3 = parseIncrementalLine(log3);
  expect(inc3.listed).toBe(inc1.listed);
  expect(inc3.fetched).toBe(2);
  expect(inc3.reused).toBe(regularCount3 - 2);
  const dedup3 = parseDedupLine(log3);
  expect(dedup3.newChunks).toBeGreaterThan(0);
  expect(dedup3.reused).toBeGreaterThan(0);
  const manifest3 = await readChunkManifest(SERVICES.lb, artifactPathOf(run3));
  expect(manifest3.contentSha256).not.toBe(manifest2.contentSha256);
  expect(chunkerOf(manifest3).algorithm).toBe(CHUNKER_TAR_MEMBER);
  // The unchanged 5 MiB file's chunks must still be reused.
  expect(manifest3.chunks.some((chunkId) => manifest2.chunks.includes(chunkId))).toBe(true);

  // --- Restore run 3 and compare byte-for-byte with the filtered source.
  const restore = await lb.restore(run3.id, {
    targetPath: restorePath,
    allowRetarget: true,
  });
  expect(restore.success).toBe(true);
  expect(restore.targetPath).toBe(restorePath);
  const restored = await manifest(restoreService, restorePath);
  compareManifests(expected3, restored, `dedup incremental restore ${restorePath}`);

  expect(await pathExists(restoreService, `${restorePath}/cache`)).toBe(false);
  expect(await pathExists(restoreService, `${restorePath}/debug.log`)).toBe(false);
  expect(await pathExists(restoreService, `${restorePath}/nested/trace.log`)).toBe(false);
  expect(await pathExists(restoreService, `${restorePath}/keep.log.txt`)).toBe(true);
  expect(await pathExists(restoreService, `${restorePath}/remove-me.txt`)).toBe(false);
  expect(await pathExists(restoreService, `${restorePath}/empty-file`)).toBe(true);
  expect(await pathExists(restoreService, `${restorePath}/${LONG_FILE}`)).toBe(true);
  expect(await readTextFile(restoreService, `${restorePath}/added-run3.txt`)).toBe(
    'added in run 3\n'
  );
  expect(await readTextFile(restoreService, `${restorePath}/notes.txt`)).toBe(
    'hello lazybackup v3\nchanged in run 3\n'
  );
  expect(await readTextFile(restoreService, `${restorePath}/${LONG_FILE}`)).toBe(
    'long filename payload\n'
  );
  expect(requireEntry(restored, 'link-to-deep')).toMatchObject({
    type: 'symlink',
    linkTarget: 'nested/a/b/deep.txt',
  });
  expect(requireEntry(restored, 'nested/link-up').type).toBe('symlink');
  expect(requireEntry(restored, BIG_FILE).sha256).toBe(requireEntry(before3, BIG_FILE).sha256);
}

/** SSH source without GNU find: full-tar stream fallback + byte-for-byte restore. */
async function assertFallbackSequence(options: {
  service: string;
  configId: string;
  destinationPath: string;
  configName: string;
  restorePath: string;
  before: ManifestEntry[];
  expected: ManifestEntry[];
}): Promise<void> {
  const { service, configId, destinationPath, configName, restorePath, before, expected } =
    options;
  expectRichTree(before, expected);

  const run = await lb.runBackupToCompletion(configId, { timeoutMs: RUN_TIMEOUT_MS });
  expect(run.status).toBe('success');
  const log = run.logOutput ?? '';
  expect(log).toMatch(
    /Incremental source listing unavailable \(needs GNU find and tar\): .+; streaming a full tar from the source \(no temporary copy\)/
  );
  expect(log).not.toContain('using full transfer');
  expect(log).not.toContain('Archive built from source listing');
  expect(log).toContain(`Archive built from a full source tar stream (${CHUNKER_TAR_MEMBER})`);
  expect(log).toMatch(/Full source tar: \d+ entries, \d+ files \(.+\) read, \d+ excluded.*; wire: gzip/);
  parseDedupLine(log);

  const artifact = artifactPathOf(run);
  expect(artifact).toBe(`${destinationPath}/${configName}.tar.gz.chunks.json`);
  const manifestData = await readChunkManifest(SERVICES.lb, artifact);
  expect(manifestData.archive).toBe(`${configName}.tar.gz`);
  expect(manifestData.encryption).toBeNull();
  expect(chunkerOf(manifestData)).toEqual({
    algorithm: CHUNKER_TAR_MEMBER,
    min: CHUNKER_MIN,
    avg: CHUNKER_AVG,
    max: CHUNKER_MAX,
  });
  expect(manifestData.chunks.length).toBeGreaterThan(0);

  const restore = await lb.restore(run.id, {
    targetPath: restorePath,
    allowRetarget: true,
  });
  expect(restore.success).toBe(true);
  expect(restore.targetPath).toBe(restorePath);
  // A server-source restore defaults back onto the source server.
  const restored = await manifest(service, restorePath);
  compareManifests(expected, restored, `dedup SSH fallback restore ${restorePath}`);

  expect(await pathExists(service, `${restorePath}/cache`)).toBe(false);
  expect(await pathExists(service, `${restorePath}/debug.log`)).toBe(false);
  expect(await pathExists(service, `${restorePath}/nested/trace.log`)).toBe(false);
  expect(await pathExists(service, `${restorePath}/keep.log.txt`)).toBe(true);
  expect(await pathExists(service, `${restorePath}/empty-file`)).toBe(true);
  expect(await pathExists(service, `${restorePath}/${LONG_FILE}`)).toBe(true);
  expect(await readTextFile(service, `${restorePath}/${LONG_FILE}`)).toBe(
    'long filename payload\n'
  );
  expect(requireEntry(restored, 'link-to-deep')).toMatchObject({
    type: 'symlink',
    linkTarget: 'nested/a/b/deep.txt',
  });
}

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();

  const rootA = await createRootServer(lb, SERVICES.sshA, `dedup-inc-a-${uniqueSuffix()}`);
  serverAId = rootA.serverId;
  keyAId = rootA.keyId;
  const rootB = await createRootServer(lb, SERVICES.sshB, `dedup-inc-b-${uniqueSuffix()}`);
  serverBId = rootB.serverId;
  keyBId = rootB.keyId;

  // ssh-a is the modern-server fixture: GNU findutils + GNU tar (probed like
  // LazyBackup does). ssh-b keeps Alpine's BusyBox find, so it drives the
  // documented fallback path.
  const probeA = await execInService(
    SERVICES.sshA,
    `find --version 2>&1; echo ---LBT-SPLIT---; tar --version 2>&1`
  );
  const [findA = '', tarA = ''] = probeA.stdout.split('---LBT-SPLIT---');
  if (!/GNU/i.test(findA) || !/GNU/i.test(tarA)) {
    throw new Error(
      `ssh-a must ship GNU findutils and GNU tar for the incremental path source; got find=${JSON.stringify(findA.trim())} tar=${JSON.stringify(tarA.trim())}`
    );
  }
  const probeB = await execInService(
    SERVICES.sshB,
    `find --version 2>&1; echo ---LBT-SPLIT---; tar --version 2>&1`
  );
  const [findB = '', tarB = ''] = probeB.stdout.split('---LBT-SPLIT---');
  if (/GNU/i.test(findB) || !/GNU/i.test(tarB)) {
    throw new Error(
      `ssh-b must keep BusyBox find and GNU tar to exercise the fallback; got find=${JSON.stringify(findB.trim())} tar=${JSON.stringify(tarB.trim())}`
    );
  }
}, 180_000);

afterAll(async () => {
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

describe('102 dedup incremental path', () => {
  test(
    'SSH path source with GNU findutils: incremental runs reuse unchanged files, fetch only changes, restore matches',
    async () => {
      const id = uniqueSuffix();
      const sourcePath = `/data/dedup-inc-a-src-${id}`;
      const destinationPath = `/backups/dedup-inc-a-dst-${id}`;
      const restorePath = `/data/dedup-inc-a-restored-${id}`;
      const configName = `dedup-inc-a-${id}`;

      // Skipped unreadable-excluded-dir probe: this fixture logs in as root, so
      // a chmod 000 directory under an excluded path is still readable and
      // cannot prove the remote find prunes excludes. The rich tree still has
      // excluded dir/files (`cache/`, `*.log`) asserted absent after restore.
      await seedRichTree(SERVICES.sshA, sourcePath);
      const config = await lb.createBackup({
        ...pathBackupInput({
          name: configName,
          sourceKind: 'server',
          serverId: serverAId,
          sourcePath,
          destinationKind: 'local',
          destinationPath,
          excludePatterns: EXCLUDES,
        }),
        enableDedup: true,
      });
      configIds.push(config.id);
      expect(config.enableDedup).toBe(true);

      await assertIncrementalSequence({
        service: SERVICES.sshA,
        restoreService: SERVICES.sshA,
        sourcePath,
        configId: config.id,
        destinationPath,
        configName,
        restorePath,
      });
    },
    TEST_TIMEOUT_MS
  );

  test(
    'SSH path source without GNU find (ssh-b): logs the fallback line and restores byte-for-byte',
    async () => {
      const id = uniqueSuffix();
      const sourcePath = `/data/dedup-inc-b-src-${id}`;
      const destinationPath = `/backups/dedup-inc-b-dst-${id}`;
      const restorePath = `/data/dedup-inc-b-restored-${id}`;
      const configName = `dedup-inc-b-${id}`;

      const before = await seedRichTree(SERVICES.sshB, sourcePath);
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
      expect(config.enableDedup).toBe(true);

      await assertFallbackSequence({
        service: SERVICES.sshB,
        configId: config.id,
        destinationPath,
        configName,
        restorePath,
        before,
        expected: withoutExcluded(before),
      });
    },
    TEST_TIMEOUT_MS
  );

  test(
    'local path source: incremental runs reuse unchanged files, fetch only changes, restore matches',
    async () => {
      const id = uniqueSuffix();
      const sourcePath = `/data/dedup-inc-local-src-${id}`;
      const destinationPath = `/backups/dedup-inc-local-dst-${id}`;
      const restorePath = `/data/dedup-inc-local-restored-${id}`;
      const configName = `dedup-inc-local-${id}`;

      await seedRichTree(SERVICES.lb, sourcePath);
      const config = await lb.createBackup({
        ...localPathDedupInput({
          name: configName,
          sourcePath,
          destinationPath,
        }),
        excludePatterns: EXCLUDES,
      });
      configIds.push(config.id);
      expect(config.enableDedup).toBe(true);

      await assertIncrementalSequence({
        service: SERVICES.lb,
        restoreService: SERVICES.lb,
        sourcePath,
        configId: config.id,
        destinationPath,
        configName,
        restorePath,
      });
    },
    TEST_TIMEOUT_MS
  );
});
