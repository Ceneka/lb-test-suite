/**
 * P2-07 — POST /api/servers/:id/authorize-key installs a caller-supplied
 * public key into the server's ~/.ssh/authorized_keys using LazyBackup's
 * stored credentials; DELETE removes it again.
 *
 * - a token with `authorize_keys` (combined with read_only) may do both
 * - a token without the permission is refused with 403
 * - the key is verified from another container (ssh-b → ssh-a) and the file
 *   itself, not just the API 200
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  bearerRequest,
  mintApiToken,
  uniqueSuffix,
  type MintedToken,
} from '../src/lib/auth-notify';
import {
  LB_PASSWORD,
  SERVICES,
  SSH,
  copyToService,
  execInService,
  shQuote,
  testSshPrivateKey,
} from '../src/lib/env';
import { LbClient } from '../src/lib/lb';

let lb: LbClient;
let suffix: string;
let tmpDir: string;
let privateKeyPath: string;
let publicKey: string;
let serverId: string;
let sshKeyId: string;
let authorizeToken: MintedToken;
let noPermToken: MintedToken;
const createdTokenIds: string[] = [];

async function keyLineCount(): Promise<number> {
  const result = await execInService(
    SERVICES.sshA,
    `if [ -f /root/.ssh/authorized_keys ]; then grep -cF ${shQuote(publicKey)} /root/.ssh/authorized_keys; else echo 0; fi`,
    { allowFailure: true }
  );
  return Number(result.stdout.trim() || '0');
}

type AuditRow = { action: string; ok: number };

/** audit_log rows written for our authorize_keys token (no audit API exists). */
async function auditRows(): Promise<AuditRow[]> {
  const sql =
    `SELECT action, ok FROM audit_log WHERE token_id = '${authorizeToken.id}' ` +
    'ORDER BY created_at DESC';
  const result = await execInService(
    SERVICES.lb,
    `sqlite3 -json /app/data/data.db ${shQuote(sql)}`,
    { allowFailure: true }
  );
  if (result.code !== 0 || !result.stdout.trim()) return [];
  return JSON.parse(result.stdout) as AuditRow[];
}

async function sshWithNewKey(): Promise<{ code: number; output: string }> {
  const remoteKey = `/tmp/lbt-authorize-${suffix}`;
  await copyToService(SERVICES.sshB, privateKeyPath, remoteKey);
  const result = await execInService(
    SERVICES.sshB,
    `chmod 600 ${shQuote(remoteKey)} && ssh -i ${shQuote(remoteKey)} ` +
      '-o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=no ' +
      `-o UserKnownHostsFile=/dev/null -o ConnectTimeout=8 root@${SERVICES.sshA} ` +
      `'echo lbt-authorize-ok-${suffix}'`,
    { allowFailure: true }
  );
  return { code: result.code, output: result.output };
}

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  suffix = uniqueSuffix();

  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbt-authkey-'));
  privateKeyPath = path.join(tmpDir, 'id_ed25519_authorize');
  execFileSync('ssh-keygen', [
    '-q',
    '-t',
    'ed25519',
    '-N',
    '',
    '-C',
    `lbt-authorize-${suffix}`,
    '-f',
    privateKeyPath,
  ]);
  publicKey = (await fs.readFile(`${privateKeyPath}.pub`, 'utf8')).trim();

  const key = await lb.createSshKey(`authkey-key-${suffix}`, await testSshPrivateKey());
  sshKeyId = key.id;
  const server = await lb.createServer({
    name: `authkey-ssh-a-${suffix}`,
    host: SERVICES.sshA,
    port: SSH.port,
    username: SSH.root.username,
    authType: 'key',
    sshKeyId,
  });
  serverId = server.id;

  authorizeToken = await mintApiToken(lb, {
    name: `authkey-token-${suffix}`,
    permissions: ['read_only', 'authorize_keys'],
    currentPassword: LB_PASSWORD,
  });
  noPermToken = await mintApiToken(lb, {
    name: `authkey-noperm-${suffix}`,
    permissions: ['read_only'],
    currentPassword: LB_PASSWORD,
  });
  createdTokenIds.push(authorizeToken.id, noPermToken.id);
}, 120_000);

afterAll(async () => {
  // Best-effort: remove the key if a test aborted before the revoke step.
  await bearerRequest(lb.baseUrl, authorizeToken.token, 'DELETE', `/api/servers/${serverId}/authorize-key`, {
    publicKey,
  });
  for (const id of createdTokenIds) {
    await lb.del(`/api/api-tokens/${id}`, { allowError: true });
  }
  await lb.del(`/api/servers/${serverId}`, { allowError: true });
  await lb.del(`/api/ssh-keys/${sshKeyId}`, { allowError: true });
  await fs.rm(tmpDir, { recursive: true, force: true });
});

describe('73 authorize-key', () => {
  test('a token without authorize_keys is refused', async () => {
    const res = await bearerRequest<{ error?: string }>(
      lb.baseUrl,
      noPermToken.token,
      'POST',
      `/api/servers/${serverId}/authorize-key`,
      { publicKey }
    );
    expect(res.status).toBe(403);
    expect(res.data.error).toContain('authorize_keys');
    expect(await keyLineCount()).toBe(0);
  });

  test('authorize_keys token adds the key, ssh works from another host', async () => {
    const add = await bearerRequest<{
      ok: boolean;
      status: string;
      fingerprint: string;
      serverName: string;
    }>(lb.baseUrl, authorizeToken.token, 'POST', `/api/servers/${serverId}/authorize-key`, {
      publicKey,
    });
    expect(add.status).toBe(200);
    expect(add.data.ok).toBe(true);
    expect(add.data.status).toBe('added');
    expect(add.data.fingerprint).toStartWith('SHA256:');
    expect(add.data.serverName).toBe(`authkey-ssh-a-${suffix}`);

    expect(await keyLineCount()).toBe(1);
    const mode = await execInService(SERVICES.sshA, 'stat -c %a /root/.ssh/authorized_keys');
    expect(mode.stdout.trim()).toBe('600');

    // Idempotent: a second POST reports "present", not a duplicate line.
    const again = await bearerRequest<{ status: string }>(
      lb.baseUrl,
      authorizeToken.token,
      'POST',
      `/api/servers/${serverId}/authorize-key`,
      { publicKey }
    );
    expect(again.status).toBe(200);
    expect(again.data.status).toBe('present');
    expect(await keyLineCount()).toBe(1);

    const ssh = await sshWithNewKey();
    expect(ssh.code, `ssh with the authorized key failed:\n${ssh.output}`).toBe(0);
    expect(ssh.output).toContain(`lbt-authorize-ok-${suffix}`);

    const audit = await auditRows();
    expect(
      audit.some((row) => row.action === 'authorize_key' && row.ok === 1),
      `authorize_key audit row missing: ${JSON.stringify(audit)}`
    ).toBe(true);
  }, 120_000);

  test('DELETE removes the key and ssh is refused again', async () => {
    const revoke = await bearerRequest<{ ok: boolean; status: string }>(
      lb.baseUrl,
      authorizeToken.token,
      'DELETE',
      `/api/servers/${serverId}/authorize-key`,
      { publicKey }
    );
    expect(revoke.status).toBe(200);
    expect(revoke.data.status).toBe('removed');
    expect(await keyLineCount()).toBe(0);

    const ssh = await sshWithNewKey();
    expect(ssh.code).not.toBe(0);

    const audit = await auditRows();
    expect(
      audit.some((row) => row.action === 'revoke_key' && row.ok === 1),
      `revoke_key audit row missing: ${JSON.stringify(audit)}`
    ).toBe(true);
  }, 120_000);
});
