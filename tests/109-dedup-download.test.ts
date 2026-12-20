/**
 * 109 — Downloading deduplicated backups (`GET /api/history/:id/download`).
 *
 * A deduplicated run's artifact is a `*.chunks.json` manifest; the download
 * route materializes the original archive from the chunk store (streamed with
 * backpressure or staged, per `chooseDedupRestoreMode`, logged on the server as
 * `Download <id>: Deduplicated download: …`). An encrypted backup downloads as
 * `<archive>.age`, re-encrypted to the vault recipients.
 *
 * Covers (all to a local destination, `enableDedup: true`):
 * 1. Docker volume: the downloaded `.tar.gz` (gzip members, one per chunk)
 *    gunzips to exactly the raw stream the run chunked (sha256 = manifest
 *    `contentSha256`, length = `rawSize`), passes `tar -tz`, and extracts to
 *    the exact volume manifest.
 * 2. SQLite: the downloaded `.sqlite.gz` gunzips to the chunked raw stream
 *    (`contentSha256`/`rawSize`): a database that passes `integrity_check`
 *    with the source's canonical checksum.
 * 3. Encrypted Docker volume (age): the download is `<volume>.tar.gz.age`,
 *    starts with the age header, decrypts out of band with the vault identity
 *    into a valid `.tar.gz` whose tree matches the volume.
 * Each download asserts the server's mode line for the running image.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { compareManifests } from '../src/lib/assert';
import { AGE_HEADER, readChunkManifest } from '../src/lib/dedup';
import { expectDedupReadModeLine } from '../src/lib/dedup-modes';
import {
  RUN_TIMEOUT_MS,
  SQLITE_CHECKSUM_SQL,
  TEST_TIMEOUT_MS,
  dind,
  dockerVolumeCreate,
  dockerVolumeManifest,
  dockerVolumeRemove,
  idSuffix,
  removeCreatedResources,
  seedDockerVolume,
  sqliteQuery,
  sqliteScript,
  sqliteSeedSql,
  uniqueSuffix,
} from '../src/lib/docker-db';
import {
  LB_PASSWORD,
  SERVICES,
  copyToService,
  execInService,
  serviceLogs,
  shQuote,
} from '../src/lib/env';
import {
  ageDecryptFile,
  ensureActiveAgeKey,
  extractTarGz,
  hostManifest,
  revealAgeIdentity,
  sha256File,
  withTempDir,
} from '../src/lib/git-crypto';
import { LbClient, type HistoryEntry } from '../src/lib/lb';

const DOWNLOAD_PASSES = 'single pass';

let lb: LbClient;
let ageIdentity = '';
const volumes: string[] = [];
const lbFiles: string[] = [];
const cleanup: { configIds: string[]; serverIds: string[]; sshKeyIds: string[] } = {
  configIds: [],
  serverIds: [],
  sshKeyIds: [],
};

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  const active = await ensureActiveAgeKey(lb, LB_PASSWORD);
  ageIdentity = await revealAgeIdentity(lb, active.id, LB_PASSWORD);
  expect(ageIdentity.startsWith('AGE-SECRET-KEY-')).toBe(true);
}, TEST_TIMEOUT_MS);

afterAll(async () => {
  for (const volume of volumes) await dockerVolumeRemove(volume).catch(() => undefined);
  for (const file of lbFiles) {
    await execInService(SERVICES.lb, `rm -f ${shQuote(file)}`, { allowFailure: true }).catch(
      () => undefined
    );
  }
  await removeCreatedResources(lb, cleanup);
}, TEST_TIMEOUT_MS);

function sha256Hex(bytes: Uint8Array): string {
  const hasher = new Bun.CryptoHasher('sha256');
  hasher.update(bytes);
  return hasher.digest('hex');
}

async function seededVolume(id: string): Promise<string> {
  const volume = `lbt-dd-dl-${id}`;
  volumes.push(volume);
  await dockerVolumeCreate(volume);
  await seedDockerVolume(volume);
  await dind(
    `docker run --rm -v ${shQuote(`${volume}:/v`)} alpine sh -c ${shQuote(
      'head -c 3145728 /dev/urandom > /v/big-3m.bin'
    )}`
  );
  return volume;
}

async function runDedupConfig(input: Record<string, unknown>): Promise<HistoryEntry> {
  const config = await lb.createBackup<{ enableDedup?: boolean }>({
    schedule: '0 3 * * *',
    enabled: false,
    enableDedup: true,
    deleteExtraneous: false,
    enableVersioning: false,
    enableFileRetention: false,
    destinationKind: 'local',
    ...input,
  });
  cleanup.configIds.push(config.id);
  expect(config.enableDedup).toBe(true);
  const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
  expect(run.status).toBe('success');
  expect(String(run.artifactPath ?? '')).toEndWith('.chunks.json');
  return run;
}

/** The server-side `Download <id>: …` line(s), re-based so they start with `Deduplicated download:`. */
async function downloadModeLog(historyId: string): Promise<string> {
  const marker = `Download ${historyId}: `;
  const deadline = Date.now() + 15_000;
  let logs = '';
  while (Date.now() < deadline) {
    logs = await serviceLogs(SERVICES.lb, 2000);
    const lines = logs
      .split('\n')
      .filter((line) => line.includes(marker))
      .map((line) => line.slice(line.indexOf(marker) + marker.length));
    if (lines.length > 0) return lines.join('\n');
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`No "${marker}" line in the lb log:\n${logs.slice(-4000)}`);
}

describe('109 deduplicated downloads', () => {
  test(
    'Docker volume: download is the exact chunked archive and extracts to the volume tree',
    async () => {
      const id = uniqueSuffix();
      const volume = await seededVolume(id);
      const before = await dockerVolumeManifest(volume);
      const run = await runDedupConfig({
        name: `dd-dl-vol-${id}`,
        sourceKind: 'local',
        sourceType: 'docker_volume',
        sourcePath: volume,
        destinationPath: `/backups/dd-dl-vol-${id}`,
        enableEncryption: false,
      });
      const chunkManifest = await readChunkManifest(SERVICES.lb, String(run.artifactPath));
      expect(chunkManifest.encryption).toBeNull();
      expect(typeof chunkManifest.contentSha256).toBe('string');

      const download = await lb.download(run.id);
      expect(download.filename).toBe(`${volume}.tar.gz`);
      expect(Array.from(download.bytes.subarray(0, 2))).toEqual([0x1f, 0x8b]);
      const raw = gunzipSync(download.bytes);
      expect(raw.length).toBe(Number(chunkManifest.rawSize));
      expect(sha256Hex(raw)).toBe(String(chunkManifest.contentSha256));
      expect(raw.length).toBeGreaterThan(3 * 1024 * 1024);
      await expectDedupReadModeLine(await downloadModeLog(run.id), {
        purpose: 'download',
        streamPasses: DOWNLOAD_PASSES,
        label: 'volume download',
      });

      await withTempDir('lbt-dd-dl-vol', async (dir) => {
        const archive = path.join(dir, download.filename ?? 'volume.tar.gz');
        await Bun.write(archive, download.bytes);
        const listing = Bun.spawnSync(['tar', '-tzf', archive]);
        expect(listing.exitCode, listing.stderr.toString()).toBe(0);
        expect(listing.stdout.toString()).toContain('big-3m.bin');
        const tree = path.join(dir, 'tree');
        await extractTarGz(archive, tree);
        compareManifests(before, await hostManifest(tree), `downloaded volume archive ${volume}`);
      });
    },
    TEST_TIMEOUT_MS
  );

  test(
    'SQLite: download is the exact chunked .sqlite.gz and opens with the source checksum',
    async () => {
      const id = idSuffix();
      const dbPath = `/data/dd-dl-sqlite-${id}.db`;
      const copyPath = `/tmp/lbt-dd-dl-sqlite-${id}.db`;
      lbFiles.push(dbPath, copyPath);
      await sqliteScript(SERVICES.lb, dbPath, sqliteSeedSql(2000));
      const checksum = await sqliteQuery(SERVICES.lb, dbPath, SQLITE_CHECKSUM_SQL);
      const run = await runDedupConfig({
        name: `dd-dl-sqlite-${id}`,
        sourceKind: 'local',
        serverId: null,
        sourceType: 'database',
        dbEngine: 'sqlite',
        dbClient: 'native',
        sourcePath: dbPath,
        destinationPath: `/backups/dd-dl-sqlite-${id}`,
        enableEncryption: false,
      });
      const chunkManifest = await readChunkManifest(SERVICES.lb, String(run.artifactPath));

      const download = await lb.download(run.id);
      expect(download.filename).toBe(`dd-dl-sqlite-${id}.sqlite.gz`);
      const plain = gunzipSync(download.bytes);
      expect(plain.length).toBe(Number(chunkManifest.rawSize));
      expect(sha256Hex(plain)).toBe(String(chunkManifest.contentSha256));
      await expectDedupReadModeLine(await downloadModeLog(run.id), {
        purpose: 'download',
        streamPasses: DOWNLOAD_PASSES,
        label: 'sqlite download',
      });

      expect(Buffer.from(plain.subarray(0, 16)).toString('latin1')).toBe('SQLite format 3\u0000');
      await withTempDir('lbt-dd-dl-sqlite', async (dir) => {
        const local = path.join(dir, 'restored.db');
        await fs.writeFile(local, plain);
        await copyToService(SERVICES.lb, local, copyPath);
      });
      expect(await sqliteQuery(SERVICES.lb, copyPath, 'PRAGMA integrity_check;')).toBe('ok');
      expect(await sqliteQuery(SERVICES.lb, copyPath, SQLITE_CHECKSUM_SQL)).toBe(checksum);
      expect(await sqliteQuery(SERVICES.lb, copyPath, 'SELECT count(*) FROM items;')).toBe('2000');
    },
    TEST_TIMEOUT_MS
  );

  test(
    'encrypted Docker volume: download is <archive>.age and decrypts out of band to the volume tree',
    async () => {
      const id = uniqueSuffix();
      const volume = await seededVolume(id);
      const before = await dockerVolumeManifest(volume);
      const run = await runDedupConfig({
        name: `dd-dl-enc-${id}`,
        sourceKind: 'local',
        sourceType: 'docker_volume',
        sourcePath: volume,
        destinationPath: `/backups/dd-dl-enc-${id}`,
        enableEncryption: true,
      });
      const chunkManifest = await readChunkManifest(SERVICES.lb, String(run.artifactPath));
      expect(chunkManifest.encryption).toBe('age');

      const download = await lb.download(run.id);
      expect(download.filename).toBe(`${volume}.tar.gz.age`);
      expect(Buffer.from(download.bytes.subarray(0, AGE_HEADER.length)).toString('latin1')).toBe(
        AGE_HEADER
      );
      await expectDedupReadModeLine(await downloadModeLog(run.id), {
        purpose: 'download',
        streamPasses: DOWNLOAD_PASSES,
        label: 'encrypted volume download',
      });

      await withTempDir('lbt-dd-dl-enc', async (dir) => {
        const agePath = path.join(dir, 'volume.tar.gz.age');
        const plainPath = path.join(dir, 'volume.tar.gz');
        await Bun.write(agePath, download.bytes);
        await ageDecryptFile({ inputPath: agePath, outputPath: plainPath, identity: ageIdentity });
        expect(await sha256File(plainPath)).toMatch(/^[0-9a-f]{64}$/);
        const listing = Bun.spawnSync(['tar', '-tzf', plainPath]);
        expect(listing.exitCode, listing.stderr.toString()).toBe(0);
        const tree = path.join(dir, 'tree');
        await extractTarGz(plainPath, tree);
        compareManifests(before, await hostManifest(tree), `decrypted downloaded volume ${volume}`);
      });
    },
    TEST_TIMEOUT_MS
  );
});
