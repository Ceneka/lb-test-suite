/**
 * P1-12 — peer versioning, supersede and retention.
 *
 * A) Versioning off: the second run reuses the same object key, the first
 *    history row is marked "replaced by a newer run", and restoring it fails.
 * B) Versioning on (keep 2): a third run queues the oldest version for a
 *    mailbox delete on the friend; after the sync pass only two versions
 *    remain on the friend's disk and the retained v2 still restores.
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import { compareManifests } from '../src/lib/assert';
import { SERVICES } from '../src/lib/env';
import {
  createDataset,
  manifest,
  mutateDatasetToV2,
  writeTextFile,
} from '../src/lib/fixtures';
import { LbClient, type HistoryEntry } from '../src/lib/lb';
import {
  ensureAgeVault,
  ensureBroPairing,
  parsePeerArtifactPath,
  peerBackupInput,
  peerStoredKeys,
  restoreFromPeerWithRecall,
  syncNow,
  uniqueSuffix,
  waitForDelivery,
  type BroPair,
} from '../src/lib/bro';

type BroRun = HistoryEntry & {
  mailboxPending?: boolean | null;
  artifactRemoved?: boolean | null;
  artifactRemovedReason?: string | null;
  deliveryState?: string | null;
  deliveryError?: string | null;
};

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

const RUN_TIMEOUT_MS = 240_000;
const TEST_TIMEOUT_MS = 300_000;

async function deliver(historyId: string): Promise<BroRun> {
  return (await waitForDelivery({
    client: lb,
    peerClient: peer,
    friendPeerId: pair.peerSide.id,
    historyId,
  })) as BroRun;
}

async function waitFor<T>(
  label: string,
  read: () => Promise<T>,
  predicate: (value: T) => boolean,
  options: { timeoutMs?: number; pump?: () => Promise<unknown> } = {}
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 60_000;
  const deadline = Date.now() + timeoutMs;
  let last: T | null = null;
  while (Date.now() < deadline) {
    last = await read();
    if (predicate(last)) return last;
    await options.pump?.().catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`${label}: condition not met within ${timeoutMs}ms (last: ${JSON.stringify(last)})`);
}

function versionOf(objectKey: string, prefix: string): string {
  const rest = objectKey.startsWith(`${prefix}/`) ? objectKey.slice(prefix.length + 1) : objectKey;
  return rest.split('/')[0] ?? '';
}

describe('61 bro versioning', () => {
  test(
    'non-versioned peer destination supersedes the previous run',
    async () => {
      const id = uniqueSuffix();
      const source = `/data/bro-supersede-${id}`;
      const prefix = `bro-super-${id}`;

      await createDataset(SERVICES.lb, source);
      const config = await lb.createBackup(
        peerBackupInput({
          name: `bro-super-${id}`,
          sourcePath: source,
          destinationPath: prefix,
          destinationPeerId: pair.lbSide.id,
        })
      );

      const run1 = (await lb.runBackupToCompletion(config.id, {
        timeoutMs: RUN_TIMEOUT_MS,
        intervalMs: 100,
      })) as BroRun;
      expect(run1.status).toBe('success');
      const objectKey1 = parsePeerArtifactPath(run1.artifactPath)?.objectKey;
      expect(objectKey1).toBe(`${prefix}/bro-super-${id}.tar.gz.age`);
      await deliver(run1.id);

      await mutateDatasetToV2(SERVICES.lb, source);
      const run2 = (await lb.runBackupToCompletion(config.id, {
        timeoutMs: RUN_TIMEOUT_MS,
        intervalMs: 100,
      })) as BroRun;
      expect(run2.status).toBe('success');
      expect(parsePeerArtifactPath(run2.artifactPath)?.objectKey).toBe(objectKey1);
      await deliver(run2.id);

      // The reused key no longer describes run 1's bytes: fail loudly instead
      // of restoring a mismatched artifact later.
      const old = (await lb.getHistory(run1.id)) as BroRun;
      expect(old.artifactRemoved).toBe(true);
      expect((old.artifactRemovedReason ?? '').toLowerCase()).toContain(
        'replaced by a newer run'
      );

      const refused = await lb.post(
        `/api/history/${run1.id}/restore?wait=1`,
        { confirm: true, targetPath: `/data/bro-superseded-restore-${id}`, allowRetarget: true },
        { allowError: true }
      );
      expect(refused.status).toBe(400);
      expect(JSON.stringify(refused.data).toLowerCase()).toContain(
        'replaced by a newer run'
      );

      // One object key holds only the newest bytes.
      expect(await peerStoredKeys(SERVICES.lbPeer, prefix)).toEqual([objectKey1!]);
    },
    TEST_TIMEOUT_MS
  );

  test(
    'versioned peer destination keeps two versions and prunes the oldest on the friend',
    async () => {
      const id = uniqueSuffix();
      const source = `/data/bro-versions-${id}`;
      const prefix = `bro-versions-${id}`;

      await createDataset(SERVICES.lb, source);
      const v1Manifest = await manifest(SERVICES.lb, source);

      const config = await lb.createBackup(
        peerBackupInput({
          name: `bro-versions-${id}`,
          sourcePath: source,
          destinationPath: prefix,
          destinationPeerId: pair.lbSide.id,
          versioning: true,
          versionsToKeep: 2,
        })
      );

      const run1 = (await lb.runBackupToCompletion(config.id, {
        timeoutMs: RUN_TIMEOUT_MS,
        intervalMs: 100,
      })) as BroRun;
      expect(run1.status).toBe('success');
      const key1 = parsePeerArtifactPath(run1.artifactPath)?.objectKey;
      if (!key1) throw new Error('run1 has no peer object key');
      expect(versionOf(key1, prefix)).toMatch(/^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}/);
      await deliver(run1.id);

      await mutateDatasetToV2(SERVICES.lb, source);
      const v2Manifest = await manifest(SERVICES.lb, source);
      const run2 = (await lb.runBackupToCompletion(config.id, {
        timeoutMs: RUN_TIMEOUT_MS,
        intervalMs: 100,
      })) as BroRun;
      expect(run2.status).toBe('success');
      const key2 = parsePeerArtifactPath(run2.artifactPath)?.objectKey;
      if (!key2) throw new Error('run2 has no peer object key');
      expect(key2).not.toBe(key1);
      await deliver(run2.id);
      // Keeping two versions means v1 is untouched after run 2.
      expect(((await lb.getHistory(run1.id)) as BroRun).artifactRemoved ?? false).toBe(false);
      expect((await peerStoredKeys(SERVICES.lbPeer, prefix)).sort()).toEqual([key1, key2].sort());

      await writeTextFile(SERVICES.lb, `${source}/notes.txt`, `version three ${id}\n`);
      const run3 = (await lb.runBackupToCompletion(config.id, {
        timeoutMs: RUN_TIMEOUT_MS,
        intervalMs: 100,
      })) as BroRun;
      expect(run3.status).toBe('success');
      const key3 = parsePeerArtifactPath(run3.artifactPath)?.objectKey;
      if (!key3) throw new Error('run3 has no peer object key');
      expect(key3).not.toBe(key1);
      expect(key3).not.toBe(key2);
      // Retention is queued as a mailbox delete before the run is reported.
      expect(run3.logOutput ?? '').toContain('Queued 1 object(s) for bro deletion');
      expect(run3.logOutput ?? '').toContain(key1);

      await deliver(run3.id);

      // The friend honored the delete: v1's row is removed and its bytes are
      // gone, leaving exactly the newer two versions.
      const removed = await waitFor(
        'run1 marked artifactRemoved',
        async () => (await lb.getHistory(run1.id)) as BroRun,
        (row) => row.artifactRemoved === true,
        // The delete is a mailbox job: keep driving the friend until its ACK
        // lands even if a fast pass pulled v3 before retention queued it.
        { pump: () => syncNow(peer, pair.peerSide.id) }
      );
      expect(removed.artifactRemovedReason ?? '').toContain('retention');
      const remaining = await peerStoredKeys(SERVICES.lbPeer, prefix);
      expect(remaining.sort()).toEqual([key2, key3].sort());
      expect(new Set(remaining.map((key) => versionOf(key, prefix)))).toEqual(
        new Set([versionOf(key2, prefix), versionOf(key3, prefix)])
      );

      // A pruned version cannot be restored...
      const refused = await lb.post(
        `/api/history/${run1.id}/restore?wait=1`,
        { confirm: true, targetPath: `/data/bro-pruned-${id}`, allowRetarget: true },
        { allowError: true }
      );
      expect(refused.status).toBe(400);
      expect(JSON.stringify(refused.data)).toContain('artifact removed by retention');

      // ...while the retained v2 still restores byte-for-byte (through a recall).
      const restored = `/data/bro-versions-restored-${id}`;
      const recall = await restoreFromPeerWithRecall({
        client: lb,
        peerClient: peer,
        friendPeerId: pair.peerSide.id,
        historyId: run2.id,
        targetPath: restored,
      });
      expect(recall.firstStatus).toBe(202);
      expect(recall.response.success).toBe(true);
      const restoredManifest = await manifest(SERVICES.lb, restored);
      compareManifests(
        v2Manifest,
        restoredManifest,
        `restored peer v2 ${restored} vs v2 source ${source}`
      );
      expect(v1Manifest).not.toEqual(v2Manifest);
    },
    TEST_TIMEOUT_MS
  );
});
