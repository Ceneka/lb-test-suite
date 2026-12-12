/**
 * P1-15 — Password-only SSH endpoints.
 *
 * Contract checked here:
 * - Test connection works for `lbt`/`lbtpass` (password auth).
 * - Since v0.7.0 any backup that transfers through a password-only server
 *   (path source or destination, database/volume source) is rejected at save
 *   time with 400 and a message pointing at "Switch to SSH key".
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import { SERVICES, SSH } from '../src/lib/env';
import { LbClient } from '../src/lib/lb';
import { pathBackupInput, TEST_TIMEOUT_MS, uniqueSuffix } from '../src/lib/server-paths';

let lb: LbClient;
let passwordServerId: string;

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();

  const server = await lb.createServer({
    name: `sp-password-${uniqueSuffix()}`,
    host: SERVICES.sshA,
    port: SSH.port,
    username: SSH.passwordUser.username,
    authType: 'password',
    password: SSH.passwordUser.password,
  });
  passwordServerId = server.id;
});

function errorOf(body: unknown): string {
  if (body && typeof body === 'object' && 'error' in body) {
    return String((body as { error: unknown }).error);
  }
  return JSON.stringify(body);
}

describe('26 password-only endpoints', () => {
  test('Test connection succeeds with password auth', async () => {
    const result = await lb.testServer(passwordServerId);
    expect(result.success, `password Test connection failed: ${result.message ?? ''}`).toBe(true);
    expect(result.rsyncAvailable).toBe(true);
  }, 60_000);

  test(
    'path backups through a password-only destination or source are rejected with 400',
    async () => {
      const id = uniqueSuffix();

      const toPasswordServer = await lb.post<{ error?: string }>(
        '/api/backups',
        pathBackupInput({
          name: `pw-dest-${id}`,
          sourceKind: 'local',
          sourcePath: `/data/pw-dest-src-${id}`,
          destinationKind: 'server',
          destinationServerId: passwordServerId,
          destinationPath: `/data/pw-dest-${id}`,
        }),
        { allowError: true }
      );
      expect(toPasswordServer.status).toBe(400);
      const destError = errorOf(toPasswordServer.data);
      expect(destError).toContain('uses password login');
      expect(destError).toContain('need key authentication');
      expect(destError).toContain('Switch to SSH key');

      const fromPasswordServer = await lb.post<{ error?: string }>(
        '/api/backups',
        pathBackupInput({
          name: `pw-src-${id}`,
          sourceKind: 'server',
          serverId: passwordServerId,
          sourcePath: `/data/pw-src-${id}`,
          destinationKind: 'local',
          destinationPath: `/backups/pw-src-${id}`,
        }),
        { allowError: true }
      );
      expect(fromPasswordServer.status).toBe(400);
      const sourceError = errorOf(fromPasswordServer.data);
      expect(sourceError).toContain('uses password login');
      expect(sourceError).toContain('Switch to SSH key');
    },
    TEST_TIMEOUT_MS
  );

  test(
    'a database dump on a password-only source is rejected at save time',
    async () => {
      const id = uniqueSuffix();
      const name = `pw-db-${id}`;

      // The dump streams over SSH to this host, so the source needs a key
      // (assertTransferServersHaveKeys covers database sources since v0.7.0).
      const res = await lb.post<{ error?: string }>(
        '/api/backups',
        {
          name,
          sourceKind: 'server',
          serverId: passwordServerId,
          sourceType: 'database',
          dbEngine: 'postgres',
          dbClient: 'native',
          dbHost: SERVICES.postgres,
          dbPort: 5432,
          dbUser: 'lbt',
          dbPassword: 'lbtpass',
          sourcePath: 'lbtdb',
          destinationKind: 'local',
          destinationPath: `/backups/pw-db-${id}`,
          schedule: '0 3 * * *',
          enabled: false,
          enableEncryption: false,
          enableVersioning: false,
          enableFileRetention: false,
        },
        { allowError: true }
      );
      expect(res.status).toBe(400);
      const message = errorOf(res.data);
      expect(message).toContain('uses password login');
      expect(message).toContain('Switch to SSH key');

      // Nothing was stored.
      const backups = await lb.get<Array<{ name: string }>>('/api/backups');
      expect(backups.data.some((b) => b.name === name)).toBe(false);
    },
    TEST_TIMEOUT_MS
  );
});
