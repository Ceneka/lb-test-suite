/**
 * 150 — a source that is suddenly empty never costs a backup.
 *
 * An unmounted disk leaves an empty folder. Copying it "works", so version
 * retention rotated out every good version and `--delete` wiped the mirror.
 * Each case stores real data, empties the source, runs again and then compares
 * the destination and the restores byte for byte:
 *   - versioned (keep 2) and mirrored (deleteExtraneous) folders from this host,
 *     SSH, SSH without rsync and S3, to local/SSH/S3 destinations;
 *   - a Docker volume; a linked copy whose parent folder is empty;
 *   - the failure webhook fires once per failed run;
 *   - `allowEmptySource` through REST and MCP is the explicit way out.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  mcpRequest,
  mintApiToken,
  restoreSettings,
  snapshotSettings,
  uniqueSuffix,
  waitFor,
  waitForWebhookReceiver,
  type SettingsSnapshot,
} from '../src/lib/auth-notify';
import {
  FAILURE_WEBHOOK_KEYS,
  addMinioProfile,
  addServer,
  alertsForRun,
  describeRun,
  emptyFolder,
  expectRestores,
  expectTree,
  filesOnly,
  historyRows,
  runAny,
  runOk,
  safetyBackup,
  sh,
  useFailureWebhook,
  versionFolders,
  versionNameOf,
  type SafetyEndpoint,
} from '../src/lib/data-safety';
import {
  clearDockerVolume,
  dockerVolumeCreate,
  dockerVolumeManifest,
  dockerVolumeRemove,
  seedDockerVolume,
} from '../src/lib/docker-db';
import { compareManifests } from '../src/lib/assert';
import { LB_PASSWORD, MINIO, SERVICES, shQuote, testSshPrivateKey } from '../src/lib/env';
import type { ManifestEntry } from '../src/lib/fixtures';
import { LbClient, type HistoryEntry } from '../src/lib/lb';
import { mcRun, s3Manifest, s3VersionNames, seedS3Tree } from '../src/lib/s3';
import { treeManifest } from '../src/lib/server-paths';

const TIMEOUT = 240_000;
const LB = SERVICES.lb;
const id = uniqueSuffix();

let lb: LbClient;
let settings: SettingsSnapshot;
let tokenId = '';
let token = '';
let sshA = '';
let sshB = '';
let noRsync = '';
let s3Source = '';
let s3Destination = '';
const volumes: string[] = [];

/** One place a source or destination can live, with raw access for the test. */
type Place = {
  endpoint: SafetyEndpoint;
  write(version: number): Promise<void>;
  clear(): Promise<void>;
  tree(sub?: string): Promise<ManifestEntry[]>;
  versions(): Promise<string[]>;
  /** Restore next to this place and compare; restores go back to the source's host. */
  restore(run: HistoryEntry, tree: ManifestEntry[], label: string, contentOnly: boolean): Promise<void>;
  contentOnly: boolean;
};

function filesOf(version: number) {
  return [
    { path: 'notes.txt', content: `notes v${version}\n` },
    { path: 'sub/deep.txt', content: `deep v${version}\n` },
    { path: `only-in-v${version}.txt`, content: `only v${version}\n` },
  ];
}

function folder(service: string, path: string, serverId?: string): Place {
  return {
    endpoint: serverId ? { kind: 'server', path, serverId } : { kind: 'local', path },
    write: async (version) => {
      await sh(service, `mkdir -p ${shQuote(path)}`);
      await emptyFolder(service, path);
      for (const file of filesOf(version)) {
        const target = shQuote(`${path}/${file.path}`);
        await sh(service, `mkdir -p "$(dirname ${target})"; printf '%s' ${shQuote(file.content)} > ${target}`);
      }
    },
    clear: () => emptyFolder(service, path),
    tree: (sub) => treeManifest(service, sub ? `${path}/${sub}` : path),
    versions: () => versionFolders(service, path),
    restore: (run, tree, label, contentOnly) =>
      expectRestores(lb, run, {
        service,
        targetPath: `${path}-restored-${run.id}`,
        expected: tree,
        label,
        contentOnly,
      }),
    contentOnly: false,
  };
}

function bucket(bucketName: string, prefix: string, profileId: string): Place {
  const clear = async () => {
    await mcRun(`mc rm -r --force ${shQuote(`lbt/${bucketName}/${prefix}/`)} >/dev/null 2>&1 || true`);
  };
  return {
    endpoint: { kind: 's3', path: prefix, profileId },
    write: async (version) => {
      await clear();
      await seedS3Tree(bucketName, prefix, filesOf(version));
    },
    clear,
    tree: (sub) => s3Manifest(bucketName, sub ? `${prefix}/${sub}` : prefix),
    versions: () => s3VersionNames(bucketName, prefix),
    restore: async (run, tree, label) => {
      const target = `${prefix}-restored-${run.id}`;
      await lb.restore(run.id, { targetPath: target });
      compareManifests(filesOnly(tree), filesOnly(await s3Manifest(bucketName, target)), label);
    },
    contentOnly: true,
  };
}

async function expectEmptyFailure(run: HistoryEntry): Promise<void> {
  expect(run.status, describeRun(run)).toBe('failed');
  expect(run.errorMessage ?? '').toContain('Source is empty');
  expect(run.errorMessage ?? '').toContain('allowEmptySource');
  await waitFor(async () => (await alertsForRun(run.id)).length > 0, {
    label: `failure webhook of ${run.id}`,
  });
  expect(await alertsForRun(run.id), 'one alert per failed run').toHaveLength(1);
}

/** Run independent cases concurrently in batches of at most three, keeping labels in errors. */
async function inBatches<T>(
  items: T[],
  labelOf: (item: T) => string,
  run: (item: T) => Promise<void>
): Promise<void> {
  for (let start = 0; start < items.length; start += 3) {
    const batch = items.slice(start, start + 3);
    const results = await Promise.allSettled(
      batch.map(async (item) => {
        try {
          await run(item);
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          throw new Error(`${labelOf(item)}: ${detail}`);
        }
      })
    );
    const failure = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (failure) throw failure.reason;
  }
}

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  await waitForWebhookReceiver();
  settings = await snapshotSettings(lb, FAILURE_WEBHOOK_KEYS);
  await useFailureWebhook(lb, { path: `/empty-${id}` });
  const keyId = (await lb.createSshKey(`empty-key-${id}`, await testSshPrivateKey())).id;
  sshA = await addServer(lb, { host: 'ssh-a', keyId, label: `empty-a-${id}` });
  sshB = await addServer(lb, { host: 'ssh-b', keyId, label: `empty-b-${id}` });
  noRsync = await addServer(lb, { host: 'ssh-norsync', keyId, label: `empty-n-${id}` });
  s3Source = await addMinioProfile(lb, { name: `empty-src-${id}`, bucket: MINIO.sourceBucket });
  s3Destination = await addMinioProfile(lb, {
    name: `empty-dst-${id}`,
    bucket: MINIO.destinationBucket,
  });
  const minted = await mintApiToken(lb, {
    name: `empty-${id}`,
    permissions: ['remote_exec'],
    currentPassword: LB_PASSWORD,
  });
  tokenId = minted.id;
  token = minted.token;
}, TIMEOUT);

afterAll(async () => {
  for (const volume of volumes) await dockerVolumeRemove(volume);
  if (settings) await restoreSettings(lb, settings);
  if (tokenId) await lb.del(`/api/api-tokens/${tokenId}`, { allowError: true });
}, TIMEOUT);

describe('150 empty source guard', () => {
  const versioned: Array<[string, () => { source: Place; destination: Place }]> = [
    [
      'local → S3',
      () => ({
        source: folder(LB, `/data/empty-v1-${id}`),
        destination: bucket(MINIO.destinationBucket, `empty-v1-${id}`, s3Destination),
      }),
    ],
    [
      'SSH → local',
      () => ({
        source: folder('ssh-a', `/data/empty-v2-${id}`, sshA),
        destination: folder(LB, `/backups/empty-v2-${id}`),
      }),
    ],
    [
      'SSH without rsync → SSH',
      () => ({
        source: folder('ssh-norsync', `/data/empty-v3-${id}`, noRsync),
        destination: folder('ssh-b', `/data/empty-v3-${id}`, sshB),
      }),
    ],
    [
      'S3 → local',
      () => ({
        source: bucket(MINIO.sourceBucket, `empty-v4-${id}`, s3Source),
        destination: folder(LB, `/backups/empty-v4-${id}`),
      }),
    ],
  ];

  test(
    'keep=2: three empty runs fail and both good versions survive (all targets)',
    async () => {
      await inBatches(
        versioned,
        ([label]) => label,
        async ([label, places]) => {
          const { source, destination } = places();
          const slug = label.replace(/[^a-z0-9]+/gi, '-');
          const config = await lb.createBackup(
            safetyBackup({
              name: `empty-ver-${slug}-${id}`,
              source: source.endpoint,
              destination: destination.endpoint,
              enableVersioning: true,
              versionsToKeep: 2,
            })
          );
          const contentOnly = source.contentOnly || destination.contentOnly;
          const good: Array<{ run: HistoryEntry; tree: ManifestEntry[] }> = [];
          for (const version of [1, 2]) {
            await source.write(version);
            const tree = await source.tree();
            good.push({ run: await runOk(lb, config.id), tree });
          }
          const names = good.map(({ run }) => versionNameOf(run)).sort();
          expect(await destination.versions()).toEqual(names);
          const before = await destination.tree();

          await source.clear();
          for (let i = 0; i < 3; i += 1) await expectEmptyFailure(await runAny(lb, config.id));

          expect(await destination.versions()).toEqual(names);
          compareManifests(before, await destination.tree(), `${label}: destination after empty runs`);
          for (const [index, { run, tree }] of good.entries()) {
            expect((await lb.getHistory(run.id)).artifactRemoved ?? false).toBe(false);
            await source.restore(run, tree, `${label}: restore of good version ${index + 1}`, contentOnly);
          }
        }
      );
    },
    TIMEOUT * 2
  );

  const mirrors: Array<[string, () => { source: Place; destination: Place }]> = [
    [
      'local → SSH',
      () => ({
        source: folder(LB, `/data/empty-m1-${id}`),
        destination: folder('ssh-a', `/data/empty-m1-dst-${id}`, sshA),
      }),
    ],
    [
      'SSH → SSH',
      () => ({
        source: folder('ssh-a', `/data/empty-m2-${id}`, sshA),
        destination: folder('ssh-b', `/data/empty-m2-${id}`, sshB),
      }),
    ],
    [
      'SSH without rsync → local',
      () => ({
        source: folder('ssh-norsync', `/data/empty-m3-${id}`, noRsync),
        destination: folder(LB, `/backups/empty-m3-${id}`),
      }),
    ],
    [
      'S3 → local',
      () => ({
        source: bucket(MINIO.sourceBucket, `empty-m4-${id}`, s3Source),
        destination: folder(LB, `/backups/empty-m4-${id}`),
      }),
    ],
  ];

  test(
    'deleteExtraneous: the mirror is not wiped and the next real run works (all targets)',
    async () => {
      await inBatches(
        mirrors,
        ([label]) => label,
        async ([label, places]) => {
          const { source, destination } = places();
          await source.write(1);
          const tree = await source.tree();
          const config = await lb.createBackup(
            safetyBackup({
              name: `empty-mir-${label.replace(/[^a-z0-9]+/gi, '-')}-${id}`,
              source: source.endpoint,
              destination: destination.endpoint,
              deleteExtraneous: true,
            })
          );
          const good = await runOk(lb, config.id);
          const before = await destination.tree();

          await source.clear();
          await expectEmptyFailure(await runAny(lb, config.id));
          compareManifests(before, await destination.tree(), `${label}: mirror after an empty run`);
          await source.restore(good, tree, `${label}: restore of the mirror`, false);

          // The disk is back: the failed run left no block behind.
          await source.write(2);
          await runOk(lb, config.id);
          const files = (await destination.tree()).filter((entry) => entry.type === 'file');
          expect(files.map((entry) => entry.path)).toContain('only-in-v2.txt');
        }
      );
    },
    TIMEOUT * 2
  );

  test(
    'an emptied Docker volume fails and its archives still restore',
    async () => {
      const volume = `lbt-empty-${id}`;
      const restored = `lbt-empty-restored-${id}`;
      const destination = `/backups/empty-volume-${id}`;
      volumes.push(volume, restored);
      await dockerVolumeCreate(volume);
      await seedDockerVolume(volume);
      const tree = await dockerVolumeManifest(volume);
      const config = await lb.createBackup({
        ...safetyBackup({
          name: `empty-volume-${id}`,
          source: { kind: 'local', path: volume },
          destination: { kind: 'local', path: destination },
          enableVersioning: true,
          versionsToKeep: 1,
        }),
        sourceType: 'docker_volume',
      });
      const good = await runOk(lb, config.id);
      const before = await treeManifest(LB, destination);

      await clearDockerVolume(volume);
      await expectEmptyFailure(await runAny(lb, config.id));
      compareManifests(before, await treeManifest(LB, destination), 'volume archives');
      await lb.restore(good.id, { volumeName: restored });
      compareManifests(tree, await dockerVolumeManifest(restored), 'restored volume');
    },
    TIMEOUT
  );

  test(
    'a linked copy fails when the parent folder is empty, and never runs after a failed parent',
    async () => {
      const source = folder(LB, `/data/empty-lc-${id}`);
      const parentPath = `/backups/empty-lc-parent-${id}`;
      const copyPath = `/data/empty-lc-copy-${id}`;
      await source.write(1);
      const tree = await source.tree();
      const parent = await lb.createBackup(
        safetyBackup({
          name: `empty-lc-parent-${id}`,
          source: source.endpoint,
          destination: { kind: 'local', path: parentPath },
          deleteExtraneous: true,
        })
      );
      const copy = await lb.createBackup({
        name: `empty-lc-copy-${id}`,
        copyOfConfigId: parent.id,
        destinationKind: 'server',
        destinationServerId: sshA,
        destinationPath: copyPath,
        schedule: '0 3 * * *',
        enabled: true,
        deleteExtraneous: true,
      });
      await runOk(lb, parent.id);
      const goodCopy = await waitFor(
        async () => (await historyRows(lb, copy.id)).find((row) => row.status === 'success'),
        { timeoutMs: 60_000, label: 'linked copy of the good run' }
      );
      await expectTree('ssh-a', copyPath, tree, 'linked copy of the good run');

      // The parent's source is gone: the parent fails, the copy is not started.
      await source.clear();
      await expectEmptyFailure(await runAny(lb, parent.id));
      await expectTree(LB, parentPath, tree, 'parent destination after the empty run');
      expect(await historyRows(lb, copy.id)).toHaveLength(1);

      // The disk with the parent's files is gone: the copy must not follow it.
      await emptyFolder(LB, parentPath);
      const failedCopy = await runAny(lb, copy.id);
      await expectEmptyFailure(failedCopy);
      expect(failedCopy.errorMessage).toContain("parent backup's files");
      await expectTree('ssh-a', copyPath, tree, 'copy after its parent folder was emptied');
      await expectRestores(lb, goodCopy, {
        service: LB,
        targetPath: `/data/empty-lc-restored-${id}`,
        expected: tree,
        label: 'restore from the copy',
      });
    },
    TIMEOUT
  );

  test(
    'allowEmptySource through REST and MCP lets an empty run pass',
    async () => {
      const mirror = folder(LB, `/data/empty-ok-rest-${id}`);
      await mirror.write(1);
      const rest = await lb.createBackup(
        safetyBackup({
          name: `empty-ok-rest-${id}`,
          source: mirror.endpoint,
          destination: { kind: 'local', path: `/backups/empty-ok-rest-${id}` },
          deleteExtraneous: true,
        })
      );
      await runOk(lb, rest.id);
      await mirror.clear();
      await expectEmptyFailure(await runAny(lb, rest.id));
      await lb.put(`/api/backups/${rest.id}`, { allowEmptySource: true });
      const allowed = await runOk(lb, rest.id);
      expect(allowed.logOutput ?? '').toContain('the source has no files to back up');
      expect(await treeManifest(LB, `/backups/empty-ok-rest-${id}`)).toEqual([]);

      const versionedSource = folder('ssh-a', `/data/empty-ok-mcp-${id}`, sshA);
      await versionedSource.write(1);
      const tree = await versionedSource.tree();
      const mcp = await lb.createBackup(
        safetyBackup({
          name: `empty-ok-mcp-${id}`,
          source: versionedSource.endpoint,
          destination: { kind: 'local', path: `/backups/empty-ok-mcp-${id}` },
          enableVersioning: true,
          versionsToKeep: 2,
        })
      );
      const good = await runOk(lb, mcp.id);
      await versionedSource.clear();
      await expectEmptyFailure(await runAny(lb, mcp.id));
      const response = await mcpRequest<{ result?: { isError?: boolean } }>(lb.baseUrl, token, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'update_backup', arguments: { id: mcp.id, config: { allowEmptySource: true } } },
      });
      expect(response.json?.result?.isError ?? false, response.raw.slice(0, 500)).toBe(false);
      const view = await lb.get<{ allowEmptySource?: boolean }>(`/api/backups/${mcp.id}`);
      expect(view.data.allowEmptySource).toBe(true);
      await runOk(lb, mcp.id);
      await versionedSource.restore(good, tree, 'the version from before the accepted empty run', false);
    },
    TIMEOUT
  );
});
