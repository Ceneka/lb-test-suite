/**
 * Instance meta-backup to a Bro peer (P1-09 variant).
 *
 * - The API refuses to save a `lazybackup_instance` config with a Bro
 *   destination and no archive passphrase (400); with one, the passphrase-
 *   wrapped archive is delivered like any other peer artifact.
 * - The full DR drill lives in `tests/140-recovery-kit.test.ts` on dedicated
 *   `lb-dr`/`lazybro-dr` services so the rebuilt instance can answer on the
 *   same hostname as before.
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import { execInService, SERVICES, shQuote } from '../src/lib/env';
import { LbClient } from '../src/lib/lb';
import {
  ensureAgeVault,
  ensureBroPairing,
  fileHead,
  parsePeerArtifactPath,
  peerStoredFiles,
  sha256InService,
  uniqueSuffix,
  waitForDelivery,
  type BroPair,
} from '../src/lib/bro';

type BroRun = {
  id: string;
  status: string;
  artifactPath?: string | null;
  artifactSha256?: string | null;
  mailboxPending?: boolean | null;
  deliveryState?: string | null;
  deliveryError?: string | null;
  artifactUploadedAt?: string | null;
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

function instanceBackupInput(options: {
  id: string;
  destinationPath: string;
  passphrase?: string | null;
}): Record<string, unknown> {
  return {
    name: `bro-instance-${options.id}`,
    sourceKind: 'local',
    sourceType: 'lazybackup_instance',
    sourcePath: '',
    destinationKind: 'peer',
    destinationPeerId: pair.lbSide.id,
    destinationPath: options.destinationPath,
    instanceBackupPassphrase: options.passphrase ?? null,
    schedule: '0 3 * * *',
    enabled: false,
    enableEncryption: false,
    deleteExtraneous: false,
    enableVersioning: false,
    versionsToKeep: 5,
    enableFileRetention: false,
    retentionMaxAge: 30,
    retentionMaxAgeUnit: 'days',
    retentionMinKeep: 5,
  };
}

describe('64 bro instance', () => {
  test(
    'instance backup to a peer requires a passphrase and delivers wrapped ciphertext',
    async () => {
      const id = uniqueSuffix();
      const prefix = `bro-inst-${id}`;
      const passphrase = `lbt-instance-pass-${id}`;

      // Saving without the passphrase is refused up front (Zod 400), not at run time.
      const refused = await lb.post(
        '/api/backups',
        instanceBackupInput({ id, destinationPath: prefix }),
        { allowError: true }
      );
      expect(refused.status).toBe(400);
      expect(refused.text).toContain('passphrase');

      const config = await lb.createBackup(
        instanceBackupInput({ id, destinationPath: prefix, passphrase })
      );
      const run = (await lb.runBackupToCompletion(config.id, {
        timeoutMs: RUN_TIMEOUT_MS,
        intervalMs: 100,
      })) as unknown as BroRun;
      expect(run.status).toBe('success');
      expect(run.mailboxPending).toBe(true);
      expect(run.deliveryState).toBe('waiting');
      expect(run.logOutput ?? '').toContain('Wrap: age passphrase');

      const artifact = parsePeerArtifactPath(run.artifactPath);
      if (!artifact) throw new Error(`instance run has no peer artifactPath: ${run.artifactPath}`);
      expect(artifact.peerId).toBe(pair.lbSide.id);
      expect(artifact.objectKey.startsWith(`${prefix}/`)).toBe(true);
      expect(artifact.objectKey).toMatch(/\/lazybackup-instance-[^/]+\.tar\.gz\.age$/);

      const delivered = (await waitForDelivery({
        client: lb,
        peerClient: peer,
        friendPeerId: pair.peerSide.id,
        historyId: run.id,
      })) as unknown as BroRun;
      expect(delivered.deliveryState).toBe('stored');
      expect(delivered.mailboxPending).toBe(false);
      expect(delivered.deliveryError ?? null).toBeNull();
      expect(delivered.artifactUploadedAt).toBeTruthy();

      const stored = await peerStoredFiles(SERVICES.lbPeer, artifact.objectKey);
      expect(stored.length).toBe(1);
      const storedPath = stored[0]!;
      expect((await fileHead(SERVICES.lbPeer, storedPath)).startsWith('age-encryption.org/v1')).toBe(
        true
      );
      const notTar = await execInService(
        SERVICES.lbPeer,
        `tar -tzf ${shQuote(storedPath)}`,
        { allowFailure: true }
      );
      expect(notTar.code).not.toBe(0);
      expect(await sha256InService(SERVICES.lbPeer, storedPath)).toBe(
        delivered.artifactSha256!
      );
    },
    TEST_TIMEOUT_MS
  );
});
