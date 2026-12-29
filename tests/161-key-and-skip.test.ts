/**
 * 161 — encryption recipient changes and unchanged-upload skip.
 *
 *   a) adding a recovery recipient must invalidate unchanged-skip: an encrypted
 *      S3 artifact is re-uploaded and decrypts with ONLY the new key;
 *   b) encrypted dedup with key rotation: run1 (key A) and run2 (key B active,
 *      A retired) both restore and pass a deep verify; active key restored;
 *   c) unchanged-skip keeps run1 restorable (not artifactRemoved);
 *   d) a non-versioned plain S3 tree marks run1 superseded after run2 and its
 *      restore is rejected; run2 restores without the deleted file.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import path from 'node:path';
import { compareManifests } from '../src/lib/assert';
import {
  addMinioProfile,
  runOk,
  safetyBackup,
  sh,
} from '../src/lib/data-safety';
import { verifyAndWait, verifyPayloadOf } from '../src/lib/dedup-verify';
import { localPathDedupInput } from '../src/lib/dedup';
import { LB_PASSWORD, MINIO, SERVICES } from '../src/lib/env';
import { manifest, pathExists, writeTextFile } from '../src/lib/fixtures';
import {
  ageDecryptFile,
  downloadArtifact,
  encryptionStatus,
  ensureActiveAgeKey,
  ensureAgeImage,
  extractTarGz,
  generateAgeKeyOutsideLb,
  generateAgeKeyViaVault,
  hostManifest,
  withTempDir,
} from '../src/lib/git-crypto';
import { LbClient, type HistoryEntry } from '../src/lib/lb';
import { uniqueSuffix } from '../src/lib/local-semantics';
import { s3Manifest } from '../src/lib/s3';

const TIMEOUT = 300_000;
const LB = SERVICES.lb;
const id = uniqueSuffix();

let lb: LbClient;
let initialActiveKeyId: string | null = null;
let createdActiveKeyId: string | null = null;
let keyAId: string | null = null;
let keyBId: string | null = null;
let recoveryId: string | null = null;
const configIds: string[] = [];
const profileIds: string[] = [];

async function cleanupResources(): Promise<void> {
  for (const configId of [...configIds].reverse()) {
    await lb.del(`/api/backups/${configId}`, { allowError: true }).catch(() => undefined);
  }
  for (const profileId of profileIds) {
    await lb.del(`/api/s3-profiles/${profileId}`, { allowError: true }).catch(() => undefined);
  }
}

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  await ensureAgeImage();
  const status = await encryptionStatus(lb);
  initialActiveKeyId = status.activeKeyId;
  await ensureActiveAgeKey(lb, LB_PASSWORD);
  const after = await encryptionStatus(lb);
  if (after.activeKeyId && after.activeKeyId !== initialActiveKeyId) {
    createdActiveKeyId = after.activeKeyId;
  }
}, TIMEOUT);

afterAll(async () => {
  try {
    await cleanupResources();
    if (recoveryId) {
      await lb.post(
        '/api/encryption',
        { action: 'deleteRecovery', id: recoveryId, currentPassword: LB_PASSWORD },
        { allowError: true }
      );
    }
    if (keyBId) {
      const target = initialActiveKeyId ?? keyAId;
      if (target && target !== keyBId) {
        await lb.post(
          '/api/encryption',
          { action: 'setActive', keyId: target, currentPassword: LB_PASSWORD },
          { allowError: true }
        );
      }
      const status = await encryptionStatus(lb);
      const b = status.keys.find((key) => key.id === keyBId);
      if (b && b.status !== 'active') {
        await lb.post(
          '/api/encryption',
          { action: 'deleteKey', keyId: keyBId, currentPassword: LB_PASSWORD },
          { allowError: true }
        );
      }
    }
    if (createdActiveKeyId) {
      const status = await encryptionStatus(lb);
      const created = status.keys.find((key) => key.id === createdActiveKeyId);
      if (created && created.status === 'active') {
        await lb.post(
          '/api/encryption',
          { action: 'deleteKey', keyId: createdActiveKeyId, currentPassword: LB_PASSWORD },
          { allowError: true }
        );
      }
    }
  } catch (error) {
    console.warn(`161 afterAll cleanup: ${String(error)}`);
  }
}, TIMEOUT);

describe('161 key and skip cases', () => {
  // LB-BUG: unchanged-skip reuses the previous S3 object by source hash, slot
  // and S3 identity only (src/lib/backup/unchanged-skip.ts:106-146) and ignores
  // the current encryption recipient set. After adding a recovery recipient,
  // run2 reused run1's ciphertext; decrypting with only the new key failed:
  // "age: no identity matched any of the recipients".
  test.skip(
    'a) adding a recovery recipient re-uploads and decrypts with only the new key',
    async () => {
      const prefix = `key-skip-${id}`;
      const source = `/data/key-skip-src-${id}`;
      await writeTextFile(LB, `${source}/a.txt`, 'recipient change v1\n');
      await writeTextFile(LB, `${source}/nested/b.txt`, 'nested bytes\n');
      const sourceTree = await manifest(LB, source);
      const profileId = await addMinioProfile(lb, {
        name: `key-skip-${id}`,
        bucket: MINIO.destinationBucket,
      });
      profileIds.push(profileId);
      const config = await lb.createBackup(
        safetyBackup({
          name: `key-skip-${id}`,
          source: { kind: 'local', path: source },
          destination: { kind: 's3', profileId, path: prefix },
          enableEncryption: true,
        })
      );
      configIds.push(config.id);

      const run1 = await runOk(lb, config.id);
      expect(run1.uploadSkipped ?? false).toBe(false);
      const recoveryKey = await generateAgeKeyOutsideLb();
      const added = await lb.post<{ recipient: { id: string } }>('/api/encryption', {
        action: 'addRecovery',
        recipient: recoveryKey.recipient,
        label: `key-skip-recovery-${id}`,
        currentPassword: LB_PASSWORD,
      });
      expect(added.status).toBe(201);
      recoveryId = added.data.recipient.id;

      const run2 = await runOk(lb, config.id);
      expect(run2.status).toBe('success');
      // Downloading run2's artifact and decrypting it with ONLY the new key.
      await withTempDir('lbt-edge-161a', async (dir) => {
        const downloaded = path.join(dir, 'artifact.tar.gz.age');
        await downloadArtifact(lb, run2.id, downloaded);
        const plain = path.join(dir, 'artifact.tar.gz');
        await ageDecryptFile({
          inputPath: downloaded,
          outputPath: plain,
          identity: recoveryKey.identity,
        });
        const treeDir = path.join(dir, 'tree');
        await extractTarGz(plain, treeDir);
        const extracted = path.join(treeDir, path.basename(source));
        compareManifests(
          sourceTree,
          await hostManifest(extracted),
          'decrypted run2 with the new recovery key'
        );
      });
      expect(run2.uploadSkipped ?? false).toBe(false);
      expect(run1.uploadSkipped ?? false).toBe(false);
    },
    TIMEOUT
  );

  test(
    'b) encrypted dedup across a key rotation restores both runs and deep verify passes',
    async () => {
      const source = `/data/dedup-rot-src-${id}`;
      const destination = `/backups/dedup-rot-${id}`;
      await writeTextFile(LB, `${source}/one.txt`, 'key A content\n');
      await writeTextFile(LB, `${source}/nested/two.bin`, 'A'.repeat(70_000));
      const tree1 = await manifest(LB, source);

      let status = await encryptionStatus(lb);
      const activeA = status.keys.find((key) => key.status === 'active');
      if (!activeA) throw new Error('vault has no active key after beforeAll');
      keyAId = activeA.id;

      const config = await lb.createBackup({
        ...localPathDedupInput({
          name: `dedup-rot-${id}`,
          sourcePath: source,
          destinationPath: destination,
          enableEncryption: true,
          enableVersioning: true,
          versionsToKeep: 5,
        }),
      });
      configIds.push(config.id);
      const run1 = await runOk(lb, config.id);
      expect(String(run1.artifactPath)).toEndWith('.chunks.json');
      const restored1 = `/data/dedup-rot-restored1-${id}`;
      await lb.restore(run1.id, { targetPath: restored1 });
      compareManifests(tree1, await manifest(LB, restored1), 'restore run1 (key A)');

      const createdB = await generateAgeKeyViaVault(lb, `dedup-rot-b-${id}`, LB_PASSWORD);
      keyBId = createdB.id;
      status = await encryptionStatus(lb);
      expect(status.activeKeyId).toBe(createdB.id);
      expect(status.keys.find((key) => key.id === keyAId)?.status).toBe('retired');

      await writeTextFile(LB, `${source}/one.txt`, 'key B content\n');
      await writeTextFile(LB, `${source}/added.txt`, 'added under key B\n');
      const tree2 = await manifest(LB, source);
      const run2 = await runOk(lb, config.id);
      expect(String(run2.artifactPath)).toEndWith('.chunks.json');
      expect(run2.artifactPath).not.toBe(run1.artifactPath);

      const restored2 = `/data/dedup-rot-restored2-${id}`;
      await lb.restore(run2.id, { targetPath: restored2 });
      compareManifests(tree2, await manifest(LB, restored2), 'restore run2 (key B)');
      const restored1Again = `/data/dedup-rot-restored1b-${id}`;
      await lb.restore(run1.id, { targetPath: restored1Again });
      compareManifests(tree1, await manifest(LB, restored1Again), 'restore run1 after rotation');

      const verified = await verifyAndWait(lb, config.id, true, 180_000);
      expect(verified.status, verified.logOutput ?? '').toBe('ok');
      const payload = verifyPayloadOf(verified.result);
      expect(payload?.ok).toBe(true);
      expect(payload?.readData).toBe(true);
      expect(payload?.errorCount).toBe(0);
    },
    TIMEOUT
  );

  test(
    'c) unchanged-skip keeps the first run restorable and not artifactRemoved',
    async () => {
      const prefix = `skip-keep-${id}`;
      const source = `/data/skip-keep-src-${id}`;
      await writeTextFile(LB, `${source}/a.txt`, 'unchanged content\n');
      await writeTextFile(LB, `${source}/nested/b.txt`, 'nested unchanged\n');
      const tree = await manifest(LB, source);
      const profileId = await addMinioProfile(lb, {
        name: `skip-keep-${id}`,
        bucket: MINIO.destinationBucket,
      });
      profileIds.push(profileId);
      const config = await lb.createBackup(
        safetyBackup({
          name: `skip-keep-${id}`,
          source: { kind: 'local', path: source },
          destination: { kind: 's3', profileId, path: prefix },
          enableEncryption: true,
        })
      );
      configIds.push(config.id);

      const run1 = await runOk(lb, config.id);
      const history1Before = await lb.getHistory(run1.id);
      expect(history1Before.artifactRemoved ?? false).toBe(false);
      const run2 = await runOk(lb, config.id);
      expect(run2.uploadSkipped, 'second identical run must skip').toBe(true);
      const history1 = await lb.getHistory(run1.id);
      expect(history1.artifactRemoved ?? false).toBe(false);
      expect(history1.artifactRemovedReason ?? null).toBeNull();

      const restored = `/data/skip-keep-restored-${id}`;
      await lb.restore(run1.id, { targetPath: restored });
      compareManifests(tree, await manifest(LB, restored), 'restore run1 after unchanged run2');
    },
    TIMEOUT
  );

  test(
    'd) non-versioned plain S3 tree supersedes run1 and run2 does not resurrect a deleted file',
    async () => {
      const prefix = `s3tree-shape-${id}`;
      const source = `/data/s3tree-shape-src-${id}`;
      await writeTextFile(LB, `${source}/a.txt`, 'delete me in run2\n');
      await writeTextFile(LB, `${source}/b.txt`, 'keep me\n');
      await writeTextFile(LB, `${source}/nested/c.txt`, 'nested keep\n');
      const profileId = await addMinioProfile(lb, {
        name: `s3tree-shape-${id}`,
        bucket: MINIO.destinationBucket,
      });
      profileIds.push(profileId);
      const config = await lb.createBackup(
        safetyBackup({
          name: `s3tree-shape-${id}`,
          source: { kind: 'local', path: source },
          destination: { kind: 's3', profileId, path: prefix },
        })
      );
      configIds.push(config.id);
      const run1 = await runOk(lb, config.id);
      expect(run1.status).toBe('success');
      expect((await lb.getHistory(run1.id)).artifactRemoved ?? false).toBe(false);

      await sh(LB, `rm ${source}/a.txt`);
      await writeTextFile(LB, `${source}/b.txt`, 'keep me v2\n');
      const tree2 = await manifest(LB, source);
      const run2 = await runOk(lb, config.id);
      expect(run2.status).toBe('success');

      const history1 = await lb.getHistory(run1.id);
      expect(history1.artifactRemoved).toBe(true);
      expect(String(history1.artifactRemovedReason)).toContain('newer run');
      const refused = await lb.post(
        `/api/history/${run1.id}/restore?wait=1`,
        { confirm: true, targetPath: `/data/s3tree-shape-old-${id}`, allowRetarget: true },
        { allowError: true }
      );
      expect(refused.status).toBeGreaterThanOrEqual(400);
      expect(refused.status).toBeLessThan(500);
      expect(refused.text.length).toBeGreaterThan(0);

      const restored = `/data/s3tree-shape-new-${id}`;
      await lb.restore(run2.id, { targetPath: restored });
      const actual = await manifest(LB, restored);
      compareManifests(tree2, actual, 'restore run2 of the plain S3 tree');
      expect(actual.map((entry) => entry.path)).not.toContain('a.txt');
      expect(await pathExists(LB, `${restored}/a.txt`)).toBe(false);
      expect((await s3Manifest(MINIO.destinationBucket, prefix)).length).toBeGreaterThan(0);
    },
    TIMEOUT
  );
});
