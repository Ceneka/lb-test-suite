/**
 * 142 — manual disaster recovery from a History download, booted on a real
 * LazyBackup instance.
 *
 * Unlike 53 (which decrypts an S3 artifact outside LazyBackup), this follows
 * the documented manual path (docs/usage.md step 8 / docs/features.md):
 * download the passphrase-wrapped instance archive from History, decrypt and
 * unpack it with the standard age CLI + tar, replace the database of a fresh
 * instance, start it, log in with the old password and restore an encrypted,
 * deduplicated path backup stored on S3 — the real product doing the restore.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { compareManifests } from '../src/lib/assert';
import { LB_PASSWORD, MINIO, SERVICES, compose } from '../src/lib/env';
import { createDataset, manifest, pathExists, writeTextFile } from '../src/lib/fixtures';
import {
  ageDecryptFile,
  encryptionStatus,
  extractTarGz,
  parseS3ArtifactPath,
  uniqueId,
  withTempDir,
} from '../src/lib/git-crypto';
import { LbClient } from '../src/lib/lb';
import {
  RECOVERY_SERVICES,
  recreateService,
  removeProjectVolume,
  serviceClient,
  sleep,
  waitForServiceHealth,
  withProjectVolume,
} from '../src/lib/recovery';

const TEST_TIMEOUT_MS = 600_000;
const RUN_TIMEOUT_MS = 300_000;
const ARCHIVE_PASSPHRASE = 'lbt-manual-recovery-passphrase-123';

let lb: LbClient;
let activeKeyId = '';
let activeRecipient = '';
let configId = '';
let runId = '';
let instanceRunId = '';
let sourcePath = '';
let sourceManifest: Awaited<ReturnType<typeof manifest>> = [];

beforeAll(async () => {
  await recreateService(SERVICES.lbDr, [
    RECOVERY_SERVICES.dataVolume,
    RECOVERY_SERVICES.backupsVolume,
    RECOVERY_SERVICES.srcVolume,
  ]);
  lb = await serviceClient(SERVICES.lbDr);
  await lb.bootstrap(LB_PASSWORD);
  const status = await encryptionStatus(lb);
  if (!status.configured) {
    await lb.post('/api/encryption', {
      action: 'generate',
      label: `manual-vault-${uniqueId('k')}`,
      currentPassword: LB_PASSWORD,
    });
  }
  const after = await encryptionStatus(lb);
  activeKeyId = after.activeKeyId ?? '';
  activeRecipient = after.recipient ?? '';
  expect(activeKeyId).toBeTruthy();
  expect(activeRecipient.startsWith('age1')).toBe(true);
}, TEST_TIMEOUT_MS);

afterAll(async () => {
  await waitForServiceHealth(SERVICES.lbDr).catch(() => undefined);
}, TEST_TIMEOUT_MS);

describe('142 manual recovery from a downloaded instance archive', () => {
  test(
    'a fresh LazyBackup boots from the hand-unpacked archive and restores a dedup+encrypted S3 backup',
    async () => {
      const id = uniqueId('manual');
      sourcePath = `/data/manual-src-${id}`;
      const destinationPath = `/backups/manual-inst-${id}`;
      const s3Prefix = `manual-${id}`;

      await createDataset(SERVICES.lbDr, sourcePath);
      await writeTextFile(SERVICES.lbDr, `${sourcePath}/manual-marker.txt`, `manual-${id}\n`);
      sourceManifest = await manifest(SERVICES.lbDr, sourcePath);

      const profile = await lb.createS3Profile({
        name: `manual-s3-${id}`,
        endpoint: MINIO.endpoint,
        region: MINIO.region,
        bucket: MINIO.destinationBucket,
        accessKeyId: MINIO.accessKeyId,
        secretAccessKey: MINIO.secretAccessKey,
        forcePathStyle: true,
      });
      expect((await lb.testS3Profile(profile.id)).success).toBe(true);

      const config = await lb.createBackup({
        name: `manual-dedup-s3-${id}`,
        sourceKind: 'local',
        destinationKind: 's3',
        sourceType: 'path',
        sourcePath,
        destinationS3ProfileId: profile.id,
        destinationPath: s3Prefix,
        schedule: '0 3 * * *',
        enabled: false,
        enableEncryption: true,
        enableDedup: true,
        deleteExtraneous: false,
        enableVersioning: false,
        enableFileRetention: false,
      });
      configId = config.id;
      const run = await lb.runBackupToCompletion(configId, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');
      runId = run.id;
      expect(run.logOutput ?? '').toContain('Deduplicated storage:');
      const artifact = String(run.artifactPath ?? '');
      expect(artifact.endsWith('.chunks.json')).toBe(true);
      expect(artifact.startsWith(`s3://${MINIO.destinationBucket}/`)).toBe(true);
      const parsed = parseS3ArtifactPath(artifact);
      expect(parsed.key.startsWith(`${s3Prefix}/`)).toBe(true);
      expect(run.artifactSha256).toMatch(/^[0-9a-f]{64}$/);

      // Instance meta-backup (passphrase-wrapped) on the local backup volume.
      const instanceConfig = await lb.createBackup({
        name: `manual-instance-${id}`,
        sourceKind: 'local',
        destinationKind: 'local',
        sourceType: 'lazybackup_instance',
        sourcePath: '',
        destinationPath,
        instanceBackupPassphrase: ARCHIVE_PASSPHRASE,
        schedule: '0 3 * * *',
        enabled: false,
        enableEncryption: false,
        enableDedup: false,
        deleteExtraneous: false,
        enableVersioning: false,
        enableFileRetention: false,
      });
      const instanceRun = await lb.runBackupToCompletion(instanceConfig.id, {
        timeoutMs: RUN_TIMEOUT_MS,
      });
      expect(instanceRun.status).toBe('success');
      instanceRunId = instanceRun.id;
      expect(instanceRun.artifactPath).toMatch(/\.tar\.gz\.age$/);

      // --- Download from History (the documented manual DR source) ----------
      const downloaded = await lb.download(instanceRunId);
      expect(downloaded.filename ?? '').toMatch(/\.tar\.gz\.age$/);
      expect(new TextDecoder().decode(downloaded.bytes.slice(0, 21))).toBe(
        'age-encryption.org/v1'
      );

      await withTempDir('lbt-manual-dr', async (dir) => {
        const archivePath = path.join(dir, 'instance.tar.gz.age');
        await fs.writeFile(archivePath, downloaded.bytes);
        const tarball = path.join(dir, 'instance.tar.gz');
        await ageDecryptFile({
          inputPath: archivePath,
          outputPath: tarball,
          passphrase: ARCHIVE_PASSPHRASE,
        });
        const bundle = path.join(dir, 'bundle');
        await extractTarGz(tarball, bundle);
        const manifestJson = JSON.parse(
          await fs.readFile(path.join(bundle, 'manifest.json'), 'utf8')
        ) as { format: string };
        expect(manifestJson.format).toBe('lazybackup-instance-v1');
        const dbBytes = await fs.readFile(path.join(bundle, 'data.db'));
        expect(new TextDecoder().decode(dbBytes.subarray(0, 16))).toBe('SQLite format 3\0');
        await fs.access(path.join(bundle, 'age-vault.json'));
        await fs.access(path.join(bundle, 'ssh-keys.json'));

        // --- Replace the database of a fresh instance ---------------------
        // Recreate the container and an empty data volume without booting it,
        // then copy in the unpacked database before the first start.
        await compose(['rm', '-sf', SERVICES.lbDr], { allowFailure: true });
        await removeProjectVolume(RECOVERY_SERVICES.dataVolume);
        await compose(['up', '--no-start', SERVICES.lbDr]);

        // Stop LazyBackup, put the unpacked database in its data volume and
        // start again. age_keys/ssh_keys live inside data.db; age-vault.json
        // and ssh-keys.json are the extra plaintext exports.
        await withProjectVolume(
          RECOVERY_SERVICES.dataVolume,
          `set -eu
rm -f /target/data.db-wal /target/data.db-shm
cp /src/data.db /target/data.db
chmod 600 /target/data.db`,
          [{ hostPath: bundle, target: '/src' }]
        );

        await compose(['start', SERVICES.lbDr]);
        await waitForServiceHealth(SERVICES.lbDr);
        const booted = await serviceClient(SERVICES.lbDr);
        const auth = await booted.authStatus();
        expect(auth.authEnabled).toBe(true);
        expect(auth.hasPassword).toBe(true);
        await booted.login(LB_PASSWORD);

        // Config, history, age key and S3 profile all came back with the DB.
        const configs = await booted.get<Array<{ id: string }>>('/api/backups');
        expect(configs.data.some((item) => item.id === configId)).toBe(true);
        const enc = await encryptionStatus(booted);
        expect(enc.configured).toBe(true);
        expect(enc.activeKeyId).toBe(activeKeyId);
        expect(enc.recipient).toBe(activeRecipient);
        const history = await booted.get<{ history: Array<{ id: string }> }>('/api/history');
        expect(history.data.history.some((item) => item.id === runId)).toBe(true);
        const historyEntry = await booted.getHistory(runId);
        expect(historyEntry.status).toBe('success');
        expect(historyEntry.artifactPath).toBe(artifact);

        // --- Restore the encrypted dedup S3 backup on the booted instance ---
        const restoredPath = `/data/manual-restored-${id}`;
        const restore = await booted.restore(runId, {
          targetPath: restoredPath,
          allowRetarget: true,
        });
        expect(restore.success).toBe(true);
        expect(restore.log ?? '').toContain('Restore completed successfully.');
        expect(await pathExists(SERVICES.lbDr, restoredPath)).toBe(true);
        compareManifests(
          sourceManifest,
          await manifest(SERVICES.lbDr, restoredPath),
          `restored dedup S3 backup ${restoredPath} vs original ${sourcePath}`
        );
      });
    },
    TEST_TIMEOUT_MS
  );
});
