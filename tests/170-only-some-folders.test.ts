/**
 * 170 — "Only these folders" (`includePaths`) on path backups.
 *
 * The source lives on ssh-a and is read through the NON-ROOT `lbt` user (the
 * suite's sshd image authorizes the test key for root and lbt). It contains:
 * `files/`, `public/`, its prefix sibling `public-bk/`, a root-owned `db/`
 * with mode 000 (unreadable by the backup user), a folder with a space, and
 * `a/b/c` next to `a/x`.
 *
 * Covers:
 * - plain rsync, deduplicated and encrypted path backups store only the
 *   selected folders and restore byte-for-byte; the unreadable db/ never
 *   fails a run (dedup is a regression test: "Remote listing failed ...
 *   Permission denied");
 * - hand-written `+ /files/`, `+ /public/`, `/*` excludes also prune db/
 *   during dedup incremental listing;
 * - excludePatterns still apply inside a selected folder;
 * - a missing selected folder fails the run, names it, leaves the previous
 *   good destination copy untouched, and Validate reports it;
 * - absolute paths inside the source are stored relative; `..`/outside paths
 *   and S3 sources answer 400;
 * - a linked copy of such a backup holds the same tree;
 * - PUT keeps includePaths when omitted, clears it with null, and the next
 *   run stores everything.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { compareManifests } from '../src/lib/assert';
import { waitFor } from '../src/lib/auth-notify';
import { ensureAgeVault } from '../src/lib/bro';
import {
  MINIO,
  SERVICES,
  SSH,
  execInService,
  shQuote,
  testSshPrivateKey,
} from '../src/lib/env';
import {
  manifest,
  pathExists,
  writeTextFile,
  type ManifestEntry,
} from '../src/lib/fixtures';
import { LbClient, type HistoryEntry } from '../src/lib/lb';
import {
  artifactPathOf,
  pathBackupInput,
  RUN_TIMEOUT_MS,
  TEST_TIMEOUT_MS,
  treeManifest,
  uniqueSuffix,
  waitForRunOutcome,
} from '../src/lib/server-paths';

type ValidateResult = {
  ok: boolean;
  checks: Array<{ id: string; label: string; status: string; message: string }>;
};

type BackupConfig = {
  id: string;
  name?: string;
  includePaths?: string | null;
};

let lb: LbClient;
let serverId = '';
let keyId = '';
let s3ProfileId = '';
let id = '';
let home = '';
let source = '';
let fullManifest: ManifestEntry[] = [];
const configIds: string[] = [];

const SELECTED = ['files', 'public', 'a/b/c', 'folder with space'];

function selectedFrom(
  entries: ManifestEntry[],
  includes: readonly string[]
): ManifestEntry[] {
  return entries.filter((entry) =>
    includes.some(
      (include) =>
        entry.path === include ||
        entry.path.startsWith(`${include}/`) ||
        include.startsWith(`${entry.path}/`)
    )
  );
}

function withoutLogs(entries: ManifestEntry[]): ManifestEntry[] {
  return entries.filter((entry) => !entry.path.split('/').pop()!.endsWith('.log'));
}

function serverPathInput(options: {
  name: string;
  sourcePath: string;
  destinationPath: string;
  includePaths?: string | null;
  excludePatterns?: string | null;
  enableDedup?: boolean;
  enableEncryption?: boolean;
  enabled?: boolean;
}): Record<string, unknown> {
  const input = pathBackupInput({
    name: options.name,
    sourceKind: 'server',
    serverId,
    sourcePath: options.sourcePath,
    destinationKind: 'local',
    destinationPath: options.destinationPath,
    excludePatterns: options.excludePatterns,
  });
  return {
    ...input,
    enabled: options.enabled ?? false,
    enableDedup: options.enableDedup ?? false,
    enableEncryption: options.enableEncryption ?? false,
    ...(options.includePaths !== undefined ? { includePaths: options.includePaths } : {}),
  };
}

async function historyForConfig(configId: string): Promise<HistoryEntry[]> {
  const res = await lb.get<{ history: HistoryEntry[] }>(
    `/api/history?configId=${encodeURIComponent(configId)}&limit=20`
  );
  return res.data.history;
}

async function waitForCopyRun(copyId: string, parentRunId: string): Promise<HistoryEntry> {
  const row = await waitFor(
    async () => {
      const rows = await historyForConfig(copyId);
      return rows.find((entry) => entry.status === 'success' || entry.status === 'failed') ?? null;
    },
    { timeoutMs: RUN_TIMEOUT_MS, intervalMs: 500, label: 'linked copy run' }
  );
  const detail = await lb.getHistory(row.id);
  expect(detail.status, detail.logOutput ?? '(empty)').toBe('success');
  const raw = detail.configSnapshot;
  const snapshot = (typeof raw === 'string' ? JSON.parse(raw) : raw ?? {}) as {
    parentHistoryId?: string;
    includePaths?: string | null;
  };
  expect(snapshot.parentHistoryId).toBe(parentRunId);
  expect(snapshot.includePaths ?? null).toBeNull();
  return detail;
}

async function validate(configId: string): Promise<ValidateResult> {
  const res = await lb.post<ValidateResult>(`/api/backups/${configId}/validate`);
  return res.data;
}

beforeAll(async () => {
  id = uniqueSuffix();
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  await ensureAgeVault(lb);

  const key = await lb.createSshKey(`inc-key-${id}`, await testSshPrivateKey());
  keyId = key.id;
  const serverName = `inc-lbt-${id}`;
  const server = await lb.createServer({
    name: serverName,
    host: SERVICES.sshA,
    port: SSH.port,
    username: 'lbt',
    authType: 'key',
    sshKeyId: keyId,
  });
  serverId = server.id;
  const tested = await lb.testServer(serverId);
  expect(tested.success, tested.message ?? 'no message').toBe(true);
  expect(tested.rsyncAvailable).toBe(true);

  home = `/data/inc-${id}`;
  source = `${home}/source`;
  const script = `
set -eu
rm -rf ${shQuote(home)}
mkdir -p ${shQuote(`${source}/files/nested`)} ${shQuote(`${source}/public/sub`)} ${shQuote(`${source}/public-bk`)} ${shQuote(`${source}/db`)} ${shQuote(`${source}/folder with space`)} ${shQuote(`${source}/a/b/c`)} ${shQuote(`${source}/a/x`)}
printf 'files keep\\n' > ${shQuote(`${source}/files/keep.txt`)}
printf 'nested keep\\n' > ${shQuote(`${source}/files/nested/keep2.txt`)}
printf 'space file\\n' > ${shQuote(`${source}/files/with space.txt`)}
printf 'files log\\n' > ${shQuote(`${source}/files/skip.log`)}
printf 'public index\\n' > ${shQuote(`${source}/public/index.html`)}
printf 'public sub\\n' > ${shQuote(`${source}/public/sub/page.txt`)}
printf 'public log\\n' > ${shQuote(`${source}/public/secret.log`)}
printf 'prefix sibling\\n' > ${shQuote(`${source}/public-bk/sibling.txt`)}
printf 'root db secret\\n' > ${shQuote(`${source}/db/secret.sql`)}
printf 'spaced folder\\n' > ${shQuote(`${source}/folder with space/spaced.txt`)}
printf 'selected nested\\n' > ${shQuote(`${source}/a/b/c/deep.txt`)}
printf 'unselected sibling\\n' > ${shQuote(`${source}/a/b/other.txt`)}
printf 'unselected ax\\n' > ${shQuote(`${source}/a/x/other.txt`)}
printf 'unselected top\\n' > ${shQuote(`${source}/top.txt`)}
chown -Rh lbt:lbt ${shQuote(home)}
chown -R root:root ${shQuote(`${source}/db`)}
chmod 000 ${shQuote(`${source}/db`)}
`;
  await execInService(SERVICES.sshA, script);
  fullManifest = await manifest(SERVICES.sshA, source);
  // Sanity: the fixture really has all the traps.
  expect(fullManifest.some((entry) => entry.path === 'db')).toBe(true);
  expect(fullManifest.some((entry) => entry.path === 'public-bk/sibling.txt')).toBe(true);
  expect(fullManifest.some((entry) => entry.path === 'a/b/c/deep.txt')).toBe(true);
  expect(fullManifest.some((entry) => entry.path === 'a/x/other.txt')).toBe(true);
}, TEST_TIMEOUT_MS);

afterAll(async () => {
  for (const configId of [...configIds].reverse()) {
    await lb.del(`/api/backups/${configId}`, { allowError: true }).catch(() => undefined);
  }
  if (s3ProfileId) {
    await lb.del(`/api/s3-profiles/${s3ProfileId}`, { allowError: true }).catch(() => undefined);
  }
  if (serverId) {
    await lb.del(`/api/servers/${serverId}`, { allowError: true }).catch(() => undefined);
  }
  if (keyId) {
    await lb.del(`/api/ssh-keys/${keyId}`, { allowError: true }).catch(() => undefined);
  }
  if (home) {
    await execInService(
      SERVICES.sshA,
      `chmod 700 ${shQuote(`${source}/db`)} 2>/dev/null || true; rm -rf ${shQuote(home)}`,
      { allowFailure: true }
    ).catch(() => undefined);
  }
}, TEST_TIMEOUT_MS);

describe('170 only some folders (includePaths)', () => {
  test(
    'plain rsync stores exactly the selected folders (absolute inside source normalized) and restores byte-for-byte despite unreadable db/',
    async () => {
      const dest = `/backups/inc-plain-${id}`;
      // The source is a server, so restores default to that same ssh-a host;
      // lbt can write inside its own home (${home}), not directly under /data.
      const restored = `${home}/restored-plain`;
      const config = (await lb.createBackup(
        serverPathInput({
          name: `inc-plain-${id}`,
          sourcePath: source,
          destinationPath: dest,
          // Mix absolute-inside-source and relative entries.
          includePaths: `${source}/files\n${source}/public\na/b/c\n${source}/folder with space`,
        })
      )) as BackupConfig;
      configIds.push(config.id);
      expect(config.includePaths).toBe('files\npublic\na/b/c\nfolder with space');

      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');
      expect(run.logOutput ?? '').not.toMatch(/Permission denied/i);
      expect(artifactPathOf(run)).toBe(dest);

      const expected = selectedFrom(fullManifest, SELECTED);
      const landed = await treeManifest(SERVICES.lb, dest);
      compareManifests(expected, landed, `plain rsync destination ${dest}`);
      expect(landed.some((entry) => entry.path === 'db')).toBe(false);
      expect(landed.some((entry) => entry.path === 'public-bk')).toBe(false);

      const restore = await lb.restore(run.id, {
        targetPath: restored,
        allowRetarget: true,
      });
      expect(restore.success).toBe(true);
      compareManifests(
        expected,
        await manifest(SERVICES.sshA, restored),
        `plain rsync restore ${restored}`
      );
    },
    TEST_TIMEOUT_MS
  );

  test(
    'deduplicated path backup with includePaths succeeds with unreadable db/, restores byte-for-byte',
    async () => {
      const dest = `/backups/inc-dedup-${id}`;
      const restored = `${home}/restored-dedup`;
      const config = (await lb.createBackup(
        serverPathInput({
          name: `inc-dedup-${id}`,
          sourcePath: source,
          destinationPath: dest,
          includePaths: SELECTED.join('\n'),
          enableDedup: true,
        })
      )) as BackupConfig;
      configIds.push(config.id);
      expect(config.includePaths).toBe(SELECTED.join('\n'));

      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');
      const log = run.logOutput ?? '';
      expect(log).toContain('Deduplicated storage:');
      expect(log).not.toMatch(/Remote listing failed/i);
      expect(log).not.toMatch(/Permission denied/i);
      const artifact = artifactPathOf(run);
      expect(artifact.endsWith('.chunks.json')).toBe(true);
      expect(await pathExists(SERVICES.lb, artifact)).toBe(true);

      const restore = await lb.restore(run.id, {
        targetPath: restored,
        allowRetarget: true,
      });
      expect(restore.success).toBe(true);
      compareManifests(
        selectedFrom(fullManifest, SELECTED),
        await manifest(SERVICES.sshA, restored),
        `dedup includePaths restore ${restored}`
      );
    },
    TEST_TIMEOUT_MS
  );

  test(
    'deduplicated path backup with hand-written excludePatterns + /files/ + /public/ /* prunes unreadable db/',
    async () => {
      const dest = `/backups/inc-dedup-excludes-${id}`;
      const restored = `${home}/restored-dedup-excludes`;
      const config = (await lb.createBackup(
        serverPathInput({
          name: `inc-dedup-excludes-${id}`,
          sourcePath: source,
          destinationPath: dest,
          excludePatterns: '+ /files/\n+ /public/\n/*',
          enableDedup: true,
        })
      )) as BackupConfig;
      configIds.push(config.id);

      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');
      const log = run.logOutput ?? '';
      expect(log).toContain('Deduplicated storage:');
      expect(log).not.toMatch(/Remote listing failed/i);
      expect(log).not.toMatch(/Permission denied/i);

      const restore = await lb.restore(run.id, {
        targetPath: restored,
        allowRetarget: true,
      });
      expect(restore.success).toBe(true);
      compareManifests(
        selectedFrom(fullManifest, ['files', 'public']),
        await manifest(SERVICES.sshA, restored),
        `dedup hand-written excludes restore ${restored}`
      );
    },
    TEST_TIMEOUT_MS
  );

  test(
    'encrypted path backup with includePaths stores age ciphertext and restores byte-for-byte',
    async () => {
      const dest = `/backups/inc-enc-${id}`;
      const restored = `${home}/restored-encrypted`;
      const config = (await lb.createBackup(
        serverPathInput({
          name: `inc-enc-${id}`,
          sourcePath: source,
          destinationPath: dest,
          includePaths: SELECTED.join('\n'),
          enableEncryption: true,
        })
      )) as BackupConfig;
      configIds.push(config.id);

      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');
      expect(run.logOutput ?? '').toContain('Encryption: age');
      expect(artifactPathOf(run).endsWith('.age')).toBe(true);

      const restore = await lb.restore(run.id, {
        targetPath: restored,
        allowRetarget: true,
      });
      expect(restore.success).toBe(true);
      compareManifests(
        selectedFrom(fullManifest, SELECTED),
        await manifest(SERVICES.sshA, restored),
        `encrypted includePaths restore ${restored}`
      );
    },
    TEST_TIMEOUT_MS
  );

  test(
    'excludePatterns still apply inside a selected folder',
    async () => {
      const dest = `/backups/inc-excludes-${id}`;
      const config = (await lb.createBackup(
        serverPathInput({
          name: `inc-excludes-${id}`,
          sourcePath: source,
          destinationPath: dest,
          includePaths: 'files\npublic',
          excludePatterns: '*.log',
        })
      )) as BackupConfig;
      configIds.push(config.id);

      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');
      const expected = withoutLogs(selectedFrom(fullManifest, ['files', 'public']));
      const landed = await treeManifest(SERVICES.lb, dest);
      compareManifests(expected, landed, `excluded-within-selection tree ${dest}`);
      expect(landed.some((entry) => entry.path.endsWith('.log'))).toBe(false);
      expect(landed.some((entry) => entry.path === 'files/with space.txt')).toBe(true);
      expect(landed.some((entry) => entry.path === 'public/sub/page.txt')).toBe(true);
      expect(landed.some((entry) => entry.path === 'db')).toBe(false);
    },
    TEST_TIMEOUT_MS
  );

  test(
    'a missing selected folder fails the run, names it, keeps the previous good destination copy and Validate reports it',
    async () => {
      const dest = `/backups/inc-missing-${id}`;
      const config = (await lb.createBackup(
        serverPathInput({
          name: `inc-missing-${id}`,
          sourcePath: source,
          destinationPath: dest,
          includePaths: 'files\npublic',
        })
      )) as BackupConfig;
      configIds.push(config.id);

      const goodRun = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(goodRun.status).toBe('success');
      const previous = await treeManifest(SERVICES.lb, dest);
      compareManifests(
        selectedFrom(fullManifest, ['files', 'public']),
        previous,
        `previous good copy ${dest}`
      );

      // Source changes after the good run; the next run must not touch dest.
      await writeTextFile(SERVICES.sshA, `${source}/files/after-good.txt`, 'new after good\n');
      await execInService(
        SERVICES.sshA,
        `chown lbt:lbt ${shQuote(`${source}/files/after-good.txt`)}`
      );
      const updated = await lb.put<BackupConfig>(`/api/backups/${config.id}`, {
        includePaths: 'files\npublic\nmissing-folder',
      });
      expect(updated.data.includePaths).toBe('files\npublic\nmissing-folder');

      const historyId = await lb.runBackup(config.id);
      const failed = await waitForRunOutcome(lb, historyId, RUN_TIMEOUT_MS);
      expect(failed.status).toBe('failed');
      const text = `${failed.errorMessage ?? ''}\n${failed.logOutput ?? ''}`;
      expect(text).toContain('Only these folders: not found in the source: missing-folder');
      expect(text).toContain('Nothing was changed at the destination.');

      const after = await treeManifest(SERVICES.lb, dest);
      compareManifests(previous, after, `destination unchanged after failed run ${dest}`);
      expect(after.some((entry) => entry.path === 'files/after-good.txt')).toBe(false);

      const validation = await validate(config.id);
      expect(validation.ok).toBe(false);
      const check = validation.checks.find((item) => item.id === 'include-paths');
      expect(check, JSON.stringify(validation.checks)).toBeDefined();
      expect(check!.label).toBe('Only these folders');
      expect(check!.status).toBe('fail');
      expect(check!.message).toContain('not found in the source: missing-folder');
      expect(check!.message).toContain('Nothing was changed at the destination.');
    },
    TEST_TIMEOUT_MS
  );

  test(
    '.. and outside paths and S3 sources answer 400',
    async () => {
      const apiSource = `/data/inc-api-${id}`;
      const base = {
        name: `inc-api-${id}`,
        sourceKind: 'local',
        sourceType: 'path',
        sourcePath: apiSource,
        destinationKind: 'local',
        destinationPath: `/backups/inc-api-${id}`,
        schedule: '0 3 * * *',
        enabled: false,
        enableEncryption: false,
        enableDedup: false,
        deleteExtraneous: false,
        enableVersioning: false,
        enableFileRetention: false,
      };
      const cases: Array<{ value: string; message: string }> = [
        { value: '../outside', message: 'contains ".."' },
        { value: 'files/../secret', message: 'contains ".."' },
        { value: '/etc/passwd', message: 'outside the source folder' },
        { value: apiSource, message: 'is the source folder itself' },
      ];
      for (const entry of cases) {
        const res = await lb.post<{
          error?: string;
          details?: Array<{ path?: string[]; message?: string }>;
        }>(
          '/api/backups',
          { ...base, name: `inc-api-${id}-${Math.random().toString(36).slice(2, 6)}`, includePaths: entry.value },
          { allowError: true }
        );
        expect(res.status, `includePaths=${JSON.stringify(entry.value)}: ${res.text}`).toBe(400);
        const details = res.data.details ?? [];
        const issue = details.find((item) => item.path?.[0] === 'includePaths');
        expect(issue, `expected an includePaths issue: ${res.text}`).toBeDefined();
        expect(String(issue!.message ?? '')).toContain(entry.message);
      }

      const profile = await lb.createS3Profile({
        name: `inc-s3-profile-${id}`,
        endpoint: MINIO.endpoint,
        region: MINIO.region,
        bucket: MINIO.sourceBucket,
        accessKeyId: MINIO.accessKeyId,
        secretAccessKey: MINIO.secretAccessKey,
        forcePathStyle: true,
      });
      s3ProfileId = profile.id;
      const s3 = await lb.post<{
        error?: string;
        details?: Array<{ path?: string[]; message?: string }>;
      }>(
        '/api/backups',
        {
          name: `inc-s3-${id}`,
          sourceKind: 's3',
          sourceType: 'path',
          sourceS3ProfileId: s3ProfileId,
          sourcePath: `inc-s3-prefix-${id}`,
          destinationKind: 'local',
          destinationPath: `/backups/inc-s3-${id}`,
          schedule: '0 3 * * *',
          enabled: false,
          enableEncryption: false,
          enableDedup: false,
          deleteExtraneous: false,
          enableVersioning: false,
          enableFileRetention: false,
          includePaths: 'files',
        },
        { allowError: true }
      );
      expect(s3.status, s3.text).toBe(400);
      const s3Issue = (s3.data.details ?? []).find((item) => item.path?.[0] === 'includePaths');
      expect(s3Issue, `expected an includePaths issue: ${s3.text}`).toBeDefined();
      expect(String(s3Issue!.message ?? '')).toContain('not supported for S3 sources');
    },
    TEST_TIMEOUT_MS
  );

  test(
    'a linked copy of an includePaths parent contains the same selected tree',
    async () => {
      const parentDest = `/backups/inc-lc-parent-${id}`;
      const copyDest = `/backups/inc-lc-copy-${id}`;
      const parent = (await lb.createBackup(
        serverPathInput({
          name: `inc-lc-parent-${id}`,
          sourcePath: source,
          destinationPath: parentDest,
          includePaths: 'files\npublic',
        })
      )) as BackupConfig;
      configIds.push(parent.id);

      const copy = await lb.createBackup({
        name: `inc-lc-copy-${id}`,
        copyOfConfigId: parent.id,
        destinationKind: 'local',
        destinationPath: copyDest,
        schedule: '0 3 * * *',
        enabled: true,
        enableEncryption: false,
        enableVersioning: false,
        enableFileRetention: false,
      });
      configIds.push(copy.id);
      const copyView = await lb.get<BackupConfig>(`/api/backups/${copy.id}`);
      expect(copyView.data.includePaths ?? null).toBeNull();

      const parentRun = await lb.runBackupToCompletion(parent.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(parentRun.status).toBe('success');
      const copyRun = await waitForCopyRun(copy.id, parentRun.id);
      expect(copyRun.status).toBe('success');

      const current = await manifest(SERVICES.sshA, source);
      const expected = selectedFrom(current, ['files', 'public']);
      compareManifests(
        expected,
        await treeManifest(SERVICES.lb, parentDest),
        `includePaths parent destination ${parentDest}`
      );
      compareManifests(
        expected,
        await treeManifest(SERVICES.lb, copyDest),
        `linked copy destination ${copyDest}`
      );
    },
    TEST_TIMEOUT_MS
  );

  test(
    'PUT with includePaths omitted keeps it, null clears it and the next run stores everything',
    async () => {
      const src = `/data/inc-put-${id}`;
      const dest = `/backups/inc-put-${id}`;
      await writeTextFile(SERVICES.lb, `${src}/files/keep.txt`, 'files\n');
      await writeTextFile(SERVICES.lb, `${src}/public/keep.txt`, 'public\n');
      await writeTextFile(SERVICES.lb, `${src}/other/keep.txt`, 'other\n');
      const full = await manifest(SERVICES.lb, src);
      const onlyFiles = selectedFrom(full, ['files']);

      const config = (await lb.createBackup({
        ...pathBackupInput({
          name: `inc-put-${id}`,
          sourceKind: 'local',
          sourcePath: src,
          destinationKind: 'local',
          destinationPath: dest,
        }),
        enabled: true,
        includePaths: 'files',
      })) as BackupConfig;
      configIds.push(config.id);
      expect(config.includePaths).toBe('files');

      const run1 = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run1.status).toBe('success');
      compareManifests(onlyFiles, await treeManifest(SERVICES.lb, dest), `first selected run ${dest}`);

      // Omitted keeps the stored includePaths (partial PUT merge).
      const kept = await lb.put<BackupConfig>(`/api/backups/${config.id}`, { enabled: true });
      expect(kept.status).toBe(200);
      expect(kept.data.includePaths).toBe('files');
      expect((await lb.get<BackupConfig>(`/api/backups/${config.id}`)).data.includePaths).toBe(
        'files'
      );
      const run2 = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run2.status).toBe('success');
      compareManifests(
        onlyFiles,
        await treeManifest(SERVICES.lb, dest),
        `run after omitted includePaths kept ${dest}`
      );

      // null clears it and the next run stores the whole source.
      const cleared = await lb.put<BackupConfig>(`/api/backups/${config.id}`, {
        includePaths: null,
      });
      expect(cleared.status).toBe(200);
      expect(cleared.data.includePaths ?? null).toBeNull();
      expect((await lb.get<BackupConfig>(`/api/backups/${config.id}`)).data.includePaths ?? null).toBeNull();

      const run3 = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run3.status).toBe('success');
      compareManifests(
        full,
        await treeManifest(SERVICES.lb, dest),
        `run after includePaths cleared stores everything ${dest}`
      );
    },
    TEST_TIMEOUT_MS
  );
});
