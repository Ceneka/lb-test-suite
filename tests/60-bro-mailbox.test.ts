/**
 * P0-15 — Bro Space: pair lb ↔ lb-peer, path backup to the peer, mailbox
 * ACK, ciphertext on the friend's disk, and P1-11 recall restore.
 *
 * The pair is shared with every other test file in this group: `ensureBroPairing`
 * reuses an active pair and is guarded by a host-side lock, so this file never
 * re-pairs (and never rotates tokens) under a sibling.
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import { compareManifests, requireEntry } from '../src/lib/assert';
import { execInService, SERVICES, shQuote } from '../src/lib/env';
import {
  createDataset,
  manifest,
  pathExists,
  readTextFile,
} from '../src/lib/fixtures';
import { LbClient, type HistoryEntry } from '../src/lib/lb';
import {
  ensureAgeVault,
  ensureBroPairing,
  fileHead,
  parsePeerArtifactPath,
  peerBackupInput,
  peerStoredFiles,
  restoreFromPeerWithRecall,
  sha256InService,
  stagingFiles,
  uniqueSuffix,
  waitForDelivery,
  type BroPair,
} from '../src/lib/bro';

type BroRun = HistoryEntry & {
  mailboxPending?: boolean | null;
  artifactUploadedAt?: string | null;
  deliveryState?: string | null;
  deliveryError?: string | null;
  artifactSha256?: string | null;
  logOutput?: string | null;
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

describe('60 bro mailbox + recall', () => {
  test(
    'local -> peer backup: waiting, ACK, ciphertext on friend, recall restore',
    async () => {
      const id = uniqueSuffix();
      const source = `/data/bro-src-${id}`;
      const restored = `/data/bro-restored-${id}`;
      const destinationPath = `bro-p0-${id}`;
      const configName = `bro-p0-${id}`;

      await createDataset(SERVICES.lb, source);
      const before = await manifest(SERVICES.lb, source);
      expect(requireEntry(before, 'notes.txt').sha256).toBeTruthy();
      expect(requireEntry(before, 'big-5mib.bin').size).toBe(5 * 1024 * 1024);

      const config = await lb.createBackup(
        peerBackupInput({
          name: configName,
          sourcePath: source,
          destinationPath,
          destinationPeerId: pair.lbSide.id,
        })
      );

      // Poll fast: the shared 45 s mailbox worker must not ACK between the
      // run's success write and this first read if we want to observe staging.
      const run = (await lb.runBackupToCompletion(config.id, {
        timeoutMs: RUN_TIMEOUT_MS,
        intervalMs: 100,
      })) as BroRun;
      expect(run.status).toBe('success');
      expect(run.mailboxPending).toBe(true);
      expect(run.deliveryState).toBe('waiting');
      expect(run.logOutput ?? '').toContain('Mailbox: staged locally');

      const artifact = parsePeerArtifactPath(run.artifactPath);
      if (!artifact) {
        throw new Error(`Run ${run.id} has no peer artifactPath: ${String(run.artifactPath)}`);
      }
      // Peer destinations always encrypt, even with enableEncryption=false.
      expect(artifact.peerId).toBe(pair.lbSide.id);
      expect(artifact.objectKey).toBe(`${destinationPath}/${configName}.tar.gz.age`);

      if (run.mailboxPending) {
        const staged = await stagingFiles(SERVICES.lb, artifact.objectKey);
        if (staged.length === 0) {
          // The mailbox worker can pull + ACK and delete staging between the
          // success poll and this listing. That is a delivered artifact, not a
          // lost one: prove the run settled instead of flaking on the race.
          const deliveredAlready = (await lb.getHistory(run.id)) as BroRun;
          expect(deliveredAlready.mailboxPending ?? false).toBe(false);
        } else {
          expect(staged.length).toBe(1);
          expect(staged[0]).toBe(`/backups/peers-staging/${pair.lbSide.id}/${artifact.objectKey}`);
          const head = await execInService(
            SERVICES.lb,
            `head -c 27 ${shQuote(staged[0]!)}`,
            { allowFailure: true }
          );
          if (head.code === 0) {
            expect(head.stdout.startsWith('age-encryption.org/v1')).toBe(true);
          } else {
            // Narrower window of the same race: the file was consumed before
            // head ran. The ACK must have landed for staging to be removed.
            const deliveredAlready = (await lb.getHistory(run.id)) as BroRun;
            expect(deliveredAlready.mailboxPending ?? false).toBe(false);
          }
        }
      }

      // Deliver: the friend pulls the staged object and ACKs with its sha256.
      const delivered = (await waitForDelivery({
        client: lb,
        peerClient: peer,
        friendPeerId: pair.peerSide.id,
        historyId: run.id,
      })) as BroRun;
      expect(delivered.mailboxPending).toBe(false);
      expect(delivered.deliveryState).toBe('stored');
      expect(delivered.deliveryError ?? null).toBeNull();
      expect(delivered.artifactUploadedAt).toBeTruthy();
      expect(delivered.artifactSha256).toMatch(/^[0-9a-f]{64}$/);

      // Staging is gone on the origin after the verified ACK.
      expect(await stagingFiles(SERVICES.lb, artifact.objectKey)).toEqual([]);

      // The friend stores the blob under its *own* peer row id for lb.
      const stored = await peerStoredFiles(SERVICES.lbPeer, artifact.objectKey);
      expect(stored.length).toBe(1);
      expect(stored[0]).toBe(`/backups/peers/${pair.peerSide.id}/${artifact.objectKey}`);
      const storedPath = stored[0]!;

      // Ciphertext: age header, not a plain tar.gz, and the exact ACKed hash.
      expect((await fileHead(SERVICES.lbPeer, storedPath)).startsWith('age-encryption.org/v1')).toBe(true);
      const notGzip = await execInService(
        SERVICES.lbPeer,
        `tar -tzf ${shQuote(storedPath)}`,
        { allowFailure: true }
      );
      expect(notGzip.code).not.toBe(0);
      expect(await sha256InService(SERVICES.lbPeer, storedPath)).toBe(
        delivered.artifactSha256!
      );

      const peersOnFriend = (await peer.get<{ peers: Array<{ id: string; usedBytes: number }> }>(
        '/api/peers'
      )).data.peers;
      const storedRow = peersOnFriend.find((row) => row.id === pair.peerSide.id);
      expect(storedRow).toBeDefined();
      expect(storedRow!.usedBytes).toBeGreaterThan(0);

      // P1-11: with the staging copy gone, restore queues a recall (202), the
      // friend uploads it back, and the retried restore rebuilds the tree.
      const recall = await restoreFromPeerWithRecall({
        client: lb,
        peerClient: peer,
        friendPeerId: pair.peerSide.id,
        historyId: run.id,
        targetPath: restored,
      });
      expect(recall.firstStatus).toBe(202);
      expect(recall.recallId).toBeTruthy();
      expect(recall.response.success).toBe(true);
      expect(recall.response.targetPath).toBe(restored);

      expect(await pathExists(SERVICES.lb, restored)).toBe(true);
      const after = await manifest(SERVICES.lb, restored);
      compareManifests(before, after, `restored peer tree ${restored} vs source ${source}`);
      expect(await readTextFile(SERVICES.lb, `${restored}/notes.txt`)).toBe(
        'hello lazybackup\nline two\n'
      );
      expect(await pathExists(SERVICES.lb, `${restored}/empty-dir`)).toBe(true);
      expect(await pathExists(SERVICES.lb, `${restored}/empty-file`)).toBe(true);
    },
    TEST_TIMEOUT_MS
  );
});
