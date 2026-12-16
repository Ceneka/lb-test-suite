/**
 * Deduplicated storage (`enableDedup`) — Bro Space mailbox destination.
 *
 * Covers scenario 6:
 * - pair `lb` ↔ `lb-peer`; dedup backup to the peer reports waiting with
 *   `deliveryProgress` (`delivered < total`) before the friend syncs;
 * - after the friend pulls + ACKs, the run becomes stored (`mailboxPending`
 *   false) and the peer namespace holds `.lazybackup-chunks/packs/*.pack`,
 *   `index/*.idx.age` and versioned `.chunks.json` manifests as ciphertext;
 * - a second run with a small change stages exactly 3 objects (one pack, its
 *   index, the manifest), reuses old chunks and keeps the total object count
 *   small;
 * - restore queues whole-pack recalls (`202` with `X of Y packs`), then
 *   succeeds `200` after the peer uploads them and the tree matches.
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import { compareManifests } from '../src/lib/assert';
import {
  ensureAgeVault,
  ensureBroPairing,
  fileHead,
  parsePeerArtifactPath,
  peerBackupInput,
  peerStoredFiles,
  peerStoredKeys,
  uniqueSuffix,
  waitForDelivery,
  type BroPair,
} from '../src/lib/bro';
import {
  AGE_HEADER,
  CHUNK_STORE_DIR,
  grepInService,
  parseChunkManifestText,
  restoreFromPeerDedupWithRecall,
  type ChunkManifestJson,
  type DedupHistoryEntry,
} from '../src/lib/dedup';
import { SERVICES } from '../src/lib/env';
import {
  createDataset,
  manifest,
  readTextFile,
  writeTextFile,
} from '../src/lib/fixtures';
import { LbClient } from '../src/lib/lb';

const RUN_TIMEOUT_MS = 240_000;
const TEST_TIMEOUT_MS = 300_000;
const VERSION_DIR_RE = /^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}(?:-\d+)?$/;
const PACK_NAME_RE = /^[0-9a-f]{64}\.pack$/;
const AGE_INDEX_NAME_RE = /^[0-9a-f]{64}\.idx\.age$/;

let lb: LbClient;
let peer: LbClient;
let pair: BroPair;

beforeAll(async () => {
  lb = await LbClient.create('lb');
  peer = await LbClient.create('lb-peer');
  await lb.bootstrap();
  await peer.bootstrap();
  await ensureAgeVault(lb);
  pair = await ensureBroPairing(lb, peer);
});

function classifyPeerKeys(keyList: string[], prefix: string) {
  const storePrefix = `${prefix}/${CHUNK_STORE_DIR}/`;
  const packs = keyList.filter((key) => key.startsWith(`${storePrefix}packs/`));
  const indexes = keyList.filter((key) => key.startsWith(`${storePrefix}index/`));
  const manifests = keyList.filter((key) => key.endsWith('.chunks.json'));
  const other = keyList.filter(
    (key) => !packs.includes(key) && !indexes.includes(key) && !manifests.includes(key)
  );
  return { packs, indexes, manifests, other };
}

async function storedPeerPath(objectKey: string): Promise<string> {
  const files = await peerStoredFiles(SERVICES.lbPeer, objectKey);
  if (files.length !== 1) {
    throw new Error(
      `Expected exactly one stored file for ${objectKey} on lb-peer, got ${JSON.stringify(files)}`
    );
  }
  return files[0]!;
}

async function readPeerManifest(
  objectKey: string
): Promise<{ manifest: ChunkManifestJson; text: string }> {
  const filePath = await storedPeerPath(objectKey);
  const text = await readTextFile(SERVICES.lbPeer, filePath);
  return {
    manifest: parseChunkManifestText(text, `peer:${objectKey}`),
    text,
  };
}

describe('96 dedup bro mailbox', () => {
  test(
    'mailbox dedup delivery progress, incremental objects, ciphertext and pack-recall restore',
    async () => {
      const id = uniqueSuffix();
      const source = `/data/dedup-bro-src-${id}`;
      const prefix = `dedup-bro-${id}`;
      const configName = `dedup-bro-${id}`;
      const manifestName = `${configName}.tar.gz.chunks.json`;
      const marker = `bro-dedup-secret-${id}`;

      await createDataset(SERVICES.lb, source);
      await writeTextFile(SERVICES.lb, `${source}/secret-marker.txt`, `${marker}\n`);
      const v1Manifest = await manifest(SERVICES.lb, source);

      const config = await lb.createBackup({
        ...peerBackupInput({
          name: configName,
          sourcePath: source,
          destinationPath: prefix,
          destinationPeerId: pair.lbSide.id,
          versioning: true,
          versionsToKeep: 3,
        }),
        enableDedup: true,
      });

      // --- Run 1: waiting + deliveryProgress before the friend syncs --------
      const run1 = (await lb.runBackupToCompletion(config.id, {
        timeoutMs: RUN_TIMEOUT_MS,
        intervalMs: 100,
      })) as unknown as DedupHistoryEntry;
      expect(run1.status).toBe('success');
      expect(run1.logOutput ?? '').toContain('Deduplicated storage:');
      expect(run1.mailboxPending).toBe(true);
      expect(run1.deliveryState).toBe('waiting');
      expect(run1.deliveryProgress).toBeTruthy();
      expect(run1.deliveryProgress!.delivered).toBeLessThan(run1.deliveryProgress!.total);
      expect(run1.deliveryProgress!.total).toBeGreaterThanOrEqual(3);

      const artifact1 = parsePeerArtifactPath(run1.artifactPath);
      if (!artifact1) throw new Error(`run1 has no peer artifactPath: ${String(run1.artifactPath)}`);
      expect(artifact1.peerId).toBe(pair.lbSide.id);
      expect(artifact1.objectKey.startsWith(`${prefix}/`)).toBe(true);
      expect(artifact1.objectKey.endsWith(`/${manifestName}`)).toBe(true);
      const parts1 = artifact1.objectKey.slice(prefix.length + 1).split('/');
      expect(parts1).toHaveLength(2);
      expect(parts1[0]).toMatch(VERSION_DIR_RE);
      expect(parts1[1]).toBe(manifestName);

      const delivered1 = (await waitForDelivery({
        client: lb,
        peerClient: peer,
        friendPeerId: pair.peerSide.id,
        historyId: run1.id,
      })) as unknown as DedupHistoryEntry;
      expect(delivered1.mailboxPending).toBe(false);
      expect(delivered1.deliveryState).toBe('stored');
      expect(delivered1.deliveryError ?? null).toBeNull();

      // --- Peer namespace: packs, age indexes and encrypted manifest -------
      const keys1 = await peerStoredKeys(SERVICES.lbPeer, prefix);
      expect(keys1).toContain(artifact1.objectKey);
      const classes1 = classifyPeerKeys(keys1, prefix);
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
      }

      for (const key of classes1.packs) {
        const filePath = await storedPeerPath(key);
        expect(
          (await fileHead(SERVICES.lbPeer, filePath, 21)).startsWith(AGE_HEADER),
          `peer pack ${key} must be age ciphertext`
        ).toBe(true);
      }
      for (const key of classes1.indexes) {
        const filePath = await storedPeerPath(key);
        expect(
          (await fileHead(SERVICES.lbPeer, filePath, 21)).startsWith(AGE_HEADER),
          `peer index ${key} must be age ciphertext`
        ).toBe(true);
      }

      const manifest1 = (await readPeerManifest(artifact1.objectKey)).manifest;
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
      expect(await grepInService(SERVICES.lbPeer, marker, '/backups/peers')).toEqual([]);
      expect(await grepInService(SERVICES.lbPeer, 'hello lazybackup', '/backups/peers')).toEqual(
        []
      );

      // --- Run 2: small change adds one pack + index + manifest (3 objects) -
      await writeTextFile(SERVICES.lb, `${source}/notes.txt`, 'changed for dedup run 2\n');
      const v2Manifest = await manifest(SERVICES.lb, source);
      expect(v2Manifest).not.toEqual(v1Manifest);

      const run2 = (await lb.runBackupToCompletion(config.id, {
        timeoutMs: RUN_TIMEOUT_MS,
        intervalMs: 100,
      })) as unknown as DedupHistoryEntry;
      expect(run2.status).toBe('success');
      expect(run2.logOutput ?? '').toContain('Deduplicated storage:');
      expect(run2.mailboxPending).toBe(true);
      expect(run2.deliveryState).toBe('waiting');
      expect(run2.deliveryProgress).toBeTruthy();
      expect(run2.deliveryProgress!.delivered).toBeLessThan(run2.deliveryProgress!.total);
      expect(run2.deliveryProgress!.total).toBe(3);

      const artifact2 = parsePeerArtifactPath(run2.artifactPath);
      if (!artifact2) throw new Error(`run2 has no peer artifactPath: ${String(run2.artifactPath)}`);
      expect(artifact2.peerId).toBe(pair.lbSide.id);
      expect(artifact2.objectKey).not.toBe(artifact1.objectKey);
      expect(artifact2.objectKey.startsWith(`${prefix}/`)).toBe(true);
      expect(artifact2.objectKey.endsWith(`/${manifestName}`)).toBe(true);
      const parts2 = artifact2.objectKey.slice(prefix.length + 1).split('/');
      expect(parts2).toHaveLength(2);
      expect(parts2[0]).toMatch(VERSION_DIR_RE);
      expect(parts2[0]).not.toBe(parts1[0]);
      expect(parts2[1]).toBe(manifestName);

      const delivered2 = (await waitForDelivery({
        client: lb,
        peerClient: peer,
        friendPeerId: pair.peerSide.id,
        historyId: run2.id,
      })) as unknown as DedupHistoryEntry;
      expect(delivered2.mailboxPending).toBe(false);
      expect(delivered2.deliveryState).toBe('stored');

      const keys2 = await peerStoredKeys(SERVICES.lbPeer, prefix);
      for (const key of keys1) expect(keys2).toContain(key);
      const newKeys = keys2.filter((key) => !keys1.includes(key));
      expect(newKeys).toHaveLength(3);
      const newClasses = classifyPeerKeys(newKeys, prefix);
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

      const newPackPath = await storedPeerPath(newClasses.packs[0]!);
      expect((await fileHead(SERVICES.lbPeer, newPackPath, 21)).startsWith(AGE_HEADER)).toBe(
        true
      );
      const newIndexPath = await storedPeerPath(newClasses.indexes[0]!);
      expect((await fileHead(SERVICES.lbPeer, newIndexPath, 21)).startsWith(AGE_HEADER)).toBe(
        true
      );

      const classes2 = classifyPeerKeys(keys2, prefix);
      expect(classes2.manifests).toHaveLength(2);
      expect(classes2.manifests).toContain(artifact1.objectKey);
      expect(classes2.manifests).toContain(artifact2.objectKey);
      expect(classes2.indexes).toHaveLength(classes2.packs.length);
      expect(keys2).toHaveLength(classes2.packs.length * 2 + 2);
      // One 5 MiB dataset pack + one changed-data pack, two indexes, two
      // manifests: the object count stays small instead of one per chunk.
      expect(keys2.length).toBeLessThanOrEqual(8);
      expect(keys2.length).toBeLessThanOrEqual(keys1.length + 3);

      const manifest2 = (await readPeerManifest(artifact2.objectKey)).manifest;
      expect(manifest2.encryption).toBe('age');
      expect(manifest2.store).toBe(`../${CHUNK_STORE_DIR}`);
      expect(manifest2.packs).toContain(manifest1.packs[0]!);
      expect(manifest2.packs).toContain(newPackId);
      expect(manifest2.chunks.some((chunkId) => manifest1.chunks.includes(chunkId))).toBe(true);
      expect(manifest2.chunks.some((chunkId) => !manifest1.chunks.includes(chunkId))).toBe(
        true
      );

      // --- Restore latest run: 202 whole-pack recalls, then 200 -------------
      const restored = `/data/dedup-bro-restored-${id}`;
      const recall = await restoreFromPeerDedupWithRecall({
        client: lb,
        peerClient: peer,
        friendPeerId: pair.peerSide.id,
        historyId: run2.id,
        targetPath: restored,
      });
      expect(recall.firstStatus).toBe(202);
      expect(recall.firstBody.status).toBe('waiting');
      expect(recall.recallId).toBeTruthy();
      expect(recall.firstMessage).toBeTruthy();
      const match = /Waiting for .+ to send (\d+) of (\d+) packs/.exec(recall.firstMessage ?? '');
      expect(
        match,
        `202 message should name the pack recall count, got: ${JSON.stringify(recall.firstMessage)}`
      ).not.toBeNull();
      expect(Number(match![1])).toBe(2);
      expect(Number(match![2])).toBe(2);
      expect(recall.response.success).toBe(true);
      expect(recall.response.targetPath).toBe(restored);
      compareManifests(
        v2Manifest,
        await manifest(SERVICES.lb, restored),
        `dedup Bro restore ${restored}`
      );
      expect(await readTextFile(SERVICES.lb, `${restored}/notes.txt`)).toBe(
        'changed for dedup run 2\n'
      );
      expect(await readTextFile(SERVICES.lb, `${restored}/secret-marker.txt`)).toBe(
        `${marker}\n`
      );

      // Recalls fetched packs from the friend without changing its object set.
      expect((await peerStoredKeys(SERVICES.lbPeer, prefix)).sort()).toEqual(keys2.slice().sort());
    },
    TEST_TIMEOUT_MS
  );
});
