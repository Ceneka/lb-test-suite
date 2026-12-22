/**
 * 118 — dedup verify → repair for a Bro Space mailbox destination (lb ↔
 * lb-peer): missing objects on the friend's disk.
 *
 * - two delivered dedup runs; deleting run 2's pack and run 1's index on the
 *   friend's disk is found by a QUICK check (existence/size only);
 * - repair re-uploads the missing index from the sender catalog (arrives on
 *   the friend after sync), forgets the missing pack (its catalog index is
 *   dropped; nothing is deleted on the friend) and marks only run 2;
 * - a new backup re-uploads the lost chunks into a fresh pack, the after-run
 *   check clears the markers, deep verification is clean and run 2 restores
 *   byte-for-byte.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { compareManifests } from '../src/lib/assert';
import {
  ensureAgeVault,
  ensureBroPairing,
  peerBackupInput,
  peerStoredFiles,
  sha256InService,
  uniqueSuffix,
  waitForDelivery,
  type BroPair,
} from '../src/lib/bro';
import {
  restoreFromPeerDedupWithRecall,
  writeRandomFile,
  type DedupHistoryEntry,
} from '../src/lib/dedup';
import {
  getHistoryWithDamage,
  isRepairResult,
  repairAndWait,
  verifyRunIds,
  waitForHistoryDamage,
  type RepairRunResult,
  type VerifyResultPayload,
} from '../src/lib/dedup-verify';
import {
  drivePeerSyncUntil,
  fileSha256InService,
  mailboxDrive,
  peerIndexName,
  peerIndexObjectKey,
  peerPackObjectKey,
  readPeerManifest,
  requirePeerArtifact,
  requirePeerStoredFile,
  stagedOnOriginGone,
  startVerifyAndWaitWaiting,
  waitForAfterRunVerifyWithDrive,
  waitForVerifyTerminalWithSync,
} from '../src/lib/dedup-verify-peer';
import { SERVICES, execInService, shQuote } from '../src/lib/env';
import { manifest, pathExists } from '../src/lib/fixtures';
import { LbClient } from '../src/lib/lb';

const RUN_TIMEOUT_MS = 240_000;
const TEST_TIMEOUT_MS = 360_000;

let lb: LbClient;
let peer: LbClient;
let pair: BroPair;
const configIds: string[] = [];
const cleanupPaths: string[] = [];

beforeAll(async () => {
  lb = await LbClient.create('lb');
  peer = await LbClient.create('lb-peer');
  await lb.bootstrap();
  await peer.bootstrap();
  await ensureAgeVault(lb);
  pair = await ensureBroPairing(lb, peer);
}, 120_000);

afterAll(async () => {
  for (const configId of configIds) {
    await lb.del(`/api/backups/${configId}`, { allowError: true }).catch(() => undefined);
  }
  for (const target of cleanupPaths) {
    await execInService(SERVICES.lb, `rm -rf ${shQuote(target)}`, {
      allowFailure: true,
    }).catch(() => undefined);
  }
}, TEST_TIMEOUT_MS);

describe('118 dedup verify/repair Bro Space missing objects', () => {
  test(
    'quick check finds a deleted pack and index; repair re-uploads the index, backup re-uploads the pack',
    async () => {
      const id = uniqueSuffix();
      const source = `/data/dv-bro-missing-src-${id}`;
      const prefix = `dv-bro-missing-${id}`;
      const configName = `dv-bro-missing-${id}`;
      const manifestName = `${configName}.tar.gz.chunks.json`;
      cleanupPaths.push(source);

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
      const art1 = requirePeerArtifact(run1, 'run1');
      await waitForDelivery({
        client: lb,
        peerClient: peer,
        friendPeerId: pair.peerSide.id,
        historyId: run1.id,
      });
      const manifest1 = (await readPeerManifest(SERVICES.lbPeer, art1.objectKey)).manifest;
      expect(manifest1.packs.length).toBeGreaterThanOrEqual(1);
      const healthyPackId = manifest1.packs[0]!;

      await writeRandomFile(SERVICES.lb, `${source}/persist.bin`, 900 * 1024);
      const before2 = await manifest(SERVICES.lb, source);
      const run2 = (await lb.runBackupToCompletion(config.id, {
        timeoutMs: RUN_TIMEOUT_MS,
        intervalMs: 100,
      })) as unknown as DedupHistoryEntry;
      expect(run2.status).toBe('success');
      const art2 = requirePeerArtifact(run2, 'run2');
      await waitForDelivery({
        client: lb,
        peerClient: peer,
        friendPeerId: pair.peerSide.id,
        historyId: run2.id,
      });
      const manifest2 = (await readPeerManifest(SERVICES.lbPeer, art2.objectKey)).manifest;
      const packsAddedByRun2 = manifest2.packs.filter(
        (packId) => !manifest1.packs.includes(packId)
      );
      expect(packsAddedByRun2).toHaveLength(1);
      const missingPackId = packsAddedByRun2[0]!;
      expect(manifest2.packs).toContain(healthyPackId);

      const rel1 = art1.objectKey.slice(prefix.length + 1);
      const rel2 = art2.objectKey.slice(prefix.length + 1);

      // Pick one healthy pack and delete another run's pack + this pack's index.
      const healthyPackObjectKey = peerPackObjectKey(prefix, healthyPackId);
      const healthyPackPath = await requirePeerStoredFile(
        SERVICES.lbPeer,
        healthyPackObjectKey
      );
      const healthyPackSha = await sha256InService(SERVICES.lbPeer, healthyPackPath);
      const missingPackObjectKey = peerPackObjectKey(prefix, missingPackId);
      const missingPackPath = await requirePeerStoredFile(
        SERVICES.lbPeer,
        missingPackObjectKey
      );
      const healthyIndexName = peerIndexName(healthyPackId);
      const healthyIndexObjectKey = peerIndexObjectKey(prefix, healthyIndexName);
      const healthyIndexPath = await requirePeerStoredFile(
        SERVICES.lbPeer,
        healthyIndexObjectKey
      );
      const originalIndexSha = await fileSha256InService(
        SERVICES.lbPeer,
        healthyIndexPath
      );
      const healthyIndexSize = Number(
        (
          await execInService(SERVICES.lbPeer, `stat -c %s ${shQuote(healthyIndexPath)}`)
        ).stdout.trim()
      );

      await execInService(
        SERVICES.lbPeer,
        `rm -f ${shQuote(missingPackPath)} ${shQuote(healthyIndexPath)}`
      );
      expect(await pathExists(SERVICES.lbPeer, missingPackPath)).toBe(false);
      expect(await pathExists(SERVICES.lbPeer, healthyIndexPath)).toBe(false);
      expect(await pathExists(SERVICES.lbPeer, healthyPackPath)).toBe(true);

      const friendSync = mailboxDrive(peer, pair.peerSide.id);

      // Quick check (existence/size only, no pack hashing) finds both.
      const { verifyId: quickId, waiting: quickWaiting } = await startVerifyAndWaitWaiting(
        lb,
        config.id,
        false
      );
      expect(quickWaiting.status).toBe('waiting');
      const quick = await waitForVerifyTerminalWithSync(lb, quickId, friendSync);
      expect(quick.status).toBe('problems');
      const quickResult = quick.result as VerifyResultPayload;
      expect(quickResult.ok).toBe(false);
      expect(quickResult.readData).toBe(false);
      expect(quickResult.damage.packs).toContain(missingPackId);
      expect(quickResult.damage.indexes).toContain(healthyIndexName);
      const errorIssues = quickResult.issues.filter((issue) => issue.severity === 'error');
      expect(errorIssues.some((issue) => issue.code === 'peer-pack-missing' && issue.object === missingPackId)).toBe(true);
      expect(
        errorIssues.some(
          (issue) => issue.code === 'peer-index-missing' && issue.object === healthyIndexName
        )
      ).toBe(true);
      const damagedRels = quickResult.damage.manifests.map((entry) => entry.relPath).sort();
      expect(damagedRels).toContain(rel2);
      expect(damagedRels).not.toContain(rel1);
      expect(
        quickResult.damage.manifests.find((entry) => entry.relPath === rel2)?.missingChunks
      ).toBeGreaterThan(0);

      expect((await getHistoryWithDamage(lb, run1.id)).artifactDamage ?? null).toBeNull();
      const damagedRun2 = await getHistoryWithDamage(lb, run2.id);
      expect(damagedRun2.artifactDamage).not.toBeNull();
      expect(damagedRun2.artifactDamage!.verifyRunId).toBe(quickId);
      expect(damagedRun2.artifactDamage!.missingChunks).toBeGreaterThan(0);

      // Repair: re-upload the healthy index from the catalog; forget the
      // missing pack's catalog index without deleting anything on the friend.
      const repaired = await repairAndWait(lb, config.id);
      expect(repaired.kind).toBe('repair');
      expect(repaired.status).toBe('problems');
      expect(isRepairResult(repaired.result)).toBe(true);
      const repairResult = repaired.result as RepairRunResult;
      expect(repairResult.repair.reuploadedIndexes).toContain(healthyIndexName);
      expect(repairResult.repair.retiredPacks).toContain(missingPackId);
      expect(repairResult.repair.retiredIndexes).toContain(peerIndexName(missingPackId));
      expect(repairResult.repair.skipped).toEqual([]);
      expect(repairResult.verify.ok).toBe(false);
      const repairDamagedRels = repairResult.verify.damage.manifests
        .map((entry) => entry.relPath)
        .sort();
      expect(repairDamagedRels).toContain(rel2);
      expect(repairDamagedRels).not.toContain(rel1);

      // Sync applies the staged index upload; healthy pack untouched and the
      // missing pack stays missing (it was already gone, no deletion queued).
      await drivePeerSyncUntil({
        peer,
        friendPeerId: pair.peerSide.id,
        label: `re-uploaded index ${healthyIndexName} on lb-peer`,
        condition: async () =>
          (await pathExists(SERVICES.lbPeer, healthyIndexPath)) &&
          (await stagedOnOriginGone(healthyIndexObjectKey)),
      });
      expect(await fileSha256InService(SERVICES.lbPeer, healthyIndexPath)).toBe(
        originalIndexSha
      );
      expect(
        Number(
          (
            await execInService(SERVICES.lbPeer, `stat -c %s ${shQuote(healthyIndexPath)}`)
          ).stdout.trim()
        )
      ).toBe(healthyIndexSize);
      expect(await pathExists(SERVICES.lbPeer, missingPackPath)).toBe(false);
      expect(await pathExists(SERVICES.lbPeer, healthyPackPath)).toBe(true);
      expect(await sha256InService(SERVICES.lbPeer, healthyPackPath)).toBe(healthyPackSha);

      await waitForHistoryDamage(
        lb,
        run2.id,
        (damage) => damage?.verifyRunId === repaired.id && damage.missingChunks > 0,
        `run 2 marker synced from repair ${repaired.id}`
      );

      // New backup uploads the lost chunks into a fresh pack, delivered to the friend.
      const priorVerifyIds = await verifyRunIds(lb, config.id);
      const run3 = (await lb.runBackupToCompletion(config.id, {
        timeoutMs: RUN_TIMEOUT_MS,
        intervalMs: 100,
      })) as unknown as DedupHistoryEntry;
      expect(run3.status).toBe('success');
      const art3 = requirePeerArtifact(run3, 'run3');
      const delivered3 = await waitForDelivery({
        client: lb,
        peerClient: peer,
        friendPeerId: pair.peerSide.id,
        historyId: run3.id,
      });
      expect(delivered3.mailboxPending).toBe(false);
      expect(delivered3.deliveryState).toBe('stored');
      const manifest3 = (await readPeerManifest(SERVICES.lbPeer, art3.objectKey)).manifest;
      const newPacks = manifest3.packs.filter(
        (packId) => !manifest2.packs.includes(packId) && packId !== missingPackId
      );
      expect(newPacks.length).toBeGreaterThanOrEqual(1);
      expect(Number(run3.transferredSize)).toBeGreaterThan(0);
      expect(manifest3.packs).not.toContain(missingPackId);
      for (const packId of newPacks) {
        const packPath = await requirePeerStoredFile(
          SERVICES.lbPeer,
          peerPackObjectKey(prefix, packId)
        );
        expect(await pathExists(SERVICES.lbPeer, packPath)).toBe(true);
      }

      const afterRunVerify = await waitForAfterRunVerifyWithDrive(lb, config.id, {
        excludeIds: priorVerifyIds,
        drive: friendSync,
      });
      expect(afterRunVerify.triggeredBy).toBe('after-run');
      expect(afterRunVerify.status).toBe('ok');
      for (const run of [run1, run2, run3]) {
        await waitForHistoryDamage(lb, run.id, (damage) => damage === null, `run ${run.id} clean`);
      }

      // Deep verification is clean again and the damaged run restores exactly.
      const { verifyId: deepId, waiting: deepWaiting } = await startVerifyAndWaitWaiting(
        lb,
        config.id,
        true
      );
      expect(deepWaiting.status).toBe('waiting');
      const deep = await waitForVerifyTerminalWithSync(lb, deepId, friendSync);
      expect(deep.status).toBe('ok');
      const deepResult = deep.result as VerifyResultPayload;
      expect(deepResult.ok).toBe(true);
      expect(deepResult.readData).toBe(true);
      expect(deepResult.errorCount).toBe(0);
      expect(deepResult.damage.packs).toEqual([]);
      expect(deepResult.damage.indexes).toEqual([]);
      expect(deepResult.damage.manifests).toEqual([]);
      // The index re-upload kept its exact bytes after the deep check.
      expect(await fileSha256InService(SERVICES.lbPeer, healthyIndexPath)).toBe(
        originalIndexSha
      );

      const restored = `/data/dv-bro-missing-restored-${id}`;
      cleanupPaths.push(restored);
      const recall = await restoreFromPeerDedupWithRecall({
        client: lb,
        peerClient: peer,
        friendPeerId: pair.peerSide.id,
        historyId: run2.id,
        targetPath: restored,
      });
      expect(recall.response.success).toBe(true);
      compareManifests(
        before2,
        await manifest(SERVICES.lb, restored),
        `healed Bro missing run 2 restore ${restored}`
      );
      expect((await peerStoredFiles(SERVICES.lbPeer, missingPackObjectKey)).length).toBe(0);
      expect(before1.length).toBeGreaterThan(0);
    },
    TEST_TIMEOUT_MS
  );
});
