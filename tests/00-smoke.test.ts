/**
 * Smoke checks: the image boots, auth works, and every connection type the
 * suite relies on is reachable from inside LazyBackup.
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import {
  LB_PASSWORD,
  MINIO,
  SERVICES,
  SSH,
  testSshPrivateKey,
} from '../src/lib/env';
import { LbClient } from '../src/lib/lb';

let lb: LbClient;

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
});

async function uniqueSuffix(): Promise<string> {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

describe('00 smoke', () => {
  test('GET /api/health is public and reports healthy', async () => {
    const res = await fetch(`${lb.baseUrl}/api/health`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status?: string };
    expect(body.status).toBe('healthy');
  });

  test('bootstrap sets a password, logs out and logs back in', async () => {
    // beforeAll already ran setup (fresh DB) or login (reused env).
    const status = await lb.authStatus();
    expect(status.authEnabled).toBe(true);
    expect(status.authenticated).toBe(true);

    // A real login round-trip, not just the setup cookie.
    await lb.logout();
    const loggedOut = await lb.authStatus();
    expect(loggedOut.authenticated).toBe(false);

    await lb.bootstrap();
    const loggedIn = await lb.authStatus();
    expect(loggedIn.authenticated).toBe(true);
  });

  test('unauthenticated request to /api/backups is 401', async () => {
    const anon = await LbClient.create('lb');
    const res = await anon.get('/api/backups', { allowError: true });
    expect(res.status).toBe(401);
    expect((res.data as { error?: string }).error).toBe('Unauthorized');
  });

  test('SSH key auth server: key upload + Test connection', async () => {
    const suffix = await uniqueSuffix();
    const key = await lb.createSshKey(`smoke-key-${suffix}`, await testSshPrivateKey());
    expect(typeof key.id).toBe('string');

    const server = await lb.createServer({
      name: `smoke-ssh-a-key-${suffix}`,
      host: SERVICES.sshA,
      port: SSH.port,
      username: SSH.root.username,
      authType: 'key',
      sshKeyId: key.id,
    });
    expect(typeof server.id).toBe('string');

    const result = await lb.testServer(server.id);
    expect(result.success, `Test connection failed: ${result.message ?? ''}`).toBe(true);
    expect(result.rsyncAvailable, 'ssh-a image must ship rsync').toBe(true);
  }, 60_000);

  test('password-only server (user lbt) passes Test connection', async () => {
    const suffix = await uniqueSuffix();
    const server = await lb.createServer({
      name: `smoke-ssh-a-password-${suffix}`,
      host: SERVICES.sshA,
      port: SSH.port,
      username: SSH.passwordUser.username,
      authType: 'password',
      password: SSH.passwordUser.password,
    });

    const result = await lb.testServer(server.id);
    expect(result.success, `password Test connection failed: ${result.message ?? ''}`).toBe(true);
  }, 60_000);

  test('S3 profile to MinIO passes Test', async () => {
    const suffix = await uniqueSuffix();
    const profile = await lb.createS3Profile({
      name: `smoke-minio-${suffix}`,
      endpoint: MINIO.endpoint,
      region: MINIO.region,
      bucket: MINIO.sourceBucket,
      accessKeyId: MINIO.accessKeyId,
      secretAccessKey: MINIO.secretAccessKey,
      forcePathStyle: true,
    });

    const result = await lb.testS3Profile(profile.id);
    expect(result.success, `S3 test failed: ${result.message ?? ''}`).toBe(true);
  }, 60_000);

  test('the auth password from the suite is accepted by /api/auth/login', async () => {
    const fresh = await LbClient.create('lb');
    await fresh.login(LB_PASSWORD);
    expect((await fresh.authStatus()).authenticated).toBe(true);
  });
});
