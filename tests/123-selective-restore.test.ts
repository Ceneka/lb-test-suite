/**
 * 123 — browse files, search, download and selective restore across every
 * path destination type:
 *   local tree, SSH tree, S3 tree, local dedup, S3 dedup+encrypted and a
 *   plain encrypted archive.
 *
 * For each: list + search, download one file and a tar.gz selection, restore
 * one file + one subfolder (`notes.txt`, `sub/nested`), byte-identical
 * contents, unselected existing destination files untouched, destination
 * root/parent mode+mtime intact, restored mode/owner preserved (S3 trees
 * land 0644/0755 as documented).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { TEST_TIMEOUT_MS } from '../src/lib/docker-db';
import { localPathDedupInput } from '../src/lib/dedup';
import { LB_PASSWORD, MINIO, SERVICES, execInService, shQuote } from '../src/lib/env';
import { ensureActiveAgeKey } from '../src/lib/git-crypto';
import { LbClient } from '../src/lib/lb';
import { localPathBackupInput, RUN_TIMEOUT_MS, uniqueSuffix } from '../src/lib/local-semantics';
import {
  SELECTIVE_CONTENT,
  SELECTIVE_SELECTION,
  assertSelectiveTarget,
  assertSelectionTarGz,
  createSelectiveSource,
  downloadFilesReady,
  prepareTargetFixture,
  waitForFilesReady,
} from '../src/lib/selective';
import { createRootServer, pathBackupInput } from '../src/lib/server-paths';

let lb: LbClient;
let serverId = '';
let keyId = '';
let s3ProfileId = '';
const configIds: string[] = [];
const cleanupDirs: Array<{ service: string; path: string }> = [];

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  await ensureActiveAgeKey(lb, LB_PASSWORD);
  const server = await createRootServer(lb, SERVICES.sshA, 'selective');
  serverId = server.serverId;
  keyId = server.keyId;
  const profile = await lb.createS3Profile({
    name: `sel-s3-${uniqueSuffix()}`,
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
  for (const dir of cleanupDirs) {
    await execInService(dir.service, `rm -rf ${shQuote(dir.path)}`, {
      allowFailure: true,
    }).catch(() => undefined);
  }
  if (s3ProfileId) await lb.del(`/api/s3-profiles/${s3ProfileId}`, { allowError: true }).catch(() => undefined);
  if (serverId) await lb.del(`/api/servers/${serverId}`, { allowError: true }).catch(() => undefined);
  if (keyId) await lb.del(`/api/ssh-keys/${keyId}`, { allowError: true }).catch(() => undefined);
}, TEST_TIMEOUT_MS);

type DestinationCase = {
  label: string;
  s3Tree: boolean;
  targetService: string;
  build: (options: {
    id: string;
    source: string;
    destinationPath: string;
    configName: string;
  }) => Record<string, unknown>;
  expectedArtifact: (options: {
    id: string;
    destinationPath: string;
    configName: string;
  }) => (run: { artifactPath?: string | null; status: string }) => void;
};

async function exerciseSelective(options: {
  id: string;
  historyId: string;
  targetService: string;
  targetParent: string;
  targetServerId?: string;
  s3Tree: boolean;
}): Promise<void> {
  const { id, historyId, targetService, targetParent, targetServerId, s3Tree } = options;
  const fileMode = s3Tree ? 0o644 : 0o640;

  // --- Listing root --------------------------------------------------------
  const rootListing = await waitForFilesReady(lb, historyId, { path: '' });
  const rootEntries = new Map(rootListing.entries.map((entry) => [entry.path, entry]));
  expect(rootEntries.has('notes.txt'), `root listing: ${JSON.stringify(rootListing.entries)}`).toBe(true);
  expect(rootEntries.has('sub')).toBe(true);
  expect(rootEntries.has('secret.txt')).toBe(true);
  expect(rootEntries.has('other.txt')).toBe(true);
  expect(rootEntries.has('tool.sh')).toBe(true);
  const notesEntry = rootEntries.get('notes.txt')!;
  expect(notesEntry.type).toBe('file');
  expect(notesEntry.size).toBe(Buffer.byteLength(SELECTIVE_CONTENT.notes));
  expect(notesEntry.mode & 0o777).toBe(fileMode);
  expect(rootEntries.get('sub')!.type).toBe('dir');

  // --- Listing a subfolder ------------------------------------------------
  const subListing = await waitForFilesReady(lb, historyId, { path: 'sub' });
  const subEntries = new Map(subListing.entries.map((entry) => [entry.path, entry]));
  expect(subEntries.has('sub/keep.txt')).toBe(true);
  expect(subEntries.has('sub/nested')).toBe(true);
  expect(subEntries.get('sub/nested')!.type).toBe('dir');
  expect(subEntries.get('sub/nested')!.mode & 0o777).toBe(s3Tree ? 0o755 : 0o750);
  expect(subEntries.get('sub/keep.txt')!.mode & 0o777).toBe(s3Tree ? 0o644 : 0o640);

  // --- Search --------------------------------------------------------------
  const searchListing = await waitForFilesReady(lb, historyId, { search: 'deep' });
  const deepEntry = searchListing.entries.find((entry) => entry.path === 'sub/nested/deep.txt');
  expect(deepEntry, `search results: ${JSON.stringify(searchListing.entries)}`).toBeDefined();
  expect(deepEntry!.type).toBe('file');
  expect(deepEntry!.size).toBe(Buffer.byteLength(SELECTIVE_CONTENT.deep));

  // --- Download check=1 ----------------------------------------------------
  const checkFile = await downloadFilesReady(lb, historyId, ['notes.txt'], { check: true });
  const checkFileJson = checkFile.json as Record<string, unknown>;
  expect(checkFileJson.status).toBe('ready');
  expect(checkFileJson.filename).toBe('notes.txt');
  expect(checkFileJson.contentType).toBe('application/octet-stream');
  expect(checkFileJson.contentLength).toBe(Buffer.byteLength(SELECTIVE_CONTENT.notes));

  const checkSelection = await downloadFilesReady(
    lb,
    historyId,
    ['notes.txt', 'sub/nested'],
    { check: true }
  );
  const checkSelectionJson = checkSelection.json as Record<string, unknown>;
  expect(checkSelectionJson.status).toBe('ready');
  expect(String(checkSelectionJson.filename)).toEndWith('.tar.gz');
  expect(checkSelectionJson.contentType).toBe('application/gzip');
  expect(checkSelectionJson.contentLength).toBeNull();

  // --- Download one file ---------------------------------------------------
  const single = await downloadFilesReady(lb, historyId, ['notes.txt']);
  expect(single.headers.get('content-type') ?? '').toContain('application/octet-stream');
  expect(single.headers.get('content-disposition') ?? '').toContain('attachment');
  expect(single.headers.get('content-disposition') ?? '').toContain('notes.txt');
  expect(single.headers.get('x-content-type-options')).toBe('nosniff');
  expect(new TextDecoder().decode(single.bytes)).toBe(SELECTIVE_CONTENT.notes);

  // --- Download a selection as tar.gz -------------------------------------
  const selection = await downloadFilesReady(lb, historyId, ['notes.txt', 'sub/nested']);
  expect(selection.headers.get('content-type') ?? '').toContain('application/gzip');
  expect(selection.headers.get('content-disposition') ?? '').toMatch(/attachment; filename="?[^"]*\.tar\.gz"?/);
  expect(selection.headers.get('x-content-type-options')).toBe('nosniff');
  await assertSelectionTarGz(selection.bytes, { s3Tree });

  // --- Selective restore into a prepared existing target ------------------
  const meta = await prepareTargetFixture(targetService, targetParent);
  const restore = await lb.restore(historyId, {
    targetPath: meta.root,
    ...(targetServerId ? { targetServerId } : {}),
    allowRetarget: true,
    includePaths: [...SELECTIVE_SELECTION],
  });
  expect(restore.success).toBe(true);
  expect(restore.log ?? '').toContain('Selective restore: 2 path(s)');
  expect(restore.log ?? '').toContain('Restore completed successfully.');

  const restores = await lb.get<{
    restores: Array<{
      id: string;
      status: string;
      target?: { path?: string | null; selectionCount?: number | null };
    }>;
  }>(`/api/restores?historyId=${historyId}&limit=10`);
  const row = restores.data.restores.find((item) => item.target?.path === meta.root);
  expect(row, `restore row for ${meta.root}: ${JSON.stringify(restores.data.restores)}`).toBeDefined();
  expect(row!.status).toBe('success');
  expect(row!.target?.selectionCount).toBe(2);

  await assertSelectiveTarget(targetService, meta, { s3Tree });
  void id;
}

const destinations: DestinationCase[] = [
  {
    label: 'local tree',
    s3Tree: false,
    targetService: SERVICES.lb,
    build: ({ source, destinationPath, configName }) =>
      localPathBackupInput({
        name: configName,
        sourcePath: source,
        destinationPath,
      }),
    expectedArtifact: ({ destinationPath }) => (run) => {
      expect(run.artifactPath).toBe(destinationPath);
    },
  },
  {
    label: 'SSH tree',
    s3Tree: false,
    targetService: SERVICES.sshA,
    build: ({ source, destinationPath, configName }) =>
      pathBackupInput({
        name: configName,
        sourceKind: 'local',
        sourcePath: source,
        destinationKind: 'server',
        destinationServerId: serverId,
        destinationPath,
      }),
    expectedArtifact: ({ destinationPath }) => (run) => {
      expect(run.artifactPath).toBe(destinationPath);
    },
  },
  {
    label: 'S3 tree',
    s3Tree: true,
    targetService: SERVICES.lb,
    build: ({ source, destinationPath, configName }) => ({
      ...localPathBackupInput({
        name: configName,
        sourcePath: source,
        destinationPath,
      }),
      destinationKind: 's3',
      destinationS3ProfileId: s3ProfileId,
      enableDedup: false,
    }),
    expectedArtifact: ({ destinationPath }) => (run) => {
      expect(run.artifactPath).toBe(`s3://${MINIO.destinationBucket}/${destinationPath}`);
    },
  },
  {
    label: 'local dedup',
    s3Tree: false,
    targetService: SERVICES.lb,
    build: ({ source, destinationPath, configName }) =>
      localPathDedupInput({
        name: configName,
        sourcePath: source,
        destinationPath,
      }),
    expectedArtifact: ({ destinationPath, configName }) => (run) => {
      expect(String(run.artifactPath)).toBe(`${destinationPath}/${configName}.tar.gz.chunks.json`);
    },
  },
  {
    label: 'S3 dedup encrypted',
    s3Tree: false,
    targetService: SERVICES.lb,
    build: ({ source, destinationPath, configName }) => ({
      ...localPathDedupInput({
        name: configName,
        sourcePath: source,
        destinationPath,
        enableEncryption: true,
      }),
      destinationKind: 's3',
      destinationS3ProfileId: s3ProfileId,
    }),
    expectedArtifact: ({ destinationPath, configName }) => (run) => {
      expect(String(run.artifactPath)).toBe(
        `s3://${MINIO.destinationBucket}/${destinationPath}/${configName}.tar.gz.chunks.json`
      );
    },
  },
  {
    label: 'encrypted archive without dedup',
    s3Tree: false,
    targetService: SERVICES.lb,
    build: ({ source, destinationPath, configName }) => ({
      ...localPathBackupInput({
        name: configName,
        sourcePath: source,
        destinationPath,
      }),
      enableEncryption: true,
      enableDedup: false,
    }),
    expectedArtifact: ({ destinationPath, configName }) => (run) => {
      expect(String(run.artifactPath)).toBe(`${destinationPath}/${configName}.tar.gz.age`);
    },
  },
];

describe('123 selective restore destinations', () => {
  for (const destination of destinations) {
    test(
      `B4: browse, search, download and selective restore — ${destination.label}`,
      async () => {
        const id = uniqueSuffix();
        const source = `/data/sel-${id}-src`;
        const configName = `sel-${id}-${destination.label.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}`;
        cleanupDirs.push({ service: SERVICES.lb, path: source });
        await createSelectiveSource(SERVICES.lb, source);

        const destinationPath =
          destination.label === 'SSH tree'
            ? `/data/sel-ssh-dst-${id}`
            : destination.label === 'S3 tree'
              ? `sel-s3-${id}`
              : destination.label === 'S3 dedup encrypted'
                ? `sel-s3dedup-${id}`
                : `/backups/sel-dst-${id}`;
        if (destination.label === 'SSH tree') {
          cleanupDirs.push({ service: SERVICES.sshA, path: destinationPath });
        } else if (destination.label !== 'S3 tree' && destination.label !== 'S3 dedup encrypted') {
          cleanupDirs.push({ service: SERVICES.lb, path: destinationPath });
        }

        const input = destination.build({
          id,
          source,
          destinationPath,
          configName,
        });
        const config = await lb.createBackup(input);
        configIds.push(config.id);
        const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
        expect(run.status).toBe('success');
        destination.expectedArtifact({ id, destinationPath, configName })(run);

        const targetParent =
          destination.label === 'SSH tree'
            ? `/data/sel-ssh-target-${id}`
            : `/data/sel-${destination.label.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}-target-${id}`;
        cleanupDirs.push({ service: destination.targetService, path: targetParent });

        await exerciseSelective({
          id,
          historyId: run.id,
          targetService: destination.targetService,
          targetParent,
          targetServerId: destination.label === 'SSH tree' ? serverId : undefined,
          s3Tree: destination.s3Tree,
        });
      },
      TEST_TIMEOUT_MS
    );
  }
});
