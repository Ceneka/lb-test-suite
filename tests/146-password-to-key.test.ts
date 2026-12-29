/**
 * 146 — password-only server → one-click SSH key conversion.
 *
 * 1. A password-only server can Test connection, but saving a backup that
 *    transfers through it is rejected with 400.
 * 2. POST /api/servers/:id/convert-to-key installs a vault key using the saved
 *    password, verifies key login, switches the server to key auth and clears
 *    the stored password (checked in the API and in the SQLite row). The new
 *    key is a real OpenSSH key: a second container logs in with it, and a
 *    backup from that server succeeds.
 * 3. A wrong stored password fails cleanly: no vault key, no authorized_keys
 *    entry, server still password auth with its stored password intact.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compareManifests } from '../src/lib/assert';
import { SERVICES, SSH, copyToService, execInService, shQuote } from '../src/lib/env';
import { manifest } from '../src/lib/fixtures';
import { LbClient } from '../src/lib/lb';
import {
  pathBackupInput,
  RUN_TIMEOUT_MS,
  TEST_TIMEOUT_MS,
  treeManifest,
  uniqueSuffix,
} from '../src/lib/server-paths';

let lb: LbClient;
const configIds: string[] = [];
const serverIds: string[] = [];
const keyIds: string[] = [];
const cleanupDirs: Array<{ service: string; path: string }> = [];

type ServerView = {
  id: string;
  authType: string;
  hasPassword: boolean;
  sshKeyId: string | null;
};

async function serverRowFromDb(id: string): Promise<{
  authType: string;
  password: string | null;
  sshKeyId: string | null;
}> {
  const res = await execInService(
    SERVICES.lb,
    `sqlite3 -json /app/data/data.db ${shQuote(
      `SELECT auth_type AS authType, password, ssh_key_id AS sshKeyId FROM servers WHERE id = '${id}'`
    )}`
  );
  const rows = JSON.parse(res.stdout || '[]') as Array<{
    authType: string;
    password: string | null;
    sshKeyId: string | null;
  }>;
  if (rows.length !== 1) throw new Error(`server row ${id} not found: ${res.stdout}`);
  return rows[0]!;
}

async function privateKeyContentFromDb(keyId: string): Promise<string> {
  const res = await execInService(
    SERVICES.lb,
    `sqlite3 -json /app/data/data.db ${shQuote(
      `SELECT private_key_content AS pem FROM ssh_keys WHERE id = '${keyId}'`
    )}`
  );
  const rows = JSON.parse(res.stdout || '[]') as Array<{ pem: string | null }>;
  const pem = rows[0]?.pem;
  if (!pem) throw new Error(`ssh key ${keyId} has no stored private key`);
  return pem;
}

async function lbtAuthorizedKeys(service: string): Promise<string> {
  const res = await execInService(
    service,
    `cat /home/lbt/.ssh/authorized_keys 2>/dev/null || true`,
    { allowFailure: true }
  );
  return res.stdout;
}

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
}, TEST_TIMEOUT_MS);

afterAll(async () => {
  for (const id of configIds) {
    await lb.del(`/api/backups/${id}`, { allowError: true }).catch(() => undefined);
  }
  for (const id of serverIds) {
    await lb.del(`/api/servers/${id}`, { allowError: true }).catch(() => undefined);
  }
  for (const id of keyIds) {
    await lb.del(`/api/ssh-keys/${id}`, { allowError: true }).catch(() => undefined);
  }
  for (const dir of cleanupDirs) {
    await execInService(dir.service, `rm -rf ${shQuote(dir.path)}`, {
      allowFailure: true,
    }).catch(() => undefined);
  }
}, TEST_TIMEOUT_MS);

describe('146 password server to SSH key', () => {
  test(
    'rejects transfer while password-only, converts to key, clears password, logs in with the new key and runs a backup; wrong password fails cleanly',
    async () => {
      const id = uniqueSuffix();
      const server = await lb.createServer({
        name: `pwkey-${id}`,
        host: SERVICES.sshA,
        port: SSH.port,
        username: SSH.passwordUser.username,
        authType: 'password',
        password: SSH.passwordUser.password,
      });
      serverIds.push(server.id);
      const tested = await lb.testServer(server.id);
      expect(tested.success, tested.message ?? '').toBe(true);

      // --- Password-only server: transfers are refused at save time ---------
      const refused = await lb.post<{ error?: string }>(
        '/api/backups',
        pathBackupInput({
          name: `pwkey-refused-${id}`,
          sourceKind: 'server',
          serverId: server.id,
          sourcePath: `/tmp/pwkey-src-${id}`,
          destinationKind: 'local',
          destinationPath: `/backups/pwkey-refused-${id}`,
        }),
        { allowError: true }
      );
      expect(refused.status).toBe(400);
      expect(String(refused.data.error ?? '')).toContain('uses password login');
      expect(String(refused.data.error ?? '')).toContain('Switch to SSH key');

      // Nothing was stored for the rejected config.
      const backups = await lb.get<Array<{ name: string }>>('/api/backups');
      expect(backups.data.some((backup) => backup.name === `pwkey-refused-${id}`)).toBe(false);

      const beforeRow = await serverRowFromDb(server.id);
      expect(beforeRow.authType).toBe('password');
      expect(beforeRow.password).toBe(SSH.passwordUser.password);
      const keysBefore = await lb.get<{ storedKeys: Array<{ id: string }> }>('/api/ssh-keys');
      const keyIdsBefore = new Set(keysBefore.data.storedKeys.map((key) => key.id));

      // --- Convert to key auth ----------------------------------------------
      const converted = await lb.post<{
        serverId: string;
        sshKeyId: string;
        fingerprint: string;
      }>(`/api/servers/${server.id}/convert-to-key`);
      expect(converted.status).toBe(200);
      expect(converted.data.serverId).toBe(server.id);
      expect(converted.data.sshKeyId).toBeTruthy();
      expect(converted.data.fingerprint).toMatch(/SHA256:/);
      keyIds.push(converted.data.sshKeyId);

      const view = (await lb.get<ServerView>(`/api/servers/${server.id}`)).data;
      expect(view.authType).toBe('key');
      expect(view.hasPassword).toBe(false);
      expect(view.sshKeyId).toBe(converted.data.sshKeyId);
      const afterRow = await serverRowFromDb(server.id);
      expect(afterRow.authType).toBe('key');
      expect(afterRow.password).toBeNull();
      expect(afterRow.sshKeyId).toBe(converted.data.sshKeyId);

      const keysAfter = await lb.get<{ storedKeys: Array<{ id: string }> }>('/api/ssh-keys');
      expect(keysAfter.data.storedKeys.some((key) => key.id === converted.data.sshKeyId)).toBe(true);
      expect(
        keysAfter.data.storedKeys.filter((key) => !keyIdsBefore.has(key.id)).map((key) => key.id)
      ).toEqual([converted.data.sshKeyId]);

      // --- Real SSH login with the newly stored key -------------------------
      const pem = await privateKeyContentFromDb(converted.data.sshKeyId);
      expect(pem).toContain('BEGIN OPENSSH PRIVATE KEY');
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbt-pwkey-'));
      try {
        const keyPath = path.join(tmpDir, 'id_ed25519_converted');
        await fs.writeFile(keyPath, pem, { mode: 0o600 });
        await copyToService(SERVICES.sshB, keyPath, `/tmp/pwkey-${id}`);
        const marker = `pwkey-login-${id}`;
        const login = await execInService(
          SERVICES.sshB,
          `chmod 600 ${shQuote(`/tmp/pwkey-${id}`)} && ssh -i ${shQuote(`/tmp/pwkey-${id}`)} ` +
            `-o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=no ` +
            `-o UserKnownHostsFile=/dev/null -o ConnectTimeout=8 ` +
            `${SSH.passwordUser.username}@${SERVICES.sshA} 'echo ${marker}'`,
          { allowFailure: true }
        );
        expect(login.code, login.output).toBe(0);
        expect(login.stdout.trim()).toBe(marker);
        expect(await lbtAuthorizedKeys(SERVICES.sshA)).toContain(
          'lazybackup@'
        );
      } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
        await execInService(SERVICES.sshB, `rm -f ${shQuote(`/tmp/pwkey-${id}`)}`, {
          allowFailure: true,
        }).catch(() => undefined);
      }

      // --- A backup through the converted server now works ------------------
      const source = `/tmp/pwkey-src-${id}`;
      const destination = `/backups/pwkey-dst-${id}`;
      cleanupDirs.push(
        { service: SERVICES.sshA, path: source },
        { service: SERVICES.lb, path: destination }
      );
      await execInService(
        SERVICES.sshA,
        `set -eu; mkdir -p ${shQuote(source)}; printf 'converted key backup\\n' > ${shQuote(
          `${source}/file.txt`
        )}; chown -R lbt:lbt ${shQuote(source)}; chmod 700 ${shQuote(source)}`
      );
      const sourceManifest = await manifest(SERVICES.sshA, source);
      const config = await lb.createBackup(
        pathBackupInput({
          name: `pwkey-backup-${id}`,
          sourceKind: 'server',
          serverId: server.id,
          sourcePath: source,
          destinationKind: 'local',
          destinationPath: destination,
        })
      );
      configIds.push(config.id);
      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');
      expect(run.artifactPath).toBe(destination);
      compareManifests(
        sourceManifest,
        await treeManifest(SERVICES.lb, destination),
        `backup via converted key server ${server.id}`
      );

      // --- Wrong stored password: clean failure, credentials preserved ------
      const wrongServer = await lb.createServer({
        name: `pwkey-wrong-${id}`,
        host: SERVICES.sshB,
        port: SSH.port,
        username: SSH.passwordUser.username,
        authType: 'password',
        password: `definitely-wrong-${id}`,
      });
      serverIds.push(wrongServer.id);
      const authKeysBefore = await lbtAuthorizedKeys(SERVICES.sshB);
      const vaultBefore = (await lb.get<{ storedKeys: Array<{ id: string }> }>('/api/ssh-keys')).data
        .storedKeys.map((key) => key.id)
        .sort();

      const failed = await lb.post<{ error?: string }>(
        `/api/servers/${wrongServer.id}/convert-to-key`,
        undefined,
        { allowError: true }
      );
      expect(failed.status).toBe(502);
      const message = String(failed.data.error ?? '');
      expect(message).toContain(`Could not switch "pwkey-wrong-${id}" to SSH key login`);
      expect(message).toMatch(/rolled back|Rollback incomplete/i);

      const wrongRow = await serverRowFromDb(wrongServer.id);
      expect(wrongRow.authType).toBe('password');
      expect(wrongRow.password).toBe(`definitely-wrong-${id}`);
      expect(wrongRow.sshKeyId).toBeNull();
      const wrongView = (await lb.get<ServerView>(`/api/servers/${wrongServer.id}`)).data;
      expect(wrongView.authType).toBe('password');
      expect(wrongView.hasPassword).toBe(true);
      expect(wrongView.sshKeyId).toBeNull();
      const vaultAfter = (await lb.get<{ storedKeys: Array<{ id: string }> }>('/api/ssh-keys')).data
        .storedKeys.map((key) => key.id)
        .sort();
      expect(vaultAfter).toEqual(vaultBefore);
      expect(await lbtAuthorizedKeys(SERVICES.sshB)).toBe(authKeysBefore);
    },
    TEST_TIMEOUT_MS
  );
});
