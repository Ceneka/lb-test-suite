/**
 * 111 — Dedup index + manifest caches on S3/SSH destinations
 * (`/app/data/cache/dedup-index/<configId>/<hash>/`).
 *
 * For an encrypted versioned S3 destination and a versioned SSH destination,
 * both with count retention 3, five runs (one change before each):
 * - run 1 landing downloads nothing (empty store) and writes its indexes
 *   through (`Index cache: 0 indexes (0 cached, 0 downloaded, 0 pruned)`);
 * - run 2 landing serves every old index from the cache
 *   (`Index cache: N indexes (N cached, 0 downloaded, 0 pruned)`), GC logs its
 *   cache line, and run N's GC downloads only the new run's manifest, taking
 *   the N-1 older ones from the cache
 *   (`manifests read: 1 downloaded (…), N-1 from cache`);
 * - run 4 deletes the oldest version through retention: its cache entry is
 *   pruned (`1 pruned`) and the cache holds exactly 3 entries again;
 * - a corrupted cache entry (run 4's) is dropped and re-read on run 5
 *   (`re-read after a bad cached copy`, 2 downloaded) and the run succeeds;
 * - restoring run 5 plans from the index cache (`0 downloaded`, >0 cached) and
 *   is byte-exact;
 * - deleting the backup removes its cache dir.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { compareManifests } from '../src/lib/assert';
import { localPathDedupInput } from '../src/lib/dedup';
import { LB_PASSWORD, MINIO, SERVICES, execInService, shQuote } from '../src/lib/env';
import { createDataset, manifest, writeTextFile } from '../src/lib/fixtures';
import { ensureActiveAgeKey } from '../src/lib/git-crypto';
import { LbClient, type HistoryEntry } from '../src/lib/lb';
import {
  createRootServer,
  RUN_TIMEOUT_MS,
  uniqueSuffix,
} from '../src/lib/server-paths';

const CACHE_ROOT = '/app/data/cache/dedup-index';
const KEEP = 3;
const SCENARIO_TIMEOUT_MS = 900_000;
const INDEX_CACHE_RE =
  /Index cache: (\d+) indexes \((\d+) cached, (\d+) downloaded, (\d+) pruned/;
const GC_LINE_RE =
  /manifests read: (\d+) downloaded \(([^)]*)\), (\d+) from cache \(([^)]*?) not downloaded(?:, (\d+) pruned)?(?:, (\d+) re-read after a bad cached copy)?\)/;

let lb: LbClient;
let sshServerId = '';
let sshKeyId = '';
let s3ProfileId = '';
const configIds: string[] = [];

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  await ensureActiveAgeKey(lb, LB_PASSWORD);
  const server = await createRootServer(lb, SERVICES.sshA, 'gcmcache');
  sshServerId = server.serverId;
  sshKeyId = server.keyId;
  const profile = await lb.createS3Profile({
    name: `gcmcache-s3-${uniqueSuffix()}`,
    endpoint: MINIO.endpoint,
    region: MINIO.region,
    bucket: MINIO.destinationBucket,
    accessKeyId: MINIO.accessKeyId,
    secretAccessKey: MINIO.secretAccessKey,
    forcePathStyle: true,
  });
  s3ProfileId = profile.id;
}, 180_000);

afterAll(async () => {
  for (const id of configIds) {
    await lb.del(`/api/backups/${id}`, { allowError: true }).catch(() => undefined);
  }
  if (sshServerId) await lb.del(`/api/servers/${sshServerId}`, { allowError: true }).catch(() => undefined);
  if (sshKeyId) await lb.del(`/api/ssh-keys/${sshKeyId}`, { allowError: true }).catch(() => undefined);
  if (s3ProfileId) await lb.del(`/api/s3-profiles/${s3ProfileId}`, { allowError: true }).catch(() => undefined);
}, 180_000);

type GcManifestStats = {
  downloaded: number;
  cached: number;
  pruned: number;
  healed: number;
  line: string;
};

function gcManifestStats(run: HistoryEntry, label: string): GcManifestStats {
  const log = run.logOutput ?? '';
  const line = log.split('\n').find((l) => l.startsWith('Chunk GC index cache:')) ?? '';
  const match = GC_LINE_RE.exec(line);
  expect(match, `${label}: GC manifest cache line in log:\n${log.slice(-4000)}`).not.toBeNull();
  return {
    downloaded: Number(match![1]),
    cached: Number(match![3]),
    pruned: Number(match![5] ?? 0),
    healed: Number(match![6] ?? 0),
    line,
  };
}

function indexCacheLine(
  log: string,
  label: string
): { listed: number; cached: number; downloaded: number; pruned: number } {
  const match = INDEX_CACHE_RE.exec(log);
  expect(match, `${label}: index cache line in log:\n${log.slice(-4000)}`).not.toBeNull();
  return {
    listed: Number(match![1]),
    cached: Number(match![2]),
    downloaded: Number(match![3]),
    pruned: Number(match![4]),
  };
}

async function cacheDirFiles(configId: string): Promise<string[]> {
  const result = await execInService(
    SERVICES.lb,
    `if [ -d ${shQuote(`${CACHE_ROOT}/${configId}`)} ]; then find ${shQuote(`${CACHE_ROOT}/${configId}`)} -type f; fi`
  );
  return result.stdout.split('\n').filter(Boolean);
}

/** Manifest cache entries of a config (one destination → one hash dir). */
async function manifestCacheEntries(configId: string): Promise<string[]> {
  const dir = `${CACHE_ROOT}/${configId}`;
  const result = await execInService(
    SERVICES.lb,
    `if [ -d ${shQuote(dir)} ]; then find ${shQuote(dir)} -path '*/manifests/*' -type f ! -name '.*'; fi`
  );
  return result.stdout.split('\n').filter(Boolean).sort();
}

async function scenario(kind: 's3' | 'server') {
  const id = uniqueSuffix();
  const source = `/data/gcmcache-${kind}-src-${id}`;
  const restored = `/data/gcmcache-${kind}-restored-${id}`;
  const name = `gcmcache-${kind}-${id}`;
  await createDataset(SERVICES.lb, source);

  const base = localPathDedupInput({
    name,
    sourcePath: source,
    destinationPath: kind === 's3' ? `gcmcache-${id}` : `/data/gcmcache-dst-${id}`,
    enableEncryption: kind === 's3',
    enableVersioning: true,
    versionsToKeep: KEEP,
  });
  const config = await lb.createBackup(
    kind === 's3'
      ? { ...base, destinationKind: 's3', destinationS3ProfileId: s3ProfileId }
      : { ...base, destinationKind: 'server', destinationServerId: sshServerId }
  );
  configIds.push(config.id);

  const runOnce = async (n: number) => {
    await writeTextFile(SERVICES.lb, `${source}/change-${n}-${id}.txt`, `change ${n} ${id}\n`.repeat(1500));
    const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
    expect(run.status).toBe('success');
    return run;
  };

  // Runs 1..3: every older manifest comes from the cache, only the new one is downloaded.
  let previous: string[] = [];
  const entriesByRun: string[][] = [];
  for (let n = 1; n <= KEEP; n += 1) {
    const run = await runOnce(n);
    if (n === 1) {
      const first = indexCacheLine(run.logOutput ?? '', `${kind} run 1 landing`);
      expect(first).toMatchObject({ listed: 0, cached: 0, downloaded: 0 });
      // Run 1's indexes were written through (and adopted by its own GC pass).
      expect((await cacheDirFiles(config.id)).length).toBeGreaterThan(1);
    }
    if (n === 2) {
      const second = indexCacheLine(run.logOutput ?? '', `${kind} run 2 landing`);
      expect(second.listed).toBeGreaterThan(0);
      expect(second.cached).toBe(second.listed);
      expect(second.downloaded).toBe(0);
    }
    const stats = gcManifestStats(run, `${kind} run ${n}`);
    expect(stats, `${kind} run ${n}: ${stats.line}`).toMatchObject({
      downloaded: 1,
      cached: n - 1,
      pruned: 0,
      healed: 0,
    });
    const entries = await manifestCacheEntries(config.id);
    expect(entries, `${kind} run ${n} cache entries`).toHaveLength(n);
    for (const entry of previous) expect(entries).toContain(entry);
    entriesByRun.push(entries);
    previous = entries;
  }

  // Run 4: retention deletes the oldest version before GC → its entry is pruned.
  const run4 = await runOnce(4);
  const stats4 = gcManifestStats(run4, `${kind} run 4`);
  expect(stats4, `${kind} run 4: ${stats4.line}`).toMatchObject({
    downloaded: 1,
    cached: KEEP - 1,
    pruned: 1,
    healed: 0,
  });
  const after4 = await manifestCacheEntries(config.id);
  expect(after4).toHaveLength(KEEP);
  const oldest = entriesByRun[0]![0]!;
  expect(after4, 'oldest version entry pruned').not.toContain(oldest);
  const run4Entries = after4.filter((entry) => !previous.includes(entry));
  expect(run4Entries, 'run 4 added one entry').toHaveLength(1);

  // Corrupt run 4's entry (kept by run 5's retention): GC drops and re-reads it.
  const corrupt = run4Entries[0]!;
  await execInService(
    SERVICES.lb,
    `printf 'not-a-manifest-cache-entry' | dd of=${shQuote(corrupt)} bs=1 seek=16 conv=notrunc 2>/dev/null`
  );
  const run5 = await runOnce(5);
  const after5Manifest = await manifest(SERVICES.lb, source);
  const stats5 = gcManifestStats(run5, `${kind} run 5`);
  expect(stats5, `${kind} run 5: ${stats5.line}`).toMatchObject({
    downloaded: 2,
    cached: KEEP - 2,
    pruned: 1,
    healed: 1,
  });
  expect(stats5.line).toContain('1 re-read after a bad cached copy');
  expect(await manifestCacheEntries(config.id)).toHaveLength(KEEP);

  const restore = (await lb.post<{ success: boolean; restoreId?: string }>(
    `/api/history/${run5.id}/restore?wait=1`,
    { confirm: true, targetPath: restored, allowRetarget: true }
  )).data;
  expect(restore.success).toBe(true);
  expect(restore.restoreId, 'restore id in the wait=1 response').toBeTruthy();
  const restoreDetail = await lb.get<{ logOutput?: string }>(`/api/restores/${restore.restoreId}`);
  const restoreLine = indexCacheLine(restoreDetail.data.logOutput ?? '', `${kind} restore`);
  expect(restoreLine.downloaded).toBe(0);
  expect(restoreLine.cached).toBeGreaterThan(0);
  compareManifests(after5Manifest, await manifest(SERVICES.lb, restored), `${kind} restore of run 5`);

  expect((await cacheDirFiles(config.id)).length).toBeGreaterThan(0);
  await lb.del(`/api/backups/${config.id}`);
  configIds.splice(configIds.indexOf(config.id), 1);
  expect(await cacheDirFiles(config.id)).toEqual([]);
  expect(await manifestCacheEntries(config.id)).toEqual([]);
}

describe('111 dedup GC manifest cache', () => {
  test('encrypted versioned S3 destination', () => scenario('s3'), SCENARIO_TIMEOUT_MS);
  test('versioned SSH destination', () => scenario('server'), SCENARIO_TIMEOUT_MS);
});
