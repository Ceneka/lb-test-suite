/**
 * 105 — Deduplicated S3/SSH destinations keep a local pack-index cache
 * (`/app/data/cache/dedup-index/<configId>/<hash>/`).
 *
 * For an encrypted S3 destination and a versioned SSH destination:
 * - run 1 downloads nothing (empty store) and writes its indexes through;
 * - run 2 (after a change) serves every old index from the cache
 *   (`Index cache: N indexes (N cached, 0 downloaded, 0 pruned)`), GC logs its
 *   cache line + manifest bytes read;
 * - restoring run 2 plans from the cache (`0 downloaded`) and is byte-exact;
 * - deleting the backup removes its cache dir.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { compareManifests } from '../src/lib/assert';
import { localPathDedupInput } from '../src/lib/dedup';
import { LB_PASSWORD, MINIO, SERVICES, execInService, shQuote } from '../src/lib/env';
import { createDataset, manifest, writeTextFile } from '../src/lib/fixtures';
import { ensureActiveAgeKey } from '../src/lib/git-crypto';
import { LbClient } from '../src/lib/lb';
import {
  createRootServer,
  RUN_TIMEOUT_MS,
  TEST_TIMEOUT_MS,
  uniqueSuffix,
} from '../src/lib/server-paths';

const CACHE_ROOT = '/app/data/cache/dedup-index';
const LINE_RE = /Index cache: (\d+) indexes \((\d+) cached, (\d+) downloaded, (\d+) pruned/;

let lb: LbClient;
let sshServerId = '';
let sshKeyId = '';
let s3ProfileId = '';
const configIds: string[] = [];

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  await ensureActiveAgeKey(lb, LB_PASSWORD);
  const server = await createRootServer(lb, SERVICES.sshA, 'idxcache');
  sshServerId = server.serverId;
  sshKeyId = server.keyId;
  const profile = await lb.createS3Profile({
    name: `idxcache-s3-${uniqueSuffix()}`,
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
}, TEST_TIMEOUT_MS);

function cacheLine(log: string, label: string): { listed: number; cached: number; downloaded: number; pruned: number; line: string } {
  const match = LINE_RE.exec(log);
  expect(match, `${label}: index cache line in log:\n${log.slice(-4000)}`).not.toBeNull();
  return {
    listed: Number(match![1]),
    cached: Number(match![2]),
    downloaded: Number(match![3]),
    pruned: Number(match![4]),
    line: match![0],
  };
}

async function cacheDirFiles(configId: string): Promise<string[]> {
  const result = await execInService(
    SERVICES.lb,
    `if [ -d ${shQuote(`${CACHE_ROOT}/${configId}`)} ]; then find ${shQuote(`${CACHE_ROOT}/${configId}`)} -type f; fi`
  );
  return result.stdout.split('\n').filter(Boolean);
}

async function scenario(kind: 's3' | 'server') {
  const id = uniqueSuffix();
  const source = `/data/idxcache-${kind}-src-${id}`;
  const restored = `/data/idxcache-${kind}-restored-${id}`;
  const name = `idxcache-${kind}-${id}`;
  await createDataset(SERVICES.lb, source);

  const base = localPathDedupInput({
    name,
    sourcePath: source,
    destinationPath: kind === 's3' ? `idxcache-${id}` : `/data/idxcache-dst-${id}`,
    enableEncryption: kind === 's3',
    enableVersioning: kind === 'server',
    versionsToKeep: 2,
  });
  const config = await lb.createBackup(
    kind === 's3'
      ? { ...base, destinationKind: 's3', destinationS3ProfileId: s3ProfileId }
      : { ...base, destinationKind: 'server', destinationServerId: sshServerId }
  );
  configIds.push(config.id);

  const run1 = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
  expect(run1.status).toBe('success');
  const first = cacheLine(run1.logOutput ?? '', `${kind} run 1`);
  expect(first).toMatchObject({ listed: 0, cached: 0, downloaded: 0 });
  const afterRun1 = await cacheDirFiles(config.id);
  // Run 1's indexes were written through (and adopted by its own GC pass).
  expect(afterRun1.length).toBeGreaterThan(1);

  await writeTextFile(SERVICES.lb, `${source}/changed-${id}.txt`, `change ${id}\n`.repeat(2000));
  const before = await manifest(SERVICES.lb, source);
  const run2 = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
  expect(run2.status).toBe('success');
  const log2 = run2.logOutput ?? '';
  const second = cacheLine(log2, `${kind} run 2`);
  expect(second.listed).toBeGreaterThan(0);
  expect(second.cached).toBe(second.listed);
  expect(second.downloaded).toBe(0);
  const gcLine = log2.split('\n').find((l) => l.startsWith('Chunk GC index cache:')) ?? '';
  expect(gcLine, `${kind} GC cache line`).toContain('manifests read:');

  const restore = (await lb.post<{ success: boolean; restoreId?: string; log?: string }>(
    `/api/history/${run2.id}/restore?wait=1`,
    { confirm: true, targetPath: restored, allowRetarget: true }
  )).data;
  expect(restore.success).toBe(true);
  expect(restore.restoreId, 'restore id in the wait=1 response').toBeTruthy();
  compareManifests(
    before,
    await manifest(SERVICES.lb, restored),
    `${kind} restore from cached indexes`
  );
  const detail = await lb.get<{ logOutput?: string }>(`/api/restores/${restore.restoreId}`);
  const restoreLine = cacheLine(detail.data.logOutput ?? '', `${kind} restore`);
  expect(restoreLine.downloaded).toBe(0);
  expect(restoreLine.cached).toBeGreaterThan(0);

  expect((await cacheDirFiles(config.id)).length).toBeGreaterThan(0);
  await lb.del(`/api/backups/${config.id}`);
  configIds.splice(configIds.indexOf(config.id), 1);
  expect(await cacheDirFiles(config.id)).toEqual([]);
}

describe('105 dedup index cache', () => {
  test('encrypted S3 destination: run 2 and restore read old indexes from the cache', () => scenario('s3'), TEST_TIMEOUT_MS);
  test('versioned SSH destination: run 2 and restore read old indexes from the cache', () => scenario('server'), TEST_TIMEOUT_MS);
});
