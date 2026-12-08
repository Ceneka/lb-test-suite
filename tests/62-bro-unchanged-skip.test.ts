/**
 * Unchanged-skip on a Bro peer destination (§ runtime-requirements 7).
 *
 * The archive is hashed *before* encryption; an identical archive reuses the
 * object already stored on the friend instead of uploading it again. The run
 * is reported as delivered immediately (no mailbox wait). Changing one byte
 * forces a fresh upload.
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import { execInService, SERVICES, shQuote } from '../src/lib/env';
import { createDataset, writeTextFile } from '../src/lib/fixtures';
import { LbClient, type HistoryEntry } from '../src/lib/lb';
import {
  ensureAgeVault,
  ensureBroPairing,
  parsePeerArtifactPath,
  peerBackupInput,
  peerStoredFiles,
  sha256InService,
  stagingFiles,
  uniqueSuffix,
  waitForDelivery,
  type BroPair,
} from '../src/lib/bro';

type BroRun = HistoryEntry & {
  mailboxPending?: boolean | null;
  deliveryState?: string | null;
  deliveryError?: string | null;
  uploadSkipped?: boolean | null;
  transferredSize?: number | null;
  sourceSha256?: string | null;
  artifactSha256?: string | null;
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

describe('62 bro unchanged skip', () => {
  test(
    'an unchanged archive reuses the stored peer object; a changed byte re-uploads',
    async () => {
      const id = uniqueSuffix();
      const source = `/data/bro-skip-${id}`;
      const prefix = `bro-skip-${id}`;

      await createDataset(SERVICES.lb, source);
      const config = await lb.createBackup(
        peerBackupInput({
          name: `bro-skip-${id}`,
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
      const artifact = parsePeerArtifactPath(run1.artifactPath);
      if (!artifact) throw new Error('run1 has no peer artifactPath');
      expect(run1.uploadSkipped ?? false).toBe(false);
      await waitForDelivery({
        client: lb,
        peerClient: peer,
        friendPeerId: pair.peerSide.id,
        historyId: run1.id,
      });

      const stored1 = await peerStoredFiles(SERVICES.lbPeer, artifact.objectKey);
      expect(stored1.length).toBe(1);
      const storedPath = stored1[0]!;
      const mtime1 = (
        await execInService(SERVICES.lbPeer, `stat -c '%Y' ${shQuote(storedPath)}`)
      ).stdout.trim();
      expect(await stagingFiles(SERVICES.lb, artifact.objectKey)).toEqual([]);

      // Run 2: same source bytes -> the friend's object is reused, nothing is
      // staged, and the run is immediately "stored".
      const run2 = (await lb.runBackupToCompletion(config.id, {
        timeoutMs: RUN_TIMEOUT_MS,
        intervalMs: 100,
      })) as BroRun;
      expect(run2.status).toBe('success');
      expect(run2.uploadSkipped).toBe(true);
      expect(run2.transferredSize ?? -1).toBe(0);
      expect(run2.mailboxPending).toBe(false);
      expect(run2.deliveryState).toBe('stored');
      expect(run2.artifactPath).toBe(run1.artifactPath);
      expect(run2.artifactSha256).toBe(run1.artifactSha256!);
      expect(run2.sourceSha256).toBe(run1.sourceSha256);
      expect(run2.logOutput ?? '').toContain('Unchanged since the last upload');
      expect(run2.logOutput ?? '').toContain('upload skipped');
      expect(await stagingFiles(SERVICES.lb, artifact.objectKey)).toEqual([]);

      const stored2 = await peerStoredFiles(SERVICES.lbPeer, artifact.objectKey);
      expect(stored2).toEqual(stored1);
      const mtime2 = (
        await execInService(SERVICES.lbPeer, `stat -c '%Y' ${shQuote(storedPath)}`)
      ).stdout.trim();
      expect(mtime2).toBe(mtime1);
      expect(await sha256InService(SERVICES.lbPeer, storedPath)).toBe(run1.artifactSha256!);

      // Run 3: one changed byte means a real upload and a new digest.
      await writeTextFile(SERVICES.lb, `${source}/notes.txt`, `changed ${id}\n`);
      const run3 = (await lb.runBackupToCompletion(config.id, {
        timeoutMs: RUN_TIMEOUT_MS,
        intervalMs: 100,
      })) as BroRun;
      expect(run3.status).toBe('success');
      expect(run3.uploadSkipped ?? false).toBe(false);
      expect(run3.transferredSize ?? 0).toBeGreaterThan(0);
      expect(run3.mailboxPending).toBe(true);
      expect(run3.deliveryState).toBe('waiting');
      expect(run3.sourceSha256).not.toBe(run1.sourceSha256);
      expect(run3.artifactSha256).not.toBe(run1.artifactSha256!);

      const delivered = (await waitForDelivery({
        client: lb,
        peerClient: peer,
        friendPeerId: pair.peerSide.id,
        historyId: run3.id,
      })) as BroRun;
      expect(delivered.deliveryState).toBe('stored');
      expect(delivered.mailboxPending).toBe(false);

      // The non-versioned key now holds exactly the new bytes.
      const stored3 = await peerStoredFiles(SERVICES.lbPeer, artifact.objectKey);
      expect(stored3).toEqual(stored1);
      expect(await sha256InService(SERVICES.lbPeer, storedPath)).toBe(run3.artifactSha256!);
      expect(await sha256InService(SERVICES.lbPeer, storedPath)).not.toBe(
        run1.artifactSha256
      );
    },
    TEST_TIMEOUT_MS
  );
});
