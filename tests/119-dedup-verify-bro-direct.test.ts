/**
 * 119 — dedup verify → repair for a Bro Space DIRECT-transport peer (lb ↔
 * lb-peer). The suite's default pairing creates a mailbox peer, so the
 * sender's peer row transport is switched to `direct` in SQLite for this
 * scenario and restored to its original value in `finally`/`afterAll`.
 *
 * - dedup backups upload directly (`/api/peers/store`), no staging/waiting;
 * - deep verification answers synchronously (never a `waiting` row) and is
 *   clean; a same-size pack byte flip on lb-peer's disk is reported as
 *   `peer-pack-corrupt` with only the affected run marked;
 * - repair deletes the damaged pack+index directly on the friend, a new
 *   backup uploads fresh chunks, the after-run check clears the markers, deep
 *   verification is clean and the healed run restores byte-for-byte without a
 *   recall.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { compareManifests } from '../src/lib/assert';
import {
  ensureAgeVault,
  ensureBroPairing,
  listPeers,
  peerBackupInput,
  stagingFiles,
  uniqueSuffix,
  type BroPair,
  type PeerInfo,
} from '../src/lib/bro';
import { writeRandomFile, type DedupHistoryEntry } from '../src/lib/dedup';
import {
  flipFileByte,
  getHistoryWithDamage,
  getVerifyRun,
  isRepairResult,
  repairAndWait,
  sleep,
  startVerify,
  verifyRunIds,
  waitForAfterRunVerify,
  waitForHistoryDamage,
  type RepairRunResult,
  type VerifyResultPayload,
  type VerifyRunDetail,
} from '../src/lib/dedup-verify';
import {
  peerIndexName,
  peerIndexObjectKey,
  peerPackObjectKey,
  readPeerManifest,
  requirePeerArtifact,
  requirePeerStoredFile,
  setPeerTransportInLb,
} from '../src/lib/dedup-verify-peer';
import { SERVICES, execInService, shQuote } from '../src/lib/env';
import { manifest, pathExists } from '../src/lib/fixtures';
import { LbClient } from '../src/lib/lb';

const RUN_TIMEOUT_MS = 240_000;
const TEST_TIMEOUT_MS = 360_000;

let lb: LbClient;
let peer: LbClient;
let pair: BroPair;
let originalTransport: PeerInfo['transport'];
const configIds: string[] = [];
const cleanupPaths: string[] = [];

beforeAll(async () => {
  lb = await LbClient.create('lb');
  peer = await LbClient.create('lb-peer');
  await lb.bootstrap();
  await peer.bootstrap();
  await ensureAgeVault(lb);
  pair = await ensureBroPairing(lb, peer);
  originalTransport = pair.lbSide.transport;
}, 120_000);

afterAll(async () => {
  for (const configId of configIds) {
    await lb.del(`/api/backups/${configId}`, { allowError: true }).catch(() => undefined);
  }
  if (pair) {
    await setPeerTransportInLb(pair.lbSide.id, originalTransport).catch(() => undefined);
  }
  for (const target of cleanupPaths) {
    await execInService(SERVICES.lb, `rm -rf ${shQuote(target)}`, {
      allowFailure: true,
    }).catch(() => undefined);
  }
}, TEST_TIMEOUT_MS);

/** Start an async verify and collect every observed status until terminal. */
async function verifyDirectObserved(
  client: LbClient,
  configId: string,
  readData: boolean,
  timeoutMs = 120_000
): Promise<{ detail: VerifyRunDetail; observed: string[] }> {
  const { verifyId } = await startVerify(client, configId, readData);
  const observed: string[] = [];
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const detail = await getVerifyRun(client, verifyId);
    observed.push(detail.status);
    if (detail.status !== 'running' && detail.status !== 'waiting') {
      return { detail, observed };
    }
    await sleep(150);
  }
  throw new Error(
    `Direct verification ${verifyId} did not finish within ${timeoutMs}ms (observed ${observed.join(', ')})`
  );
}

describe('119 dedup verify/repair Bro Space direct transport', () => {
  test(
    'direct deep check has no waiting phase; pack corruption detected, repaired, healed and restored',
    async () => {
      const id = uniqueSuffix();
      const source = `/data/dv-bro-direct-src-${id}`;
      const prefix = `dv-bro-direct-${id}`;
      const configName = `dv-bro-direct-${id}`;
      cleanupPaths.push(source);

      try {
        await setPeerTransportInLb(pair.lbSide.id, 'direct');
        const directPair = await listPeers(lb);
        expect(
          directPair.peers.find((row) => row.id === pair.lbSide.id)?.transport
        ).toBe('direct');

        await writeRandomFile(SERVICES.lb, `${source}/base.bin`, 700 * 1024);
        const before1 = await manifest(SERVICES.lb, source);
        const config = await lb.createBackup({
          ...peerBackupInput({
            name: configName,
            sourcePath: source,
            destinationPath: prefix,
            destinationPeerId: pair.lbSide.id,
            versioning: true,
            versionsToKeep: 10,
          }),
          enableDedup: true,
        });
        configIds.push(config.id);

        const run1 = (await lb.runBackupToCompletion(config.id, {
          timeoutMs: RUN_TIMEOUT_MS,
          intervalMs: 100,
        })) as unknown as DedupHistoryEntry;
        expect(run1.status).toBe('success');
        expect(run1.mailboxPending ?? false).toBe(false);
        expect(run1.deliveryState).toBe('stored');
        const art1 = requirePeerArtifact(run1, 'run1');
        await requirePeerStoredFile(SERVICES.lbPeer, art1.objectKey);
        const manifest1 = (await readPeerManifest(SERVICES.lbPeer, art1.objectKey)).manifest;
        expect(manifest1.packs.length).toBeGreaterThanOrEqual(1);

        await writeRandomFile(SERVICES.lb, `${source}/persist.bin`, 900 * 1024);
        const before2 = await manifest(SERVICES.lb, source);
        const run2 = (await lb.runBackupToCompletion(config.id, {
          timeoutMs: RUN_TIMEOUT_MS,
          intervalMs: 100,
        })) as unknown as DedupHistoryEntry;
        expect(run2.status).toBe('success');
        expect(run2.mailboxPending ?? false).toBe(false);
        expect(run2.deliveryState).toBe('stored');
        const art2 = requirePeerArtifact(run2, 'run2');
        await requirePeerStoredFile(SERVICES.lbPeer, art2.objectKey);
        expect(await stagingFiles(SERVICES.lb, art2.objectKey)).toEqual([]);
        const manifest2 = (await readPeerManifest(SERVICES.lbPeer, art2.objectKey)).manifest;
        const packsAddedByRun2 = manifest2.packs.filter(
          (packId) => !manifest1.packs.includes(packId)
        );
        expect(packsAddedByRun2).toHaveLength(1);
        const damagedPackId = packsAddedByRun2[0]!;
        const rel1 = art1.objectKey.slice(prefix.length + 1);
        const rel2 = art2.objectKey.slice(prefix.length + 1);

        // Clean deep check: answered directly, never `waiting`.
        const clean = await verifyDirectObserved(lb, config.id, true);
        expect(clean.observed).not.toContain('waiting');
        expect(clean.detail.status).toBe('ok');
        expect(clean.detail.logOutput ?? '').not.toContain(
          "Waiting for your friend's app to check"
        );
        const cleanResult = clean.detail.result as VerifyResultPayload;
        expect(cleanResult.ok).toBe(true);
        expect(cleanResult.readData).toBe(true);
        expect(cleanResult.damage.packs).toEqual([]);
        expect(cleanResult.damage.manifests).toEqual([]);

        // Same-size byte flip inside the run-2 pack on the friend.
        const packObjectKey = peerPackObjectKey(prefix, damagedPackId);
        const packPath = await requirePeerStoredFile(SERVICES.lbPeer, packObjectKey);
        await flipFileByte(SERVICES.lbPeer, packPath);
        expect(await pathExists(SERVICES.lbPeer, packPath)).toBe(true);

        const deep = await verifyDirectObserved(lb, config.id, true);
        expect(deep.observed).not.toContain('waiting');
        expect(deep.detail.status).toBe('problems');
        const deepResult = deep.detail.result as VerifyResultPayload;
        expect(deepResult.ok).toBe(false);
        expect(deepResult.readData).toBe(true);
        expect(deepResult.damage.packs).toContain(damagedPackId);
        const errorIssues = deepResult.issues.filter((issue) => issue.severity === 'error');
        expect(errorIssues.some((issue) => issue.code === 'peer-pack-corrupt' && issue.object === damagedPackId)).toBe(true);
        expect(deepResult.damage.manifests.map((entry) => entry.relPath)).toEqual([rel2]);
        expect(deepResult.damage.manifests[0]!.damagedChunks).toBeGreaterThan(0);
        expect(deepResult.damage.manifests.map((entry) => entry.relPath)).not.toContain(rel1);

        expect((await getHistoryWithDamage(lb, run1.id)).artifactDamage ?? null).toBeNull();
        const damagedRun2 = await getHistoryWithDamage(lb, run2.id);
        expect(damagedRun2.artifactDamage).not.toBeNull();
        expect(damagedRun2.artifactDamage!.verifyRunId).toBe(deep.detail.id);
        expect(damagedRun2.artifactDamage!.damagedChunks).toBeGreaterThan(0);

        // Repair deletes the damaged pack+index directly on the friend.
        const indexObjectKey = peerIndexObjectKey(prefix, peerIndexName(damagedPackId));
        const indexPath = await requirePeerStoredFile(SERVICES.lbPeer, indexObjectKey);
        const repaired = await repairAndWait(lb, config.id);
        expect(repaired.kind).toBe('repair');
        expect(repaired.status).toBe('problems');
        expect(isRepairResult(repaired.result)).toBe(true);
        const repairResult = repaired.result as RepairRunResult;
        expect(repairResult.repair.retiredPacks).toContain(damagedPackId);
        expect(repairResult.repair.retiredIndexes).toContain(peerIndexName(damagedPackId));
        expect(repairResult.repair.lostChunks).toBeGreaterThan(0);
        expect(repairResult.repair.skipped).toEqual([]);
        expect(repairResult.verify.ok).toBe(false);
        expect(
          repairResult.verify.damage.manifests.map((entry) => entry.relPath)
        ).toEqual([rel2]);
        // Direct transport: the delete is already applied on the friend.
        expect(await pathExists(SERVICES.lbPeer, packPath)).toBe(false);
        expect(await pathExists(SERVICES.lbPeer, indexPath)).toBe(false);
        await waitForHistoryDamage(
          lb,
          run2.id,
          (damage) => damage?.verifyRunId === repaired.id,
          `run 2 marker synced from repair ${repaired.id}`
        );

        // New backup uploads fresh chunks directly.
        const priorVerifyIds = await verifyRunIds(lb, config.id);
        const run3 = (await lb.runBackupToCompletion(config.id, {
          timeoutMs: RUN_TIMEOUT_MS,
          intervalMs: 100,
        })) as unknown as DedupHistoryEntry;
        expect(run3.status).toBe('success');
        expect(run3.mailboxPending ?? false).toBe(false);
        expect(run3.deliveryState).toBe('stored');
        const art3 = requirePeerArtifact(run3, 'run3');
        const manifest3 = (await readPeerManifest(SERVICES.lbPeer, art3.objectKey)).manifest;
        const newPacks = manifest3.packs.filter(
          (packId) => !manifest2.packs.includes(packId) && packId !== damagedPackId
        );
        expect(newPacks.length).toBeGreaterThanOrEqual(1);
        expect(Number(run3.transferredSize)).toBeGreaterThan(0);
        for (const packId of newPacks) {
          await requirePeerStoredFile(
            SERVICES.lbPeer,
            peerPackObjectKey(prefix, packId)
          );
        }

        const afterRunVerify = await waitForAfterRunVerify(lb, config.id, {
          excludeIds: priorVerifyIds,
        });
        expect(afterRunVerify.triggeredBy).toBe('after-run');
        expect(afterRunVerify.kind).toBe('verify');
        expect(afterRunVerify.status).toBe('ok');
        expect(afterRunVerify.errorMessage ?? null).toBeNull();
        for (const run of [run1, run2, run3]) {
          await waitForHistoryDamage(lb, run.id, (damage) => damage === null, `run ${run.id} clean`);
        }

        const healed = await verifyDirectObserved(lb, config.id, true);
        expect(healed.observed).not.toContain('waiting');
        expect(healed.detail.status).toBe('ok');
        const healedResult = healed.detail.result as VerifyResultPayload;
        expect(healedResult.ok).toBe(true);
        expect(healedResult.readData).toBe(true);
        expect(healedResult.errorCount).toBe(0);
        expect(healedResult.damage.packs).toEqual([]);
        expect(healedResult.damage.indexes).toEqual([]);
        expect(healedResult.damage.manifests).toEqual([]);

        // Direct restore downloads the packs without any recall.
        const restored = `/data/dv-bro-direct-restored-${id}`;
        cleanupPaths.push(restored);
        const restore = await lb.restore(run2.id, {
          targetPath: restored,
          allowRetarget: true,
        });
        expect(restore.success).toBe(true);
        compareManifests(
          before2,
          await manifest(SERVICES.lb, restored),
          `healed Bro direct run 2 restore ${restored}`
        );
        expect(before1.length).toBeGreaterThan(0);
      } finally {
        await setPeerTransportInLb(pair.lbSide.id, originalTransport).catch(() => undefined);
      }
      const restoredPair = await listPeers(lb);
      expect(
        restoredPair.peers.find((row) => row.id === pair.lbSide.id)?.transport
      ).toBe(originalTransport);
    },
    TEST_TIMEOUT_MS
  );
});
