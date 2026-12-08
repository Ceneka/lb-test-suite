/**
 * Instance meta-backup to a Bro peer (P1-09 variant) and the recovery-kit API
 * surface (P2-04).
 *
 * - The API refuses to save a `lazybackup_instance` config with a Bro
 *   destination and no archive passphrase (400); with one, the passphrase-
 *   wrapped archive is delivered like any other peer artifact.
 * - Recovery kits can be generated (session + step-up) and are refused by an
 *   instance that is not fresh. The full DR drill needs the rebuilt instance to
 *   answer on the same URL the friend stored, which cannot be simulated without
 *   taking over `lb`; it is documented by a skipped test.
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import { execInService, LB_PASSWORD, SERVICES, shQuote } from '../src/lib/env';
import { LbClient } from '../src/lib/lb';
import {
  encodeRecoveryKitText,
  ensureAgeVault,
  ensureBroPairing,
  fileHead,
  parsePeerArtifactPath,
  peerStoredFiles,
  sha256InService,
  uniqueSuffix,
  waitForDelivery,
  type BroPair,
  type RecoveryKitPayload,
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

function decodeKitText(kitText: string): RecoveryKitPayload {
  const match = /lbrk1\.([A-Za-z0-9_-]+)/.exec(kitText);
  if (!match?.[1]) throw new Error('Recovery kit not found in response');
  return JSON.parse(Buffer.from(match[1], 'base64url').toString('utf8')) as RecoveryKitPayload;
}

describe('64 bro instance + recovery kit', () => {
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

  test('recovery kit generation works; import is refused on a non-fresh instance', async () => {
    const response = await lb.post<{ status: string; kit?: RecoveryKitPayload }>('/api/peers', {
      action: 'recoveryKit',
      peerId: pair.lbSide.id,
      currentPassword: LB_PASSWORD,
    });
    expect(response.status).toBe(200);
    expect(response.data.status).toBe('ready');
    const kit = response.data.kit;
    if (!kit) throw new Error(`recoveryKit returned no kit: ${response.text}`);
    expect(kit.peerId).toBe(pair.lbSide.id);
    expect(kit.transport).toBe('mailbox');
    expect(kit.remoteBaseUrl).toBe('http://lb-peer:3000');
    expect(kit.quotaBytes).toBe(pair.lbSide.quotaBytes);
    expect(kit.token.startsWith('lbpeer_')).toBe(true);

    // Round-trip through the text form the UI copies.
    const kitText = encodeRecoveryKitText(kit);
    expect(kitText.startsWith('lbrk1.')).toBe(true);
    expect(decodeKitText(kitText)).toEqual(kit);

    // Importing into an instance that already has friends/backups is refused
    // before any row is written.
    const imported = await peer.post(
      '/api/recovery',
      { action: 'importKit', kit: kitText },
      { allowError: true }
    );
    expect(imported.status).toBe(409);
    expect(imported.text).toContain('fresh install');
    expect((await peer.get<{ peers: unknown[] }>('/api/peers')).data.peers.length).toBe(1);
  }, TEST_TIMEOUT_MS);

  // The full DR drill (P2-04) is documented but skipped: the friend only
  // reconnects to the URL it stored during pairing (`http://lb:3000`). A fresh
  // instance has to answer there for `importKit` → `requestInventory` →
  // `fetch` → `stage` → restart to work (src/lib/recovery/service.ts,
  // src/lib/recovery/import-kit.ts, src/lib/peer/recovery-kit.ts). In the shared
  // compose environment `lb` is in use by every other scenario, so taking that
  // hostname over would break them.
  test.skip('full peer DR rebuild via recovery kit (needs the lb hostname)', async () => {
    expect(true).toBe(true);
  });
});
