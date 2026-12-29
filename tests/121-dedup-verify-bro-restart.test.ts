/**
 * 121 — restart `lb` while a Bro Space mailbox verification is `waiting`.
 *
 * - a delivered dedup run starts a deep verification; it reaches `waiting`
 *   with pending object checks for lb-peer;
 * - `lb` is restarted (Docker restart) and re-authenticated: the `waiting`
 *   row and its pending `peer_checks` survive (only `running` rows are failed
 *   at startup);
 * - after lb-peer syncs, the same verification finishes `ok` with real check
 *   results, and the backup restores byte-for-byte.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { compareManifests } from '../src/lib/assert';
import {
  ensureAgeVault,
  ensureBroPairing,
  peerBackupInput,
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
  getVerifyRun,
  getVerifySummary,
  type VerifyResultPayload,
} from '../src/lib/dedup-verify';
import {
  whilePeerPaused,
  mailboxDrive,
  readPeerManifest,
  requirePeerArtifact,
  restartLbService,
  startVerifyAndWaitWaiting,
  waitForVerifyTerminalWithSync,
} from '../src/lib/dedup-verify-peer';
import { SERVICES, execInService, shQuote } from '../src/lib/env';
import { manifest } from '../src/lib/fixtures';
import { LbClient } from '../src/lib/lb';

const RUN_TIMEOUT_MS = 240_000;
const TEST_TIMEOUT_MS = 360_000;

let lb: LbClient;
let peer: LbClient;
let pair: BroPair;
let currentLb: LbClient;
const configIds: string[] = [];
const cleanupPaths: string[] = [];

beforeAll(async () => {
  lb = await LbClient.create('lb');
  peer = await LbClient.create('lb-peer');
  await lb.bootstrap();
  await peer.bootstrap();
  await ensureAgeVault(lb);
  pair = await ensureBroPairing(lb, peer);
  currentLb = lb;
}, 120_000);

afterAll(async () => {
  const client = currentLb ?? lb;
  for (const configId of configIds) {
    await client.del(`/api/backups/${configId}`, { allowError: true }).catch(() => undefined);
  }
  for (const target of cleanupPaths) {
    await execInService(SERVICES.lb, `rm -rf ${shQuote(target)}`, {
      allowFailure: true,
    }).catch(() => undefined);
  }
}, TEST_TIMEOUT_MS);

async function pendingCheckCount(verifyId: string): Promise<number> {
  if (!/^[A-Za-z0-9_-]+$/.test(verifyId)) {
    throw new Error(`Unsafe verify id ${JSON.stringify(verifyId)}`);
  }
  const sql = `SELECT COUNT(*) FROM peer_checks WHERE verify_run_id = '${verifyId}' AND status = 'pending';`;
  const result = await execInService(
    SERVICES.lb,
    `sqlite3 /app/data/data.db ${shQuote(sql)}`
  );
  const count = Number(result.stdout.trim());
  if (!Number.isInteger(count) || count < 0) {
    throw new Error(`Unexpected peer_checks count: ${JSON.stringify(result.stdout)}`);
  }
  return count;
}

describe('121 dedup verify Bro Space waiting survives lb restart', () => {
  test(
    'a waiting verification and its pending checks survive a restart and finish when lb-peer syncs',
    async () => {
      const id = uniqueSuffix();
      const source = `/data/dv-bro-restart-src-${id}`;
      const prefix = `dv-bro-restart-${id}`;
      const configName = `dv-bro-restart-${id}`;
      cleanupPaths.push(source);

      await writeRandomFile(SERVICES.lb, `${source}/base.bin`, 700 * 1024);
      const before = await manifest(SERVICES.lb, source);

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
      const delivered1 = await waitForDelivery({
        client: lb,
        peerClient: peer,
        friendPeerId: pair.peerSide.id,
        historyId: run1.id,
      });
      expect(delivered1.mailboxPending).toBe(false);
      expect(delivered1.deliveryState).toBe('stored');
      const manifest1 = (await readPeerManifest(SERVICES.lbPeer, art1.objectKey)).manifest;
      expect(manifest1.packs.length).toBeGreaterThanOrEqual(1);

      const { verifyId, waiting } = await startVerifyAndWaitWaiting(lb, config.id, true);
      expect(waiting.status).toBe('waiting');
      expect(waiting.readData).toBe(true);
      expect(waiting.endTime).toBeNull();
      expect(waiting.result).not.toBeNull();
      expect(waiting.logOutput ?? '').toContain("Waiting for your friend's app to check");
      const fresh = await whilePeerPaused(async () => {
        const beforePending = await pendingCheckCount(verifyId);
        expect(beforePending).toBeGreaterThanOrEqual(3);

        // Restart lb; the waiting row and pending checks must survive startup.
        const restarted = await restartLbService();
        currentLb = restarted;
        const afterRestart = await getVerifyRun(restarted, verifyId);
        expect(afterRestart.id).toBe(verifyId);
        expect(afterRestart.status).toBe('waiting');
        expect(afterRestart.errorMessage ?? null).toBeNull();
        expect(afterRestart.endTime).toBeNull();
        expect(afterRestart.result).not.toBeNull();
        expect(afterRestart.logOutput ?? '').toContain("Waiting for your friend's app to check");
        const summaryAfterRestart = await getVerifySummary(restarted, config.id);
        expect(summaryAfterRestart.running?.id).toBe(verifyId);
        expect(summaryAfterRestart.running?.status).toBe('waiting');
        expect(await pendingCheckCount(verifyId)).toBe(beforePending);
        return restarted;
      });

      // Friend sync answers the checks; the restarted lb evaluates and finishes.
      const friendSync = mailboxDrive(peer, pair.peerSide.id);
      const finished = await waitForVerifyTerminalWithSync(fresh, verifyId, friendSync);
      expect(finished.status).toBe('ok');
      const result = finished.result as VerifyResultPayload;
      expect(result.ok).toBe(true);
      expect(result.readData).toBe(true);
      expect(result.errorCount).toBe(0);
      expect(result.damage.packs).toEqual([]);
      expect(result.damage.indexes).toEqual([]);
      expect(result.damage.manifests).toEqual([]);
      expect(result.issues.some((issue) => issue.severity === 'error')).toBe(false);
      expect(result.expectedManifests).toBe(1);
      expect(result.packs.count).toBeGreaterThanOrEqual(1);
      expect(result.indexes.count).toBeGreaterThanOrEqual(1);
      expect(result.chunks.live).toBeGreaterThan(0);
      expect(finished.logOutput ?? '').toContain('Peer check finished: OK.');
      expect(await pendingCheckCount(verifyId)).toBe(0);

      // The backup is still restorable byte-for-byte after the restart.
      const restored = `/data/dv-bro-restart-restored-${id}`;
      cleanupPaths.push(restored);
      const recall = await restoreFromPeerDedupWithRecall({
        client: fresh,
        peerClient: peer,
        friendPeerId: pair.peerSide.id,
        historyId: run1.id,
        targetPath: restored,
      });
      expect(recall.response.success).toBe(true);
      compareManifests(
        before,
        await manifest(SERVICES.lb, restored),
        `restored after lb restart ${restored}`
      );
    },
    TEST_TIMEOUT_MS
  );
});
