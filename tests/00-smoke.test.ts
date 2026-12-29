/**
 * Smoke checks: the health endpoint answers and the setup/login round-trip
 * works on the running image.
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import { LbClient } from '../src/lib/lb';

let lb: LbClient;

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
});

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
});
