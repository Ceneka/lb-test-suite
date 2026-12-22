/**
 * 117 — dedup verify → repair for a Bro Space mailbox destination (lb ↔
 * lb-peer): a same-size pack byte flip on the friend's disk.
 *
 * - three versioned dedup runs delivered to the friend; a deep check starts
 *   and stays `waiting` until lb-peer syncs, then reports OK;
 * - flipping one byte in the run-2 pack on lb-peer's disk is found by a deep
 *   check (again waiting first): `peer-pack-corrupt`, the pack in `damage`,
 *   affected manifests only (run 1 untouched), `artifactDamage` only on run 2
 *   and run 3;
 * - repair retires the damaged pack+index on the friend (mailbox tombstones
 *   applied on sync) and the next backup re-uploads the chunks;
 * - the automatic after-run verification clears the markers, a deep check is
 *   clean and the previously damaged run 2 restores byte-for-byte.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { compareManifests } from '../src/lib/assert';
import {
  ensureAgeVault,
  ensureBroPairing,
  peerBackupInput,
  peerStoredFiles,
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
  getVerifySummary,
  isRepairResult,
  repairAndWait,
  verifyRunIds,
  waitForHistoryDamage,
  type RepairRunResult,
  type VerifyResultPayload,
} from '../src/lib/dedup-verify';
import {
  corruptPeerPack,
  drivePeerSyncUntil,
  mailboxDrive,
  peerIndexName,
  peerIndexObjectKey,
  peerPackObjectKey,
  readPeerManifest,
  requirePeerArtifact,
  requirePeerStoredFile,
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

describe('117 dedup verify/repair Bro Space mailbox', () => {
  test(
    'pack byte flip on the friend is detected after waiting, repaired, healed and restored',
    async () => {
      const id = uniqueSuffix();
      const source = `/data/dv-bro-mail-src-${id}`;
      const prefix = `dv-bro-mail-${id}`;
      const configName = `dv-bro-mail-${id}`;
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
      expect(art1.peerId).toBe(pair.lbSide.id);
      expect(art1.objectKey.endsWith(`/${manifestName}`)).toBe(true);
      const delivered1 = await waitForDelivery({
        client: lb,
        peerClient: peer,
        friendPeerId: pair.peerSide.id,
        historyId: run1.id,
      });
      expect(delivered1.mailboxPending).toBe(false);
      expect(delivered1.deliveryState).toBe('stored');
      const manifest1 = (await readPeerManifest(SERVICES.lbPeer, art1.objectKey)).manifest;
      expect(manifest1.encryption).toBe('age');
      expect(manifest1.packs.length).toBeGreaterThanOrEqual(1);

      await writeRandomFile(SERVICES.lb, `${source}/persist.bin`, 900 * 1024);
      const before2 = await manifest(SERVICES.lb, source);
      const run2 = (await lb.runBackupToCompletion(config.id, {
        timeoutMs: RUN_TIMEOUT_MS,
        intervalMs: 100,
      })) as unknown as DedupHistoryEntry;
      expect(run2.status).toBe('success');
      await waitForDelivery({
        client: lb,
        peerClient: peer,
        friendPeerId: pair.peerSide.id,
        historyId: run2.id,
      });
      const art2 = requirePeerArtifact(run2, 'run2');
      const manifest2 = (await readPeerManifest(SERVICES.lbPeer, art2.objectKey)).manifest;
      const packsAddedByRun2 = manifest2.packs.filter(
        (packId) => !manifest1.packs.includes(packId)
      );
      expect(packsAddedByRun2).toHaveLength(1);
      const damagedPackId = packsAddedByRun2[0]!;

      // Third run with no source changes reuses the exact chunks of run 2, so
      // its manifest also references the run-2 pack (both runs are affected
      // when that pack is damaged later, run 1 stays clean).
      const before3 = before2;
      const run3 = (await lb.runBackupToCompletion(config.id, {
        timeoutMs: RUN_TIMEOUT_MS,
        intervalMs: 100,
      })) as unknown as DedupHistoryEntry;
      expect(run3.status).toBe('success');
      await waitForDelivery({
        client: lb,
        peerClient: peer,
        friendPeerId: pair.peerSide.id,
        historyId: run3.id,
      });
      const art3 = requirePeerArtifact(run3, 'run3');
      const manifest3 = (await readPeerManifest(SERVICES.lbPeer, art3.objectKey)).manifest;
      expect(manifest3.packs).toContain(damagedPackId);
      expect(manifest3.chunks.slice().sort()).toEqual(manifest2.chunks.slice().sort());

      const rel1 = art1.objectKey.slice(prefix.length + 1);
      const rel2 = art2.objectKey.slice(prefix.length + 1);
      const rel3 = art3.objectKey.slice(prefix.length + 1);

      const friendSync = mailboxDrive(peer, pair.peerSide.id);

      // Baseline deep check: must pass through `waiting`, then finish OK.
      const { verifyId: baselineId, waiting: baselineWaiting } =
        await startVerifyAndWaitWaiting(lb, config.id, true);
      expect(baselineWaiting.status).toBe('waiting');
      expect(baselineWaiting.endTime).toBeNull();
      expect(baselineWaiting.readData).toBe(true);
      expect(baselineWaiting.result).not.toBeNull();
      expect(baselineWaiting.logOutput ?? '').toContain(
        "Waiting for your friend's app to check"
      );
      const waitingSummary = await getVerifySummary(lb, config.id);
      expect(waitingSummary.running?.id).toBe(baselineId);
      expect(waitingSummary.running?.status).toBe('waiting');
      const baseline = await waitForVerifyTerminalWithSync(lb, baselineId, friendSync);
      expect(baseline.status).toBe('ok');
      const baselineResult = baseline.result as VerifyResultPayload;
      expect(baselineResult.ok).toBe(true);
      expect(baselineResult.readData).toBe(true);
      expect(baselineResult.damage.packs).toEqual([]);
      expect(baselineResult.damage.manifests).toEqual([]);

      // Flip one byte inside the run-2 pack on lb-peer's disk, same size.
      const packObjectKey = peerPackObjectKey(prefix, damagedPackId);
      const packPath = await requirePeerStoredFile(SERVICES.lbPeer, packObjectKey);
      const flip = await corruptPeerPack(SERVICES.lbPeer, packPath);
      expect(flip.size).toBeGreaterThan(0);
      expect(await pathExists(SERVICES.lbPeer, packPath)).toBe(true);

      // Deep check: waits for the friend, then reports the corrupt pack.
      const { verifyId: deepId, waiting: deepWaiting } = await startVerifyAndWaitWaiting(
        lb,
        config.id,
        true
      );
      expect(deepWaiting.status).toBe('waiting');
      expect(deepWaiting.result).not.toBeNull();
      const deep = await waitForVerifyTerminalWithSync(lb, deepId, friendSync);
      expect(deep.status).toBe('problems');
      const deepResult = deep.result as VerifyResultPayload;
      expect(deepResult.ok).toBe(false);
      expect(deepResult.readData).toBe(true);
      expect(deepResult.damage.packs).toContain(damagedPackId);
      const errorIssues = deepResult.issues.filter((issue) => issue.severity === 'error');
      expect(errorIssues.map((issue) => issue.code)).toContain('peer-pack-corrupt');
      expect(errorIssues.find((issue) => issue.code === 'peer-pack-corrupt')?.object).toBe(
        damagedPackId
      );
      const damagedRels = deepResult.damage.manifests.map((entry) => entry.relPath).sort();
      expect(damagedRels).toEqual([rel2, rel3].sort());
      for (const rel of [rel2, rel3]) {
        const entry = deepResult.damage.manifests.find((item) => item.relPath === rel);
        expect(entry, `damage entry for ${rel}`).toBeDefined();
        expect(entry!.damagedChunks).toBeGreaterThan(0);
      }

      expect((await getHistoryWithDamage(lb, run1.id)).artifactDamage ?? null).toBeNull();
      for (const run of [run2, run3]) {
        const row = await getHistoryWithDamage(lb, run.id);
        expect(row.artifactDamage, `artifactDamage for run ${run.id}`).not.toBeNull();
        expect(row.artifactDamage!.verifyRunId).toBe(deepId);
        expect(row.artifactDamage!.damagedChunks).toBeGreaterThan(0);
      }

      // Repair retires the damaged pack+index from the catalog and tombstones
      // both on the friend; sync applies the deletes.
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
        repairResult.verify.damage.manifests.map((entry) => entry.relPath).sort()
      ).toEqual([rel2, rel3].sort());

      await drivePeerSyncUntil({
        peer,
        friendPeerId: pair.peerSide.id,
        label: `retired pack ${damagedPackId} and its index removed on lb-peer`,
        condition: async () =>
          !(await pathExists(SERVICES.lbPeer, packPath)) &&
          !(await pathExists(SERVICES.lbPeer, indexPath)),
      });
      expect((await peerStoredFiles(SERVICES.lbPeer, packObjectKey)).length).toBe(0);
      expect((await peerStoredFiles(SERVICES.lbPeer, indexObjectKey)).length).toBe(0);

      await waitForHistoryDamage(
        lb,
        run2.id,
        (damage) => damage?.verifyRunId === repaired.id,
        `run 2 marker synced from repair ${repaired.id}`
      );

      // New backup re-uploads the lost chunks and is delivered to the friend.
      const priorVerifyIds = await verifyRunIds(lb, config.id);
      const run4 = (await lb.runBackupToCompletion(config.id, {
        timeoutMs: RUN_TIMEOUT_MS,
        intervalMs: 100,
      })) as unknown as DedupHistoryEntry;
      expect(run4.status).toBe('success');
      const art4 = requirePeerArtifact(run4, 'run4');
      const delivered4 = await waitForDelivery({
        client: lb,
        peerClient: peer,
        friendPeerId: pair.peerSide.id,
        historyId: run4.id,
      });
      expect(delivered4.mailboxPending).toBe(false);
      expect(delivered4.deliveryState).toBe('stored');
      const manifest4 = (await readPeerManifest(SERVICES.lbPeer, art4.objectKey)).manifest;
      const newPacks = manifest4.packs.filter(
        (packId) => !manifest3.packs.includes(packId) && packId !== damagedPackId
      );
      expect(newPacks.length).toBeGreaterThanOrEqual(1);
      expect(Number(run4.transferredSize)).toBeGreaterThan(0);

      const afterRunVerify = await waitForAfterRunVerifyWithDrive(lb, config.id, {
        excludeIds: priorVerifyIds,
        drive: friendSync,
      });
      expect(afterRunVerify.triggeredBy).toBe('after-run');
      expect(afterRunVerify.kind).toBe('verify');
      expect(afterRunVerify.status).toBe('ok');

      for (const run of [run1, run2, run3, run4]) {
        await waitForHistoryDamage(lb, run.id, (damage) => damage === null, `run ${run.id} clean`);
      }

      // Deep verification is clean again (through waiting) and run 2 restores.
      const { verifyId: healedId, waiting: healedWaiting } = await startVerifyAndWaitWaiting(
        lb,
        config.id,
        true
      );
      expect(healedWaiting.status).toBe('waiting');
      const healed = await waitForVerifyTerminalWithSync(lb, healedId, friendSync);
      expect(healed.status).toBe('ok');
      const healedResult = healed.result as VerifyResultPayload;
      expect(healedResult.ok).toBe(true);
      expect(healedResult.readData).toBe(true);
      expect(healedResult.errorCount).toBe(0);
      expect(healedResult.damage.packs).toEqual([]);
      expect(healedResult.damage.indexes).toEqual([]);
      expect(healedResult.damage.manifests).toEqual([]);

      const restored = `/data/dv-bro-mail-restored-${id}`;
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
        `healed Bro mailbox run 2 restore ${restored}`
      );
      expect(before1.length).toBeGreaterThan(0);
      expect(before3.length).toBeGreaterThan(0);
    },
    TEST_TIMEOUT_MS
  );
});
