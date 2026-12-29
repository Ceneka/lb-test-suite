/**
 * 112 — verify → repair cycle for a deduplicated backup on a local destination
 * (no encryption, versioned runs).
 *
 * Part 1 (healable damage):
 * - three runs with changing random files; a deep check is clean;
 * - flipping one byte in the middle of a pack (same size) is invisible to a
 *   quick check (asserted: quick reports OK because it reads no pack bytes)
 *   and a deep check reports `problems`, marks only the affected runs
 *   (`artifactDamage`), and sends the `backup.verify_failed` webhook once;
 * - a later quick check re-reads the damaged pack and stays `problems` without
 *   sending a duplicate webhook;
 * - restoring a damaged run fails with a clear chunk/pack message and leaves
 *   no target directory behind;
 * - repair retires the damaged pack/index, the next backup re-uploads the
 *   missing chunk, the automatic after-run check clears the damaged markers,
 *   a deep check is clean again and the previously damaged run restores
 *   byte-for-byte.
 *
 * Part 2 (data gone from the source):
 * - a separate config whose damaged run references a chunk that no longer
 *   exists in the source stays marked `Damaged` after repair + a new backup
 *   (its deep check keeps reporting the missing chunk).
 *
 * Part 3 (read_only token permissions):
 * - a `read_only` token may run a quick verification (triggeredBy = token
 *   name, detail readable via GET /api/verifications/:id), while a deep
 *   verification and repair are 403.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  bearerRequest,
  mintApiToken,
  restoreSettings,
  setSettings,
  snapshotSettings,
  waitForWebhookReceiver,
  waitForWebhookRequest,
  webhookUrl,
  readWebhookRequests,
  type SettingsSnapshot,
} from '../src/lib/auth-notify';
import { compareManifests } from '../src/lib/assert';
import { CHUNK_STORE_DIR, localPathDedupInput, readChunkManifest, writeRandomFile } from '../src/lib/dedup';
import {
  corruptPackChunk,
  manifestRelPath,
  repairAndWait,
  verifyAndWait,
  verifyRunIds,
  verifyPayloadOf,
  waitForAfterRunVerify,
  waitForHistoryDamage,
  getHistoryWithDamage,
  isRepairResult,
  type VerifyResultPayload,
  type VerifyRunDetail,
} from '../src/lib/dedup-verify';
import { LB_PASSWORD, SERVICES, execInService, shQuote } from '../src/lib/env';
import { manifest, pathExists } from '../src/lib/fixtures';
import { LbClient, type HistoryEntry } from '../src/lib/lb';
import {
  artifactPathOf,
  RUN_TIMEOUT_MS,
  TEST_TIMEOUT_MS,
  uniqueSuffix,
} from '../src/lib/local-semantics';

const WEBHOOK_KEYS = [
  'failureWebhookUrl',
  'failureWebhookMethod',
  'failureWebhookHeaders',
  'failureWebhookBody',
] as const;

let lb: LbClient;
let previousSettings: SettingsSnapshot;
const configIds: string[] = [];

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  previousSettings = await snapshotSettings(lb, WEBHOOK_KEYS);
  await waitForWebhookReceiver();
}, 120_000);

afterAll(async () => {
  for (const configId of configIds) {
    await lb.del(`/api/backups/${configId}`, { allowError: true }).catch(() => undefined);
  }
  await restoreSettings(lb, previousSettings).catch(() => undefined);
}, TEST_TIMEOUT_MS);

describe('112 dedup verify/repair local', () => {
  test(
    'quick misses a flipped pack byte, deep finds it, repair + backup heals the run',
    async () => {
      const id = uniqueSuffix();
      const source = `/data/dv-local-src-${id}`;
      const destination = `/backups/dv-local-dst-${id}`;
      const configName = `dv-local-${id}`;
      const manifestName = `${configName}.tar.gz.chunks.json`;

      await writeRandomFile(SERVICES.lb, `${source}/base.bin`, 512 * 1024);
      const before1 = await manifest(SERVICES.lb, source);
      const config = await lb.createBackup(
        localPathDedupInput({
          name: configName,
          sourcePath: source,
          destinationPath: destination,
          enableVersioning: true,
          versionsToKeep: 10,
        })
      );
      configIds.push(config.id);

      const run1 = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run1.status).toBe('success');
      const artifact1 = artifactPathOf(run1);
      expect(artifact1.endsWith(`/${manifestName}`)).toBe(true);
      const manifest1 = await readChunkManifest(SERVICES.lb, artifact1);

      await writeRandomFile(SERVICES.lb, `${source}/persist.bin`, 1024 * 1024);
      const before2 = await manifest(SERVICES.lb, source);
      const run2 = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run2.status).toBe('success');
      const artifact2 = artifactPathOf(run2);
      const manifest2 = await readChunkManifest(SERVICES.lb, artifact2);
      const packsAddedByRun2 = manifest2.packs.filter((packId) => !manifest1.packs.includes(packId));
      expect(packsAddedByRun2).toHaveLength(1);
      const damagedPackId = packsAddedByRun2[0]!;

      // Run 3 adds another file and reuses the run-2 pack's chunks, so corrupting
      // that pack damages both run 2 and run 3 but not run 1.
      await writeRandomFile(SERVICES.lb, `${source}/later.bin`, 512 * 1024);
      const before3 = await manifest(SERVICES.lb, source);
      const run3 = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run3.status).toBe('success');
      const artifact3 = artifactPathOf(run3);
      const manifest3 = await readChunkManifest(SERVICES.lb, artifact3);
      expect(manifest3.packs).toContain(damagedPackId);

      const rel1 = manifestRelPath(artifact1, destination);
      const rel2 = manifestRelPath(artifact2, destination);
      const rel3 = manifestRelPath(artifact3, destination);

      // Baseline deep check is clean.
      const cleanDeep = await verifyAndWait(lb, config.id, true);
      expect(cleanDeep.status).toBe('ok');
      const cleanResult = cleanDeep.result as VerifyResultPayload;
      expect(cleanResult.ok).toBe(true);
      expect(cleanResult.readData).toBe(true);
      expect(cleanResult.errorCount).toBe(0);
      expect(cleanResult.damage.packs).toEqual([]);
      expect(cleanResult.damage.manifests).toEqual([]);

      // Flip a byte inside the largest chunk of the run-2 pack, keeping its size.
      const corrupt = await corruptPackChunk(SERVICES.lb, destination, damagedPackId);
      expect(corrupt.size).toBeGreaterThan(0);
      expect(
        await pathExists(SERVICES.lb, `${destination}/${CHUNK_STORE_DIR}/packs/${damagedPackId}.pack`)
      ).toBe(true);

      // Expected limitation: a quick check reads metadata/indexes only and does
      // not see a same-size byte flip inside a pack.
      const blindQuick = await verifyAndWait(lb, config.id, false);
      expect(blindQuick.status).toBe('ok');
      const blindResult = blindQuick.result as VerifyResultPayload;
      expect(blindResult.readData).toBe(false);
      expect(blindResult.ok).toBe(true);
      expect(blindResult.damage.packs).toEqual([]);
      expect(blindResult.damage.manifests).toEqual([]);

      // Configure the failure webhook (unique path) and run the deep check.
      const hookPath = `/verify-local-${id}`;
      const hookUrl = await webhookUrl(hookPath);
      await setSettings(lb, {
        failureWebhookUrl: hookUrl,
        failureWebhookMethod: 'POST',
        failureWebhookHeaders: JSON.stringify({
          'X-LBT-Event': '{{event}}',
          'X-LBT-History': '{{historyId}}',
        }),
        // Empty body: LazyBackup sends the default JSON payload (escaped).
        failureWebhookBody: '',
      });

      try {
        const deepBad = await verifyAndWait(lb, config.id, true);
        expect(deepBad.status).toBe('problems');
        const deepResult = deepBad.result as VerifyResultPayload;
        expect(deepResult.ok).toBe(false);
        expect(deepResult.errorCount).toBeGreaterThan(0);
        expect(deepResult.damage.packs).toContain(damagedPackId);
        const errorIssues = deepResult.issues.filter((issue) => issue.severity === 'error');
        expect(errorIssues.map((issue) => issue.code)).toContain('pack-corrupt');
        expect(errorIssues.find((issue) => issue.code === 'pack-corrupt')?.object).toBe(damagedPackId);

        const damagedRelPaths = deepResult.damage.manifests.map((entry) => entry.relPath).sort();
        expect(damagedRelPaths).toContain(rel2);
        expect(damagedRelPaths).toContain(rel3);
        expect(damagedRelPaths).not.toContain(rel1);
        for (const relPath of [rel2, rel3]) {
          const entry = deepResult.damage.manifests.find((item) => item.relPath === relPath);
          expect(entry, `damage entry for ${relPath}`).toBeDefined();
          expect(entry!.damagedChunks).toBeGreaterThan(0);
        }

        // Only the runs whose manifests reference the damaged chunk are marked.
        const run1Row = await getHistoryWithDamage(lb, run1.id);
        expect(run1Row.artifactDamage ?? null).toBeNull();
        for (const run of [run2, run3]) {
          const row = await getHistoryWithDamage(lb, run.id);
          expect(row.artifactDamage, `artifactDamage for run ${run.id}`).not.toBeNull();
          expect(row.artifactDamage!.verifyRunId).toBe(deepBad.id);
          expect(row.artifactDamage!.damagedChunks).toBeGreaterThan(0);
        }

        // Exactly one backup.verify_failed webhook for the damage signature.
        const delivered = await waitForWebhookRequest(
          (request) => request.path === hookPath,
          { label: `verify failure webhook ${hookPath}` }
        );
        expect(delivered.method).toBe('POST');
        expect(delivered.headers['x-lbt-event']).toBe('backup.verify_failed');
        expect(delivered.headers['x-lbt-history']).toBe(deepBad.id);
        const deliveredBody = JSON.parse(delivered.body) as Record<string, unknown>;
        expect(deliveredBody.event).toBe('backup.verify_failed');
        expect(deliveredBody.historyId).toBe(deepBad.id);
        expect(deliveredBody.configId).toBe(config.id);
        expect(deliveredBody.backupName).toBe(configName);
        expect(String(deliveredBody.errorMessage)).toContain('Deep verification');
        expect(String(deliveredBody.errorMessage)).toContain('problem');

        // A quick check after a deep check re-reads the known-damaged pack and
        // stays in problems; the identical signature must not alert again.
        const quickAfter = await verifyAndWait(lb, config.id, false);
        expect(quickAfter.status).toBe('problems');
        const quickAfterResult = quickAfter.result as VerifyResultPayload;
        expect(quickAfterResult.readData).toBe(false);
        expect(quickAfterResult.damage.packs).toContain(damagedPackId);
        const requestsAfterQuick = (await readWebhookRequests()).filter(
          (request) => request.path === hookPath
        );
        expect(requestsAfterQuick).toHaveLength(1);
      } finally {
        await restoreSettings(lb, previousSettings);
      }

      // Restoring a damaged run fails with a clear message and leaves no target.
      const badRestoreTarget = `/data/dv-local-bad-restore-${id}`;
      expect(await pathExists(SERVICES.lb, badRestoreTarget)).toBe(false);
      const failedRestore = await lb.post<{ error?: string }>(
        `/api/history/${run2.id}/restore?wait=1`,
        { confirm: true, allowRetarget: true, targetPath: badRestoreTarget },
        { allowError: true }
      );
      expect(failedRestore.status).toBeGreaterThanOrEqual(400);
      const restoreError = String(failedRestore.data.error ?? failedRestore.text);
      expect(restoreError).toMatch(/chunk|pack/i);
      expect(restoreError).toMatch(/corrupt|integrity|damaged|missing|failed/i);
      expect(await pathExists(SERVICES.lb, badRestoreTarget)).toBe(false);

      // Repair retires the damaged pack's index and salvages its healthy chunks.
      const repaired = await repairAndWait(lb, config.id);
      expect(repaired.kind).toBe('repair');
      expect(repaired.status).toBe('problems');
      expect(isRepairResult(repaired.result)).toBe(true);
      const repairResult = repaired.result as {
        repair: {
          retiredPacks: string[];
          retiredIndexes: string[];
          salvagedChunks: number;
          lostChunks: number;
          skipped: Array<{ object: string; reason: string }>;
          writtenPacks: number;
        };
        verify: VerifyResultPayload;
      };
      expect(repairResult.repair.retiredPacks).toContain(damagedPackId);
      expect(repairResult.repair.retiredIndexes).toContain(`${damagedPackId}.idx`);
      expect(repairResult.repair.lostChunks).toBeGreaterThanOrEqual(1);
      expect(repairResult.repair.salvagedChunks).toBeGreaterThanOrEqual(1);
      expect(repairResult.repair.writtenPacks).toBeGreaterThanOrEqual(1);
      expect(repairResult.repair.skipped).toEqual([]);
      expect(
        await pathExists(
          SERVICES.lb,
          `${destination}/${CHUNK_STORE_DIR}/index/${damagedPackId}.idx`
        )
      ).toBe(false);
      const repairVerify = verifyPayloadOf(repaired.result)!;
      expect(repairVerify.ok).toBe(false);
      expect(
        repairVerify.damage.manifests.map((entry) => entry.relPath).sort()
      ).toContain(rel2);

      // The damage marker is rewritten to the repair run after its follow-up check.
      await waitForHistoryDamage(
        lb,
        run2.id,
        (damage) => damage?.verifyRunId === repaired.id,
        `run 2 damage marker synced from repair ${repaired.id}`
      );

      // A new backup re-uploads the lost chunk (new pack), and the automatic
      // after-run quick verification clears the healed runs' damage markers.
      const priorVerifyIds = await verifyRunIds(lb, config.id);
      const run4 = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run4.status).toBe('success');
      const artifact4 = artifactPathOf(run4);
      const manifest4 = await readChunkManifest(SERVICES.lb, artifact4);
      const newPacksAfterBackup = manifest4.packs.filter(
        (packId) => !manifest3.packs.includes(packId) && packId !== damagedPackId
      );
      expect(newPacksAfterBackup.length).toBeGreaterThanOrEqual(1);
      expect(Number(run4.transferredSize)).toBeGreaterThan(0);

      const afterRunVerify = await waitForAfterRunVerify(lb, config.id, {
        excludeIds: priorVerifyIds,
      });
      expect(afterRunVerify.triggeredBy).toBe('after-run');
      expect(afterRunVerify.kind).toBe('verify');
      expect(afterRunVerify.status).toBe('ok');

      await waitForHistoryDamage(lb, run2.id, (damage) => damage === null, 'run 2 damage cleared');
      await waitForHistoryDamage(lb, run3.id, (damage) => damage === null, 'run 3 damage cleared');
      for (const run of [run1, run2, run3]) {
        const row = await getHistoryWithDamage(lb, run.id);
        expect(row.artifactDamage ?? null).toBeNull();
      }

      // Deep verification is clean again (the retired pack is only an orphan warning).
      const healedDeep = await verifyAndWait(lb, config.id, true);
      expect(healedDeep.status).toBe('ok');
      const healedResult = healedDeep.result as VerifyResultPayload;
      expect(healedResult.ok).toBe(true);
      expect(healedResult.errorCount).toBe(0);
      expect(healedResult.damage.packs).toEqual([]);
      expect(healedResult.damage.manifests).toEqual([]);

      // Both healed runs restore byte-for-byte.
      for (const [run, expected, label] of [
        [run2, before2, 'run 2'],
        [run3, before3, 'run 3'],
      ] as Array<[HistoryEntry, Awaited<ReturnType<typeof manifest>>, string]>) {
        const target = `/data/dv-local-restored-${label.replace(/\s+/g, '')}-${id}`;
        const restored = await lb.restore(run.id, { targetPath: target, allowRetarget: true });
        expect(restored.success).toBe(true);
        compareManifests(expected, await manifest(SERVICES.lb, target), `healed ${label} restore ${target}`);
      }
      // Run 1 was never damaged and still restores too.
      const restored1 = await lb.restore(run1.id, {
        targetPath: `/data/dv-local-restored-run1-${id}`,
        allowRetarget: true,
      });
      expect(restored1.success).toBe(true);
      compareManifests(
        before1,
        await manifest(SERVICES.lb, `/data/dv-local-restored-run1-${id}`),
        'run 1 restore'
      );
    },
    TEST_TIMEOUT_MS
  );

  test(
    'a damaged run whose data no longer exists in the source stays marked Damaged',
    async () => {
      const id = uniqueSuffix();
      const source = `/data/dv-gone-src-${id}`;
      const destination = `/backups/dv-gone-dst-${id}`;
      const configName = `dv-gone-${id}`;

      // Run 1 holds gone.bin + old stay.bin; both will be replaced/removed so
      // its lost chunk cannot be uploaded again by a later backup.
      await writeRandomFile(SERVICES.lb, `${source}/gone.bin`, 768 * 1024);
      await writeRandomFile(SERVICES.lb, `${source}/stay.bin`, 512 * 1024);
      const before1 = await manifest(SERVICES.lb, source);
      const config = await lb.createBackup(
        localPathDedupInput({
          name: configName,
          sourcePath: source,
          destinationPath: destination,
          enableVersioning: true,
          versionsToKeep: 10,
        })
      );
      configIds.push(config.id);

      const run1 = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run1.status).toBe('success');
      const artifact1 = artifactPathOf(run1);
      const manifest1 = await readChunkManifest(SERVICES.lb, artifact1);
      expect(manifest1.packs.length).toBeGreaterThanOrEqual(1);
      const damagedPackId = manifest1.packs[0]!;
      const rel1 = manifestRelPath(artifact1, destination);

      // Run 2: gone.bin removed and stay.bin replaced with fresh random bytes.
      await execInService(SERVICES.lb, `rm -f ${shQuote(`${source}/gone.bin`)}`);
      await writeRandomFile(SERVICES.lb, `${source}/stay.bin`, 768 * 1024);
      const before2 = await manifest(SERVICES.lb, source);
      const run2 = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run2.status).toBe('success');
      const artifact2 = artifactPathOf(run2);
      const rel2 = manifestRelPath(artifact2, destination);

      // Corrupt the largest chunk in the run-1 pack (data chunk of gone/old stay).
      await corruptPackChunk(SERVICES.lb, destination, damagedPackId);

      const deepBad = await verifyAndWait(lb, config.id, true);
      expect(deepBad.status).toBe('problems');
      const badResult = deepBad.result as VerifyResultPayload;
      expect(badResult.damage.packs).toContain(damagedPackId);
      const damagedPaths = badResult.damage.manifests.map((entry) => entry.relPath);
      expect(damagedPaths).toContain(rel1);
      expect(damagedPaths).not.toContain(rel2);
      expect((await getHistoryWithDamage(lb, run1.id)).artifactDamage).not.toBeNull();
      expect((await getHistoryWithDamage(lb, run2.id)).artifactDamage ?? null).toBeNull();

      const repaired = await repairAndWait(lb, config.id);
      expect(repaired.kind).toBe('repair');
      expect(repaired.status).toBe('problems');
      expect(isRepairResult(repaired.result)).toBe(true);
      const repairResult = repaired.result as {
        repair: { retiredPacks: string[]; lostChunks: number };
      };
      expect(repairResult.repair.retiredPacks).toContain(damagedPackId);
      expect(repairResult.repair.lostChunks).toBeGreaterThanOrEqual(1);
      await waitForHistoryDamage(
        lb,
        run1.id,
        (damage) => damage?.verifyRunId === repaired.id,
        `gone run 1 marker synced from repair ${repaired.id}`
      );

      // New backup of the current source cannot re-upload the lost old chunk.
      const priorVerifyIds = await verifyRunIds(lb, config.id);
      const run3 = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run3.status).toBe('success');
      const afterRunVerify = await waitForAfterRunVerify(lb, config.id, {
        excludeIds: priorVerifyIds,
      });
      // B5 (fixed): a run that starts and ends within one second must not make
      // the check give up with "the backup kept running".
      expect(afterRunVerify.errorMessage ?? null).toBeNull();
      expect(afterRunVerify.status).toBe('problems');

      const keptDamage = await waitForHistoryDamage(
        lb,
        run1.id,
        (damage) => damage !== null && damage.missingChunks > 0,
        'gone run 1 damage marker after backup'
      );
      expect(keptDamage.artifactDamage!.missingChunks).toBeGreaterThan(0);
      expect(keptDamage.artifactDamage!.verifyRunId).toBe(afterRunVerify.id);
      expect((await getHistoryWithDamage(lb, run2.id)).artifactDamage ?? null).toBeNull();

      // Deep verification still reports the missing chunk for run 1 only.
      const deepAfter = await verifyAndWait(lb, config.id, true);
      expect(deepAfter.status).toBe('problems');
      const afterResult = deepAfter.result as VerifyResultPayload;
      expect(afterResult.issues.some((issue) => issue.code === 'chunk-missing' && issue.severity === 'error')).toBe(true);
      const afterManifests = afterResult.damage.manifests;
      expect(afterManifests.map((entry) => entry.relPath)).toEqual([rel1]);
      expect(afterManifests[0]!.missingChunks).toBeGreaterThan(0);
      expect((await getHistoryWithDamage(lb, run1.id)).artifactDamage).not.toBeNull();

      // The still-healthy run 2 restores byte-for-byte from the same store.
      const restored2 = `/data/dv-gone-restored2-${id}`;
      const restore = await lb.restore(run2.id, { targetPath: restored2, allowRetarget: true });
      expect(restore.success).toBe(true);
      compareManifests(before2, await manifest(SERVICES.lb, restored2), 'gone config run 2 restore');
      // Sanity: run 1's historical manifest is the one still damaged.
      expect(before1.length).toBeGreaterThan(0);
    },
    TEST_TIMEOUT_MS
  );

  test(
    'read_only token: quick verify 200 with token trigger, detail 200, deep and repair 403',
    async () => {
      const id = uniqueSuffix();
      const source = `/data/dv-perm-src-${id}`;
      const destination = `/backups/dv-perm-dst-${id}`;
      await writeRandomFile(SERVICES.lb, `${source}/data.bin`, 256 * 1024);
      const config = await lb.createBackup(
        localPathDedupInput({
          name: `dv-perm-${id}`,
          sourcePath: source,
          destinationPath: destination,
        })
      );
      configIds.push(config.id);
      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');

      const token = await mintApiToken(lb, {
        name: `dv-readonly-${id}`,
        permissions: ['read_only'],
        currentPassword: LB_PASSWORD,
      });
      try {
        const summary = await bearerRequest<{ runs: unknown[] }>(
          lb.baseUrl,
          token.token,
          'GET',
          `/api/backups/${config.id}/verify`
        );
        expect(summary.status).toBe(200);
        expect(Array.isArray(summary.data.runs)).toBe(true);

        // Quick verification is on the read_only exception list.
        const quick = await bearerRequest<VerifyRunDetail>(
          lb.baseUrl,
          token.token,
          'POST',
          `/api/backups/${config.id}/verify`,
          { readData: false, wait: true }
        );
        expect(quick.status).toBe(200);
        expect(quick.data.status).toBe('ok');
        expect(quick.data.readData).toBe(false);
        expect(quick.data.triggeredBy).toBe(token.name);

        const quickDetail = await bearerRequest<VerifyRunDetail>(
          lb.baseUrl,
          token.token,
          'GET',
          `/api/verifications/${quick.data.id}`
        );
        expect(quickDetail.status).toBe(200);
        expect(quickDetail.data.id).toBe(quick.data.id);

        // Deep verification reads every pack and is refused for read_only tokens.
        const deep = await bearerRequest<{ error?: string }>(
          lb.baseUrl,
          token.token,
          'POST',
          `/api/backups/${config.id}/verify`,
          { readData: true, wait: true }
        );
        expect(deep.status).toBe(403);
        expect(String(deep.data.error ?? '')).toContain('read_only');
        expect(String(deep.data.error ?? '')).toContain('Deep verification');

        // Repair is a mutation and refused by the middleware for read_only.
        const repair = await bearerRequest<{ error?: string }>(
          lb.baseUrl,
          token.token,
          'POST',
          `/api/backups/${config.id}/repair`,
          { confirm: true }
        );
        expect(repair.status).toBe(403);
        expect(String(repair.data.error ?? '')).toContain('read_only');
      } finally {
        await lb.del(`/api/api-tokens/${token.id}`, { allowError: true }).catch(() => undefined);
      }
    },
    TEST_TIMEOUT_MS
  );
});
