/**
 * 193 — A7: lost app password reset script inside the running container and
 * the safer default compose file.
 *
 * - On a dedicated instance (`lb-reset`): the interactive script refuses
 *   without "yes"; `bun reset-password.js --yes` removes the password, bumps
 *   the session epoch, signs out the old browser session and prints that the
 *   instance is OPEN. Re-setting a new password makes the old session cookie
 *   and the old password fail while the new password works.
 * - `docker compose config` on the shipped docker-compose.yml resolves to a
 *   loopback bind and the dedicated ./lazybackup-ssh key folder; BIND_ADDRESS
 *   overrides the bind address.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { uniqueSuffix } from '../src/lib/auth-notify';
import { REPO_ROOT } from '../src/lib/env';
import { REL, cleanupRelInstance, execInRel, resetRelInstance, startRelInstance } from '../src/lib/instances';
import { LbClient } from '../src/lib/lb';

const execFileAsync = promisify(execFile);
const TIMEOUT = 300_000;

const OLD_PASSWORD = 'lbt-a7-old-password-123';
const NEW_PASSWORD = 'lbt-a7-new-password-456';

let api: LbClient;

async function composeConfig(extraEnv: Record<string, string> = {}) {
  const file = path.join(REPO_ROOT, '.work', 'lazybackup', 'docker-compose.yml');
  const { stdout } = await execFileAsync(
    'docker',
    ['compose', '-f', file, 'config', '--format', 'json'],
    {
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, ...extraEnv },
    }
  );
  return JSON.parse(stdout) as {
    services: {
      lazybackup: {
        ports: Array<{ host_ip?: string; published?: string; target?: number }>;
        volumes: Array<{ source?: string; target?: string; read_only?: boolean }>;
      };
    };
  };
}

beforeAll(async () => {
  await resetRelInstance(REL.reset);
  api = await startRelInstance(REL.reset, { timeoutMs: 180_000 });
  await api.bootstrap(OLD_PASSWORD);
  // A little data so we can tell the session is really refused later.
  const created = await api.post<{ id: string }>('/api/backups', {
    name: `a7-reset-${uniqueSuffix()}`,
    sourceKind: 'local',
    sourceType: 'path',
    sourcePath: '/backups/a7-src',
    destinationKind: 'local',
    destinationPath: `/backups/a7-dst-${uniqueSuffix()}`,
    schedule: '0 3 * * *',
    enabled: false,
    enableEncryption: false,
    enableDedup: false,
    deleteExtraneous: false,
    enableVersioning: false,
    enableFileRetention: false,
  });
  expect(created.status).toBe(201);
}, TIMEOUT);

afterAll(async () => {
  await cleanupRelInstance(REL.reset).catch(() => undefined);
  await resetRelInstance(REL.reset).catch(() => undefined);
}, TIMEOUT);

describe('193 reset password script and compose defaults (A7)', () => {
  test(
    'running container: confirmation required, --yes removes the password and the old session is refused',
    async () => {
      // A separate browser session that will become stale.
      const oldSession = new LbClient(api.baseUrl);
      await oldSession.login(OLD_PASSWORD);
      expect((await oldSession.get('/api/backups')).status).toBe(200);

      // Declining the prompt leaves the password untouched.
      const declined = await execInRel(REL.reset, "printf 'no\\n' | bun reset-password.js", {
        allowFailure: true,
      });
      expect(declined.code).not.toBe(0);
      expect(declined.output).toContain('Cancelled. Nothing changed.');
      expect((await api.authStatus()).authEnabled).toBe(true);
      await oldSession.login(OLD_PASSWORD);
      expect((await oldSession.get('/api/backups')).status).toBe(200);

      // --yes resets while the app runs; no restart needed.
      const reset = await execInRel(REL.reset, 'bun reset-password.js --yes');
      expect(reset.code).toBe(0);
      expect(reset.stdout).toContain('App password removed.');
      expect(reset.stdout).toContain('All browser sessions are signed out');
      expect(reset.stdout).toContain('The instance is OPEN');

      const status = await api.authStatus();
      expect(status.authEnabled).toBe(false);
      expect(status.hasPassword).toBe(false);

      // Set a new password through a fresh client; the old session epoch is gone.
      const fresh = new LbClient(api.baseUrl);
      const setup = await fresh.post<{ ok?: boolean }>('/api/auth/setup', {
        password: NEW_PASSWORD,
      });
      expect(setup.status, setup.text.slice(0, 500)).toBe(200);
      const restoredAuth = await api.authStatus();
      expect(restoredAuth.authEnabled).toBe(true);
      expect(restoredAuth.hasPassword).toBe(true);

      // The old session cookie is refused now that the instance is locked.
      const refused = await oldSession.get('/api/backups', { allowError: true });
      expect(refused.status, refused.text.slice(0, 500)).toBe(401);

      // Old password no longer logs in; the new one does.
      const oldLogin = await new LbClient(api.baseUrl).post(
        '/api/auth/login',
        { password: OLD_PASSWORD },
        { allowError: true }
      );
      expect(oldLogin.status).toBe(401);
      const newClient = new LbClient(api.baseUrl);
      await newClient.login(NEW_PASSWORD);
      expect((await newClient.get('/api/backups')).status).toBe(200);
    },
    TIMEOUT
  );

  test(
    'shipped docker-compose.yml resolves to a loopback bind and ./lazybackup-ssh',
    async () => {
      const config = await composeConfig();
      const service = config.services.lazybackup;

      const port = service.ports.find((entry) => entry.target === 3000);
      expect(port, JSON.stringify(service.ports)).toBeDefined();
      expect(port!.host_ip).toBe('127.0.0.1');
      expect(String(port!.published)).toBe('3000');

      const sshMount = service.volumes.find((entry) => entry.target === '/root/.ssh');
      expect(sshMount, JSON.stringify(service.volumes)).toBeDefined();
      expect(sshMount!.source?.endsWith('/lazybackup-ssh')).toBe(true);
      expect(sshMount!.source).not.toContain('/.ssh');
      expect(sshMount!.read_only).toBe(true);

      // BIND_ADDRESS overrides the published bind, as documented for LAN use.
      const overridden = await composeConfig({ BIND_ADDRESS: '0.0.0.0' });
      const lanPort = overridden.services.lazybackup.ports.find(
        (entry) => entry.target === 3000
      );
      expect(lanPort?.host_ip).toBe('0.0.0.0');
    },
    TIMEOUT
  );
});
