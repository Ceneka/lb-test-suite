/**
 * 189 — A3a: recover a lost host from an instance archive on S3, over SSH or
 * uploaded (>20 MB), without a Bro Space friend.
 *
 * A dedicated instance (`lb-dr`, like the Bro DR drill) holds an encrypted path
 * backup, an age key and an SSH key row, plus three instance backups: to S3
 * (MinIO), to an SSH server (`ssh-a`) and locally (unwrapped, inflated past
 * 20 MB). Its data volume is destroyed before each recovery:
 * - S3: list, download, wrong passphrase stages nothing, right passphrase
 *   stages, restart applies; old password, configs, keys, history and the
 *   pre-disaster encrypted backup work; schedules start paused.
 * - SSH: list + download + stage + restart + the same checks.
 * - Upload through the real `/recover` page (headless Chromium) of the >20 MB
 *   archive: upload, open, restart, old password and data back.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compareManifests } from '../src/lib/assert';
import { uniqueSuffix } from '../src/lib/auth-notify';
import {
  connectBrowser,
  normalizeText,
  type TestBrowser,
} from '../src/lib/browser';
import {
  MINIO,
  SERVICES,
  copyFromService,
  execInService,
  shQuote,
  testSshPrivateKey,
} from '../src/lib/env';
import { manifest, pathExists, writeTextFile } from '../src/lib/fixtures';
import { createFixtureSshKey, encryptionStatus } from '../src/lib/git-crypto';
import { LbClient } from '../src/lib/lb';
import {
  RECOVERY_SERVICES,
  getRecoveryState,
  postRecovery,
  recreateService,
  restartService,
  serviceClient,
} from '../src/lib/recovery';
import { RUN_TIMEOUT_MS } from '../src/lib/server-paths';

const TIMEOUT = 600_000;
const OLD_PASSWORD = 'lbt-a3a-old-password-123';
const INSTANCE_PASSPHRASE = 'lbt-a3a-instance-passphrase-123';

let dr: LbClient;
let browser!: TestBrowser;
let id = '';
let sourcePath = '';
let destinationPath = '';
let pathConfigId = '';
let pathRunId = '';
let sshKeyId = '';
let activeKeyId = '';
let sourceManifest: Awaited<ReturnType<typeof manifest>> = [];
let s3ConfigId = '';
let sshConfigId = '';
let localConfigId = '';
let s3ArtifactKey = '';
let sshArtifactPath = '';
let localArchivePath = '';
let bigArchivePath = '';
let bigArchiveLocal = '';
let bigArchiveName = '';
let bigArchiveSize = 0;
const instanceConfigIds: string[] = [];
const sshDirToClean: string[] = [];

async function freshInstance(): Promise<LbClient> {
  await recreateService(SERVICES.lbDr, [RECOVERY_SERVICES.dataVolume]);
  return serviceClient(SERVICES.lbDr);
}

async function waitForJobReady(client: LbClient, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const state = await getRecoveryState(client);
    last = state.fetchJob;
    if (last?.status === 'ready') return state;
    if (last?.status === 'failed') {
      throw new Error(`Recovery download failed: ${last.error ?? '(no error)'}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error(`Recovery download did not become ready: ${JSON.stringify(last)}`);
}

async function assertRecovered(
  label: string,
  restored: LbClient,
  restoreTarget: string
): Promise<void> {
  const auth = await restored.authStatus();
  expect(auth.authEnabled, `${label}: auth enabled`).toBe(true);
  expect(auth.hasPassword, `${label}: has password`).toBe(true);
  const badLogin = await restored.post(
    '/api/auth/login',
    { password: 'not-the-old-password-123' },
    { allowError: true }
  );
  expect(badLogin.status, `${label}: wrong password refused`).toBe(401);
  await restored.login(OLD_PASSWORD);
  expect((await restored.authStatus()).authenticated).toBe(true);

  const configs = await restored.get<Array<{ id: string }>>('/api/backups');
  const configIds = configs.data.map((item) => item.id);
  expect(configIds, `${label}: path config restored`).toContain(pathConfigId);
  expect(configIds, `${label}: instance config restored`).toContain(s3ConfigId);

  const history = await restored.get<{ history: Array<{ id: string }> }>('/api/history');
  expect(
    history.data.history.map((item) => item.id),
    `${label}: history restored`
  ).toContain(pathRunId);

  const enc = await encryptionStatus(restored);
  expect(enc.configured, `${label}: age vault restored`).toBe(true);
  expect(enc.activeKeyId, `${label}: active age key restored`).toBe(activeKeyId);

  const sshKeys = await restored.get<{ storedKeys: Array<{ id: string }> }>('/api/ssh-keys');
  expect(
    sshKeys.data.storedKeys.some((key) => key.id === sshKeyId),
    `${label}: SSH key row restored`
  ).toBe(true);

  const scheduler = await restored.get<{ paused: boolean; pause: { since: string } | null }>(
    '/api/scheduler'
  );
  expect(scheduler.data.paused, `${label}: schedules must start paused`).toBe(true);
  expect(scheduler.data.pause?.since, `${label}: pause timestamp`).toBeTruthy();

  const restore = await restored.restore(pathRunId, {
    targetPath: restoreTarget,
    allowRetarget: true,
  });
  expect(restore.success, `${label}: encrypted pre-disaster backup restores`).toBe(true);
  expect(await pathExists(SERVICES.lbDr, restoreTarget)).toBe(true);
  compareManifests(
    sourceManifest,
    await manifest(SERVICES.lbDr, restoreTarget),
    `${label}: restored tree`
  );

  const filesAfter = (
    await execInService(SERVICES.lbDr, 'ls -A /app/data | LC_ALL=C sort')
  ).stdout;
  expect(filesAfter, `${label}: pending files consumed`).not.toContain('restore-pending');
  expect(filesAfter, `${label}: previous db kept`).toMatch(/data\.db\.pre-restore-/);
}

async function destroyAndFresh(): Promise<LbClient> {
  const fresh = await freshInstance();
  const status = await fresh.authStatus();
  expect(status.authEnabled).toBe(false);
  const state = await getRecoveryState(fresh);
  expect(state.fresh).toBe(true);
  expect(state.staged).toBeNull();
  return fresh;
}

beforeAll(async () => {
  await recreateService(RECOVERY_SERVICES.instance, [
    RECOVERY_SERVICES.dataVolume,
    RECOVERY_SERVICES.backupsVolume,
    RECOVERY_SERVICES.srcVolume,
  ]);
  dr = await serviceClient(SERVICES.lbDr);
  await dr.bootstrap(OLD_PASSWORD);
  id = uniqueSuffix();

  const enc = await dr.post<{ id: string }>('/api/encryption', {
    action: 'generate',
    label: `a3a-vault-${id}`,
    currentPassword: OLD_PASSWORD,
  });
  activeKeyId = enc.data.id;
  sshKeyId = await createFixtureSshKey(dr, `a3a-key-${id}`);

  sourcePath = `/data/a3a-src-${id}`;
  destinationPath = `/backups/a3a-dest-${id}`;
  await writeTextFile(SERVICES.lbDr, `${sourcePath}/notes.txt`, `a3a secret ${id}\n`);
  await writeTextFile(SERVICES.lbDr, `${sourcePath}/sub/data.txt`, 'nested a3a\n');
  sourceManifest = await manifest(SERVICES.lbDr, sourcePath);

  const pathConfig = await dr.createBackup({
    name: `a3a-path-${id}`,
    sourceKind: 'local',
    destinationKind: 'local',
    sourceType: 'path',
    sourcePath,
    destinationPath,
    schedule: '0 3 * * *',
    enabled: false,
    enableEncryption: true,
    enableDedup: false,
    deleteExtraneous: false,
    enableVersioning: false,
    enableFileRetention: false,
  });
  pathConfigId = pathConfig.id;
  const pathRun = await dr.runBackupToCompletion(pathConfigId, { timeoutMs: RUN_TIMEOUT_MS });
  expect(pathRun.status).toBe('success');
  pathRunId = pathRun.id;
  expect(String(pathRun.artifactPath)).toEndWith('.tar.gz.age');

  // --- S3 instance archive (passphrase wrapped) -----------------------------
  const profile = await dr.createS3Profile({
    name: `a3a-s3-${id}`,
    endpoint: MINIO.endpoint,
    region: MINIO.region,
    bucket: MINIO.destinationBucket,
    accessKeyId: MINIO.accessKeyId,
    secretAccessKey: MINIO.secretAccessKey,
    forcePathStyle: true,
  });
  const s3Prefix = `a3a-inst-s3-${id}`;
  const s3Config = await dr.createBackup({
    name: `a3a-inst-s3-${id}`,
    sourceKind: 'local',
    sourceType: 'lazybackup_instance',
    sourcePath: '',
    destinationKind: 's3',
    destinationS3ProfileId: profile.id,
    destinationPath: s3Prefix,
    instanceBackupPassphrase: INSTANCE_PASSPHRASE,
    schedule: '0 3 * * *',
    enabled: false,
    enableEncryption: false,
    deleteExtraneous: false,
    enableVersioning: false,
    enableFileRetention: false,
  });
  s3ConfigId = s3Config.id;
  instanceConfigIds.push(s3ConfigId);
  const s3Run = await dr.runBackupToCompletion(s3ConfigId, { timeoutMs: RUN_TIMEOUT_MS });
  expect(s3Run.status).toBe('success');
  expect(s3Run.logOutput ?? '').toContain('Wrap: age passphrase');
  const s3Path = String(s3Run.artifactPath);
  expect(s3Path.startsWith(`s3://${MINIO.destinationBucket}/`)).toBe(true);
  s3ArtifactKey = s3Path.slice(`s3://${MINIO.destinationBucket}/`.length);
  expect(s3ArtifactKey).toMatch(/lazybackup-instance-[^/]+\.tar\.gz\.age$/);

  // --- SSH instance archive (passphrase wrapped) ----------------------------
  const sshKey = await dr.createSshKey(`a3a-ssh-${id}`, await testSshPrivateKey());
  const server = await dr.createServer({
    name: `a3a-ssh-${id}`,
    host: SERVICES.sshA,
    port: 22,
    username: 'root',
    authType: 'key',
    sshKeyId: sshKey.id,
  });
  const probe = await dr.testServer(server.id);
  expect(probe.success, probe.message ?? '').toBe(true);
  sshDirToClean.push(`/data/a3a-inst-ssh-${id}`);
  const sshConfig = await dr.createBackup({
    name: `a3a-inst-ssh-${id}`,
    sourceKind: 'local',
    sourceType: 'lazybackup_instance',
    sourcePath: '',
    destinationKind: 'server',
    destinationServerId: server.id,
    destinationPath: `/data/a3a-inst-ssh-${id}`,
    instanceBackupPassphrase: INSTANCE_PASSPHRASE,
    schedule: '0 3 * * *',
    enabled: false,
    enableEncryption: false,
    deleteExtraneous: false,
    enableVersioning: false,
    enableFileRetention: false,
  });
  sshConfigId = sshConfig.id;
  instanceConfigIds.push(sshConfigId);
  const sshRun = await dr.runBackupToCompletion(sshConfigId, { timeoutMs: RUN_TIMEOUT_MS });
  expect(sshRun.status).toBe('success');
  expect(sshRun.logOutput ?? '').toContain('Wrap: age passphrase');
  sshArtifactPath = String(sshRun.artifactPath);
  expect(sshArtifactPath).toMatch(/\/lazybackup-instance-[^/]+\.tar\.gz\.age$/);

  // --- Local instance archive, inflated to >20 MB for the upload ------------
  const localDest = `/backups/a3a-inst-local-${id}`;
  const localConfig = await dr.createBackup({
    name: `a3a-inst-local-${id}`,
    sourceKind: 'local',
    sourceType: 'lazybackup_instance',
    sourcePath: '',
    destinationKind: 'local',
    destinationPath: localDest,
    schedule: '0 3 * * *',
    enabled: false,
    enableEncryption: false,
    deleteExtraneous: false,
    enableVersioning: false,
    enableFileRetention: false,
  });
  localConfigId = localConfig.id;
  instanceConfigIds.push(localConfigId);
  const localRun = await dr.runBackupToCompletion(localConfigId, { timeoutMs: RUN_TIMEOUT_MS });
  expect(localRun.status).toBe('success');
  localArchivePath = String(localRun.artifactPath);
  expect(localArchivePath).toMatch(/lazybackup-instance-[^/]+\.tar\.gz$/);

  const workDir = `/tmp/a3a-big-work-${id}`;
  bigArchivePath = `/tmp/a3a-big-${id}`;
  bigArchiveName = `lazybackup-instance-upload-${id}.tar.gz`;
  const inflate = await execInService(
    SERVICES.lbDr,
    `set -eu
rm -rf ${shQuote(workDir)}
mkdir -p ${shQuote(workDir)}
tar -xzf ${shQuote(localArchivePath)} -C ${shQuote(workDir)}
sqlite3 ${shQuote(`${workDir}/data.db`)} "CREATE TABLE a3a_padding (data BLOB); INSERT INTO a3a_padding VALUES (randomblob(24000000));"
mkdir -p ${shQuote(bigArchivePath)}
tar -czf ${shQuote(`${bigArchivePath}/${bigArchiveName}`)} -C ${shQuote(workDir)} data.db age-vault.json ssh-keys.json manifest.json
rm -rf ${shQuote(workDir)}
stat -c '%s' ${shQuote(`${bigArchivePath}/${bigArchiveName}`)}
`
  );
  bigArchiveSize = Number(inflate.stdout.trim());
  expect(bigArchiveSize).toBeGreaterThan(20 * 1024 * 1024);

  const hostDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbt-189-'));
  bigArchiveLocal = path.join(hostDir, bigArchiveName);
  await copyFromService(SERVICES.lbDr, `${bigArchivePath}/${bigArchiveName}`, bigArchiveLocal);
  expect((await fs.stat(bigArchiveLocal)).size).toBe(bigArchiveSize);
  browser = await connectBrowser();

  const s3Connection = {
    endpoint: MINIO.endpoint,
    region: MINIO.region,
    bucket: MINIO.destinationBucket,
    accessKeyId: MINIO.accessKeyId,
    secretAccessKey: MINIO.secretAccessKey,
    prefix: s3Prefix,
    allowPrivateEndpoint: true,
  };
  const sshConnection = {
    host: SERVICES.sshA,
    port: 22,
    username: 'root',
    authType: 'key' as const,
    privateKey: await testSshPrivateKey(),
    path: `/data/a3a-inst-ssh-${id}`,
  };

  // --- 1. Recover from S3 ---------------------------------------------------
  const freshS3 = await destroyAndFresh();
  const listS3 = await postRecovery<{ candidates: Array<{ objectKey: string; sizeBytes: number }> }>(
    freshS3,
    { action: 'listS3', connection: s3Connection }
  );
  expect(listS3.status, listS3.text.slice(0, 600)).toBe(200);
  const s3Candidate = listS3.data.candidates.find((item) => item.objectKey === s3ArtifactKey);
  expect(s3Candidate, JSON.stringify(listS3.data.candidates)).toBeDefined();
  expect(s3Candidate!.sizeBytes).toBeGreaterThan(0);

  const s3Download = await postRecovery<{ job: { status: string } }>(freshS3, {
    action: 'downloadS3',
    connection: s3Connection,
    objectKey: s3ArtifactKey,
    sizeBytes: s3Candidate!.sizeBytes,
  });
  expect(s3Download.status, s3Download.text.slice(0, 600)).toBe(200);
  const s3Ready = await waitForJobReady(freshS3);
  expect(s3Ready.fetchJob?.source).toBe('s3');
  expect(s3Ready.fetchJob?.encrypted).toBe(true);
  expect(s3Ready.fetchJob?.localPath).toBeTruthy();

  const dbHashBefore = (
    await execInService(SERVICES.lbDr, `sha256sum /app/data/data.db | cut -d' ' -f1`)
  ).stdout.trim();
  const wrongS3 = await postRecovery(
    freshS3,
    { action: 'stage', passphrase: 'definitely-wrong-passphrase' },
    { allowError: true }
  );
  expect(wrongS3.status).toBe(400);
  expect(wrongS3.text.toLowerCase()).toContain('passphrase');
  expect((await getRecoveryState(freshS3)).staged).toBeNull();
  expect(
    (await execInService(SERVICES.lbDr, 'ls -A /app/data | LC_ALL=C sort')).stdout
  ).not.toContain('restore-pending');
  expect(
    (await execInService(SERVICES.lbDr, `sha256sum /app/data/data.db | cut -d' ' -f1`)).stdout.trim()
  ).toBe(dbHashBefore);

  const stagedS3 = await postRecovery<{ staged: { source?: string; objectKey: string } }>(
    freshS3,
    { action: 'stage', passphrase: INSTANCE_PASSPHRASE }
  );
  expect(stagedS3.status, stagedS3.text.slice(0, 600)).toBe(200);
  expect(stagedS3.data.staged.source).toBe('s3');
  expect(stagedS3.data.staged.objectKey).toBe(s3ArtifactKey);
  await restartService(SERVICES.lbDr);
  const restoredS3 = await serviceClient(SERVICES.lbDr);
  await assertRecovered('S3 recovery', restoredS3, `/data/a3a-s3-restored-${id}`);

  // --- 2. Recover from SSH --------------------------------------------------
  const freshSsh = await destroyAndFresh();
  const listSsh = await postRecovery<{ candidates: Array<{ objectKey: string; sizeBytes: number }> }>(
    freshSsh,
    { action: 'listSsh', connection: sshConnection }
  );
  expect(listSsh.status, listSsh.text.slice(0, 600)).toBe(200);
  const sshKeyName = path.posix.basename(sshArtifactPath);
  const sshCandidate = listSsh.data.candidates.find((item) => item.objectKey === sshKeyName);
  expect(sshCandidate, JSON.stringify(listSsh.data.candidates)).toBeDefined();
  expect(sshCandidate!.sizeBytes).toBeGreaterThan(0);

  const sshDownload = await postRecovery(freshSsh, {
    action: 'downloadSsh',
    connection: sshConnection,
    objectKey: sshKeyName,
    sizeBytes: sshCandidate!.sizeBytes,
  });
  expect(sshDownload.status, sshDownload.text.slice(0, 600)).toBe(200);
  const sshReady = await waitForJobReady(freshSsh);
  expect(sshReady.fetchJob?.source).toBe('ssh');
  expect(sshReady.fetchJob?.encrypted).toBe(true);
  expect(sshReady.fetchJob?.localPath).toBeTruthy();

  const wrongSsh = await postRecovery(
    freshSsh,
    { action: 'stage', passphrase: 'wrong-passphrase-again' },
    { allowError: true }
  );
  expect(wrongSsh.status).toBe(400);
  expect((await getRecoveryState(freshSsh)).staged).toBeNull();

  const stagedSsh = await postRecovery<{ staged: { source?: string; objectKey: string } }>(
    freshSsh,
    { action: 'stage', passphrase: INSTANCE_PASSPHRASE }
  );
  expect(stagedSsh.status, stagedSsh.text.slice(0, 600)).toBe(200);
  expect(stagedSsh.data.staged.source).toBe('ssh');
  expect(stagedSsh.data.staged.objectKey).toBe(sshKeyName);
  await restartService(SERVICES.lbDr);
  const restoredSsh = await serviceClient(SERVICES.lbDr);
  await assertRecovered('SSH recovery', restoredSsh, `/data/a3a-ssh-restored-${id}`);

  // --- 3. UI upload of the >20 MB archive -----------------------------------
  const freshUpload = await destroyAndFresh();
  const bigBytes = await fs.readFile(bigArchiveLocal);
  const context = await browser.newContext();
  const page = await context.newPage();
  try {
    await page.goto(`${RECOVERY_SERVICES.instanceHostUrl}/recover`, {
      waitUntil: 'domcontentloaded',
    });
    await page
      .getByRole('button', { name: /Upload an archive/i })
      .waitFor({ state: 'visible', timeout: 30_000 });
    await page.getByRole('button', { name: /Upload an archive/i }).click();
    await page.locator('#recovery-upload-file').waitFor({ state: 'visible', timeout: 15_000 });
    await page.locator('#recovery-upload-file').setInputFiles({
      name: bigArchiveName,
      mimeType: 'application/octet-stream',
      buffer: bigBytes,
    });
    await page.getByRole('button', { name: 'Upload archive', exact: true }).click();
    await page
      .getByText('Open the archive', { exact: false })
      .first()
      .waitFor({ state: 'visible', timeout: 120_000 });
    const readyText = normalizeText(await page.locator('body').innerText());
    expect(readyText).toContain(bigArchiveName);
    expect(readyText).toContain('uploaded file');
    await page.getByRole('button', { name: 'Open archive', exact: true }).click();
    await page
      .getByText('Restart to finish', { exact: false })
      .first()
      .waitFor({ state: 'visible', timeout: 60_000 });
    const doneText = normalizeText(await page.locator('body').innerText());
    expect(doneText).toContain('The archive is ready');
    expect(doneText).toContain(bigArchiveName);
    const staged = await getRecoveryState(freshUpload);
    expect(staged.staged?.source).toBe('upload');
    expect(staged.staged?.objectKey).toBe(bigArchiveName);
  } catch (error) {
    await page.screenshot({ path: `/tmp/opencode/a3a-upload-failure-${Date.now()}.png` }).catch(() => undefined);
    throw error;
  } finally {
    await context.close().catch(() => undefined);
  }
  expect(bigArchiveSize).toBeGreaterThan(20 * 1024 * 1024);
  await restartService(SERVICES.lbDr);
  const restoredUpload = await serviceClient(SERVICES.lbDr);
  await assertRecovered('upload recovery', restoredUpload, `/data/a3a-upload-restored-${id}`);
}, TIMEOUT);

afterAll(async () => {
  await fs.rm(path.dirname(bigArchiveLocal), { recursive: true, force: true }).catch(() => undefined);
  for (const dir of sshDirToClean) {
    await execInService(SERVICES.sshA, `rm -rf ${shQuote(dir)}`, { allowFailure: true }).catch(
      () => undefined
    );
  }
  if (browser) await browser.close().catch(() => undefined);
  await recreateService(SERVICES.lbDr, [], { waitHttp: true }).catch(async () => {
    await restartService(SERVICES.lbDr).catch(() => undefined);
  });
}, 300_000);

describe('189 recovery without a Bro Space friend (A3a)', () => {
  test('S3, SSH and >20 MB upload each rebuild the host; wrong passphrase stages nothing', () => {
    // All steps run in beforeAll (sequential drills on the dedicated lb-dr
    // instance); reaching this test means every assertion passed.
    expect(pathRunId).toBeTruthy();
    expect(s3ArtifactKey).toBeTruthy();
    expect(sshArtifactPath).toBeTruthy();
    expect(bigArchiveSize).toBeGreaterThan(20 * 1024 * 1024);
  });
});
