/**
 * 140 — full disaster recovery from a Bro Space friend with a recovery kit.
 *
 * A dedicated instance (`lb-dr`, fixed compose hostname `http://lb-dr:3000`)
 * is paired with its own real LazyBro (`lazybro-dr`). Before the disaster it
 * holds an encrypted path backup, an SSH key row and a passphrase-wrapped
 * instance backup delivered to LazyBro; the `lbrk1.` kit is saved.
 *
 * The instance and its data volume are destroyed. A fresh `lb-dr` answers on
 * the same hostname; `/api/recovery` refuses an invalid kit, imports the real
 * kit, waits for LazyBro's inventory, fetches the instance archive, rejects a
 * wrong passphrase, stages the real one, and a restart swaps the database in.
 * The old app password works, configs/age keys/SSH keys/history are back, the
 * encrypted backup made before the disaster restores byte for byte, and a
 * non-fresh instance refuses the kit without changing anything.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { compareManifests } from '../src/lib/assert';
import {
  encodeRecoveryKitText,
  parsePeerArtifactPath,
  uniqueSuffix,
  type RecoveryKitPayload,
} from '../src/lib/bro';
import { SERVICES, execInService, shQuote } from '../src/lib/env';
import { createDataset, manifest, pathExists, writeTextFile } from '../src/lib/fixtures';
import { createFixtureSshKey, encryptionStatus } from '../src/lib/git-crypto';
import { pairLazyBro, waitForLazyBroDelivery } from '../src/lib/lazybro';
import { LbClient } from '../src/lib/lb';
import {
  RECOVERY_SERVICES,
  getRecoveryState,
  postRecovery,
  recreateService,
  restartService,
  serviceClient,
  waitForRecoveryFetchReady,
  waitForRecoveryInventory,
} from '../src/lib/recovery';

const TEST_TIMEOUT_MS = 600_000;
const RUN_TIMEOUT_MS = 240_000;
const OLD_PASSWORD = 'lbt-dr-old-password-123';
const INSTANCE_PASSPHRASE = 'lbt-dr-instance-passphrase-123';

let dr: LbClient;
let friendId = '';
let friendRemoteBaseUrl = '';
let friendQuotaBytes = 0;
let kitText = '';
let pathConfigId = '';
let pathRunId = '';
let pathArtifact = '';
let instanceRunId = '';
let instanceObjectKey = '';
let activeKeyId = '';
let activeRecipient = '';
let sshKeyId = '';
let sourcePath = '';
let sourceManifest: Awaited<ReturnType<typeof manifest>> = [];
let sourceBeforeDisaster = '';

beforeAll(async () => {
  // Deterministic start: recreate the dedicated instance and its LazyBro.
  await recreateService(RECOVERY_SERVICES.instance, [
    RECOVERY_SERVICES.dataVolume,
    RECOVERY_SERVICES.backupsVolume,
    RECOVERY_SERVICES.srcVolume,
  ]);
  await recreateService(
    RECOVERY_SERVICES.lazyBro,
    [RECOVERY_SERVICES.lazyBroDataVolume, RECOVERY_SERVICES.lazyBroShareVolume],
    { waitHttp: false }
  );
  dr = await serviceClient(SERVICES.lbDr);
  await dr.bootstrap(OLD_PASSWORD);
  const encBefore = await encryptionStatus(dr);
  if (!encBefore.configured) {
    await dr.post('/api/encryption', {
      action: 'generate',
      label: `dr-vault-${uniqueSuffix()}`,
      currentPassword: OLD_PASSWORD,
    });
  }
  const enc = await encryptionStatus(dr);
  activeKeyId = enc.activeKeyId ?? '';
  activeRecipient = enc.recipient ?? '';
  expect(activeKeyId).toBeTruthy();
  expect(activeRecipient.startsWith('age1')).toBe(true);

  sshKeyId = await createFixtureSshKey(dr, `dr-key-${uniqueSuffix()}`);

  const friend = await pairLazyBro(dr, {
    service: SERVICES.lazyBroDr,
    hostBaseUrl: RECOVERY_SERVICES.instanceHostUrl,
    label: `dr-lazybro-${uniqueSuffix()}`,
  });
  friendId = friend.id;
  friendRemoteBaseUrl = friend.remoteBaseUrl;
  friendQuotaBytes = friend.quotaBytes;
  expect(friend.kind).toBe('lazybro');
  expect(friend.status).toBe('active');
}, TEST_TIMEOUT_MS);

afterAll(async () => {
  // Leave the dedicated instance healthy even if a mid-drill assertion failed.
  await recreateService(RECOVERY_SERVICES.instance, [], { waitHttp: true }).catch(async () => {
    await restartService(RECOVERY_SERVICES.instance).catch(() => undefined);
  });
}, TEST_TIMEOUT_MS);

describe('140 recovery kit full disaster recovery', () => {
  test(
    'destroys the instance and rebuilds it from the friend via /recover',
    async () => {
      const id = uniqueSuffix();
      sourcePath = `/data/dr-src-${id}`;
      const destinationPath = `/backups/dr-dest-${id}`;
      await createDataset(SERVICES.lbDr, sourcePath);
      await writeTextFile(SERVICES.lbDr, `${sourcePath}/dr-marker.txt`, `dr-secret-${id}\n`);
      sourceManifest = await manifest(SERVICES.lbDr, sourcePath);

      // --- Pre-disaster data: encrypted backup + instance backup to LazyBro --
      const pathConfig = await dr.createBackup({
        name: `dr-path-${id}`,
        sourceKind: 'local',
        destinationKind: 'local',
        sourceType: 'path',
        sourcePath,
        destinationPath,
        schedule: '0 3 * * *',
        enabled: false,
        enableEncryption: true,
        enableDedup: false,
        deleteExtraneous: false,
        enableVersioning: false,
        enableFileRetention: false,
      });
      pathConfigId = pathConfig.id;
      const pathRun = await dr.runBackupToCompletion(pathConfigId, { timeoutMs: RUN_TIMEOUT_MS });
      expect(pathRun.status).toBe('success');
      pathRunId = pathRun.id;
      pathArtifact = String(pathRun.artifactPath ?? '');
      expect(pathArtifact.endsWith('.tar.gz.age')).toBe(true);
      expect(
        (await execInService(SERVICES.lbDr, `head -c 21 ${shQuote(pathArtifact)}`)).stdout
      ).toBe('age-encryption.org/v1');

      const instanceConfig = await dr.createBackup({
        name: `dr-instance-${id}`,
        sourceKind: 'local',
        destinationKind: 'peer',
        destinationPeerId: friendId,
        destinationPath: `dr-instance-${id}`,
        sourceType: 'lazybackup_instance',
        sourcePath: '',
        instanceBackupPassphrase: INSTANCE_PASSPHRASE,
        schedule: '0 3 * * *',
        enabled: false,
        enableEncryption: false,
        enableDedup: false,
        deleteExtraneous: false,
        enableVersioning: false,
        enableFileRetention: false,
      });
      const instanceRun = await dr.runBackupToCompletion(instanceConfig.id, {
        timeoutMs: RUN_TIMEOUT_MS,
        intervalMs: 100,
      });
      expect(instanceRun.status).toBe('success');
      instanceRunId = instanceRun.id;
      expect(instanceRun.logOutput ?? '').toContain('Wrap: age passphrase');
      const artifact = parsePeerArtifactPath(instanceRun.artifactPath);
      if (!artifact) throw new Error(`instance run has no peer artifactPath: ${instanceRun.artifactPath}`);
      expect(artifact.peerId).toBe(friendId);
      expect(artifact.objectKey).toMatch(/\/lazybackup-instance-[^/]+\.tar\.gz\.age$/);
      instanceObjectKey = artifact.objectKey;

      const delivered = await waitForLazyBroDelivery({
        client: dr,
        historyId: instanceRunId,
        service: SERVICES.lazyBroDr,
      });
      expect(delivered.mailboxPending).toBe(false);
      expect(delivered.deliveryState).toBe('stored');

      // --- Save the recovery kit -------------------------------------------
      const kitRes = await dr.post<{ status: string; kit?: RecoveryKitPayload }>('/api/peers', {
        action: 'recoveryKit',
        peerId: friendId,
        currentPassword: OLD_PASSWORD,
      });
      expect(kitRes.status).toBe(200);
      expect(kitRes.data.status).toBe('ready');
      const kit = kitRes.data.kit;
      if (!kit) throw new Error(`recoveryKit returned no kit: ${kitRes.text}`);
      expect(kit.peerId).toBe(friendId);
      expect(kit.transport).toBe('mailbox');
      expect(kit.quotaBytes).toBe(friendQuotaBytes);
      // LazyBro is outbound-only: the friend row has no inbound URL, and the kit
      // carries that same value; the rebuilt instance is reached at its old hostname.
      expect(kit.remoteBaseUrl).toBe(friendRemoteBaseUrl);
      expect(kit.token.startsWith('lbpeer_')).toBe(true);
      kitText = encodeRecoveryKitText(kit);
      expect(kitText.startsWith('lbrk1.')).toBe(true);

      // An instance that already has data refuses the kit without changes.
      const peersBefore = await dr.get<{ peers: unknown[] }>('/api/peers');
      const configsBefore = await dr.get<Array<{ id: string }>>('/api/backups');
      const refusedHere = await postRecovery(
        dr,
        { action: 'importKit', kit: kitText },
        { allowError: true }
      );
      expect(refusedHere.status).toBe(409);
      expect(refusedHere.text).toContain('fresh install');
      expect((await dr.get<{ peers: unknown[] }>('/api/peers')).data.peers.length).toBe(
        peersBefore.data.peers.length
      );
      expect((await dr.get<Array<{ id: string }>>('/api/backups')).data.length).toBe(
        configsBefore.data.length
      );

      sourceBeforeDisaster = (
        await execInService(SERVICES.lbDr, `sha256sum ${shQuote(`${sourcePath}/dr-marker.txt`)}`)
      ).stdout.split(/\s+/)[0]!;

      // --- Destroy the instance together with its data volume ---------------
      await recreateService(SERVICES.lbDr, [RECOVERY_SERVICES.dataVolume]);
      const fresh = await serviceClient(SERVICES.lbDr);
      const freshStatus = await fresh.authStatus();
      expect(freshStatus.authEnabled).toBe(false);

      const initialState = await getRecoveryState(fresh);
      expect(initialState.fresh).toBe(true);
      expect(initialState.hasBackupConfigs).toBe(false);
      expect(initialState.peer).toBeNull();
      expect(initialState.staged).toBeNull();

      // --- Invalid kit: clear rejection, nothing changes --------------------
      const invalid = await postRecovery(
        fresh,
        { action: 'importKit', kit: 'not-a-kit' },
        { allowError: true }
      );
      expect(invalid.status).toBe(400);
      expect(invalid.text.toLowerCase()).toContain('recovery kit');
      const corrupt = await postRecovery(
        fresh,
        {
          action: 'importKit',
          kit: `lbrk1.${Buffer.from('{}', 'utf8').toString('base64url')}`,
        },
        { allowError: true }
      );
      expect(corrupt.status).toBe(400);
      expect(corrupt.text).toContain('incomplete or corrupted');
      expect((await fresh.get<{ peers: unknown[] }>('/api/peers')).data.peers.length).toBe(0);
      expect((await getRecoveryState(fresh)).peer).toBeNull();

      // --- Import the real kit and wait for the friend's inventory ----------
      const imported = await postRecovery<{ imported: { peerId: string; name: string } }>(fresh, {
        action: 'importKit',
        kit: kitText,
      });
      expect(imported.status).toBe(200);
      expect(imported.data.imported.peerId).toBe(friendId);
      const afterImport = await getRecoveryState(fresh);
      expect(afterImport.fresh).toBe(false);
      expect(afterImport.peer?.id).toBe(friendId);

      const withInventory = await waitForRecoveryInventory({
        client: fresh,
        lazyBroService: SERVICES.lazyBroDr,
        timeoutMs: 120_000,
      });
      expect(withInventory.inventory?.reportedAt).toBeTruthy();
      const candidate = withInventory.candidates.find(
        (item) => item.objectKey === instanceObjectKey
      );
      expect(
        candidate,
        `inventory candidates missing ${instanceObjectKey}: ${JSON.stringify(withInventory.candidates)}`
      ).toBeDefined();
      expect(candidate!.sizeBytes).toBeGreaterThan(0);

      // --- Fetch the archive from LazyBro -----------------------------------
      const fetchStart = await postRecovery<{ job: { status: string; objectKey: string } }>(fresh, {
        action: 'fetch',
        objectKey: instanceObjectKey,
      });
      expect(fetchStart.status).toBe(200);
      expect(fetchStart.data.job.objectKey).toBe(instanceObjectKey);
      const fetched = await waitForRecoveryFetchReady({
        client: fresh,
        lazyBroService: SERVICES.lazyBroDr,
        timeoutMs: 180_000,
      });
      const job = fetched.fetchJob!;
      expect(job.status).toBe('ready');
      expect(job.localPath).toBeTruthy();
      expect(job.sizeBytes).toBeGreaterThan(0);
      const localPath = job.localPath!;
      const statOut = (
        await execInService(
          SERVICES.lbDr,
          `stat -c '%a %s' ${shQuote(localPath)} && head -c 21 ${shQuote(localPath)}`
        )
      ).stdout;
      const newline = statOut.indexOf('\n');
      const [mode, size] = statOut.slice(0, newline).trim().split(/\s+/);
      expect(mode).toBe('600');
      expect(job.sizeBytes).not.toBeNull();
      expect(Number(size)).toBe(job.sizeBytes!);
      expect(statOut.slice(newline + 1).startsWith('age-encryption.org/v1')).toBe(true);

      // --- Wrong passphrase: clear 400, nothing staged or replaced ----------
      const dbHashBefore = (
        await execInService(SERVICES.lbDr, `sha256sum /app/data/data.db | cut -d' ' -f1`)
      ).stdout.trim();
      const wrong = await postRecovery(
        fresh,
        { action: 'stage', passphrase: 'definitely-the-wrong-passphrase' },
        { allowError: true }
      );
      expect(wrong.status).toBe(400);
      expect(wrong.text.toLowerCase()).toContain('passphrase');
      expect((await getRecoveryState(fresh)).staged).toBeNull();
      const afterWrongFiles = (
        await execInService(SERVICES.lbDr, `ls -A /app/data | LC_ALL=C sort`)
      ).stdout;
      expect(afterWrongFiles).not.toContain('restore-pending');
      expect(
        (await execInService(SERVICES.lbDr, `sha256sum /app/data/data.db | cut -d' ' -f1`)).stdout.trim()
      ).toBe(dbHashBefore);
      expect((await fresh.authStatus()).authEnabled).toBe(false);

      // --- Correct passphrase stages the database ---------------------------
      const staged = await postRecovery<{ staged: { objectKey: string; fromPeerId: string } }>(
        fresh,
        { action: 'stage', passphrase: INSTANCE_PASSPHRASE }
      );
      expect(staged.status).toBe(200);
      expect(staged.data.staged.fromPeerId).toBe(friendId);
      expect(staged.data.staged.objectKey).toBe(instanceObjectKey);
      expect((await getRecoveryState(fresh)).staged).not.toBeNull();
      const stagedFiles = (
        await execInService(SERVICES.lbDr, `ls -A /app/data | LC_ALL=C sort`)
      ).stdout;
      expect(stagedFiles).toContain('data.db.restore-pending');
      expect(stagedFiles).toContain('data.db.restore-pending.json');
      // Still the fresh database until restart.
      expect((await fresh.authStatus()).authEnabled).toBe(false);

      // --- Restart applies the staged database ------------------------------
      await restartService(SERVICES.lbDr);
      const restored = await serviceClient(SERVICES.lbDr);
      const authAfter = await restored.authStatus();
      expect(authAfter.authEnabled).toBe(true);
      expect(authAfter.hasPassword).toBe(true);
      // Old password works; a random one does not.
      const badLogin = await restored.post(
        '/api/auth/login',
        { password: 'not-the-old-password-123' },
        { allowError: true }
      );
      expect(badLogin.status).toBe(401);
      await restored.login(OLD_PASSWORD);
      expect((await restored.authStatus()).authenticated).toBe(true);

      const filesAfter = (
        await execInService(SERVICES.lbDr, `ls -A /app/data | LC_ALL=C sort`)
      ).stdout;
      expect(filesAfter).not.toContain('restore-pending');
      expect(filesAfter).toMatch(/data\.db\.pre-restore-/);

      // --- Configs, age keys, SSH keys, history and friend are back ---------
      const configs = await restored.get<Array<{ id: string; name: string }>>('/api/backups');
      const configIds = configs.data.map((item) => item.id);
      expect(configIds).toContain(pathConfigId);
      expect(configs.data.some((item) => item.name === `dr-instance-${id}`)).toBe(true);

      const encAfter = await encryptionStatus(restored);
      expect(encAfter.configured).toBe(true);
      expect(encAfter.activeKeyId).toBe(activeKeyId);
      expect(encAfter.recipient).toBe(activeRecipient);
      expect(encAfter.keys.some((key) => key.id === activeKeyId)).toBe(true);

      const sshKeys = await restored.get<{ storedKeys: Array<{ id: string }> }>('/api/ssh-keys');
      expect(sshKeys.data.storedKeys.some((key) => key.id === sshKeyId)).toBe(true);

      const history = await restored.get<{ history: Array<{ id: string }> }>('/api/history');
      const historyIds = history.data.history.map((item) => item.id);
      expect(historyIds).toContain(pathRunId);
      expect(historyIds).toContain(instanceRunId);
      const pathHistory = await restored.getHistory(pathRunId);
      expect(pathHistory.status).toBe('success');
      expect(pathHistory.artifactPath).toBe(pathArtifact);

      const peersAfter = await restored.get<{ peers: Array<{ id: string; status: string }> }>(
        '/api/peers'
      );
      expect(peersAfter.data.peers.some((peer) => peer.id === friendId && peer.status === 'active')).toBe(
        true
      );

      // --- The pre-disaster encrypted backup restores byte for byte ---------
      const restoredPath = `/data/dr-restored-${id}`;
      const restore = await restored.restore(pathRunId, {
        targetPath: restoredPath,
        allowRetarget: true,
      });
      expect(restore.success).toBe(true);
      expect(await pathExists(SERVICES.lbDr, restoredPath)).toBe(true);
      compareManifests(
        sourceManifest,
        await manifest(SERVICES.lbDr, restoredPath),
        `restored encrypted backup ${restoredPath} vs pre-disaster source ${sourcePath}`
      );
      expect(
        (
          await execInService(
            SERVICES.lbDr,
            `sha256sum ${shQuote(`${restoredPath}/dr-marker.txt`)}`
          )
        ).stdout.split(/\s+/)[0]
      ).toBe(sourceBeforeDisaster);

      // Non-fresh after recovery: kit import refused again without changes.
      const refusedAfter = await postRecovery(
        restored,
        { action: 'importKit', kit: kitText },
        { allowError: true }
      );
      expect(refusedAfter.status).toBe(409);
      expect(refusedAfter.text).toContain('fresh install');
      expect((await restored.get<{ peers: unknown[] }>('/api/peers')).data.peers.length).toBe(1);
      expect((await restored.get<Array<{ id: string }>>('/api/backups')).data.length).toBe(2);
    },
    TEST_TIMEOUT_MS
  );
});
