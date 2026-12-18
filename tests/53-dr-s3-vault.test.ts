/**
 * P2-05 — disaster recovery: vault export/import + encrypted artifact on S3.
 *
 * Flow under test:
 * 1. `lb` makes an encrypted path backup to MinIO (bucket `lbt-dst`).
 * 2. The age vault is exported with a passphrase (`exportPassphrase`).
 * 3. `lb-peer` — a second, unpaired LazyBackup instance — imports that vault
 *    and gets the same S3 profile.
 *
 * Finding: there is **no** API endpoint to restore an artifact on an instance
 * that does not own the history row (restore/download resolve a
 * `backup_history` row + its `configSnapshot`). The real DR path is therefore
 * to restore the instance meta-backup (SQLite DB, containing configs, history
 * and the S3 profile) plus the vault, after which `/api/history/:id/restore`
 * works again. This test documents that gap and verifies the manual DR the
 * hard way: pull the object straight from MinIO and decrypt it outside
 * LazyBackup with the exported identity, then compare the tree manifest.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import { compareManifests } from '../src/lib/assert';
import { LB_PASSWORD, MINIO, SERVICES } from '../src/lib/env';
import { createDataset, manifest } from '../src/lib/fixtures';
import {
  ageDecryptFile,
  encryptionStatus,
  ensureActiveAgeKey,
  extractTarGz,
  hostManifest,
  minioDownload,
  minioList,
  parseS3ArtifactPath,
  recipientForIdentity,
  sha256File,
  uniqueId,
  withTempDir,
} from '../src/lib/git-crypto';
import { LbClient } from '../src/lib/lb';
import type { HistoryEntry } from '../src/lib/lb';

let lb: LbClient;
let peer: LbClient;
let peerPreImportActiveId: string | null = null;

beforeAll(async () => {
  lb = await LbClient.create('lb');
  peer = await LbClient.create('lb-peer');
  await lb.bootstrap();
  await peer.bootstrap();
  const status = await encryptionStatus(peer);
  peerPreImportActiveId = status.activeKeyId;
});

afterAll(async () => {
  // Leave lb-peer's vault usable: if this file imported a key over an existing
  // active one, reactivate the original. Imported identities stay in the vault
  // (they are still useful for decrypting old artifacts).
  try {
    if (!peerPreImportActiveId) return;
    const status = await encryptionStatus(peer);
    if (status.activeKeyId !== peerPreImportActiveId) {
      await peer.post('/api/encryption', {
        action: 'setActive',
        keyId: peerPreImportActiveId,
        currentPassword: LB_PASSWORD,
      });
    }
  } catch (error) {
    console.warn(`dr afterAll: could not restore lb-peer active key: ${String(error)}`);
  }
});

const RUN_TIMEOUT_MS = 240_000;
const TEST_TIMEOUT_MS = 300_000;

function encryptedS3BackupInput(options: {
  name: string;
  sourcePath: string;
  s3ProfileId: string;
  prefix: string;
}) {
  return {
    name: options.name,
    sourceKind: 'local',
    destinationKind: 's3',
    sourceType: 'path',
    sourcePath: options.sourcePath,
    destinationS3ProfileId: options.s3ProfileId,
    destinationPath: options.prefix,
    schedule: '0 3 * * *',
    enabled: false,
    enableEncryption: true,
    enableDedup: false,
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

describe('53 disaster recovery via vault export', () => {
  test(
    'S3 ciphertext is decryptable with the exported vault identity on a fresh instance',
    async () => {
      const id = uniqueId('dr');
      const source = `/data/dr-src-${id}`;
      const baseName = path.basename(source);
      const prefix = `lbt-g5/dr-${id}`;

      const active = await ensureActiveAgeKey(lb, LB_PASSWORD);
      await createDataset(SERVICES.lb, source);
      const sourceManifest = await manifest(SERVICES.lb, source);

      // --- 1) encrypted backup to MinIO ------------------------------------
      const profile = await lb.createS3Profile({
        name: `g5-dr-s3-${id}`,
        endpoint: MINIO.endpoint,
        region: MINIO.region,
        bucket: MINIO.destinationBucket,
        accessKeyId: MINIO.accessKeyId,
        secretAccessKey: MINIO.secretAccessKey,
        forcePathStyle: true,
      });
      expect((await lb.testS3Profile(profile.id)).success).toBe(true);

      const config = await lb.createBackup(
        encryptedS3BackupInput({
          name: `g5-dr-backup-${id}`,
          sourcePath: source,
          s3ProfileId: profile.id,
          prefix,
        })
      );
      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');
      const artifactPath = artifactPathOf(run);
      expect(artifactPath.startsWith(`s3://${MINIO.destinationBucket}/`)).toBe(true);
      expect(artifactPath.endsWith('.tar.gz.age')).toBe(true);

      const { bucket, key } = parseS3ArtifactPath(artifactPath);
      expect(key.startsWith(`${prefix}/`)).toBe(true);
      // `mc ls --recursive` prints keys relative to the requested prefix.
      const keys = await minioList(bucket, prefix);
      expect(keys).toContain(key.slice(prefix.length + 1));

      // --- 2) export the vault (passphrase-wrapped) ------------------------
      const exportPassphrase = `lbt-g5-vault-export-${id}`;
      const exported = await lb.post<{ id: string; filename: string; armored: string }>(
        '/api/encryption',
        {
          action: 'exportPassphrase',
          keyId: active.id,
          passphrase: exportPassphrase,
          currentPassword: LB_PASSWORD,
        }
      );
      expect(exported.status).toBe(200);
      expect(exported.data.armored).toContain('BEGIN AGE ENCRYPTED FILE');

      await withTempDir('lbt-dr', async (dir) => {
        const vaultFile = path.join(dir, 'vault.age');
        await Bun.write(vaultFile, exported.data.armored);

        // The export is a real age file: decrypting it with the passphrase is
        // the first step of a real DR.
        const identityFile = path.join(dir, 'identity.txt');
        await ageDecryptFile({
          inputPath: vaultFile,
          outputPath: identityFile,
          passphrase: exportPassphrase,
        });
        const identity = (await Bun.file(identityFile).text()).trim();
        expect(identity.startsWith('AGE-SECRET-KEY-')).toBe(true);
        expect(await recipientForIdentity(identity)).toBe(active.recipient);

        // Pull the object straight from MinIO — LB is not involved.
        const objectDir = path.join(dir, 'object');
        await fs.mkdir(objectDir, { recursive: true });
        const downloaded = await minioDownload(bucket, key, objectDir);

        const downloadBytes = await Bun.file(downloaded).arrayBuffer();
        expect(new TextDecoder().decode(new Uint8Array(downloadBytes).slice(0, 21))).toBe(
          'age-encryption.org/v1'
        );
        if (typeof run.artifactSha256 === 'string' && run.artifactSha256) {
          expect(await sha256File(downloaded)).toBe(run.artifactSha256);
        }

        // Offline DR: decrypt with the exported identity and verify the tree.
        const plain = path.join(dir, 'artifact.tar.gz');
        await ageDecryptFile({ inputPath: downloaded, outputPath: plain, identity });
        const tree = path.join(dir, 'tree');
        await extractTarGz(plain, tree);
        compareManifests(
          sourceManifest,
          await hostManifest(path.join(tree, baseName)),
          'decrypted S3 artifact vs the original dataset'
        );

        // --- 3) a fresh instance imports the same vault -------------------
        const peerStatusBefore = await encryptionStatus(peer);
        if (!peerStatusBefore.keys.some((key) => key.recipient === active.recipient)) {
          const imported = await peer.post('/api/encryption', {
            action: 'import',
            identity,
            label: `lbt-g5-imported-${id}`,
            currentPassword: LB_PASSWORD,
          });
          expect([200, 201]).toContain(imported.status);
        }
        const peerStatusAfter = await encryptionStatus(peer);
        expect(peerStatusAfter.configured).toBe(true);
        const importedKey = peerStatusAfter.keys.find(
          (key) => key.recipient === active.recipient
        );
        expect(importedKey, 'lb-peer must hold the exported identity').toBeDefined();

        // The new instance can talk to the same S3 endpoint/bucket.
        const peerProfile = await peer.createS3Profile({
          name: `g5-dr-s3-peer-${id}`,
          endpoint: MINIO.endpoint,
          region: MINIO.region,
          bucket: MINIO.destinationBucket,
          accessKeyId: MINIO.accessKeyId,
          secretAccessKey: MINIO.secretAccessKey,
          forcePathStyle: true,
        });
        expect((await peer.testS3Profile(peerProfile.id)).success).toBe(true);

        // --- 4) document/verify the missing restore-by-artifact flow ------
        // History lives in the DB, not in S3: without an instance restore the
        // new instance cannot address the old run (404), and no API accepts an
        // artifact path + identity directly.
        const missing = await peer.get(`/api/history/${run.id}`, { allowError: true });
        expect(missing.status).toBe(404);
        const restoreAttempt = await peer.post(
          `/api/history/${run.id}/restore?wait=1`,
          { confirm: true },
          { allowError: true }
        );
        expect(restoreAttempt.status).toBe(404);

        // The real DR carrier is the instance meta-backup (P1-09): restore the
        // DB (configs + history + profiles) and the vault, then the very same
        // `/api/history/:id/restore` has everything it needs. We verified the
        // crypto half here; replacing lb-peer's DB would destroy the shared
        // test instance, so the code path is documented in the report.
      });
    },
    TEST_TIMEOUT_MS
  );
});
