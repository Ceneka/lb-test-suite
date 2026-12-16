/**
 * Deduplicated storage (`enableDedup`) — remote encrypted destinations.
 *
 * Covers:
 * 4. SSH destination (`ssh-a`) with `enableEncryption: true`: the packs and
 *    `.idx.age` indexes land under `<destination>/.lazybackup-chunks/`, every
 *    pack/index starts with the age header, no plaintext dataset marker
 *    appears in any pack, and the run restores byte-for-byte.
 * 5. S3 destination (MinIO `lbt-dst`) with `enableEncryption: true`: keys are
 *    listed under the prefix (`packs/*.pack`, `index/*.idx.age`, manifest
 *    `.chunks.json`), restore succeeds, and download returns a `.age` that
 *    the standard `age` CLI decrypts out of band into a valid `.tar.gz`.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import path from 'node:path';
import { compareManifests } from '../src/lib/assert';
import {
  AGE_HEADER,
  CHUNK_STORE_DIR,
  chunkStoreFiles,
  filePrefix,
  grepInService,
  localPathDedupInput,
  parseChunkManifestText,
  readChunkManifest,
  s3ObjectText,
} from '../src/lib/dedup';
import { LB_PASSWORD, MINIO, SERVICES } from '../src/lib/env';
import {
  createDataset,
  manifest,
  pathExists,
  readTextFile,
  writeTextFile,
} from '../src/lib/fixtures';
import {
  ageDecryptFile,
  ensureActiveAgeKey,
  extractTarGz,
  hostManifest,
  minioList,
  revealAgeIdentity,
  withTempDir,
} from '../src/lib/git-crypto';
import { LbClient } from '../src/lib/lb';
import {
  artifactPathOf,
  createRootServer,
  RUN_TIMEOUT_MS,
  TEST_TIMEOUT_MS,
  uniqueSuffix,
} from '../src/lib/server-paths';
import { s3ObjectHead } from '../src/lib/s3';

const PACK_NAME_RE = /^[0-9a-f]{64}\.pack$/;
const AGE_INDEX_NAME_RE = /^[0-9a-f]{64}\.idx\.age$/;

let lb: LbClient;
let ageIdentity = '';
let sshServerId = '';
let sshKeyId = '';
let s3ProfileId = '';
const configIds: string[] = [];

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();

  const active = await ensureActiveAgeKey(lb, LB_PASSWORD);
  ageIdentity = await revealAgeIdentity(lb, active.id, LB_PASSWORD);
  expect(ageIdentity.startsWith('AGE-SECRET-KEY-')).toBe(true);

  const server = await createRootServer(lb, SERVICES.sshA, 'dedup');
  sshServerId = server.serverId;
  sshKeyId = server.keyId;

  const profile = await lb.createS3Profile({
    name: `dedup-s3-profile-${uniqueSuffix()}`,
    endpoint: MINIO.endpoint,
    region: MINIO.region,
    bucket: MINIO.destinationBucket,
    accessKeyId: MINIO.accessKeyId,
    secretAccessKey: MINIO.secretAccessKey,
    forcePathStyle: true,
  });
  s3ProfileId = profile.id;
  expect((await lb.testS3Profile(s3ProfileId)).success).toBe(true);
}, 180_000);

afterAll(async () => {
  for (const configId of configIds) {
    await lb.del(`/api/backups/${configId}`, { allowError: true }).catch(() => undefined);
  }
  if (sshServerId) {
    await lb.del(`/api/servers/${sshServerId}`, { allowError: true }).catch(() => undefined);
  }
  if (sshKeyId) {
    await lb.del(`/api/ssh-keys/${sshKeyId}`, { allowError: true }).catch(() => undefined);
  }
  if (s3ProfileId) {
    await lb
      .del(`/api/s3-profiles/${s3ProfileId}`, { allowError: true })
      .catch(() => undefined);
  }
}, TEST_TIMEOUT_MS);

describe('95 dedup remote', () => {
  test(
    'encrypted SSH destination stores age-encrypted packs and indexes and restores',
    async () => {
      const id = uniqueSuffix();
      const source = `/data/dedup-ssh-src-${id}`;
      const destination = `/data/dedup-ssh-dst-${id}`;
      const restored = `/data/dedup-ssh-restored-${id}`;
      const configName = `dedup-ssh-${id}`;
      const marker = `dedup-ssh-secret-${id}`;

      await createDataset(SERVICES.lb, source);
      await writeTextFile(SERVICES.lb, `${source}/secret-marker.txt`, `${marker}\n`);
      const before = await manifest(SERVICES.lb, source);

      const config = await lb.createBackup({
        ...localPathDedupInput({
          name: configName,
          sourcePath: source,
          destinationPath: destination,
          enableEncryption: true,
        }),
        destinationKind: 'server',
        destinationServerId: sshServerId,
      });
      configIds.push(config.id);

      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');
      const log = run.logOutput ?? '';
      expect(log).toContain('Deduplicated storage:');
      expect(log).toContain('Chunk manifest:');
      expect(log).toContain('Encryption: age');

      const artifact = artifactPathOf(run);
      expect(artifact).toBe(`${destination}/${configName}.tar.gz.chunks.json`);
      expect(await pathExists(SERVICES.sshA, artifact)).toBe(true);

      const chunkManifest = await readChunkManifest(SERVICES.sshA, artifact);
      expect(chunkManifest.archive).toBe(`${configName}.tar.gz`);
      expect(chunkManifest.encryption).toBe('age');
      expect(chunkManifest.store).toBe(CHUNK_STORE_DIR);
      expect(typeof chunkManifest.sealed).toBe('string');
      expect((chunkManifest.sealed ?? '').length).toBeGreaterThan(0);
      expect(chunkManifest.rawSize).toBeUndefined();
      expect(chunkManifest.contentSha256).toBeUndefined();
      expect(chunkManifest.packs.length).toBeGreaterThanOrEqual(1);
      expect(chunkManifest.chunks.length).toBeGreaterThan(0);

      const store = await chunkStoreFiles(SERVICES.sshA, destination);
      expect(store.packs.length).toBeGreaterThanOrEqual(1);
      expect(store.indexes).toHaveLength(store.packs.length);
      for (const pack of store.packs) expect(pack.name).toMatch(PACK_NAME_RE);
      for (const index of store.indexes) {
        expect(index.name).toMatch(AGE_INDEX_NAME_RE);
      }
      const packIds = store.packs.map((pack) => pack.name.replace(/\.pack$/, ''));
      expect(store.indexes.map((index) => index.name.replace(/\.idx\.age$/, '')).sort()).toEqual(
        packIds.slice().sort()
      );
      for (const packId of chunkManifest.packs) expect(packIds).toContain(packId);

      // Every pack and index is age ciphertext; the manifest holds no plaintext.
      for (const pack of store.packs) {
        expect(
          (await filePrefix(SERVICES.sshA, pack.path, 21)).startsWith(AGE_HEADER),
          `pack ${pack.name} must be age ciphertext`
        ).toBe(true);
      }
      for (const index of store.indexes) {
        expect(
          (await filePrefix(SERVICES.sshA, index.path, 21)).startsWith(AGE_HEADER),
          `index ${index.name} must be age ciphertext`
        ).toBe(true);
      }
      const packDir = `${destination}/${CHUNK_STORE_DIR}/packs`;
      const indexDir = `${destination}/${CHUNK_STORE_DIR}/index`;
      expect(await grepInService(SERVICES.sshA, marker, packDir)).toEqual([]);
      expect(await grepInService(SERVICES.sshA, 'hello lazybackup', packDir)).toEqual([]);
      expect(await grepInService(SERVICES.sshA, 'lazybackup-chunk-index', indexDir)).toEqual(
        []
      );

      const restore = await lb.restore(run.id, {
        targetPath: restored,
        allowRetarget: true,
      });
      expect(restore.success).toBe(true);
      expect(restore.targetPath).toBe(restored);
      compareManifests(
        before,
        await manifest(SERVICES.lb, restored),
        `encrypted dedup SSH restore ${restored}`
      );
      expect(await readTextFile(SERVICES.lb, `${restored}/secret-marker.txt`)).toBe(
        `${marker}\n`
      );
    },
    TEST_TIMEOUT_MS
  );

  test(
    'encrypted S3 destination lists packs/age indexes, restores and downloads a decryptable .age',
    async () => {
      const id = uniqueSuffix();
      const source = `/data/dedup-s3-src-${id}`;
      const prefix = `dedup-s3-${id}`;
      const restored = `/data/dedup-s3-restored-${id}`;
      const configName = `dedup-s3-${id}`;
      const manifestName = `${configName}.tar.gz.chunks.json`;
      const marker = `dedup-s3-secret-${id}`;

      await createDataset(SERVICES.lb, source);
      await writeTextFile(SERVICES.lb, `${source}/secret-marker.txt`, `${marker}\n`);
      const before = await manifest(SERVICES.lb, source);

      const config = await lb.createBackup({
        ...localPathDedupInput({
          name: configName,
          sourcePath: source,
          destinationPath: prefix,
          enableEncryption: true,
        }),
        destinationKind: 's3',
        destinationS3ProfileId: s3ProfileId,
      });
      configIds.push(config.id);

      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');
      const log = run.logOutput ?? '';
      expect(log).toContain('Deduplicated storage:');
      expect(log).toContain('Encryption: age');

      const artifact = artifactPathOf(run);
      expect(artifact).toBe(
        `s3://${MINIO.destinationBucket}/${prefix}/${manifestName}`
      );

      const keys = await minioList(MINIO.destinationBucket, prefix);
      expect(keys).toContain(manifestName);
      const packKeys = keys.filter((key) => key.startsWith(`${CHUNK_STORE_DIR}/packs/`));
      const indexKeys = keys.filter((key) => key.startsWith(`${CHUNK_STORE_DIR}/index/`));
      expect(packKeys.length).toBeGreaterThanOrEqual(1);
      expect(indexKeys).toHaveLength(packKeys.length);
      expect(keys.sort()).toEqual([manifestName, ...packKeys, ...indexKeys].sort());
      for (const key of packKeys) {
        expect(key.slice(`${CHUNK_STORE_DIR}/packs/`.length)).toMatch(PACK_NAME_RE);
      }
      for (const key of indexKeys) {
        expect(key.slice(`${CHUNK_STORE_DIR}/index/`.length)).toMatch(AGE_INDEX_NAME_RE);
      }
      const packIds = packKeys
        .map((key) => key.slice(`${CHUNK_STORE_DIR}/packs/`.length).replace(/\.pack$/, ''))
        .sort();
      expect(
        indexKeys
          .map((key) => key.slice(`${CHUNK_STORE_DIR}/index/`.length).replace(/\.idx\.age$/, ''))
          .sort()
      ).toEqual(packIds);

      const chunkManifest = parseChunkManifestText(
        await s3ObjectText(MINIO.destinationBucket, `${prefix}/${manifestName}`),
        `s3://${MINIO.destinationBucket}/${prefix}/${manifestName}`
      );
      expect(chunkManifest.archive).toBe(`${configName}.tar.gz`);
      expect(chunkManifest.encryption).toBe('age');
      expect(chunkManifest.store).toBe(CHUNK_STORE_DIR);
      expect(typeof chunkManifest.sealed).toBe('string');
      expect((chunkManifest.sealed ?? '').length).toBeGreaterThan(0);
      expect(chunkManifest.rawSize).toBeUndefined();
      expect(chunkManifest.contentSha256).toBeUndefined();
      expect(chunkManifest.packs.slice().sort()).toEqual(packIds);

      // Pack and index objects are age ciphertext.
      for (const relativeKey of [...packKeys, ...indexKeys]) {
        const head = await s3ObjectHead(
          MINIO.destinationBucket,
          `${prefix}/${relativeKey}`,
          21
        );
        expect(
          head.startsWith(AGE_HEADER),
          `${relativeKey} must start with the age header`
        ).toBe(true);
      }

      const restore = await lb.restore(run.id, {
        targetPath: restored,
        allowRetarget: true,
      });
      expect(restore.success).toBe(true);
      expect(restore.targetPath).toBe(restored);
      compareManifests(
        before,
        await manifest(SERVICES.lb, restored),
        `encrypted dedup S3 restore ${restored}`
      );
      expect(await readTextFile(SERVICES.lb, `${restored}/secret-marker.txt`)).toBe(
        `${marker}\n`
      );

      // Download of an encrypted dedup run returns `<archive>.age`; decrypting
      // out of band with the vault identity gives the original tar.gz.
      const download = await lb.download(run.id);
      expect(download.filename ?? '').toMatch(/\.age$/);
      expect(new TextDecoder().decode(download.bytes.slice(0, 21))).toBe(AGE_HEADER);

      await withTempDir('lbt-dedup-s3-download', async (dir) => {
        const agePath = path.join(dir, `${configName}.tar.gz.age`);
        await Bun.write(agePath, download.bytes);
        const plainPath = path.join(dir, `${configName}.tar.gz`);
        await ageDecryptFile({ inputPath: agePath, outputPath: plainPath, identity: ageIdentity });
        const plain = new Uint8Array(await Bun.file(plainPath).arrayBuffer());
        expect(Array.from(plain.slice(0, 2))).toEqual([0x1f, 0x8b]);
        const tree = path.join(dir, 'tree');
        await extractTarGz(plainPath, tree);
        compareManifests(
          before,
          await hostManifest(path.join(tree, path.basename(source))),
          'dedup S3 downloaded archive decrypted outside LazyBackup'
        );
      });
    },
    TEST_TIMEOUT_MS
  );
});
