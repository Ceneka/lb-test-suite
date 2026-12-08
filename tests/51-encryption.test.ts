/**
 * P1-01 — age encryption on local→local path backups.
 *
 * Covers:
 * - the landed artifact is age ciphertext (a single `.tar.gz.age`, header
 *   `age-encryption.org/v1`) and restore reproduces the source manifest;
 * - key rotation: generating a new key retires the previous one, and a backup
 *   made with the retired key still restores (LB decrypts with every identity);
 * - recovery recipients: an `age1…` generated *outside* LazyBackup decrypts
 *   the artifact offline with the standard age CLI.
 *
 * The vault is left in a usable state (one active key) in afterAll.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import path from 'node:path';
import { compareManifests } from '../src/lib/assert';
import { LB_PASSWORD, SERVICES } from '../src/lib/env';
import { createDataset, manifest } from '../src/lib/fixtures';
import {
  ageDecryptFile,
  downloadArtifact,
  encryptionStatus,
  extractTarGz,
  generateAgeKeyOutsideLb,
  generateAgeKeyViaVault,
  hostManifest,
  revealAgeIdentity,
  uniqueId,
  withTempDir,
} from '../src/lib/git-crypto';
import { LbClient } from '../src/lib/lb';
import type { HistoryEntry } from '../src/lib/lb';

let lb: LbClient;
let initialActiveKeyId: string | null = null;
let keyA: { id: string; recipient: string; identity: string } | null = null;
let keyB: { id: string; recipient: string } | null = null;
let recovery: { id: string; recipient: string; identity: string } | null = null;

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  const status = await encryptionStatus(lb);
  initialActiveKeyId = status.activeKeyId;
});

afterAll(async () => {
  // Best effort: never throw from cleanup (the test assertions are the signal).
  try {
    if (recovery) {
      await lb.post('/api/encryption', {
        action: 'deleteRecovery',
        id: recovery.id,
        currentPassword: LB_PASSWORD,
      });
    }
  } catch (error) {
    console.warn(`encryption afterAll: could not delete recovery recipient: ${String(error)}`);
  }
  try {
    if (keyB) {
      // Reactivate the key that was active before this file rotated it, so the
      // new key can be deleted and the vault stays usable for later files.
      const targetActive = initialActiveKeyId ?? keyA?.id ?? null;
      if (targetActive && targetActive !== keyB.id) {
        await lb.post('/api/encryption', {
          action: 'setActive',
          keyId: targetActive,
          currentPassword: LB_PASSWORD,
        });
      }
      const status = await encryptionStatus(lb);
      const b = status.keys.find((key) => key.id === keyB!.id);
      if (b && b.status !== 'active') {
        await lb.post('/api/encryption', {
          action: 'deleteKey',
          keyId: b.id,
          currentPassword: LB_PASSWORD,
        });
      }
    }
  } catch (error) {
    console.warn(`encryption afterAll: could not delete rotated key: ${String(error)}`);
  }
  try {
    const status = await encryptionStatus(lb);
    if (!status.keys.some((key) => key.status === 'active') && keyA) {
      await lb.post('/api/encryption', {
        action: 'setActive',
        keyId: keyA.id,
        currentPassword: LB_PASSWORD,
      });
    }
  } catch (error) {
    console.warn(`encryption afterAll: vault may lack an active key: ${String(error)}`);
  }
});

function encryptedPathBackupInput(options: {
  name: string;
  sourcePath: string;
  destinationPath: string;
}) {
  return {
    name: options.name,
    sourceKind: 'local',
    destinationKind: 'local',
    sourceType: 'path',
    sourcePath: options.sourcePath,
    destinationPath: options.destinationPath,
    schedule: '0 3 * * *',
    enabled: false,
    enableEncryption: true,
    deleteExtraneous: false,
    enableVersioning: false,
    enableFileRetention: false,
  };
}

function artifactPathOf(run: HistoryEntry): string {
  const artifactPath = run.artifactPath;
  if (typeof artifactPath !== 'string' || !artifactPath) {
    throw new Error(
      `Run ${run.id} finished with ${run.status} but has no artifactPath.\n${run.logOutput ?? ''}`
    );
  }
  return artifactPath;
}

function expectAgeCiphertext(bytes: Uint8Array, label: string): void {
  const header = new TextDecoder().decode(bytes.slice(0, 21));
  expect(header, `${label} must start with the age file header`).toBe(
    'age-encryption.org/v1'
  );
}

const RUN_TIMEOUT_MS = 240_000;
const TEST_TIMEOUT_MS = 300_000;

describe('51 encryption', () => {
  test(
    'ciphertext artifacts, restore with retired keys, and recovery recipients',
    async () => {
      const id = uniqueId('enc');

      // --- ensure a key to start from ---------------------------------------
      if (initialActiveKeyId) {
        const active = (await encryptionStatus(lb)).keys.find(
          (key) => key.id === initialActiveKeyId
        );
        if (!active) throw new Error(`active key ${initialActiveKeyId} disappeared`);
        keyA = {
          id: active.id,
          recipient: active.recipient,
          identity: await revealAgeIdentity(lb, active.id, LB_PASSWORD),
        };
      } else {
        const created = await generateAgeKeyViaVault(
          lb,
          `lbt-g5-enc-a-${id}`,
          LB_PASSWORD
        );
        keyA = { id: created.id, recipient: created.recipient, identity: created.identity };
      }
      expect(keyA.identity.startsWith('AGE-SECRET-KEY-')).toBe(true);

      // --- 1) encrypted backup with key A -----------------------------------
      const source = `/data/enc-src-${id}`;
      const baseName = path.basename(source);
      await createDataset(SERVICES.lb, source);
      const sourceManifest = await manifest(SERVICES.lb, source);
      expect(sourceManifest.length).toBeGreaterThanOrEqual(15);

      const configA = await lb.createBackup(
        encryptedPathBackupInput({
          name: `g5-enc-a-${id}`,
          sourcePath: source,
          destinationPath: `/backups/enc-a-${id}`,
        })
      );
      const runA = await lb.runBackupToCompletion(configA.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(runA.status).toBe('success');
      const artifactA = artifactPathOf(runA);
      expect(artifactA.endsWith('.age')).toBe(true);
      expect(runA.logOutput ?? '').toContain('Encryption: age');

      await withTempDir('lbt-enc-a', async (dir) => {
        const downloaded = path.join(dir, 'artifact.tar.gz.age');
        const { bytes } = await downloadArtifact(lb, runA.id, downloaded);
        expectAgeCiphertext(bytes, 'key A artifact');

        // Offline decryption with key A's identity: exactly what an operator
        // would do with a vault export.
        const plain = path.join(dir, 'artifact.tar.gz');
        await ageDecryptFile({ inputPath: downloaded, outputPath: plain, identity: keyA!.identity });
        const tree = path.join(dir, 'tree');
        await extractTarGz(plain, tree);
        const extracted = path.join(tree, baseName);
        const offlineManifest = await hostManifest(extracted);
        compareManifests(
          sourceManifest,
          offlineManifest,
          'offline decryption with key A (source vs age CLI output)'
        );
      });

      // Online restore (LB decrypts the same artifact).
      const restoredA = `/data/enc-restored-a-${id}`;
      const restoreA = await lb.restore(runA.id, {
        targetPath: restoredA,
        allowRetarget: true,
      });
      expect(restoreA.success).toBe(true);
      compareManifests(
        sourceManifest,
        await manifest(SERVICES.lb, restoredA),
        'restore of the encrypted run A'
      );

      // --- 2) rotate: A is retired, B becomes active -----------------------
      const createdB = await generateAgeKeyViaVault(lb, `lbt-g5-enc-b-${id}`, LB_PASSWORD);
      keyB = { id: createdB.id, recipient: createdB.recipient };
      const afterRotation = await encryptionStatus(lb);
      expect(afterRotation.activeKeyId).toBe(createdB.id);
      const keyARow = afterRotation.keys.find((key) => key.id === keyA!.id);
      expect(keyARow?.status).toBe('retired');

      const configB = await lb.createBackup(
        encryptedPathBackupInput({
          name: `g5-enc-b-${id}`,
          sourcePath: source,
          destinationPath: `/backups/enc-b-${id}`,
        })
      );
      const runB = await lb.runBackupToCompletion(configB.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(runB.status).toBe('success');
      expect(artifactPathOf(runB)).not.toBe(artifactA);

      const restoredB = `/data/enc-restored-b-${id}`;
      const restoreB = await lb.restore(runB.id, {
        targetPath: restoredB,
        allowRetarget: true,
      });
      expect(restoreB.success).toBe(true);
      compareManifests(
        sourceManifest,
        await manifest(SERVICES.lb, restoredB),
        'restore of the run encrypted with the new key B'
      );

      // The old artifact must still restore after rotation: decrypt tries the
      // retired identity too.
      const restoredAAgain = `/data/enc-restored-a2-${id}`;
      const restoreAAgain = await lb.restore(runA.id, {
        targetPath: restoredAAgain,
        allowRetarget: true,
      });
      expect(restoreAAgain.success).toBe(true);
      compareManifests(
        sourceManifest,
        await manifest(SERVICES.lb, restoredAAgain),
        'restore of the old run after rotating to key B'
      );

      // --- 3) recovery recipient decrypts offline --------------------------
      const external = await generateAgeKeyOutsideLb();
      expect(external.recipient.startsWith('age1')).toBe(true);
      const added = await lb.post<{
        recipient: { id: string; recipient: string; label: string };
      }>('/api/encryption', {
        action: 'addRecovery',
        recipient: external.recipient,
        label: `lbt-g5-recovery-${id}`,
        currentPassword: LB_PASSWORD,
      });
      expect(added.status).toBe(201);
      recovery = { id: added.data.recipient.id, ...external };

      const configR = await lb.createBackup(
        encryptedPathBackupInput({
          name: `g5-enc-r-${id}`,
          sourcePath: source,
          destinationPath: `/backups/enc-r-${id}`,
        })
      );
      const runR = await lb.runBackupToCompletion(configR.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(runR.status).toBe('success');

      await withTempDir('lbt-enc-r', async (dir) => {
        const downloaded = path.join(dir, 'artifact.tar.gz.age');
        const { bytes } = await downloadArtifact(lb, runR.id, downloaded);
        expectAgeCiphertext(bytes, 'recovery artifact');

        const plain = path.join(dir, 'artifact.tar.gz');
        await ageDecryptFile({ inputPath: downloaded, outputPath: plain, identity: external.identity });
        const tree = path.join(dir, 'tree');
        await extractTarGz(plain, tree);
        compareManifests(
          sourceManifest,
          await hostManifest(path.join(tree, baseName)),
          'offline decryption with the external recovery identity'
        );
      });

      // Recovery recipients are additive: the vault still decrypts the run.
      const restoredR = `/data/enc-restored-r-${id}`;
      const restoreR = await lb.restore(runR.id, {
        targetPath: restoredR,
        allowRetarget: true,
      });
      expect(restoreR.success).toBe(true);
      compareManifests(
        sourceManifest,
        await manifest(SERVICES.lb, restoredR),
        'restore of the run with a recovery recipient configured'
      );
    },
    TEST_TIMEOUT_MS
  );
});
