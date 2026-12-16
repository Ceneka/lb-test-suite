/**
 * Bro Space against a real LazyBro client (`bro/` from the LazyBackup checkout).
 *
 * Scenario 98:
 * 1. Plain mailbox baseline: versioned path backup to the LazyBro peer stays
 *    `waiting` while LazyBro is stopped, becomes `stored` after a real sync,
 *    the object on LazyBro is age ciphertext, a restore queues a recall
 *    (202) that LazyBro answers on sync, and the restored tree matches byte
 *    for byte.
 * 2. Deduplicated storage (`enableDedup`) to LazyBro: packs/indexes/manifests
 *    land encrypted, a small change adds exactly 3 objects (pack, index,
 *    manifest), version retention (keep 2) prunes the oldest manifest on
 *    LazyBro after sync while kept runs' packs stay, and both kept versions
 *    restore byte for byte after whole-pack recalls.
 *
 * LazyBro is stopped before each run and started again afterwards so the
 * `waiting` state (deliveryProgress) is deterministic instead of racing the
 * client's 45 s poll loop. Scenarios 98 and 99 share the LazyBro container and
 * serialize through `withLazyBroLock`.
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import { compareManifests } from '../src/lib/assert';
import {
  ensureAgeVault,
  parsePeerArtifactPath,
  peerBackupInput,
  uniqueSuffix,
  type PeerInfo,
} from '../src/lib/bro';
import {
  AGE_HEADER,
  CHUNK_STORE_DIR,
  parseChunkManifestText,
  type ChunkManifestJson,
  type DedupHistoryEntry,
} from '../src/lib/dedup';
import { execInService, SERVICES, shQuote } from '../src/lib/env';
import {
  createDataset,
  manifest,
  pathExists,
  readTextFile,
  writeTextFile,
} from '../src/lib/fixtures';
import {
  ensureLazyBroStarted,
  lazyBroFileHead,
  lazyBroGrep,
  lazyBroObjectPath,
  lazyBroReadText,
  lazyBroSha256,
  lazyBroStoredKeys,
  lazyBroSync,
  pairLazyBro,
  restoreFromLazyBroDedupWithRecall,
  restoreFromLazyBroWithRecall,
  startLazyBro,
  stopLazyBro,
  waitForLazyBroDelivery,
  withLazyBroLock,
} from '../src/lib/lazybro';
import { LbClient } from '../src/lib/lb';

const RUN_TIMEOUT_MS = 240_000;
const RESTORE_TIMEOUT_MS = 180_000;
const TEST_TIMEOUT_MS = 300_000;
const VERSION_DIR_RE = /^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}(?:-\d+)?$/;
const PACK_NAME_RE = /^[0-9a-f]{64}\.pack$/;
const AGE_INDEX_NAME_RE = /^[0-9a-f]{64}\.idx\.age$/;

let lb: LbClient;
let lazyPeer: PeerInfo;

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  await ensureAgeVault(lb);
  lazyPeer = await withLazyBroLock(async () => {
    await ensureLazyBroStarted();
    return pairLazyBro(lb);
  });
});

function requireArtifact(run: DedupHistoryEntry, label: string) {
  const artifact = parsePeerArtifactPath(run.artifactPath);
  if (!artifact) {
    throw new Error(`${label} has no peer artifactPath: ${String(run.artifactPath)}`);
  }
  return artifact;
}

function classifyStoredKeys(keyList: string[], prefix: string) {
  const storePrefix = `${prefix}/${CHUNK_STORE_DIR}/`;
  const packs = keyList.filter((key) => key.startsWith(`${storePrefix}packs/`));
  const indexes = keyList.filter((key) => key.startsWith(`${storePrefix}index/`));
  const manifests = keyList.filter((key) => key.endsWith('.chunks.json'));
  const other = keyList.filter(
    (key) => !packs.includes(key) && !indexes.includes(key) && !manifests.includes(key)
  );
  return { packs, indexes, manifests, other };
}

async function readLazyManifest(objectKey: string): Promise<ChunkManifestJson> {
  const text = await lazyBroReadText(objectKey);
  return parseChunkManifestText(text, `lazybro:${objectKey}`);
}

async function expectAgeCiphertext(objectKey: string): Promise<void> {
  const head = await lazyBroFileHead(objectKey, 21);
  expect(
    head.startsWith(AGE_HEADER),
    `LazyBro object ${objectKey} must be age ciphertext (head=${JSON.stringify(head)})`
  ).toBe(true);
}

/** Run a backup while LazyBro is stopped; return the run and the started client. */
async function runWhileStopped(configId: string): Promise<DedupHistoryEntry> {
  await stopLazyBro();
  return (await lb.runBackupToCompletion(configId, {
    timeoutMs: RUN_TIMEOUT_MS,
    intervalMs: 100,
  })) as unknown as DedupHistoryEntry;
}

describe('98 lazybro client', () => {
  test(
    'plain mailbox baseline to LazyBro: waiting -> sync -> stored, ciphertext, recall restore',
    async () => {
      const id = uniqueSuffix();
      const source = `/data/lazybro-mail-src-${id}`;
      const restored = `/data/lazybro-mail-restored-${id}`;
      const prefix = `lazybro-mail-${id}`;
      const configName = `lazybro-mail-${id}`;

      await createDataset(SERVICES.lb, source);
      const before = await manifest(SERVICES.lb, source);

      const config = await lb.createBackup({
        ...peerBackupInput({
          name: configName,
          sourcePath: source,
          destinationPath: prefix,
          destinationPeerId: lazyPeer.id,
          versioning: true,
          versionsToKeep: 3,
        }),
      });

      await withLazyBroLock(async () => {
        try {
          const run = await runWhileStopped(config.id);
          expect(run.status).toBe('success');
          expect(run.mailboxPending).toBe(true);
          expect(run.deliveryState).toBe('waiting');
          expect(run.logOutput ?? '').toContain('Mailbox: staged locally');

          const artifact = requireArtifact(run, `run ${run.id}`);
          expect(artifact.peerId).toBe(lazyPeer.id);
          expect(artifact.objectKey.startsWith(`${prefix}/`)).toBe(true);
          expect(artifact.objectKey.endsWith(`/${configName}.tar.gz.age`)).toBe(true);
          const parts = artifact.objectKey.slice(prefix.length + 1).split('/');
          expect(parts).toHaveLength(2);
          expect(parts[0]).toMatch(VERSION_DIR_RE);
          expect(parts[1]).toBe(`${configName}.tar.gz.age`);

          // Start LazyBro and drive a real sync pass.
          await startLazyBro();
          const delivered = (await waitForLazyBroDelivery({
            client: lb,
            historyId: run.id,
          })) as DedupHistoryEntry;
          expect(delivered.mailboxPending).toBe(false);
          expect(delivered.deliveryState).toBe('stored');
          expect(delivered.deliveryError ?? null).toBeNull();
          expect(delivered.artifactUploadedAt).toBeTruthy();
          expect(String(delivered.artifactSha256)).toMatch(/^[0-9a-f]{64}$/);

          // LazyBro stored the object under its objects dir as age ciphertext.
          const keys = await lazyBroStoredKeys(prefix);
          expect(keys).toEqual([artifact.objectKey]);
          await expectAgeCiphertext(artifact.objectKey);
          const objectPath = lazyBroObjectPath(artifact.objectKey);
          const notGzip = await execInService(
            SERVICES.lazybro,
            `tar -tzf ${shQuote(objectPath)}`,
            { allowFailure: true }
          );
          expect(notGzip.code).not.toBe(0);
          expect(await lazyBroSha256(artifact.objectKey)).toBe(
            String(delivered.artifactSha256)
          );

          // Restore: first request queues a recall (202), LazyBro sync uploads
          // it, the retried restore succeeds (200) and the tree matches.
          const recall = await restoreFromLazyBroWithRecall({
            client: lb,
            historyId: run.id,
            targetPath: restored,
            timeoutMs: RESTORE_TIMEOUT_MS,
          });
          expect(recall.firstStatus).toBe(202);
          expect(recall.recallId).toBeTruthy();
          expect(recall.response.success).toBe(true);
          expect(recall.response.targetPath).toBe(restored);
          expect(await pathExists(SERVICES.lb, restored)).toBe(true);
          compareManifests(
            before,
            await manifest(SERVICES.lb, restored),
            `restored LazyBro tree ${restored} vs source ${source}`
          );
          expect(await readTextFile(SERVICES.lb, `${restored}/notes.txt`)).toBe(
            'hello lazybackup\nline two\n'
          );
          expect(await pathExists(SERVICES.lb, `${restored}/empty-dir`)).toBe(true);
          expect(await pathExists(SERVICES.lb, `${restored}/empty-file`)).toBe(true);
          // The recall did not change LazyBro's object set.
          expect(await lazyBroStoredKeys(prefix)).toEqual(keys);
        } finally {
          await ensureLazyBroStarted().catch(() => undefined);
        }
      });
    },
    TEST_TIMEOUT_MS
  );

  test(
    'dedup to LazyBro: waiting progress, 3 incremental objects, retention prune, pack-recall restores',
    async () => {
      const id = uniqueSuffix();
      const source = `/data/lazybro-dedup-src-${id}`;
      const prefix = `lazybro-dedup-${id}`;
      const configName = `lazybro-dedup-${id}`;
      const manifestName = `${configName}.tar.gz.chunks.json`;
      const marker = `lazybro-dedup-secret-${id}`;

      await createDataset(SERVICES.lb, source);
      await writeTextFile(SERVICES.lb, `${source}/secret-marker.txt`, `${marker}\n`);
      const v1Manifest = await manifest(SERVICES.lb, source);

      const config = await lb.createBackup({
        ...peerBackupInput({
          name: configName,
          sourcePath: source,
          destinationPath: prefix,
          destinationPeerId: lazyPeer.id,
          versioning: true,
          versionsToKeep: 2,
        }),
        enableDedup: true,
      });

      await withLazyBroLock(async () => {
        try {
          // --- Run 1: waiting with progress, then stored on LazyBro ----------
          const run1 = await runWhileStopped(config.id);
          expect(run1.status).toBe('success');
          expect(run1.logOutput ?? '').toContain('Deduplicated storage:');
          expect(run1.mailboxPending).toBe(true);
          expect(run1.deliveryState).toBe('waiting');
          expect(run1.deliveryProgress).toBeTruthy();
          expect(run1.deliveryProgress!.delivered).toBeLessThan(run1.deliveryProgress!.total);
          expect(run1.deliveryProgress!.total).toBeGreaterThanOrEqual(3);

          const artifact1 = requireArtifact(run1, `run1 ${run1.id}`);
          expect(artifact1.peerId).toBe(lazyPeer.id);
          expect(artifact1.objectKey.startsWith(`${prefix}/`)).toBe(true);
          expect(artifact1.objectKey.endsWith(`/${manifestName}`)).toBe(true);
          const parts1 = artifact1.objectKey.slice(prefix.length + 1).split('/');
          expect(parts1).toHaveLength(2);
          expect(parts1[0]).toMatch(VERSION_DIR_RE);
          expect(parts1[1]).toBe(manifestName);

          await startLazyBro();
          const delivered1 = (await waitForLazyBroDelivery({
            client: lb,
            historyId: run1.id,
          })) as DedupHistoryEntry;
          expect(delivered1.mailboxPending).toBe(false);
          expect(delivered1.deliveryState).toBe('stored');
          expect(delivered1.deliveryError ?? null).toBeNull();

          // --- LazyBro namespace: packs, age indexes, encrypted manifest -----
          const keys1 = await lazyBroStoredKeys(prefix);
          expect(keys1).toContain(artifact1.objectKey);
          const classes1 = classifyStoredKeys(keys1, prefix);
          expect(classes1.other).toEqual([]);
          expect(classes1.packs.length).toBeGreaterThanOrEqual(1);
          expect(classes1.indexes).toHaveLength(classes1.packs.length);
          expect(classes1.manifests).toEqual([artifact1.objectKey]);
          expect(keys1).toHaveLength(classes1.packs.length * 2 + 1);

          const packIds1 = classes1.packs
            .map((key) => key.slice(`${prefix}/${CHUNK_STORE_DIR}/packs/`.length))
            .sort();
          for (const name of packIds1) expect(name).toMatch(PACK_NAME_RE);
          expect(
            classes1.indexes
              .map((key) => key.slice(`${prefix}/${CHUNK_STORE_DIR}/index/`.length))
              .sort()
          ).toEqual(packIds1.map((name) => name.replace(/\.pack$/, '.idx.age')));
          for (const key of classes1.indexes) {
            expect(key.slice(`${prefix}/${CHUNK_STORE_DIR}/index/`.length)).toMatch(
              AGE_INDEX_NAME_RE
            );
            await expectAgeCiphertext(key);
          }
          for (const key of classes1.packs) {
            await expectAgeCiphertext(key);
          }

          const manifest1 = await readLazyManifest(artifact1.objectKey);
          expect(manifest1.archive).toBe(`${configName}.tar.gz`);
          expect(manifest1.encryption).toBe('age');
          expect(manifest1.store).toBe(`../${CHUNK_STORE_DIR}`);
          expect(typeof manifest1.sealed).toBe('string');
          expect((manifest1.sealed ?? '').length).toBeGreaterThan(0);
          expect(manifest1.rawSize).toBeUndefined();
          expect(manifest1.contentSha256).toBeUndefined();
          expect(manifest1.packs.length).toBeGreaterThanOrEqual(1);
          expect(manifest1.chunks.length).toBeGreaterThan(0);
          for (const packId of manifest1.packs) {
            expect(packIds1).toContain(`${packId}.pack`);
          }
          // No plaintext dataset content anywhere on the friend.
          expect(await lazyBroGrep(marker)).toEqual([]);
          expect(await lazyBroGrep('hello lazybackup')).toEqual([]);

          // --- Run 2: small change adds one pack + index + manifest ----------
          await writeTextFile(
            SERVICES.lb,
            `${source}/notes.txt`,
            'changed for lazybro dedup run 2\n'
          );
          const v2Manifest = await manifest(SERVICES.lb, source);
          expect(v2Manifest).not.toEqual(v1Manifest);

          const run2 = await runWhileStopped(config.id);
          expect(run2.status).toBe('success');
          expect(run2.logOutput ?? '').toContain('Deduplicated storage:');
          expect(run2.mailboxPending).toBe(true);
          expect(run2.deliveryState).toBe('waiting');
          expect(run2.deliveryProgress).toBeTruthy();
          expect(run2.deliveryProgress!.delivered).toBeLessThan(run2.deliveryProgress!.total);
          expect(run2.deliveryProgress!.total).toBe(3);

          const artifact2 = requireArtifact(run2, `run2 ${run2.id}`);
          expect(artifact2.peerId).toBe(lazyPeer.id);
          expect(artifact2.objectKey).not.toBe(artifact1.objectKey);
          expect(artifact2.objectKey.startsWith(`${prefix}/`)).toBe(true);
          expect(artifact2.objectKey.endsWith(`/${manifestName}`)).toBe(true);
          const parts2 = artifact2.objectKey.slice(prefix.length + 1).split('/');
          expect(parts2).toHaveLength(2);
          expect(parts2[0]).toMatch(VERSION_DIR_RE);
          expect(parts2[0]).not.toBe(parts1[0]);
          expect(parts2[1]).toBe(manifestName);

          await startLazyBro();
          const delivered2 = (await waitForLazyBroDelivery({
            client: lb,
            historyId: run2.id,
          })) as DedupHistoryEntry;
          expect(delivered2.mailboxPending).toBe(false);
          expect(delivered2.deliveryState).toBe('stored');

          const keys2 = await lazyBroStoredKeys(prefix);
          for (const key of keys1) expect(keys2).toContain(key);
          const newKeys = keys2.filter((key) => !keys1.includes(key));
          expect(newKeys).toHaveLength(3);
          const newClasses = classifyStoredKeys(newKeys, prefix);
          expect(newClasses.packs).toHaveLength(1);
          expect(newClasses.indexes).toHaveLength(1);
          expect(newClasses.manifests).toEqual([artifact2.objectKey]);
          expect(newClasses.other).toEqual([]);
          const newPackId = newClasses.packs[0]!
            .slice(`${prefix}/${CHUNK_STORE_DIR}/packs/`.length)
            .replace(/\.pack$/, '');
          expect(newClasses.indexes[0]).toBe(
            `${prefix}/${CHUNK_STORE_DIR}/index/${newPackId}.idx.age`
          );
          await expectAgeCiphertext(newClasses.packs[0]!);
          await expectAgeCiphertext(newClasses.indexes[0]!);

          const classes2 = classifyStoredKeys(keys2, prefix);
          expect(classes2.manifests).toHaveLength(2);
          expect(classes2.manifests).toContain(artifact1.objectKey);
          expect(classes2.manifests).toContain(artifact2.objectKey);
          expect(classes2.indexes).toHaveLength(classes2.packs.length);
          expect(keys2).toHaveLength(classes2.packs.length * 2 + 2);
          expect(keys2.length).toBeLessThanOrEqual(keys1.length + 3);

          const manifest2 = await readLazyManifest(artifact2.objectKey);
          expect(manifest2.encryption).toBe('age');
          expect(manifest2.store).toBe(`../${CHUNK_STORE_DIR}`);
          expect(manifest2.packs).toContain(manifest1.packs[0]!);
          expect(manifest2.packs).toContain(newPackId);
          expect(manifest2.chunks.some((chunkId) => manifest1.chunks.includes(chunkId))).toBe(
            true
          );
          expect(manifest2.chunks.some((chunkId) => !manifest1.chunks.includes(chunkId))).toBe(
            true
          );

          // --- Run 3: retention keep 2 prunes the oldest manifest ------------
          await writeTextFile(
            SERVICES.lb,
            `${source}/notes.txt`,
            'changed for lazybro dedup run 3\n'
          );
          await writeTextFile(SERVICES.lb, `${source}/added-v3.txt`, 'added in run 3\n');
          const v3Manifest = await manifest(SERVICES.lb, source);
          expect(v3Manifest).not.toEqual(v2Manifest);

          const run3 = await runWhileStopped(config.id);
          expect(run3.status).toBe('success');
          expect(run3.logOutput ?? '').toContain('Deduplicated storage:');
          expect(run3.mailboxPending).toBe(true);
          expect(run3.deliveryState).toBe('waiting');
          expect(run3.deliveryProgress).toBeTruthy();
          expect(run3.deliveryProgress!.delivered).toBeLessThan(run3.deliveryProgress!.total);
          expect(run3.deliveryProgress!.total).toBeGreaterThanOrEqual(1);

          const artifact3 = requireArtifact(run3, `run3 ${run3.id}`);
          expect(artifact3.peerId).toBe(lazyPeer.id);
          expect(artifact3.objectKey).not.toBe(artifact2.objectKey);
          expect(artifact3.objectKey.endsWith(`/${manifestName}`)).toBe(true);

          await startLazyBro();
          const delivered3 = (await waitForLazyBroDelivery({
            client: lb,
            historyId: run3.id,
          })) as DedupHistoryEntry;
          expect(delivered3.mailboxPending).toBe(false);
          expect(delivered3.deliveryState).toBe('stored');

          // Retention queues the oldest manifest for deletion via the mailbox.
          let keys3 = await lazyBroStoredKeys(prefix);
          const pruneDeadline = Date.now() + 30_000;
          while (keys3.includes(artifact1.objectKey) && Date.now() < pruneDeadline) {
            await lazyBroSync();
            await new Promise((resolve) => setTimeout(resolve, 300));
            keys3 = await lazyBroStoredKeys(prefix);
          }
          expect(keys3).not.toContain(artifact1.objectKey);
          expect(keys3).toContain(artifact2.objectKey);
          expect(keys3).toContain(artifact3.objectKey);

          const classes3 = classifyStoredKeys(keys3, prefix);
          expect(classes3.other).toEqual([]);
          expect(classes3.manifests.slice().sort()).toEqual(
            [artifact2.objectKey, artifact3.objectKey].sort()
          );
          expect(classes3.indexes).toHaveLength(classes3.packs.length);

          const manifest3 = await readLazyManifest(artifact3.objectKey);
          expect(manifest3.encryption).toBe('age');
          expect(manifest3.store).toBe(`../${CHUNK_STORE_DIR}`);
          const referencedPacks = new Set([...manifest2.packs, ...manifest3.packs]);
          for (const packId of referencedPacks) {
            expect(keys3).toContain(
              `${prefix}/${CHUNK_STORE_DIR}/packs/${packId}.pack`
            );
            expect(keys3).toContain(
              `${prefix}/${CHUNK_STORE_DIR}/index/${packId}.idx.age`
            );
          }
          // Dead packs may legitimately survive the 1 h GC grace; only live
          // manifests/packs are asserted above.
          expect(await lazyBroGrep(marker)).toEqual([]);

          // --- Restore latest run (run 3): 202 X of Y packs -> 200 -----------
          const restored3 = `/data/lazybro-dedup-restored3-${id}`;
          const recall3 = await restoreFromLazyBroDedupWithRecall({
            client: lb,
            historyId: run3.id,
            targetPath: restored3,
            timeoutMs: RESTORE_TIMEOUT_MS,
          });
          expect(recall3.firstStatus).toBe(202);
          expect(recall3.firstBody.status).toBe('waiting');
          expect(recall3.recallId).toBeTruthy();
          expect(recall3.firstMessage).toBeTruthy();
          const match3 = /Waiting for .+ to send (\d+) of (\d+) packs/.exec(
            recall3.firstMessage ?? ''
          );
          expect(
            match3,
            `202 message should name the pack recall count, got: ${JSON.stringify(recall3.firstMessage)}`
          ).not.toBeNull();
          expect(Number(match3![1])).toBe(manifest3.packs.length);
          expect(Number(match3![2])).toBe(manifest3.packs.length);
          expect(recall3.response.success).toBe(true);
          expect(recall3.response.targetPath).toBe(restored3);
          compareManifests(
            v3Manifest,
            await manifest(SERVICES.lb, restored3),
            `dedup LazyBro restore run3 ${restored3}`
          );
          expect(await readTextFile(SERVICES.lb, `${restored3}/notes.txt`)).toBe(
            'changed for lazybro dedup run 3\n'
          );
          expect(await readTextFile(SERVICES.lb, `${restored3}/added-v3.txt`)).toBe(
            'added in run 3\n'
          );

          // --- Restore the other kept run (run 2) ---------------------------
          const restored2 = `/data/lazybro-dedup-restored2-${id}`;
          const recall2 = await restoreFromLazyBroDedupWithRecall({
            client: lb,
            historyId: run2.id,
            targetPath: restored2,
            timeoutMs: RESTORE_TIMEOUT_MS,
          });
          expect(recall2.firstStatus).toBe(202);
          expect(recall2.firstBody.status).toBe('waiting');
          expect(recall2.recallId).toBeTruthy();
          expect(recall2.firstMessage).toBeTruthy();
          const match2 = /Waiting for .+ to send (\d+) of (\d+) packs/.exec(
            recall2.firstMessage ?? ''
          );
          expect(
            match2,
            `202 message should name the pack recall count, got: ${JSON.stringify(recall2.firstMessage)}`
          ).not.toBeNull();
          expect(Number(match2![1])).toBe(manifest2.packs.length);
          expect(Number(match2![2])).toBe(manifest2.packs.length);
          expect(recall2.response.success).toBe(true);
          expect(recall2.response.targetPath).toBe(restored2);
          compareManifests(
            v2Manifest,
            await manifest(SERVICES.lb, restored2),
            `dedup LazyBro restore run2 ${restored2}`
          );
          expect(await readTextFile(SERVICES.lb, `${restored2}/notes.txt`)).toBe(
            'changed for lazybro dedup run 2\n'
          );
          expect(await pathExists(SERVICES.lb, `${restored2}/added-v3.txt`)).toBe(false);

          // Recalls fetched packs without adding/removing LazyBro objects.
          expect((await lazyBroStoredKeys(prefix)).sort()).toEqual(keys3.slice().sort());
        } finally {
          await ensureLazyBroStarted().catch(() => undefined);
        }
      });
    },
    TEST_TIMEOUT_MS
  );
});
