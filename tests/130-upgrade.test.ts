/**
 * 130 — upgrade from the last published image (`v0.10.0` by default) to the
 * image under test on the SAME data volume.
 *
 * Before the upgrade (running the old image):
 *   - app password, API token, SSH key + server, S3 profile, age key, webhook;
 *   - a normal versioned folder backup (2 runs), a deduplicated versioned
 *     folder backup (2 runs, catalog v2), an encrypted deduplicated S3 backup,
 *     a deduplicated PostgreSQL dump (server source over ssh-a) and a Git
 *     mirror backup (bare repo on ssh-a), all with successful history.
 * After switching the container to the new image on the same volumes:
 *   - auth still works (same password, old session, old API token);
 *   - every GET (backups, servers, S3, Git, SSH keys, tokens, encryption,
 *     settings) keeps its values; new backup fields get their defaults
 *     (`preserveMetadata:false`, `restoreTestIntervalDays:null`,
 *     `restoreTestImage:null`);
 *   - the pre-migration snapshot contract (`data.db.pre-<version>-*.db`,
 *     0600) holds: created when the app version differs, and also exercised
 *     against this tree by rolling `schemaAppVersion` back once (see the
 *     dedicated test at the end);
 *   - old runs restore byte-for-byte (path trees, dedup, encrypted S3,
 *     PostgreSQL checksum, Git refs + fsck), and the file browser opens an old
 *     run and downloads a file;
 *   - every config runs a new backup, a v2 dedup catalog (v0.9.x) resets exactly once
 *     (full fetch) and is incremental on the next run, old and new runs
 *     restore, deep verify reports `ok` and restore tests report `ok`;
 *   - a second restart does not create another snapshot.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { compareManifests } from '../src/lib/assert';
import {
  bearerRequest,
  clearWebhookRequests,
  cookieRequest,
  loginCookie,
  mintApiToken,
  setSettings,
  waitForWebhookReceiver,
  waitForWebhookRequest,
  webhookUrl,
  type MintedToken,
} from '../src/lib/auth-notify';
import {
  AGE_HEADER,
  parseChunkManifestText,
  readChunkManifest,
  s3ObjectText,
} from '../src/lib/dedup';
import { s3ObjectHead } from '../src/lib/s3';
import { verifyAndWait, verifyPayloadOf } from '../src/lib/dedup-verify';
import { POSTGRES_CHECKSUM_SQL, postgresSeedSql } from '../src/lib/docker-db';
import {
  LB_PASSWORD,
  MINIO,
  SERVICES,
  SSH,
  execInService,
  shQuote,
  testSshPrivateKey,
} from '../src/lib/env';
import { manifest } from '../src/lib/fixtures';
import { minioList, parseS3ArtifactPath } from '../src/lib/git-crypto';
import {
  REL,
  ensureImage,
  execInRel,
  resetRelInstance,
  runInRelInstance,
  startRelInstance,
  stopRelInstance,
} from '../src/lib/instances';
import { LbClient, type HistoryEntry } from '../src/lib/lb';
import { restoreTestWaitTrue } from '../src/lib/restore-test';
import { downloadFilesReady, waitForFilesReady } from '../src/lib/selective';
import { artifactPathOf, RUN_TIMEOUT_MS } from '../src/lib/server-paths';

const SERVICE = REL.upgrade;
const BASELINE_IMAGE =
  process.env.LBT_UPGRADE_FROM_IMAGE?.trim() || 'ghcr.io/ceneka/lazybackup:v0.10.0';
const NEW_IMAGE = 'lbt-lazybackup:dev';
const TEST_TIMEOUT_MS = 300_000;

type Snapshot = { name: string; mode: string };
type ManifestTree = Awaited<ReturnType<typeof manifest>>;

let baseline: LbClient;
let current: LbClient;
// v0.9.x keeps the v2 dedup catalog (`.json.gz`); v0.10.0 and later write v3.
const BASELINE_CATALOG_V2 = /:v0\.9\.\d+$/.test(BASELINE_IMAGE);
const BASELINE_CATALOG_EXT = BASELINE_CATALOG_V2 ? 'json.gz' : 'ndjson.gz';
let baselineVersion = '';
let newVersion = '';
let suffix = '';
let serverId = '';
let sshKeyId = '';
let s3ProfileId = '';
let ageKeyId = '';
let gitRepoId = '';
let token: MintedToken;
let oldSessionCookie = '';
let webhookPath = '';
let leakRunId = '';
let leakedByBaseline = false;
const pgTargets: string[] = [];
const cleanupSshPaths: string[] = [];

const plain = {} as {
  configId: string;
  run1: string;
  run2: string;
  manifestV1: ManifestTree;
  manifestV2: ManifestTree;
  manifestV3: ManifestTree;
};
const dedup = {} as {
  configId: string;
  name: string;
  destination: string;
  source: string;
  run1: string;
  run2: string;
  manifestV1: ManifestTree;
  manifestV2: ManifestTree;
  manifestV3: ManifestTree;
  manifestV4: ManifestTree;
};
const enc = {} as {
  configId: string;
  name: string;
  prefix: string;
  source: string;
  run1: string;
  manifestV1: ManifestTree;
  manifestV2: ManifestTree;
};
const gitState = {} as { bare: string; work: string; refsV1: string; refsV2: string };
const pgState = {} as { database: string; destination: string; configId: string; run1: string };
const gitState2 = {} as { configId: string; destination: string; run1: string };

let captured!: CapturedState;

type CapturedState = {
  backupDetails: Record<string, Record<string, unknown>>;
  backups: Array<Record<string, unknown>>;
  servers: unknown;
  s3Profiles: unknown;
  gitRepos: unknown;
  sshKeys: unknown;
  apiTokens: unknown;
  encryption: unknown;
  settings: Record<string, string | null>;
  oldRuns: Array<{ configId: string; runId: string; artifactPath: string }>;
};

async function pgSql(database: string, sql: string, tuples = false): Promise<string> {
  const encoded = Buffer.from(sql, 'utf8').toString('base64');
  return (
    await execInService(
      SERVICES.postgres,
      `printf '%s' ${shQuote(encoded)} | base64 -d | PGPASSWORD=lbtpass psql -X -q ${
        tuples ? '-tA ' : ''
      }-v ON_ERROR_STOP=1 -h 127.0.0.1 -U lbt -d ${shQuote(database)}`
    )
  ).stdout.trim();
}

async function createPgDatabase(name: string, rows = 150): Promise<void> {
  await pgSql('postgres', `CREATE DATABASE "${name}" OWNER lbt;`);
  await pgSql(name, postgresSeedSql(rows));
}

function sourceScript(root: string, variant: 'v1' | 'v2' | 'v3' | 'v4', bytes: number): string {
  const fresh = variant === 'v1';
  const ops: string[] = [];
  const epoch =
    variant === 'v1' ? 1600000100 : variant === 'v2' ? 1600000200 : variant === 'v3' ? 1600000300 : 1600000400;
  if (fresh) ops.push(`rm -rf ${shQuote(root)}`);
  ops.push(`mkdir -p ${shQuote(`${root}/sub/deep`)} ${shQuote(`${root}/empty-dir`)}`);
  // Distinct explicit mtimes on changed files: rsync's quick check
  // (--link-dest) compares size+mtime, so same-size edits within the same
  // second would otherwise look unchanged and be hard-linked from the previous
  // version. Unchanged files keep their previous metadata (dedup catalog hits).
  const write = (rel: string, content: string) => {
    const file = shQuote(`${root}/${rel}`);
    ops.push(`printf %s ${shQuote(content)} > ${file} && touch -d @${epoch} ${file}`);
  };
  if (variant === 'v1') {
    write('notes.txt', 'version 1\n');
    write('sub/deep/deep.txt', 'deep v1\n');
    write('remove-me.txt', 'gone in v2\n');
    write('café-☃.txt', 'unicode ✓\n');
    write('secret.txt', 'top secret\n');
    ops.push(`chmod 600 ${shQuote(`${root}/secret.txt`)}`);
    ops.push(`ln -sf sub/deep/deep.txt ${shQuote(`${root}/link-deep`)}`);
    const big = shQuote(`${root}/big.bin`);
    ops.push(`head -c ${bytes} /dev/urandom > ${big} && touch -d @${epoch} ${big}`);
  } else if (variant === 'v2') {
    write('notes.txt', 'version 2\n');
    write('sub/deep/deep.txt', 'deep v2\n');
    write('added-v2.txt', 'new in v2\n');
    ops.push(`rm -f ${shQuote(`${root}/remove-me.txt`)}`);
  } else if (variant === 'v3') {
    write('notes.txt', 'version 3\n');
    write('added-v3.txt', 'new in v3\n');
  } else {
    write('notes.txt', 'version 4\n');
    write('sub/deep/deep.txt', 'deep v4\n');
    write('added-v4.txt', 'new in v4\n');
  }
  return `set -eu\n${ops.join('\n')}\n`;
}

async function setSource(root: string, variant: 'v1' | 'v2' | 'v3' | 'v4', bytes = 0): Promise<void> {
  await execInRel(SERVICE, sourceScript(root, variant, bytes));
}

function localPathInput(options: {
  name: string;
  source: string;
  destination: string;
  enableDedup: boolean;
  enableVersioning?: boolean;
  versionsToKeep?: number;
}): Record<string, unknown> {
  return {
    name: options.name,
    sourceKind: 'local',
    sourceType: 'path',
    sourcePath: options.source,
    destinationKind: 'local',
    destinationPath: options.destination,
    schedule: '0 3 * * *',
    enabled: false,
    enableEncryption: false,
    enableDedup: options.enableDedup,
    deleteExtraneous: false,
    enableVersioning: options.enableVersioning ?? true,
    versionsToKeep: options.versionsToKeep ?? 5,
    enableFileRetention: false,
    retentionMaxAge: 30,
    retentionMaxAgeUnit: 'days',
    retentionMinKeep: 5,
  };
}

async function runOk(client: LbClient, configId: string, timeoutMs = RUN_TIMEOUT_MS): Promise<HistoryEntry> {
  const run = await client.runBackupToCompletion(configId, { timeoutMs, intervalMs: 200 });
  expect(run.status).toBe('success');
  return run;
}

async function listRefsSsh(gitDir: string): Promise<string> {
  const result = await execInService(
    SERVICES.sshA,
    `git --git-dir=${shQuote(gitDir)} for-each-ref --format='%(refname) %(objectname)' | LC_ALL=C sort`
  );
  return result.stdout.trim();
}

async function listRefsInstance(gitDir: string): Promise<string> {
  const result = await execInRel(
    SERVICE,
    `git --git-dir=${shQuote(gitDir)} for-each-ref --format='%(refname) %(objectname)' | LC_ALL=C sort`
  );
  return result.stdout.trim();
}

async function fsckInstance(gitDir: string): Promise<void> {
  await execInRel(SERVICE, `git --git-dir=${shQuote(gitDir)} fsck --no-progress --strict`);
}

async function listSnapshots(): Promise<Snapshot[]> {
  const result = await execInRel(
    SERVICE,
    `for f in /app/data/data.db.pre-*; do [ -f "$f" ] && printf '%s\\t%s\\n' "$(basename "$f")" "$(stat -c '%a' "$f")"; done; true`
  );
  return result.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [name, mode] = line.split('\t');
      return { name: name ?? '', mode: mode ?? '' };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

async function readAppVersion(): Promise<string> {
  const result = await execInRel(
    SERVICE,
    `sed -n 's/.*"version": *"\\([^"]*\\)".*/\\1/p' /app/package.json | head -1`
  );
  return result.stdout.trim();
}

function comparePreserved(
  oldValue: unknown,
  newValue: unknown,
  path: string,
  ignoreKeys: Set<string> = new Set()
): void {
  if (Array.isArray(oldValue)) {
    expect(Array.isArray(newValue), `${path} should remain an array`).toBe(true);
    expect((newValue as unknown[]).length, `${path} length changed`).toBe(oldValue.length);
    for (let i = 0; i < oldValue.length; i += 1) {
      comparePreserved(oldValue[i], (newValue as unknown[])[i], `${path}[${i}]`, ignoreKeys);
    }
    return;
  }
  if (oldValue && typeof oldValue === 'object' && !Array.isArray(oldValue)) {
    expect(newValue && typeof newValue === 'object', `${path} should remain an object`).toBe(true);
    const oldObj = oldValue as Record<string, unknown>;
    const newObj = newValue as Record<string, unknown>;
    for (const key of Object.keys(oldObj)) {
      if (ignoreKeys.has(key)) continue;
      expect(Object.prototype.hasOwnProperty.call(newObj, key), `${path}.${key} disappeared`).toBe(
        true
      );
      comparePreserved(oldObj[key], newObj[key], `${path}.${key}`, ignoreKeys);
    }
    return;
  }
  expect(newValue, `${path} changed`).toBe(oldValue as never);
}

function ensureBackupNewDefaults(config: Record<string, unknown>, label: string): void {
  expect(Object.prototype.hasOwnProperty.call(config, 'preserveMetadata'), `${label}.preserveMetadata present`).toBe(true);
  expect(Object.prototype.hasOwnProperty.call(config, 'restoreTestIntervalDays'), `${label}.restoreTestIntervalDays present`).toBe(true);
  expect(Object.prototype.hasOwnProperty.call(config, 'restoreTestImage'), `${label}.restoreTestImage present`).toBe(true);
  expect(config.preserveMetadata, `${label}.preserveMetadata default`).toBe(false);
  expect(config.restoreTestIntervalDays, `${label}.restoreTestIntervalDays default`).toBeNull();
  expect(config.restoreTestImage, `${label}.restoreTestImage default`).toBeNull();
}

async function restoreAndCompare(
  client: LbClient,
  runId: string,
  target: string,
  expected: ManifestTree,
  label: string
): Promise<void> {
  const res = await client.restore(runId, { targetPath: target, allowRetarget: true });
  expect(res.success, `${label} restore success`).toBe(true);
  compareManifests(expected, await manifest(SERVICE, target), label);
}

async function restorePlainTree(runId: string, target: string, expected: ManifestTree, label: string): Promise<void> {
  const res = await current.restore(runId, { targetPath: target, allowRetarget: true });
  expect(res.success, `${label} restore success`).toBe(true);
  compareManifests(expected, await manifest(SERVICE, target), label);
}

async function restorePgAndChecksum(runId: string, targetDb: string): Promise<string> {
  await pgSql('postgres', `CREATE DATABASE "${targetDb}" OWNER lbt;`);
  pgTargets.push(targetDb);
  const res = await current.restore(runId, {
    databaseName: targetDb,
    targetServerId: serverId,
    allowRetarget: true,
  });
  expect(res.success, `PG restore ${runId} -> ${targetDb}`).toBe(true);
  return pgSql(targetDb, POSTGRES_CHECKSUM_SQL, true);
}

async function restoreGitRefs(runId: string, target: string): Promise<string> {
  const res = await current.restore(runId, { targetPath: target, allowRetarget: true });
  expect(res.success).toBe(true);
  const refs = await listRefsInstance(`${target}/mirror.git`);
  await fsckInstance(`${target}/mirror.git`);
  return refs;
}

async function verifyDeepOk(client: LbClient, configId: string): Promise<void> {
  const row = await verifyAndWait(client, configId, true, 180_000);
  expect(row.status, `verify log:\n${row.logOutput ?? ''}`).toBe('ok');
  const payload = verifyPayloadOf(row.result);
  expect(payload?.ok).toBe(true);
  expect(payload?.readData).toBe(true);
  expect(payload?.errorCount).toBe(0);
}

async function restoreTestOk(client: LbClient, configId: string): Promise<void> {
  const row = await restoreTestWaitTrue(client, configId);
  expect(row.status, `restore test log:\n${row.logOutput ?? ''}`).toBe('ok');
  expect(row.triggeredBy).toBe('session');
  expect(row.result?.ok).toBe(true);
}

async function createGitFixture(): Promise<{ bare: string; work: string }> {
  const bare = `/srv/git/rel-upg-${suffix}.git`;
  const work = `/tmp/rel-upg-git-${suffix}`;
  cleanupSshPaths.push(bare, work);
  await execInService(
    SERVICES.sshA,
    `
set -eu
rm -rf ${shQuote(work)} ${shQuote(bare)}
git init --bare -b main ${shQuote(bare)} >/dev/null
git clone ${shQuote(bare)} ${shQuote(work)} >/dev/null 2>&1
cd ${shQuote(work)}
git config user.name 'LBT Rel'
git config user.email 'rel@example.test'
echo one > a.txt
git add a.txt
git commit -qm 'first commit'
echo two > b.txt
git add b.txt
git commit -qm 'second commit'
git tag v1
git push -q origin main --tags
`
  );
  return { bare, work };
}

async function advanceGitFixture(): Promise<void> {
  await execInService(
    SERVICES.sshA,
    `
set -eu
cd ${shQuote(gitState.work)}
echo three > c.txt
git add c.txt
git commit -qm 'third commit'
git tag -a v2 -m 'release v2'
git push -q origin main --tags
`
  );
}

beforeAll(async () => {
  suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  await ensureImage(BASELINE_IMAGE);
  await resetRelInstance(SERVICE);
  baseline = await startRelInstance(SERVICE, { image: BASELINE_IMAGE });
  await baseline.bootstrap();
  oldSessionCookie = await loginCookie(baseline.baseUrl, LB_PASSWORD);
  baselineVersion = await readAppVersion();
  // A `vX.Y.Z` tag must run that version; other tags (`latest`) only need one.
  const taggedVersion = BASELINE_IMAGE.match(/:v(\d+\.\d+\.\d+)$/)?.[1];
  expect(baselineVersion).toBe(taggedVersion ?? expect.stringMatching(/^\d+\.\d+\.\d+/));

  await waitForWebhookReceiver();
  webhookPath = `/rel-upgrade-${suffix}`;
  await clearWebhookRequests();
  await setSettings(baseline, {
    failureWebhookUrl: await webhookUrl(webhookPath),
    failureWebhookMethod: 'POST',
    failureWebhookHeaders: JSON.stringify({ 'X-LBT-Event': '{{event}}' }),
    failureWebhookBody: JSON.stringify({
      event: '{{event}}',
      historyId: '{{historyId}}',
      configId: '{{configId}}',
    }),
  });

  token = await mintApiToken(baseline, {
    name: `rel-upgrade-token-${suffix}`,
    currentPassword: LB_PASSWORD,
  });

  sshKeyId = (await baseline.createSshKey(`rel-upgrade-key-${suffix}`, await testSshPrivateKey())).id;
  const server = await baseline.createServer({
    name: `rel-upgrade-ssh-a-${suffix}`,
    host: 'ssh-a',
    port: SSH.port,
    username: SSH.root.username,
    authType: 'key',
    sshKeyId,
  });
  serverId = server.id;
  expect((await baseline.testServer(serverId)).success).toBe(true);

  s3ProfileId = (
    await baseline.createS3Profile({
      name: `rel-upgrade-s3-${suffix}`,
      endpoint: MINIO.endpoint,
      region: MINIO.region,
      bucket: MINIO.destinationBucket,
      accessKeyId: MINIO.accessKeyId,
      secretAccessKey: MINIO.secretAccessKey,
      forcePathStyle: true,
    })
  ).id;
  expect((await baseline.testS3Profile(s3ProfileId)).success).toBe(true);

  const age = await baseline.post<{ id: string }>('/api/encryption', {
    action: 'generate',
    label: `rel-upgrade-age-${suffix}`,
    currentPassword: LB_PASSWORD,
  });
  ageKeyId = age.data.id;
  expect(ageKeyId).toBeTruthy();

  const gitFixture = await createGitFixture();
  gitState.bare = gitFixture.bare;
  gitState.work = gitFixture.work;
  gitState.refsV1 = await listRefsSsh(gitState.bare);
  const gitRepo = await baseline.post<{ id: string }>('/api/git-repos', {
    name: `rel-upgrade-git-${suffix}`,
    url: `ssh://root@ssh-a:22${gitState.bare}`,
    sshKeyId,
  });
  gitRepoId = gitRepo.data.id;
  expect((await baseline.get<{ success: boolean }>(`/api/git-repos/${gitRepoId}/test`)).data.success).toBe(true);

  // ---- baseline sources / resources ----------------------------------------
  const plainRoot = `/data/rel-upg-plain-${suffix}`;
  const plainDest = `/backups/rel-upg-plain-${suffix}`;
  await setSource(plainRoot, 'v1', 300 * 1024);
  plain.manifestV1 = await manifest(SERVICE, plainRoot);
  const plainConfig = await baseline.createBackup(
    localPathInput({
      name: `rel-upg-plain-${suffix}`,
      source: plainRoot,
      destination: plainDest,
      enableDedup: false,
    })
  );
  plain.configId = plainConfig.id;
  const plainRun1 = await runOk(baseline, plain.configId);
  plain.run1 = plainRun1.id;
  expect(artifactPathOf(plainRun1)).not.toBe(plainDest);
  await setSource(plainRoot, 'v2');
  plain.manifestV2 = await manifest(SERVICE, plainRoot);
  const plainRun2 = await runOk(baseline, plain.configId);
  plain.run2 = plainRun2.id;
  expect(artifactPathOf(plainRun2)).not.toBe(artifactPathOf(plainRun1));

  const dedupRoot = `/data/rel-upg-dedup-${suffix}`;
  const dedupDest = `/backups/rel-upg-dedup-${suffix}`;
  await setSource(dedupRoot, 'v1', 1200 * 1024);
  dedup.manifestV1 = await manifest(SERVICE, dedupRoot);
  const dedupConfig = await baseline.createBackup(
    localPathInput({
      name: `rel-upg-dedup-${suffix}`,
      source: dedupRoot,
      destination: dedupDest,
      enableDedup: true,
    })
  );
  dedup.configId = dedupConfig.id;
  dedup.name = `rel-upg-dedup-${suffix}`;
  dedup.destination = dedupDest;
  dedup.source = dedupRoot;
  const dedupRun1 = await runOk(baseline, dedup.configId);
  dedup.run1 = dedupRun1.id;
  expect((dedupRun1.logOutput ?? '').includes('Deduplicated storage:')).toBe(true);
  await setSource(dedupRoot, 'v2');
  dedup.manifestV2 = await manifest(SERVICE, dedupRoot);
  const dedupRun2 = await runOk(baseline, dedup.configId);
  dedup.run2 = dedupRun2.id;
  expect(artifactPathOf(dedupRun2)).not.toBe(artifactPathOf(dedupRun1));
  const baselineCatalog = await execInRel(
    SERVICE,
    `test -f ${shQuote(`/app/data/cache/dedup-catalog/${dedup.configId}.${BASELINE_CATALOG_EXT}`)} && echo present`
  );
  expect(baselineCatalog.stdout.trim()).toBe('present');

  const encRoot = `/data/rel-upg-enc-${suffix}`;
  const encPrefix = `rel-upg-enc-${suffix}`;
  await setSource(encRoot, 'v1', 700 * 1024);
  enc.manifestV1 = await manifest(SERVICE, encRoot);
  const encConfig = await baseline.createBackup({
    name: `rel-upg-enc-${suffix}`,
    sourceKind: 'local',
    sourceType: 'path',
    sourcePath: encRoot,
    destinationKind: 's3',
    destinationS3ProfileId: s3ProfileId,
    destinationPath: encPrefix,
    schedule: '0 3 * * *',
    enabled: false,
    enableEncryption: true,
    enableDedup: true,
    deleteExtraneous: false,
    enableVersioning: true,
    versionsToKeep: 5,
    enableFileRetention: false,
  });
  enc.configId = encConfig.id;
  enc.name = `rel-upg-enc-${suffix}`;
  enc.prefix = encPrefix;
  enc.source = encRoot;
  const encRun1 = await runOk(baseline, enc.configId);
  enc.run1 = encRun1.id;
  expect(artifactPathOf(encRun1).startsWith(`s3://${MINIO.destinationBucket}/${encPrefix}/`)).toBe(true);

  pgState.database = `relupg${suffix}`;
  pgState.destination = `/backups/rel-upg-pg-${suffix}`;
  await createPgDatabase(pgState.database);
  const pgChecksumOld = await pgSql(pgState.database, POSTGRES_CHECKSUM_SQL, true);
  expect(pgChecksumOld).toMatch(/^[0-9a-f]{32}$/);
  const pgCfg = await baseline.createBackup({
    name: `rel-upg-pg-${suffix}`,
    sourceKind: 'server',
    serverId,
    sourceType: 'database',
    dbEngine: 'postgres',
    dbClient: 'native',
    dbHost: 'postgres',
    dbPort: 5432,
    dbUser: 'lbt',
    dbPassword: 'lbtpass',
    sourcePath: pgState.database,
    destinationKind: 'local',
    destinationPath: pgState.destination,
    schedule: '0 3 * * *',
    enabled: false,
    enableEncryption: false,
    enableDedup: true,
    enableVersioning: true,
    versionsToKeep: 5,
    enableFileRetention: false,
  });
  pgState.configId = pgCfg.id;
  const pgRun = await runOk(baseline, pgState.configId);
  pgState.run1 = pgRun.id;

  // Up to v0.9.1 a native dump run on this host copied the dump into the run
  // log. The published image has no database clients, so add one as operators do.
  await execInRel(SERVICE, 'apk add --no-cache postgresql-client >/dev/null');
  const leakCfg = await baseline.createBackup({
    name: `rel-upg-leak-${suffix}`,
    sourceKind: 'local',
    sourceType: 'database',
    dbEngine: 'postgres',
    dbClient: 'native',
    dbHost: 'postgres',
    dbPort: 5432,
    dbUser: 'lbt',
    dbPassword: 'lbtpass',
    sourcePath: pgState.database,
    destinationKind: 'local',
    destinationPath: `/backups/rel-upg-leak-${suffix}`,
    schedule: '0 3 * * *',
    enabled: false,
    enableEncryption: false,
    enableDedup: false,
    enableVersioning: false,
    enableFileRetention: false,
  });
  const leakRun = await runOk(baseline, leakCfg.id);
  leakRunId = leakRun.id;
  leakedByBaseline = (leakRun.logOutput ?? '').includes('CREATE TABLE');
  expect(artifactPathOf(pgRun)).toContain('.sql.gz.chunks.json');

  gitState2.destination = `/backups/rel-upg-git-${suffix}`;
  const gitCfg = await baseline.createBackup({
    name: `rel-upg-git-${suffix}`,
    sourceKind: 'git',
    sourceGitRepoId: gitRepoId,
    sourceType: 'git_repo',
    sourcePath: '',
    destinationKind: 'local',
    destinationPath: gitState2.destination,
    schedule: '0 3 * * *',
    enabled: false,
    enableEncryption: false,
    enableDedup: false,
    deleteExtraneous: false,
    enableVersioning: true,
    versionsToKeep: 5,
    enableFileRetention: false,
  });
  gitState2.configId = gitCfg.id;
  const gitRun = await runOk(baseline, gitState2.configId);
  gitState2.run1 = gitRun.id;
  expect(artifactPathOf(gitRun)).toContain('.tar.gz');

  // ---- capture configuration / history before the upgrade ------------------
  const backups = (await baseline.get<Array<Record<string, unknown>>>('/api/backups')).data;
  const backupDetails: Record<string, Record<string, unknown>> = {};
  for (const b of backups) {
    backupDetails[String(b.id)] = (
      await baseline.get<Record<string, unknown>>(`/api/backups/${String(b.id)}`)
    ).data;
  }
  const oldRuns: Array<{ configId: string; runId: string; artifactPath: string }> = [];
  for (const cfgId of [plain.configId, dedup.configId, enc.configId, pgState.configId, gitState2.configId]) {
    const resp = await baseline.get<{
      history: Array<{ id: string; configId: string; status: string; artifactPath?: string }>;
    }>(`/api/history?configId=${encodeURIComponent(cfgId)}&limit=20`);
    for (const row of resp.data.history) {
      oldRuns.push({ configId: cfgId, runId: row.id, artifactPath: String(row.artifactPath ?? '') });
    }
  }
  captured = {
    backups,
    backupDetails,
    servers: (await baseline.get('/api/servers')).data,
    s3Profiles: (await baseline.get('/api/s3-profiles')).data,
    gitRepos: (await baseline.get('/api/git-repos')).data,
    sshKeys: (await baseline.get('/api/ssh-keys')).data,
    apiTokens: (await baseline.get('/api/api-tokens')).data,
    encryption: (await baseline.get('/api/encryption')).data,
    settings: (await baseline.get<Record<string, string | null>>('/api/settings')).data,
    oldRuns,
  };
  expect(captured.backups.length).toBe(6);
  expect(captured.oldRuns.length).toBe(7);
}, 240_000);

afterAll(async () => {
  await stopRelInstance(SERVICE).catch(() => undefined);
  for (const target of pgTargets) {
    await pgSql('postgres', `DROP DATABASE IF EXISTS "${target}" WITH (FORCE);`).catch(() => undefined);
  }
  if (pgState.database) {
    await pgSql('postgres', `DROP DATABASE IF EXISTS "${pgState.database}" WITH (FORCE);`).catch(() => undefined);
  }
  for (const target of cleanupSshPaths) {
    await execInService(SERVICES.sshA, `rm -rf ${shQuote(target)}`, { allowFailure: true }).catch(() => undefined);
  }
}, 120_000);

describe('130 upgrade from the published release', () => {
  test(
    'same-volume upgrade keeps auth and configuration; new fields take defaults',
    async () => {
      await stopRelInstance(SERVICE);
      current = await startRelInstance(SERVICE, { image: NEW_IMAGE, forceRecreate: true });
      newVersion = await readAppVersion();
      expect(newVersion).toBeTruthy();

      // Old session cookie and fresh password login both still work.
      const oldSession = await cookieRequest<unknown[]>(
        current.baseUrl,
        oldSessionCookie,
        'GET',
        '/api/backups'
      );
      expect(oldSession.status).toBe(200);
      const fresh = new LbClient(current.baseUrl);
      await fresh.login(LB_PASSWORD);
      expect((await fresh.authStatus()).authenticated).toBe(true);
      expect((await fresh.get<unknown[]>('/api/backups')).status).toBe(200);
      const wrong = await fresh.post('/api/auth/login', { password: 'definitely-wrong-pw' }, { allowError: true });
      expect(wrong.status).toBe(401);
      await fresh.login(LB_PASSWORD);
      current = fresh;

      // Old API token still authenticates.
      const viaToken = await bearerRequest<unknown[]>(
        fresh.baseUrl,
        token.token,
        'GET',
        '/api/backups'
      );
      expect(viaToken.status).toBe(200);
      expect(Array.isArray(viaToken.data)).toBe(true);
      expect(viaToken.data.length).toBe(captured.backups.length);

      // Settings preserved (schemaAppVersion is the one migrated marker).
      const settings = (await fresh.get<Record<string, string | null>>('/api/settings')).data;
      comparePreserved(captured.settings, settings, 'settings', new Set(['schemaAppVersion']));
      expect(settings.failureWebhookUrl).toBe(captured.settings.failureWebhookUrl);
      expect(settings.failureWebhookUrl ?? '').toContain(webhookPath);
      expect(settings.schemaAppVersion).toBe(newVersion);
      await clearWebhookRequests();
      const testHook = await fresh.post<{ success: boolean }>('/api/settings/webhook-test', {});
      expect(testHook.data.success).toBe(true);
      const hooked = await waitForWebhookRequest(
        (r) => r.path === webhookPath && r.body.includes('"historyId":"test"'),
        { label: `upgraded webhook ${webhookPath}`, timeoutMs: 20_000 }
      );
      expect(hooked.method).toBe('POST');

      // Configuration GETs unchanged field by field; new fields get defaults.
      comparePreserved(captured.servers, (await fresh.get('/api/servers')).data, 'servers');
      comparePreserved(captured.s3Profiles, (await fresh.get('/api/s3-profiles')).data, 's3Profiles');
      comparePreserved(captured.gitRepos, (await fresh.get('/api/git-repos')).data, 'gitRepos');
      comparePreserved(captured.sshKeys, (await fresh.get('/api/ssh-keys')).data, 'sshKeys');
      comparePreserved(
        captured.apiTokens,
        (await fresh.get('/api/api-tokens')).data,
        'apiTokens',
        new Set(['lastUsedAt'])
      );
      comparePreserved(captured.encryption, (await fresh.get('/api/encryption')).data, 'encryption');
      const backups = (await fresh.get<Array<Record<string, unknown>>>('/api/backups')).data;
      const byId = new Map(backups.map((b) => [String(b.id), b]));
      for (const oldBackup of captured.backups) {
        const oldId = String(oldBackup.id);
        const listRow = byId.get(oldId);
        expect(listRow, `backup ${oldId} missing after upgrade`).toBeDefined();
        ensureBackupNewDefaults(listRow!, `backupList[${oldId}]`);
        // Volatile fields recomputed per request are checked separately.
        comparePreserved(
          oldBackup,
          listRow,
          `backupList[${oldId}]`,
          new Set(['overdue', 'latestRun', 'nextRun', 'nextRunFormatted'])
        );
        const detail = (await fresh.get<Record<string, unknown>>(`/api/backups/${oldId}`)).data;
        comparePreserved(
          captured.backupDetails[oldId]!,
          detail,
          `backup[${oldId}]`,
          new Set(['latestRun', 'nextRun', 'nextRunFormatted'])
        );
        ensureBackupNewDefaults(detail, `backup[${oldId}]`);
      }

      // Old history rows still read back unchanged.
      for (const oldRun of captured.oldRuns) {
        const row = await fresh.getHistory(oldRun.runId);
        expect(row.status).toBe('success');
        expect(row.artifactPath).toBe(oldRun.artifactPath);
      }

      // Pre-migration snapshot: required whenever the image version differs
      // from the stored schemaAppVersion. This branch still declares 0.9.1
      // (same as v0.9.1); the snapshot creation path is forced in the last
      // test so it stays covered until the release bumps package.json.
      const snapshots = await listSnapshots();
      if (newVersion !== baselineVersion) {
        const matching = snapshots.filter(
          (s) => s.name.startsWith(`data.db.pre-${newVersion}-`) && s.name.endsWith('.db')
        );
        expect(matching.length, `expected one pre-migration snapshot for ${newVersion}`).toBe(1);
        expect(matching[0]!.mode).toBe('600');
      } else {
        expect(snapshots.length).toBe(0);
      }

      const srvProbe = await fresh.get<{ success: boolean }>(`/api/servers/${serverId}/test`);
      expect(srvProbe.data.success).toBe(true);
      const s3Probe = await fresh.get<{ success: boolean }>(`/api/s3-profiles/${s3ProfileId}/test`);
      expect(s3Probe.data.success).toBe(true);
    },
    TEST_TIMEOUT_MS
  );

  test('database contents an old version left in a run log are removed', async () => {
    if (BASELINE_IMAGE.endsWith(':v0.9.1')) {
      expect(leakedByBaseline, 'v0.9.1 is expected to leak the dump into its log').toBe(true);
    }
    const run = (await current.get<HistoryEntry>(`/api/history/${leakRunId}`)).data;
    const log = run.logOutput ?? '';
    expect(run.status).toBe('success');
    expect(log).not.toContain('CREATE TABLE');
    expect(log).not.toContain('COPY public.');
    if (leakedByBaseline) expect(log).toContain('[Log section removed:');
  });

  test(
    'old runs restore byte-for-byte and the file browser opens an old run',
    async () => {
      const id = suffix;
      await restorePlainTree(plain.run1, `/data/rel-upg-restore-plain-v1-${id}`, plain.manifestV1, 'old plain v1');
      await restorePlainTree(plain.run2, `/data/rel-upg-restore-plain-v2-${id}`, plain.manifestV2, 'old plain v2');
      await restorePlainTree(dedup.run1, `/data/rel-upg-restore-dedup-v1-${id}`, dedup.manifestV1, 'old dedup v1');
      await restorePlainTree(dedup.run2, `/data/rel-upg-restore-dedup-v2-${id}`, dedup.manifestV2, 'old dedup v2');
      await restorePlainTree(enc.run1, `/data/rel-upg-restore-enc-v1-${id}`, enc.manifestV1, 'old encrypted S3 dedup');

      const pgOldChecksum = await restorePgAndChecksum(pgState.run1, `relupgold${id}`);
      expect(pgOldChecksum).toBe(await pgSql(pgState.database, POSTGRES_CHECKSUM_SQL, true));

      const gitRefs = await restoreGitRefs(gitState2.run1, `/data/rel-upg-restore-git-v1-${id}`);
      expect(gitRefs).toBe(gitState.refsV1);
      expect(gitRefs).toContain('refs/tags/v1 ');

      // File browser over an old run created by v0.9.1.
      const listing = await waitForFilesReady(current, dedup.run1, { search: 'notes' });
      const notes = listing.entries.find((e) => e.path === 'notes.txt' || e.path.endsWith('/notes.txt'));
      expect(notes, `old run files listing: ${JSON.stringify(listing.entries)}`).toBeDefined();
      expect(notes!.type).toBe('file');
      const downloaded = await downloadFilesReady(current, dedup.run1, [notes!.path]);
      expect(new TextDecoder().decode(downloaded.bytes)).toBe('version 1\n');
    },
    TEST_TIMEOUT_MS
  );

  test(
    'new runs work; dedup catalog carries over (v2 resets once); old/new restore; deep verify and restore tests ok',
    async () => {
      const id = suffix;

      // ---- plain path: new versioned run + old restore still works ----------
      await setSource(`/data/rel-upg-plain-${id}`, 'v3');
      plain.manifestV3 = await manifest(SERVICE, `/data/rel-upg-plain-${id}`);
      const plainNew = await runOk(current, plain.configId);
      await restorePlainTree(plainNew.id, `/data/rel-upg-restore-plain-v3-${id}`, plain.manifestV3, 'new plain v3');
      await restorePlainTree(plain.run1, `/data/rel-upg-restore-plain-v1b-${id}`, plain.manifestV1, 'old plain v1 after new');

      // ---- dedup path: a v2 catalog resets once, then incremental again --------
      const oldManifest = await readChunkManifest(
        SERVICE,
        String((await current.getHistory(dedup.run2)).artifactPath)
      );
      const catalogBefore = await execInRel(
        SERVICE,
        `test -f ${shQuote(`/app/data/cache/dedup-catalog/${dedup.configId}.${BASELINE_CATALOG_EXT}`)} && echo present`
      );
      expect(catalogBefore.stdout.trim()).toBe('present');
      await setSource(dedup.source, 'v3');
      dedup.manifestV3 = await manifest(SERVICE, dedup.source);
      const runA = await runOk(current, dedup.configId);
      const logA = runA.logOutput ?? '';
      if (BASELINE_CATALOG_V2) {
        expect(logA).toContain('catalog reset (older catalog format (v2)); fetching all files');
      } else {
        // Same format: the upgrade must not cost a full read.
        expect(logA).not.toContain('catalog reset');
      }
      expect(logA).toContain('Deduplicated storage:');
      const catalogAfterA = await execInRel(
        SERVICE,
        `test ! -f ${shQuote(`/app/data/cache/dedup-catalog/${dedup.configId}.json.gz`)} && test -f ${shQuote(`/app/data/cache/dedup-catalog/${dedup.configId}.ndjson.gz`)} && echo v3`
      );
      expect(catalogAfterA.stdout.trim()).toBe('v3');
      const manifestA = await readChunkManifest(SERVICE, artifactPathOf(runA));
      const sharedOld = manifestA.chunks.filter((chunkId) => oldManifest.chunks.includes(chunkId));
      expect(sharedOld.length).toBeGreaterThan(0);
      await restorePlainTree(runA.id, `/data/rel-upg-restore-dedup-v3-${id}`, dedup.manifestV3, 'new dedup v3');

      await setSource(dedup.source, 'v4');
      dedup.manifestV4 = await manifest(SERVICE, dedup.source);
      const runB = await runOk(current, dedup.configId);
      const logB = runB.logOutput ?? '';
      expect(logB).not.toContain('catalog reset');
      const inc = /Incremental source: (\d+) entries listed, (\d+) files fetched \(([^)]*)\), (\d+) reused from catalog/.exec(logB);
      expect(inc, `incremental source line missing:\n${logB.slice(-4000)}`).not.toBeNull();
      expect(Number(inc![1])).toBeGreaterThan(Number(inc![2]));
      expect(Number(inc![4])).toBeGreaterThan(0);
      const manifestB = await readChunkManifest(SERVICE, artifactPathOf(runB));
      const sharedA = manifestB.chunks.filter((chunkId) => manifestA.chunks.includes(chunkId));
      expect(sharedA.length).toBeGreaterThan(0);
      await restorePlainTree(runB.id, `/data/rel-upg-restore-dedup-v4-${id}`, dedup.manifestV4, 'new dedup v4');
      await restorePlainTree(dedup.run1, `/data/rel-upg-restore-dedup-v1b-${id}`, dedup.manifestV1, 'old dedup v1 after new');

      // ---- encrypted dedup S3: new run, restore old + new, ciphertext -------
      await setSource(enc.source, 'v2');
      enc.manifestV2 = await manifest(SERVICE, enc.source);
      const encNew = await runOk(current, enc.configId);
      const encNewArtifact = artifactPathOf(encNew);
      expect(encNewArtifact).toContain('.chunks.json');
      const parsed = parseS3ArtifactPath(encNewArtifact);
      const encManifest = parseChunkManifestText(
        await s3ObjectText(parsed.bucket, parsed.key),
        encNewArtifact
      );
      expect(encManifest.encryption).toBe('age');
      const keys = await minioList(MINIO.destinationBucket, enc.prefix);
      const indexKeys = keys.filter((k) => k.includes(`${'.lazybackup-chunks'}/index/`));
      expect(indexKeys.length).toBeGreaterThan(0);
      expect(indexKeys.some((k) => k.endsWith('.idx.age'))).toBe(true);
      const packKeys = keys.filter((k) => k.includes(`${'.lazybackup-chunks'}/packs/`));
      expect(packKeys.length).toBeGreaterThan(0);
      expect(await s3ObjectHead(MINIO.destinationBucket, `${enc.prefix}/${packKeys[0]}`, 21)).toBe(
        AGE_HEADER
      );
      await restorePlainTree(encNew.id, `/data/rel-upg-restore-enc-v2-${id}`, enc.manifestV2, 'new encrypted S3 dedup');
      await restorePlainTree(enc.run1, `/data/rel-upg-restore-enc-v1b-${id}`, enc.manifestV1, 'old encrypted S3 after new');

      // ---- dedup PostgreSQL: mutate, new run, restore old + new --------------
      const oldPgChecksum = await pgSql(pgState.database, POSTGRES_CHECKSUM_SQL, true);
      await pgSql(
        pgState.database,
        `UPDATE items SET label = label || ' v2' WHERE id <= 10;
         INSERT INTO items (id, label, note, amount, payload, created_at)
         VALUES (100001, 'nueva fila v2', NULL, 7.5000, NULL, timestamptz '2025-01-01 00:00:00+00');`
      );
      const newPgChecksum = await pgSql(pgState.database, POSTGRES_CHECKSUM_SQL, true);
      expect(newPgChecksum).not.toBe(oldPgChecksum);
      const pgNew = await runOk(current, pgState.configId);
      expect(artifactPathOf(pgNew)).toContain('.sql.gz.chunks.json');
      expect(await restorePgAndChecksum(pgState.run1, `relupgold2${id}`)).toBe(oldPgChecksum);
      expect(await restorePgAndChecksum(pgNew.id, `relupgnew${id}`)).toBe(newPgChecksum);

      // ---- Git: new commit, new run, restore old + new -----------------------
      await advanceGitFixture();
      gitState.refsV2 = await listRefsSsh(gitState.bare);
      expect(gitState.refsV2).not.toBe(gitState.refsV1);
      const gitNew = await runOk(current, gitState2.configId);
      expect(await restoreGitRefs(gitState2.run1, `/data/rel-upg-restore-git-v1b-${id}`)).toBe(
        gitState.refsV1
      );
      expect(await restoreGitRefs(gitNew.id, `/data/rel-upg-restore-git-v2-${id}`)).toBe(
        gitState.refsV2
      );

      // ---- deep verify ok on every deduplicated config -----------------------
      await verifyDeepOk(current, dedup.configId);
      await verifyDeepOk(current, enc.configId);
      await verifyDeepOk(current, pgState.configId);

      // ---- restore tests ok on every source type -----------------------------
      await restoreTestOk(current, plain.configId);
      await restoreTestOk(current, dedup.configId);
      await restoreTestOk(current, enc.configId);
      await restoreTestOk(current, pgState.configId);
      await restoreTestOk(current, gitState2.configId);
    },
    TEST_TIMEOUT_MS
  );

  test(
    'pre-migration snapshot is created once on a version change and not on a plain restart',
    async () => {
      // Exercise the snapshot path on this build too, whatever its version: force it
      // by marking the stored schemaAppVersion as older while the
      // instance is stopped. This exercises the real startup code path.
      const before = await listSnapshots();
      await stopRelInstance(SERVICE);
      await runInRelInstance(
        SERVICE,
        `sqlite3 /app/data/data.db "UPDATE settings SET value = '0.9.0-legacy' WHERE key = 'schemaAppVersion';"`,
        { image: NEW_IMAGE }
      );
      current = await startRelInstance(SERVICE, { image: NEW_IMAGE });
      await current.login(LB_PASSWORD);
      const after = await listSnapshots();
      expect(after.length, `snapshots before=${JSON.stringify(before)} after=${JSON.stringify(after)}`).toBe(
        before.length + 1
      );
      const created = after.find((s) => !before.some((b) => b.name === s.name));
      expect(created).toBeDefined();
      expect(created!.name.startsWith(`data.db.pre-${newVersion}-`)).toBe(true);
      expect(created!.name.endsWith('.db')).toBe(true);
      expect(created!.mode).toBe('600');
      const snapConfigs = Number(
        (
          await execInRel(
            SERVICE,
            `sqlite3 ${shQuote(`/app/data/${created!.name}`)} 'SELECT COUNT(*) FROM backup_configs;'`
          )
        ).stdout.trim()
      );
      expect(snapConfigs).toBe(captured.backups.length);
      const marker = await execInRel(
        SERVICE,
        `sqlite3 /app/data/data.db "SELECT value FROM settings WHERE key = 'schemaAppVersion';"`
      );
      expect(marker.stdout.trim()).toBe(newVersion);
      expect((await current.get<unknown[]>('/api/backups')).data.length).toBe(
        captured.backups.length
      );
      expect((await current.get<unknown[]>('/api/servers')).data.length).toBe(1);
      // The old run still restores after the forced snapshot/restart.
      await restorePlainTree(
        dedup.run1,
        `/data/rel-upg-restore-dedup-v1c-${suffix}`,
        dedup.manifestV1,
        'old dedup v1 after snapshot restart'
      );

      // A second restart with the same app version creates no new snapshot.
      await stopRelInstance(SERVICE);
      current = await startRelInstance(SERVICE, { image: NEW_IMAGE });
      await current.login(LB_PASSWORD);
      const afterSecond = await listSnapshots();
      expect(afterSecond.map((s) => s.name)).toEqual(after.map((s) => s.name));
      expect((await current.get<unknown[]>('/api/backups')).data.length).toBe(
        captured.backups.length
      );
    },
    TEST_TIMEOUT_MS
  );
});
