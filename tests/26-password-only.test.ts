/**
 * P1-15 — Password-only SSH endpoints.
 *
 * Contract checked here:
 * - Test connection works for `lbt`/`lbtpass` (password auth).
 * - A path backup that would rsync/scp through that endpoint is rejected at
 *   save time with 400 and a message that points at the missing key.
 * - Database dumps are NOT pre-validated (they connect over password auth), so
 *   the config saves and the run fails at artifact materialization with the
 *   explicit "SSH key authentication" message, leaving no artifact.
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import { SERVICES, SSH } from '../src/lib/env';
import { LbClient } from '../src/lib/lb';
import {
  pathBackupInput,
  RUN_TIMEOUT_MS,
  TEST_TIMEOUT_MS,
  uniqueSuffix,
  waitForRunOutcome,
} from '../src/lib/server-paths';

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
      expect(destError).toContain('Path transfers need an SSH key');
      expect(destError).toContain('Password auth still works');
      expect(destError).toContain('Test connection');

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
      expect(sourceError).toContain('Path transfers need an SSH key');
      expect(sourceError).toContain('Password auth still works');
    },
    TEST_TIMEOUT_MS
  );

  test(
    'a database dump on a password-only source saves, then fails with a clear key message',
    async () => {
      const id = uniqueSuffix();
      const destinationPath = `/backups/pw-db-${id}`;

      // No `assertTransferServersHaveKeys` for database sources: the dump
      // itself only needs a shell, which password auth provides.
      const config = await lb.createBackup({
        name: `pw-db-${id}`,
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
        destinationPath,
        schedule: '0 3 * * *',
        enabled: false,
        enableEncryption: false,
        enableVersioning: false,
        enableFileRetention: false,
      });
      expect(typeof config.id).toBe('string');

      const historyId = await lb.runBackup(config.id);
      const run = await waitForRunOutcome(lb, historyId, RUN_TIMEOUT_MS);

      expect(run.status).toBe('failed');
      const message = String(run.errorMessage ?? '');
      expect(message).toContain('Host-side rsync/scp requires SSH key authentication');
      expect(message).toContain('password-only');
      expect(run.artifactPath ?? null).toBeNull();
    },
    TEST_TIMEOUT_MS
  );
});
