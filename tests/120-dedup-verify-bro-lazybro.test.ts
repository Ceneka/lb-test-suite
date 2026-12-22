/**
 * 120 — dedup verify → repair against a real LazyBro client (`bro/`).
 *
 * - three versioned dedup runs are staged while LazyBro is stopped, then
 *   delivered and stored in `/share/objects/...` after it starts;
 * - with LazyBro stopped, a deep check stays `waiting`; cancelling that
 *   waiting check works (`failed`, `Cancelled by user`, pending checks
 *   dropped); a second deep check also waits, then finishes OK once LazyBro
 *   syncs;
 * - flipping one byte in the run-2 pack on LazyBro's disk (same size) makes a
 *   deep check report `peer-pack-corrupt` and mark only run 2/3;
 * - repair tombstones the damaged pack+index (LazyBro deletes them on sync),
 *   the next backup re-uploads the chunks, the after-run check clears the
 *   markers, deep verification is clean and the healed run restores
 *   byte-for-byte with whole-pack recalls.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { compareManifests } from '../src/lib/assert';
import {
  ensureAgeVault,
  peerBackupInput,
  syncNow,
  uniqueSuffix,
  type PeerInfo,
} from '../src/lib/bro';
import { writeRandomFile, type DedupHistoryEntry } from '../src/lib/dedup';
import {
  getHistoryWithDamage,
  getVerifyRun,
  isRepairResult,
  repairAndWait,
  verifyRunIds,
  waitForHistoryDamage,
  type RepairRunResult,
  type VerifyResultPayload,
} from '../src/lib/dedup-verify';
import {
  corruptPeerPack,
  driveLazyBroSyncUntil,
  lazyBroDrive,
  peerIndexName,
  peerIndexObjectKey,
  peerPackObjectKey,
  readLazyBroManifest,
  requirePeerArtifact,
  startVerifyAndWaitWaiting,
  waitForAfterRunVerifyWithDrive,
  waitForVerifyTerminalWithSync,
} from '../src/lib/dedup-verify-peer';
import { SERVICES, execInService, shQuote } from '../src/lib/env';
import { manifest, pathExists } from '../src/lib/fixtures';
import {
  ensureLazyBroStarted,
  lazyBroObjectPath,
  lazyBroStoredKeys,
  pairLazyBro,
  restoreFromLazyBroDedupWithRecall,
  startLazyBro,
  stopLazyBro,
  waitForLazyBroDelivery,
  withLazyBroLock,
} from '../src/lib/lazybro';
import { LbClient } from '../src/lib/lb';

const RUN_TIMEOUT_MS = 240_000;
const TEST_TIMEOUT_MS = 360_000;

let lb: LbClient;
let lazyPeer: PeerInfo;
const configIds: string[] = [];
const cleanupPaths: string[] = [];

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  await ensureAgeVault(lb);
  lazyPeer = await withLazyBroLock(async () => {
    await ensureLazyBroStarted();
    return pairLazyBro(lb);
  });
}, 180_000);

afterAll(async () => {
  for (const configId of configIds) {
    await lb.del(`/api/backups/${configId}`, { allowError: true }).catch(() => undefined);
  }
  for (const target of cleanupPaths) {
    await execInService(SERVICES.lb, `rm -rf ${shQuote(target)}`, {
      allowFailure: true,
    }).catch(() => undefined);
  }
  await withLazyBroLock(() => ensureLazyBroStarted()).catch(() => undefined);
}, TEST_TIMEOUT_MS);

describe('120 dedup verify/repair real LazyBro', () => {
  test(
    'waiting while stopped, cancel, detect corruption on its disk, repair, backup, heal and restore',
    async () => {
      const id = uniqueSuffix();
      const source = `/data/dv-bro-lazy-src-${id}`;
      const prefix = `dv-bro-lazy-${id}`;
      const configName = `dv-bro-lazy-${id}`;
      cleanupPaths.push(source);

      await withLazyBroLock(async () => {
        try {
          await writeRandomFile(SERVICES.lb, `${source}/base.bin`, 700 * 1024);
          const before1 = await manifest(SERVICES.lb, source);

          const config = await lb.createBackup({
            ...peerBackupInput({
              name: configName,
              sourcePath: source,
              destinationPath: prefix,
              destinationPeerId: lazyPeer.id,
              versioning: true,
              versionsToKeep: 10,
            }),
            enableDedup: true,
          });
          configIds.push(config.id);

          // Stage three runs while LazyBro is stopped, then deliver them.
          await stopLazyBro();
          const run1 = (await lb.runBackupToCompletion(config.id, {
            timeoutMs: RUN_TIMEOUT_MS,
            intervalMs: 100,
          })) as unknown as DedupHistoryEntry;
          expect(run1.status).toBe('success');
          expect(run1.mailboxPending).toBe(true);
          expect(run1.deliveryState).toBe('waiting');
          const art1 = requirePeerArtifact(run1, 'run1');

          await writeRandomFile(SERVICES.lb, `${source}/persist.bin`, 900 * 1024);
          const before2 = await manifest(SERVICES.lb, source);
          const run2 = (await lb.runBackupToCompletion(config.id, {
            timeoutMs: RUN_TIMEOUT_MS,
            intervalMs: 100,
          })) as unknown as DedupHistoryEntry;
          expect(run2.status).toBe('success');
          expect(run2.mailboxPending).toBe(true);
          expect(run2.deliveryState).toBe('waiting');
          const art2 = requirePeerArtifact(run2, 'run2');

          // Third run with no source changes reuses run 2's chunks, so both
          // manifests reference the run-2 pack (run 1 stays isolated).
          const before3 = before2;
          const run3 = (await lb.runBackupToCompletion(config.id, {
            timeoutMs: RUN_TIMEOUT_MS,
            intervalMs: 100,
          })) as unknown as DedupHistoryEntry;
          expect(run3.status).toBe('success');
          expect(run3.mailboxPending).toBe(true);
          expect(run3.deliveryState).toBe('waiting');
          const art3 = requirePeerArtifact(run3, 'run3');

          await startLazyBro();
          for (const run of [run1, run2, run3]) {
            const delivered = await waitForLazyBroDelivery({
              client: lb,
              historyId: run.id,
            });
            expect(delivered.mailboxPending).toBe(false);
            expect(delivered.deliveryState).toBe('stored');
            expect(delivered.deliveryError ?? null).toBeNull();
          }

          const manifest1 = (await readLazyBroManifest(art1.objectKey)).manifest;
          const manifest2 = (await readLazyBroManifest(art2.objectKey)).manifest;
          const manifest3 = (await readLazyBroManifest(art3.objectKey)).manifest;
          expect(manifest1.packs.length).toBeGreaterThanOrEqual(1);
          const packsAddedByRun2 = manifest2.packs.filter(
            (packId) => !manifest1.packs.includes(packId)
          );
          expect(packsAddedByRun2).toHaveLength(1);
          const damagedPackId = packsAddedByRun2[0]!;
          expect(manifest3.packs).toContain(damagedPackId);
          expect(manifest3.chunks.slice().sort()).toEqual(manifest2.chunks.slice().sort());

          const rel1 = art1.objectKey.slice(prefix.length + 1);
          const rel2 = art2.objectKey.slice(prefix.length + 1);
          const rel3 = art3.objectKey.slice(prefix.length + 1);

          const lazyDrive = lazyBroDrive();

          // --- With LazyBro stopped: deep check stays waiting and can cancel ---
          await stopLazyBro();
          const { verifyId: waitingId, waiting: waitingRow } =
            await startVerifyAndWaitWaiting(lb, config.id, true);
          expect(waitingRow.status).toBe('waiting');
          expect(waitingRow.endTime).toBeNull();
          expect(waitingRow.readData).toBe(true);
          expect(waitingRow.result).not.toBeNull();
          expect(waitingRow.logOutput ?? '').toContain(
            "Waiting for your friend's app to check"
          );
          // lb's syncNow is a no-op for LazyBro; the run must stay waiting.
          const syncNote = await syncNow(lb, lazyPeer.id);
          expect(syncNote.note ?? '').toMatch(/LazyBro/i);
          expect((await getVerifyRun(lb, waitingId)).status).toBe('waiting');

          const cancel = await lb.post<{ cancelled?: boolean }>(
            `/api/verifications/${waitingId}/cancel`
          );
          expect(cancel.status).toBe(200);
          expect(cancel.data.cancelled).toBe(true);
          const cancelled = await getVerifyRun(lb, waitingId);
          expect(cancelled.status).toBe('failed');
          expect(cancelled.errorMessage).toBe('Cancelled by user');
          expect(cancelled.endTime).not.toBeNull();
          const cancelAgain = await lb.post<{ error?: string }>(
            `/api/verifications/${waitingId}/cancel`,
            undefined,
            { allowError: true }
          );
          expect(cancelAgain.status).toBe(409);

          // A fresh deep check also waits until LazyBro syncs, then finishes OK.
          const { verifyId: deepId, waiting: deepWaiting } = await startVerifyAndWaitWaiting(
            lb,
            config.id,
            true
          );
          expect(deepWaiting.status).toBe('waiting');
          await startLazyBro();
          const deep = await waitForVerifyTerminalWithSync(lb, deepId, lazyDrive);
          expect(deep.status).toBe('ok');
          const deepResult = deep.result as VerifyResultPayload;
          expect(deepResult.ok).toBe(true);
          expect(deepResult.readData).toBe(true);
          expect(deepResult.errorCount).toBe(0);
          expect(deepResult.damage.packs).toEqual([]);
          expect(deepResult.damage.manifests).toEqual([]);

          // --- Corrupt the run-2 pack on LazyBro's disk (same size) -----------
          const packObjectKey = peerPackObjectKey(prefix, damagedPackId);
          const packPath = lazyBroObjectPath(packObjectKey);
          expect(await pathExists(SERVICES.lazybro, packPath)).toBe(true);
          const flip = await corruptPeerPack(SERVICES.lazybro, packPath);
          expect(flip.size).toBeGreaterThan(0);
          expect(await pathExists(SERVICES.lazybro, packPath)).toBe(true);

          const { verifyId: corruptId, waiting: corruptWaiting } =
            await startVerifyAndWaitWaiting(lb, config.id, true);
          expect(corruptWaiting.status).toBe('waiting');
          const corrupt = await waitForVerifyTerminalWithSync(lb, corruptId, lazyDrive);
          expect(corrupt.status).toBe('problems');
          const corruptResult = corrupt.result as VerifyResultPayload;
          expect(corruptResult.ok).toBe(false);
          expect(corruptResult.readData).toBe(true);
          expect(corruptResult.damage.packs).toContain(damagedPackId);
          expect(
            corruptResult.issues.some(
              (issue) =>
                issue.severity === 'error' &&
                issue.code === 'peer-pack-corrupt' &&
                issue.object === damagedPackId
            )
          ).toBe(true);
          const damagedRels = corruptResult.damage.manifests
            .map((entry) => entry.relPath)
            .sort();
          expect(damagedRels).toEqual([rel2, rel3].sort());
          for (const rel of [rel2, rel3]) {
            const entry = corruptResult.damage.manifests.find((item) => item.relPath === rel);
            expect(entry, `damage entry for ${rel}`).toBeDefined();
            expect(entry!.damagedChunks).toBeGreaterThan(0);
          }
          expect((await getHistoryWithDamage(lb, run1.id)).artifactDamage ?? null).toBeNull();
          for (const run of [run2, run3]) {
            const row = await getHistoryWithDamage(lb, run.id);
            expect(row.artifactDamage, `artifactDamage for run ${run.id}`).not.toBeNull();
            expect(row.artifactDamage!.verifyRunId).toBe(corruptId);
            expect(row.artifactDamage!.damagedChunks).toBeGreaterThan(0);
          }

          // --- Repair: tombstones applied on LazyBro sync ----------------------
          const indexObjectKey = peerIndexObjectKey(prefix, peerIndexName(damagedPackId));
          const indexPath = lazyBroObjectPath(indexObjectKey);
          expect(await pathExists(SERVICES.lazybro, indexPath)).toBe(true);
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

          await driveLazyBroSyncUntil({
            label: `LazyBro deleted retired pack ${damagedPackId} and its index`,
            condition: async () =>
              !(await pathExists(SERVICES.lazybro, packPath)) &&
              !(await pathExists(SERVICES.lazybro, indexPath)),
          });
          expect(await pathExists(SERVICES.lazybro, packPath)).toBe(false);
          expect(await pathExists(SERVICES.lazybro, indexPath)).toBe(false);
          const keysAfterRepair = await lazyBroStoredKeys(prefix);
          expect(keysAfterRepair).not.toContain(packObjectKey);
          expect(keysAfterRepair).not.toContain(indexObjectKey);

          await waitForHistoryDamage(
            lb,
            run2.id,
            (damage) => damage?.verifyRunId === repaired.id,
            `run 2 marker synced from repair ${repaired.id}`
          );

          // --- New backup re-uploads the chunks, delivered and healed ----------
          const priorVerifyIds = await verifyRunIds(lb, config.id);
          const run4 = (await lb.runBackupToCompletion(config.id, {
            timeoutMs: RUN_TIMEOUT_MS,
            intervalMs: 100,
          })) as unknown as DedupHistoryEntry;
          expect(run4.status).toBe('success');
          const art4 = requirePeerArtifact(run4, 'run4');
          const delivered4 = await waitForLazyBroDelivery({
            client: lb,
            historyId: run4.id,
          });
          expect(delivered4.mailboxPending).toBe(false);
          expect(delivered4.deliveryState).toBe('stored');
          const manifest4 = (await readLazyBroManifest(art4.objectKey)).manifest;
          const newPacks = manifest4.packs.filter(
            (packId) => !manifest3.packs.includes(packId) && packId !== damagedPackId
          );
          expect(newPacks.length).toBeGreaterThanOrEqual(1);
          expect(Number(run4.transferredSize)).toBeGreaterThan(0);
          for (const packId of newPacks) {
            const newPackPath = lazyBroObjectPath(peerPackObjectKey(prefix, packId));
            expect(await pathExists(SERVICES.lazybro, newPackPath)).toBe(true);
          }

          const afterRunVerify = await waitForAfterRunVerifyWithDrive(lb, config.id, {
            excludeIds: priorVerifyIds,
            drive: lazyDrive,
          });
          expect(afterRunVerify.triggeredBy).toBe('after-run');
          expect(afterRunVerify.kind).toBe('verify');
          expect(afterRunVerify.status).toBe('ok');
          for (const run of [run1, run2, run3, run4]) {
            await waitForHistoryDamage(
              lb,
              run.id,
              (damage) => damage === null,
              `run ${run.id} clean`
            );
          }

          // --- Deep verification clean, then byte-exact restore of run 2 ------
          const { verifyId: healedId, waiting: healedWaiting } =
            await startVerifyAndWaitWaiting(lb, config.id, true);
          expect(healedWaiting.status).toBe('waiting');
          const healed = await waitForVerifyTerminalWithSync(lb, healedId, lazyDrive);
          expect(healed.status).toBe('ok');
          const healedResult = healed.result as VerifyResultPayload;
          expect(healedResult.ok).toBe(true);
          expect(healedResult.readData).toBe(true);
          expect(healedResult.errorCount).toBe(0);
          expect(healedResult.damage.packs).toEqual([]);
          expect(healedResult.damage.indexes).toEqual([]);
          expect(healedResult.damage.manifests).toEqual([]);

          const restored = `/data/dv-bro-lazy-restored-${id}`;
          cleanupPaths.push(restored);
          const recall = await restoreFromLazyBroDedupWithRecall({
            client: lb,
            historyId: run2.id,
            targetPath: restored,
          });
          expect(recall.firstStatus).toBe(202);
          expect(recall.response.success).toBe(true);
          compareManifests(
            before2,
            await manifest(SERVICES.lb, restored),
            `healed LazyBro run 2 restore ${restored}`
          );
          expect(before1.length).toBeGreaterThan(0);
          expect(before3.length).toBeGreaterThan(0);
        } finally {
          await ensureLazyBroStarted().catch(() => undefined);
        }
      });
    },
    TEST_TIMEOUT_MS
  );
});
