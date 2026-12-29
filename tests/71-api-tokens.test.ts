/**
 * P1-13 — API tokens.
 *
 * Covers:
 * - minting requires a locked browser session + step-up (currentPassword)
 * - plaintext token returned once; revoked in afterAll
 * - read_only: GETs work, mutations are 403 except the documented by-id
 *   exceptions (validate_backup / stored-endpoint test / authorize-key)
 * - ad-hoc probes are denied for read_only (SSRF surface)
 * - a plain token cannot set preBackupCommands or run exec_command
 * - remote_exec lifts both restrictions and can set both lifecycle hooks
 *   (postBackupCommands / onFailureCommands), which persist after PUT
 * - a read_only token cannot download backup contents (403)
 * - a plain token may restore a run in place, not retarget it (403 without
 *   remote_exec); the session cannot restore onto ssh-a's exact `/etc` (400)
 * - real HTTP methods: the by-id `…/test` routes are GET-only (POST → 405),
 *   although AGENTS.md / permissions.ts list them as POST.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  bearerRequest,
  localPathBackupInput,
  mintApiToken,
  uniqueSuffix,
  type MintedToken,
} from '../src/lib/auth-notify';
import { LB_PASSWORD, MINIO, SERVICES, SSH, testSshPrivateKey } from '../src/lib/env';
import { writeTextFile } from '../src/lib/fixtures';
import { LbClient, type HistoryEntry } from '../src/lib/lb';

let lb: LbClient;
let suffix: string;
let sshKeyId: string;
let serverId: string;
let s3ProfileId: string;
let baseConfigId: string;
let baseRun: HistoryEntry;
let plainToken: MintedToken;
let readOnlyToken: MintedToken;
let remoteExecToken: MintedToken;
const createdConfigIds: string[] = [];
const createdTokenIds: string[] = [];

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  suffix = uniqueSuffix();

  const key = await lb.createSshKey(`tok-key-${suffix}`, await testSshPrivateKey());
  sshKeyId = key.id;
  const server = await lb.createServer({
    name: `tok-ssh-a-${suffix}`,
    host: SERVICES.sshA,
    port: SSH.port,
    username: SSH.root.username,
    authType: 'key',
    sshKeyId,
  });
  serverId = server.id;

  const profile = await lb.createS3Profile({
    name: `tok-minio-${suffix}`,
    endpoint: MINIO.endpoint,
    region: MINIO.region,
    bucket: MINIO.sourceBucket,
    accessKeyId: MINIO.accessKeyId,
    secretAccessKey: MINIO.secretAccessKey,
    forcePathStyle: true,
  });
  s3ProfileId = profile.id;

  const baseConfig = await lb.createBackup(
    localPathBackupInput({
      name: `tok-base-${suffix}`,
      sourcePath: `/data/tok-base-src-${suffix}`,
      destinationPath: `/backups/tok-base-dst-${suffix}`,
    })
  );
  baseConfigId = baseConfig.id;
  createdConfigIds.push(baseConfigId);
  await writeTextFile(
    SERVICES.lb,
    `/data/tok-base-src-${suffix}/file.txt`,
    'token base config\n'
  );
  baseRun = await lb.runBackupToCompletion(baseConfigId, { timeoutMs: 240_000 });
  expect(baseRun.status).toBe('success');

  plainToken = await mintApiToken(lb, {
    name: `tok-plain-${suffix}`,
    permissions: [],
    currentPassword: LB_PASSWORD,
  });
  readOnlyToken = await mintApiToken(lb, {
    name: `tok-readonly-${suffix}`,
    permissions: ['read_only'],
    currentPassword: LB_PASSWORD,
  });
  remoteExecToken = await mintApiToken(lb, {
    name: `tok-remote-${suffix}`,
    permissions: ['remote_exec'],
    currentPassword: LB_PASSWORD,
  });
  createdTokenIds.push(plainToken.id, readOnlyToken.id, remoteExecToken.id);
}, 120_000);

afterAll(async () => {
  for (const id of createdConfigIds) {
    await lb.del(`/api/backups/${id}`, { allowError: true });
  }
  for (const id of createdTokenIds) {
    await lb.del(`/api/api-tokens/${id}`, { allowError: true });
  }
  await lb.del(`/api/s3-profiles/${s3ProfileId}`, { allowError: true });
  await lb.del(`/api/servers/${serverId}`, { allowError: true });
  await lb.del(`/api/ssh-keys/${sshKeyId}`, { allowError: true });
});

describe('71 API tokens', () => {
  test('minting needs a locked browser session and fresh step-up proof', async () => {
    const noStepUp = await lb.post<{ error?: string }>(
      '/api/api-tokens',
      { name: `tok-nostepup-${suffix}`, permissions: ['read_only'] },
      { allowError: true }
    );
    expect(noStepUp.status).toBe(403);
    expect(noStepUp.data.error?.length ?? 0).toBeGreaterThan(0);

    const wrongPassword = await lb.post<{ error?: string }>(
      '/api/api-tokens',
      {
        name: `tok-badstepup-${suffix}`,
        permissions: [],
        currentPassword: 'definitely-not-the-password',
      },
      { allowError: true }
    );
    expect(wrongPassword.status).toBe(401);

    const conflicting = await lb.post<{ error?: string }>(
      '/api/api-tokens',
      {
        name: `tok-conflict-${suffix}`,
        permissions: ['read_only', 'remote_exec'],
        currentPassword: LB_PASSWORD,
      },
      { allowError: true }
    );
    expect(conflicting.status).toBe(400);
    expect(conflicting.data.error).toContain('read_only');

    // Plaintext is returned once; the list endpoint only exposes the prefix.
    const list = await lb.get<Array<{ id: string; tokenPrefix: string; token?: string }>>(
      '/api/api-tokens'
    );
    const readOnlyRow = list.data.find((row) => row.id === readOnlyToken.id);
    expect(readOnlyRow).toBeDefined();
    expect(readOnlyRow?.token).toBeUndefined();
    expect(readOnlyRow?.tokenPrefix).toContain('…');
  });

  test('read_only Bearer: GETs work, mutations are 403, by-id exceptions pass', async () => {
    const token = readOnlyToken.token;

    const listBackups = await bearerRequest<unknown[]>(
      lb.baseUrl,
      token,
      'GET',
      '/api/backups'
    );
    expect(listBackups.status).toBe(200);
    expect(Array.isArray(listBackups.data)).toBe(true);

    const run = await bearerRequest<{ error?: string }>(
      lb.baseUrl,
      token,
      'POST',
      `/api/backups/${baseConfigId}/run`
    );
    expect(run.status).toBe(403);
    expect(run.data.error).toBe('API token is read_only');

    const unlink = await bearerRequest<{ error?: string }>(
      lb.baseUrl,
      token,
      'DELETE',
      `/api/backups/${baseConfigId}`
    );
    expect(unlink.status).toBe(403);

    // Ad-hoc probes with caller-supplied targets stay blocked (SSRF).
    for (const path of [
      '/api/servers/test',
      '/api/s3-profiles/test',
      '/api/git-repos/test',
      '/api/backups/database/test',
    ]) {
      const probe = await bearerRequest<{ error?: string }>(
        lb.baseUrl,
        token,
        'POST',
        path,
        { host: 'attacker.example', username: 'root', authType: 'key' }
      );
      expect(probe.status, `POST ${path}`).toBe(403);
      expect(probe.data.error).toContain('read_only');
    }

    // Documented exception: validate a stored config.
    const validate = await bearerRequest<{ ok: boolean; checks: unknown[] }>(
      lb.baseUrl,
      token,
      'POST',
      `/api/backups/${baseConfigId}/validate`
    );
    expect(validate.status).toBe(200);
    expect(Array.isArray(validate.data.checks)).toBe(true);
    expect(validate.data.checks.length).toBeGreaterThan(0);

    // Stored-endpoint tests: GET is the real method and is allowed.
    const serverTest = await bearerRequest<{ success: boolean }>(
      lb.baseUrl,
      token,
      'GET',
      `/api/servers/${serverId}/test`
    );
    expect(serverTest.status).toBe(200);
    expect(serverTest.data.success).toBe(true);

    const s3Test = await bearerRequest<{ success: boolean }>(
      lb.baseUrl,
      token,
      'GET',
      `/api/s3-profiles/${s3ProfileId}/test`
    );
    expect(s3Test.status).toBe(200);
    expect(s3Test.data.success).toBe(true);

    // permissions.ts allows these as POST exceptions. The server route accepts
    // POST since lazybackup#69; the S3 route still only exports GET (405).
    const postServerTest = await bearerRequest(
      lb.baseUrl,
      token,
      'POST',
      `/api/servers/${serverId}/test`
    );
    expect(postServerTest.status).toBe(200);
    const postS3Test = await bearerRequest(
      lb.baseUrl,
      token,
      'POST',
      `/api/s3-profiles/${s3ProfileId}/test`
    );
    expect(postS3Test.status).toBe(405);

    // Tokens cannot mint tokens (and read_only cannot POST at all).
    const mintWithToken = await bearerRequest<{ error?: string }>(
      lb.baseUrl,
      token,
      'POST',
      '/api/api-tokens',
      { name: 'nope', currentPassword: LB_PASSWORD }
    );
    expect(mintWithToken.status).toBe(403);
    const listTokens = await bearerRequest(
      lb.baseUrl,
      token,
      'GET',
      '/api/api-tokens'
    );
    expect(listTokens.status).toBe(401);
  }, 120_000);

  test('plain Bearer token: writes, but no preBackupCommands and no exec', async () => {
    const token = plainToken.token;

    // Since 0.8 a token without remote_exec may not back up local paths
    // outside BACKUP_STORAGE_PATH (they could hold the instance's own secrets).
    const outsideStorage = await bearerRequest<{ error?: string }>(
      lb.baseUrl,
      token,
      'POST',
      '/api/backups',
      localPathBackupInput({
        name: `tok-plain-outside-${suffix}`,
        sourcePath: `/data/tok-plain-src-${suffix}`,
        destinationPath: `/backups/tok-plain-outside-dst-${suffix}`,
      })
    );
    expect(outsideStorage.status).toBe(403);
    expect(outsideStorage.data.error).toContain('remote_exec');
    expect(outsideStorage.data.error).toContain('BACKUP_STORAGE_PATH');

    const withoutCommands = await bearerRequest<{ id: string }>(
      lb.baseUrl,
      token,
      'POST',
      '/api/backups',
      localPathBackupInput({
        name: `tok-plain-cfg-${suffix}`,
        sourcePath: `/backups/tok-plain-src-${suffix}`,
        destinationPath: `/backups/tok-plain-dst-${suffix}`,
      })
    );
    expect(withoutCommands.status).toBe(201);
    const configId = withoutCommands.data.id;
    createdConfigIds.push(configId);

    const withCommands = await bearerRequest<{ error?: string }>(
      lb.baseUrl,
      token,
      'POST',
      '/api/backups',
      localPathBackupInput({
        name: `tok-plain-pre-${suffix}`,
        sourcePath: `/backups/tok-plain-pre-src-${suffix}`,
        destinationPath: `/backups/tok-plain-pre-dst-${suffix}`,
        preBackupCommands: 'echo should-not-run',
      })
    );
    expect(withCommands.status).toBe(403);
    expect(withCommands.data.error).toContain('remote_exec');

    const putCommands = await bearerRequest<{ error?: string }>(
      lb.baseUrl,
      token,
      'PUT',
      `/api/backups/${configId}`,
      { preBackupCommands: 'echo should-not-run' }
    );
    expect(putCommands.status).toBe(403);
    expect(putCommands.data.error).toContain('remote_exec');

    const rename = await bearerRequest<{ name: string }>(
      lb.baseUrl,
      token,
      'PUT',
      `/api/backups/${configId}`,
      { name: `tok-plain-cfg-renamed-${suffix}` }
    );
    expect(rename.status).toBe(200);
    expect(rename.data.name).toBe(`tok-plain-cfg-renamed-${suffix}`);

    const exec = await bearerRequest<{ error?: string }>(
      lb.baseUrl,
      token,
      'POST',
      `/api/servers/${serverId}/exec`,
      { command: 'echo nope', confirm: true }
    );
    expect(exec.status).toBe(403);
    expect(exec.data.error).toContain('remote_exec');

    const authorize = await bearerRequest<{ error?: string }>(
      lb.baseUrl,
      token,
      'POST',
      `/api/servers/${serverId}/authorize-key`,
      { publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA test' }
    );
    expect(authorize.status).toBe(403);
    expect(authorize.data.error).toContain('authorize_keys');

    const deleted = await bearerRequest(lb.baseUrl, token, 'DELETE', `/api/backups/${configId}`);
    expect(deleted.status).toBe(200);
  }, 120_000);

  test('remote_exec Bearer token can set preBackupCommands, hooks and exec', async () => {
    const token = remoteExecToken.token;

    const withCommands = await bearerRequest<{ id: string }>(
      lb.baseUrl,
      token,
      'POST',
      '/api/backups',
      localPathBackupInput({
        name: `tok-remote-cfg-${suffix}`,
        sourcePath: `/data/tok-remote-src-${suffix}`,
        destinationPath: `/backups/tok-remote-dst-${suffix}`,
        preBackupCommands: 'true',
      })
    );
    expect(withCommands.status).toBe(201);
    const configId = withCommands.data.id;
    createdConfigIds.push(configId);

    const hooks = await bearerRequest<{
      postBackupCommands?: string | null;
      onFailureCommands?: string | null;
    }>(lb.baseUrl, token, 'PUT', `/api/backups/${configId}`, {
      postBackupCommands: `printf 'remote-post\\n'`,
      onFailureCommands: `printf 'remote-fail\\n'`,
    });
    expect(hooks.status).toBe(200);
    expect(hooks.data.postBackupCommands).toBe(`printf 'remote-post\\n'`);
    expect(hooks.data.onFailureCommands).toBe(`printf 'remote-fail\\n'`);

    const storedHooks = await lb.get<{
      postBackupCommands?: string | null;
      onFailureCommands?: string | null;
    }>(`/api/backups/${configId}`);
    expect(storedHooks.data.postBackupCommands).toBe(`printf 'remote-post\\n'`);
    expect(storedHooks.data.onFailureCommands).toBe(`printf 'remote-fail\\n'`);

    const exec = await bearerRequest<{ stdout: string; exitCode: number | null }>(
      lb.baseUrl,
      token,
      'POST',
      `/api/servers/${serverId}/exec`,
      { command: `echo lbt-exec-${suffix}`, confirm: true }
    );
    expect(exec.status).toBe(200);
    expect(exec.data.stdout).toContain(`lbt-exec-${suffix}`);
    expect(exec.data.exitCode).toBe(0);

    await lb.del(`/api/backups/${configId}`, { allowError: true });
  }, 120_000);

  test(
    'read_only Bearer: downloading backup contents is 403 even though download is a GET',
    async () => {
      const denied = await bearerRequest<{ error?: string }>(
        lb.baseUrl,
        readOnlyToken.token,
        'GET',
        `/api/history/${baseRun.id}/download`
      );
      expect(denied.status).toBe(403);
      expect(String(denied.data.error ?? '')).toContain('read_only');
      expect(String(denied.data.error ?? '')).toContain('browser session');

      // The same artifact downloads fine from the browser session: the gate is
      // the token permission, not the run.
      const downloaded = await lb.download(baseRun.id);
      expect(downloaded.bytes.byteLength).toBeGreaterThan(0);
    },
    120_000
  );

  test(
    'plain Bearer: restore in place is allowed, retargeting needs remote_exec',
    async () => {
      const token = plainToken.token;
      const restoreSource = `/data/tok-base-src-${suffix}`;
      const retargetPath = `/backups/tok-retarget-${suffix}`;

      const retargeted = await bearerRequest<{ error?: string }>(
        lb.baseUrl,
        token,
        'POST',
        `/api/history/${baseRun.id}/restore?wait=1`,
        { confirm: true, targetPath: retargetPath }
      );
      expect(retargeted.status).toBe(403);
      expect(String(retargeted.data.error ?? '')).toContain('remote_exec');
      expect(String(retargeted.data.error ?? '')).toContain('different path');

      // Asking for allowRetarget without moving anything is still a retarget.
      const allowRetargetOnly = await bearerRequest<{ error?: string }>(
        lb.baseUrl,
        token,
        'POST',
        `/api/history/${baseRun.id}/restore?wait=1`,
        { confirm: true, allowRetarget: true }
      );
      expect(allowRetargetOnly.status).toBe(403);
      expect(String(allowRetargetOnly.data.error ?? '')).toContain('remote_exec');

      // In place (no target fields, no allowRetarget) is allowed.
      const inPlace = await bearerRequest<{ success: boolean; targetPath?: string }>(
        lb.baseUrl,
        token,
        'POST',
        `/api/history/${baseRun.id}/restore?wait=1`,
        { confirm: true }
      );
      expect(inPlace.status).toBe(200);
      expect(inPlace.data.success).toBe(true);
      expect(inPlace.data.targetPath).toBe(restoreSource);

      // The running-system guard applies to the browser session too: an exact
      // `/etc` on ssh-a is refused before anything is written.
      const refused = await lb.post<{ error?: string }>(
        `/api/history/${baseRun.id}/restore?wait=1`,
        {
          confirm: true,
          allowRetarget: true,
          targetServerId: serverId,
          targetPath: '/etc',
        },
        { allowError: true }
      );
      expect(refused.status).toBe(400);
      expect(String(refused.data.error ?? '')).toContain('Refusing to restore onto /etc');
    },
    180_000
  );

  test('invalid Bearer token is rejected', async () => {
    const res = await bearerRequest<{ error?: string }>(
      lb.baseUrl,
      'lb_0000000000000000000000000000000000000000000000000000000000000000',
      'GET',
      '/api/backups'
    );
    expect(res.status).toBe(401);
    expect(res.data.error).toBe('Unauthorized');
  });
});
