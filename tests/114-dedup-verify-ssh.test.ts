/**
 * 114 — verify → repair cycle for a deduplicated backup on an SSH destination
 * (short version of the local scenario).
 *
 * Two versioned runs land on ssh-a; a byte flip in the run-2 pack is invisible
 * to a quick check, found by a deep check (only run 2 is marked damaged), the
 * damaged run cannot be restored, repair retires the pack/index, a new backup
 * re-uploads the chunk, the after-run check clears the marker, deep verification
 * is clean and the healed run restores byte-for-byte.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { compareManifests } from '../src/lib/assert';
import { CHUNK_STORE_DIR, localPathDedupInput, readChunkManifest, writeRandomFile } from '../src/lib/dedup';
import {
  corruptPackChunk,
  getHistoryWithDamage,
  isRepairResult,
  manifestRelPath,
  repairAndWait,
  verifyAndWait,
  verifyPayloadOf,
  verifyRunIds,
  waitForAfterRunVerify,
  waitForHistoryDamage,
  type VerifyResultPayload,
} from '../src/lib/dedup-verify';
import { SERVICES, execInService, shQuote } from '../src/lib/env';
import { manifest, pathExists } from '../src/lib/fixtures';
import { LbClient } from '../src/lib/lb';
import {
  artifactPathOf,
  createRootServer,
  RUN_TIMEOUT_MS,
  TEST_TIMEOUT_MS,
  uniqueSuffix,
} from '../src/lib/server-paths';

let lb: LbClient;
let sshServerId = '';
let sshKeyId = '';
const configIds: string[] = [];
const cleanup: Array<{ service: string; path: string }> = [];

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  const server = await createRootServer(lb, SERVICES.sshA, 'dv-ssh');
  sshServerId = server.serverId;
  sshKeyId = server.keyId;
}, 180_000);

afterAll(async () => {
  for (const configId of configIds) {
    await lb.del(`/api/backups/${configId}`, { allowError: true }).catch(() => undefined);
  }
  if (sshServerId) {
    await lb.del(`/api/servers/${sshServerId}`, { allowError: true }).catch(() => undefined);
  }
  if (sshKeyId) {
    await lb.del(`/api/ssh-keys/${sshKeyId}`, { allowError: true }).catch(() => undefined);
  }
  for (const entry of cleanup) {
    await execInService(entry.service, `rm -rf ${shQuote(entry.path)}`, {
      allowFailure: true,
    }).catch(() => undefined);
  }
}, TEST_TIMEOUT_MS);

describe('114 dedup verify/repair SSH destination', () => {
  test(
    'byte flip on an SSH pack is detected, repaired and healed by a new backup',
    async () => {
      const id = uniqueSuffix();
      const source = `/data/dv-ssh-src-${id}`;
      const destination = `/data/dv-ssh-dst-${id}`;
      const configName = `dv-ssh-${id}`;
      const manifestName = `${configName}.tar.gz.chunks.json`;
      cleanup.push({ service: SERVICES.sshA, path: destination });
      cleanup.push({ service: SERVICES.lb, path: source });

      await writeRandomFile(SERVICES.lb, `${source}/base.bin`, 512 * 1024);
      const before1 = await manifest(SERVICES.lb, source);
      const config = await lb.createBackup({
        ...localPathDedupInput({
          name: configName,
          sourcePath: source,
          destinationPath: destination,
          enableVersioning: true,
          versionsToKeep: 10,
        }),
        destinationKind: 'server',
        destinationServerId: sshServerId,
      });
      configIds.push(config.id);

      const run1 = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run1.status).toBe('success');
      const artifact1 = artifactPathOf(run1);
      expect(artifact1.startsWith(`${destination}/`)).toBe(true);
      expect(artifact1.endsWith(`/${manifestName}`)).toBe(true);
      expect(await pathExists(SERVICES.sshA, artifact1)).toBe(true);
      const manifest1 = await readChunkManifest(SERVICES.sshA, artifact1);

      await writeRandomFile(SERVICES.lb, `${source}/persist.bin`, 1024 * 1024);
      const before2 = await manifest(SERVICES.lb, source);
      const run2 = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run2.status).toBe('success');
      const artifact2 = artifactPathOf(run2);
      const manifest2 = await readChunkManifest(SERVICES.sshA, artifact2);
      const addedPacks = manifest2.packs.filter((packId) => !manifest1.packs.includes(packId));
      expect(addedPacks).toHaveLength(1);
      const damagedPackId = addedPacks[0]!;
      const rel1 = manifestRelPath(artifact1, destination);
      const rel2 = manifestRelPath(artifact2, destination);

      const clean = await verifyAndWait(lb, config.id, true);
      expect(clean.status).toBe('ok');
      expect((clean.result as VerifyResultPayload).ok).toBe(true);

      // Flip a byte inside a chunk blob of the run-2 pack on ssh-a.
      const corrupt = await corruptPackChunk(SERVICES.sshA, destination, damagedPackId);
      expect(corrupt.size).toBeGreaterThan(0);

      // Quick checks do not read pack bytes: the same-size flip is invisible.
      const blindQuick = await verifyAndWait(lb, config.id, false);
      expect(blindQuick.status).toBe('ok');
      expect((blindQuick.result as VerifyResultPayload).damage.packs).toEqual([]);

      const deep = await verifyAndWait(lb, config.id, true);
      expect(deep.status).toBe('problems');
      const deepResult = deep.result as VerifyResultPayload;
      expect(deepResult.ok).toBe(false);
      expect(deepResult.damage.packs).toContain(damagedPackId);
      expect(
        deepResult.issues.some(
          (issue) => issue.severity === 'error' && issue.code === 'pack-corrupt'
        )
      ).toBe(true);
      const damagedRels = deepResult.damage.manifests.map((entry) => entry.relPath);
      expect(damagedRels).toContain(rel2);
      expect(damagedRels).not.toContain(rel1);

      expect((await getHistoryWithDamage(lb, run1.id)).artifactDamage ?? null).toBeNull();
      const damagedRow = await getHistoryWithDamage(lb, run2.id);
      expect(damagedRow.artifactDamage).not.toBeNull();
      expect(damagedRow.artifactDamage!.verifyRunId).toBe(deep.id);
      expect(damagedRow.artifactDamage!.damagedChunks).toBeGreaterThan(0);
      expect(before1.length).toBeGreaterThan(0);

      // Restoring the damaged run fails cleanly and creates no target.
      const failedTarget = `/data/dv-ssh-bad-restore-${id}`;
      cleanup.push({ service: SERVICES.lb, path: failedTarget });
      const failedRestore = await lb.post<{ error?: string }>(
        `/api/history/${run2.id}/restore?wait=1`,
        { confirm: true, allowRetarget: true, targetPath: failedTarget },
        { allowError: true }
      );
      expect(failedRestore.status).toBeGreaterThanOrEqual(400);
      expect(String(failedRestore.data.error ?? failedRestore.text)).toMatch(
        /chunk|pack.*(corrupt|integrity)|integrity|corrupted/i
      );
      expect(await pathExists(SERVICES.lb, failedTarget)).toBe(false);

      // Repair retires the damaged pack index and salvages healthy chunks.
      const repaired = await repairAndWait(lb, config.id);
      expect(repaired.status).toBe('problems');
      expect(isRepairResult(repaired.result)).toBe(true);
      const repairResult = repaired.result as {
        repair: {
          retiredPacks: string[];
          retiredIndexes: string[];
          salvagedChunks: number;
          lostChunks: number;
          skipped: Array<{ object: string; reason: string }>;
        };
        verify: VerifyResultPayload;
      };
      expect(repairResult.repair.retiredPacks).toContain(damagedPackId);
      expect(repairResult.repair.retiredIndexes).toContain(`${damagedPackId}.idx`);
      expect(repairResult.repair.salvagedChunks).toBeGreaterThanOrEqual(1);
      expect(repairResult.repair.lostChunks).toBeGreaterThanOrEqual(1);
      expect(repairResult.repair.skipped).toEqual([]);
      expect(
        await pathExists(
          SERVICES.sshA,
          `${destination}/${CHUNK_STORE_DIR}/index/${damagedPackId}.idx`
        )
      ).toBe(false);
      expect(verifyPayloadOf(repaired.result)!.damage.manifests.map((m) => m.relPath)).toContain(rel2);

      await waitForHistoryDamage(
        lb,
        run2.id,
        (damage) => damage?.verifyRunId === repaired.id,
        `run 2 damage marker synced from repair ${repaired.id}`
      );

      // New backup re-uploads the missing chunk; after-run verification heals run 2.
      const priorVerifyIds = await verifyRunIds(lb, config.id);
      const run3 = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run3.status).toBe('success');
      const artifact3 = artifactPathOf(run3);
      const manifest3 = await readChunkManifest(SERVICES.sshA, artifact3);
      expect(manifest3.packs.some((packId) => !manifest2.packs.includes(packId))).toBe(true);
      expect(Number(run3.transferredSize)).toBeGreaterThan(0);

      const afterRunVerify = await waitForAfterRunVerify(lb, config.id, {
        excludeIds: priorVerifyIds,
      });
      expect(afterRunVerify.status).toBe('ok');
      await waitForHistoryDamage(
        lb,
        run2.id,
        (damage) => damage === null,
        'run 2 damage cleared after new backup'
      );

      const healed = await verifyAndWait(lb, config.id, true);
      expect(healed.status).toBe('ok');
      const healedResult = healed.result as VerifyResultPayload;
      expect(healedResult.errorCount).toBe(0);
      expect(healedResult.damage.packs).toEqual([]);
      expect(healedResult.damage.manifests).toEqual([]);

      const restored = `/data/dv-ssh-restored-${id}`;
      cleanup.push({ service: SERVICES.lb, path: restored });
      const restore = await lb.restore(run2.id, { targetPath: restored, allowRetarget: true });
      expect(restore.success).toBe(true);
      compareManifests(
        before2,
        await manifest(SERVICES.lb, restored),
        `SSH healed run 2 restore ${restored}`
      );
    },
    TEST_TIMEOUT_MS
  );
});
