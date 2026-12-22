/**
 * 103 — Deduplicated path backup from an S3 prefix (incremental S3 source,
 * `lib/backup/s3-path-source.ts`).
 *
 * S3 (lbt-src) -> local destination with enableDedup + excludes:
 *  run 1 lists the prefix and fetches every included object as tar members
 *        (no lazybackup-s3src-* / lazybackup-enc-* temp dirs on the host);
 *  run 2 (no changes) fetches 0 objects and reuses all of them;
 *  run 3 (one changed, one added, one deleted object) fetches exactly 2;
 *  restoring run 3 back to an S3 prefix reproduces the included objects
 *  byte for byte (excluded objects absent, deleted object absent).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readChunkManifest } from '../src/lib/dedup';
import { MINIO, SERVICES, execInService } from '../src/lib/env';
import { LbClient, type HistoryEntry } from '../src/lib/lb';
import {
  compareS3FileContents,
  mcRun,
  s3Manifest,
  seedS3Tree,
} from '../src/lib/s3';

let lb: LbClient;
let srcProfileId = '';
const configIds: string[] = [];
const RUN_TIMEOUT_MS = 240_000;

function uniqueSuffix(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

async function runWatchingTmp(configId: string): Promise<{ run: HistoryEntry; tmpHits: string[] }> {
  const historyId = await lb.runBackup(configId);
  const tmpHits: string[] = [];
  let done = false;
  // Poll the host temp dir for the whole run: the incremental S3 source must
  // never stage the prefix (`lazybackup-s3src-*`) or an archive there.
  const watcher = (async () => {
    while (!done) {
      const result = await execInService(
        SERVICES.lb,
        "ls -1 \"${TMPDIR:-/tmp}\" 2>/dev/null | grep -E '^lazybackup-(s3src|enc|path)-' || true",
        { allowFailure: true }
      ).catch(() => ({ stdout: '' }));
      for (const line of result.stdout.split('\n').map((l) => l.trim()).filter(Boolean)) {
        if (!tmpHits.includes(line)) tmpHits.push(line);
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  })();
  try {
    const run = await lb.waitForRun(historyId, { timeoutMs: RUN_TIMEOUT_MS });
    return { run, tmpHits };
  } finally {
    done = true;
    await watcher;
  }
}

function incremental(log: string): { fetched: number; reused: number } {
  const match =
    /Incremental source: \d+ entries listed, (\d+) files fetched \([^)]*\), (\d+) reused from catalog/.exec(
      log
    );
  if (!match) throw new Error(`Run log has no incremental source line:\n${log.slice(-4000)}`);
  return { fetched: Number(match[1]), reused: Number(match[2]) };
}

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  const src = await lb.createS3Profile({
    name: `s3-dedup-src-${uniqueSuffix()}`,
    endpoint: MINIO.endpoint,
    region: MINIO.region,
    bucket: MINIO.sourceBucket,
    accessKeyId: MINIO.accessKeyId,
    secretAccessKey: MINIO.secretAccessKey,
    forcePathStyle: true,
  });
  srcProfileId = src.id;
}, 120_000);

afterAll(async () => {
  for (const id of configIds) {
    await lb.del(`/api/backups/${id}`, { allowError: true }).catch(() => undefined);
  }
  if (srcProfileId) {
    await lb.del(`/api/s3-profiles/${srcProfileId}`, { allowError: true }).catch(() => undefined);
  }
}, 120_000);

describe('103 s3 source dedup (incremental)', () => {
  test(
    's3 -> local dedup streams objects as members, reuses the catalog and restores byte for byte',
    async () => {
      const id = uniqueSuffix();
      const prefix = `s3-dedup-${id}`;
      const destination = `/data/s3-dedup-${id}`;
      const restorePrefix = `s3-dedup-restored-${id}`;
      await seedS3Tree(MINIO.sourceBucket, prefix, [
        { path: 'notes.txt', content: 'hello from s3\n' },
        { path: 'nested/deep/deep.txt', content: 'deep content\n' },
        { path: 'file with spaces.txt', content: 'spaces ok\n' },
        { path: 'café-☃.txt', content: 'unicode name\n' },
        { path: 'empty-file', content: '' },
        { path: 'skip.log', content: 'excluded\n' },
        { path: 'cache/blob.bin', content: 'excluded dir\n' },
      ]);
      // Large object generated inside the mc container (argv limits).
      await mcRun(
        `head -c 6291456 /dev/urandom > /tmp/big.bin && mc cp /tmp/big.bin lbt/${MINIO.sourceBucket}/${prefix}/big.bin >/dev/null`
      );

      const config = await lb.createBackup({
        name: `s3-dedup-${id}`,
        sourceKind: 's3',
        sourceS3ProfileId: srcProfileId,
        sourceType: 'path',
        sourcePath: prefix,
        destinationKind: 'local',
        destinationPath: destination,
        excludePatterns: '*.log\ncache/',
        schedule: '0 3 * * *',
        enabled: false,
        enableEncryption: false,
        enableDedup: true,
        deleteExtraneous: false,
        enableVersioning: false,
        enableFileRetention: false,
        retentionMaxAge: 30,
        retentionMaxAgeUnit: 'days',
        retentionMinKeep: 5,
      });
      configIds.push(config.id);

      const first = await runWatchingTmp(config.id);
      const log1 = first.run.logOutput ?? '';
      if (first.run.status !== 'success') throw new Error(`run failed:\n${first.run.logOutput}`);
      expect(first.tmpHits).toEqual([]);
      expect(log1).toContain(`S3 source: s3://${MINIO.sourceBucket}/${prefix}`);
      expect(log1).toContain('S3 source listing: 8 objects, 6 included');
      expect(log1).toContain('2 excluded by patterns');
      expect(log1).toContain('Archive built from source listing (tar-member-fastcdc-v1)');
      expect(incremental(log1)).toEqual({ fetched: 6, reused: 0 });
      const artifact1 = first.run.artifactPath ?? '';
      expect(artifact1.endsWith('.chunks.json')).toBe(true);
      const manifest1 = await readChunkManifest(SERVICES.lb, artifact1);
      expect((manifest1.chunker as { algorithm?: string } | undefined)?.algorithm).toBe(
        'tar-member-fastcdc-v1'
      );

      const second = await runWatchingTmp(config.id);
      const log2 = second.run.logOutput ?? '';
      if (second.run.status !== 'success') throw new Error(`run failed:\n${second.run.logOutput}`);
      expect(second.tmpHits).toEqual([]);
      expect(incremental(log2)).toEqual({ fetched: 0, reused: 6 });

      await seedS3Tree(MINIO.sourceBucket, prefix, [
        { path: 'notes.txt', content: 'hello from s3, changed\n' },
        { path: 'added.txt', content: 'new object\n' },
      ]);
      await mcRun(`mc rm lbt/${MINIO.sourceBucket}/${prefix}/nested/deep/deep.txt >/dev/null`);
      const third = await runWatchingTmp(config.id);
      const log3 = third.run.logOutput ?? '';
      if (third.run.status !== 'success') throw new Error(`run failed:\n${third.run.logOutput}`);
      expect(third.tmpHits).toEqual([]);
      expect(incremental(log3)).toEqual({ fetched: 2, reused: 4 });

      const sourceNow = await s3Manifest(MINIO.sourceBucket, prefix);
      const expected = sourceNow.filter(
        (entry) => !entry.path.endsWith('.log') && !entry.path.startsWith('cache')
      );
      const restore = await lb.restore(third.run.id, {
        targetPath: restorePrefix,
        allowRetarget: true,
      });
      expect(restore.success).toBe(true);
      const restored = await s3Manifest(MINIO.sourceBucket, restorePrefix);
      compareS3FileContents(expected, restored, `restored S3 prefix ${restorePrefix}`);
      expect(restored.some((entry) => entry.path === 'nested/deep/deep.txt')).toBe(false);
      expect(restored.some((entry) => entry.path === 'skip.log')).toBe(false);
    },
    600_000
  );
});
