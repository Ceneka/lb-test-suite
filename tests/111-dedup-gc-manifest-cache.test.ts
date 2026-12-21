/**
 * 111 — Chunk GC on deduplicated S3/SSH destinations reads retained manifests'
 * chunk ids from a local binary cache
 * (`/app/data/cache/dedup-index/<configId>/<hash>/manifests/`).
 *
 * For an encrypted S3 destination and a plain SSH destination, both versioned
 * with count retention 3, five runs (one change before each):
 * - run N's GC downloads only the new run's manifest and takes the N-1 older
 *   ones from the cache (`manifests read: 1 downloaded (…), N-1 from cache`);
 * - run 4 deletes the oldest version through retention: its cache entry is
 *   pruned (`1 pruned`) and the cache holds exactly 3 entries again;
 * - a corrupted cache entry (run 4's) is dropped and re-read on run 5
 *   (`re-read after a bad cached copy`, 2 downloaded) and the run succeeds;
 * - restoring run 5 is byte-exact.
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
  compareManifests(after5Manifest, await manifest(SERVICES.lb, restored), `${kind} restore of run 5`);

  await lb.del(`/api/backups/${config.id}`);
  configIds.splice(configIds.indexOf(config.id), 1);
  expect(await manifestCacheEntries(config.id)).toEqual([]);
}

describe('111 dedup GC manifest cache', () => {
  test('encrypted versioned S3 destination', () => scenario('s3'), SCENARIO_TIMEOUT_MS);
  test('versioned SSH destination', () => scenario('server'), SCENARIO_TIMEOUT_MS);
});
