/**
 * Session/auth gates on the API:
 * - no cookie → 401 for gated endpoints
 * - cookie CSRF: cross-site Origin / Sec-Fetch-Site is rejected; no headers is a
 *   non-browser client and is allowed by design (src/lib/auth/csrf.ts)
 * - JSON content-type is required for mutations with a body → 415
 * - logout invalidates the cookie
 *
 * The app password is never changed here (other files depend on it).
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import { cookieRequest, loginCookie, uniqueSuffix } from '../src/lib/auth-notify';
import { LB_PASSWORD } from '../src/lib/env';
import { LbClient } from '../src/lib/lb';

let lb: LbClient;

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
});

describe('70 auth session gates', () => {
  test('gated API request without a session is 401', async () => {
    const anon = await LbClient.create('lb');
    for (const path of ['/api/backups', '/api/servers', '/api/settings', '/api/api-tokens']) {
      const res = await anon.get(path, { allowError: true });
      expect(res.status, `GET ${path} without cookie`).toBe(401);
      expect((res.data as { error?: string }).error).toBe('Unauthorized');
    }
  });

  test('cookie CSRF: foreign Origin / cross-site fetch is blocked, no headers allowed', async () => {
    const cookie = await loginCookie(lb.baseUrl, LB_PASSWORD);
    const id = uniqueSuffix();

    const foreign = await cookieRequest(lb.baseUrl, cookie, 'POST', '/api/settings', {
      body: { settings: { [`csrfProbe${id}`]: '1' } },
      headers: { Origin: 'http://attacker.example' },
    });
    expect(foreign.status).toBe(403);
    expect((foreign.data as { error?: string }).error).toContain('Cross-site request blocked');

    const crossSite = await cookieRequest(lb.baseUrl, cookie, 'POST', '/api/settings', {
      body: { settings: { [`csrfProbe${id}`]: '1' } },
      headers: { 'Sec-Fetch-Site': 'cross-site' },
    });
    expect(crossSite.status).toBe(403);
    expect((crossSite.data as { error?: string }).error).toContain('Sec-Fetch-Site');

    // Code behavior (src/lib/auth/csrf.ts): neither Origin nor Sec-Fetch-Site
    // means a non-browser client, so the request is allowed. This is a no-op
    // batch write; it proves the gate let the request reach the route.
    const nonBrowser = await cookieRequest(lb.baseUrl, cookie, 'POST', '/api/settings', {
      body: { settings: {} },
      headers: {},
    });
    expect(nonBrowser.status).toBe(200);

    const sameOrigin = await cookieRequest(lb.baseUrl, cookie, 'POST', '/api/settings', {
      body: { settings: {} },
      headers: { Origin: lb.baseUrl },
    });
    expect(sameOrigin.status).toBe(200);
  });

  test('mutation with a body must be application/json (415)', async () => {
    const cookie = await loginCookie(lb.baseUrl, LB_PASSWORD);
    const res = await cookieRequest(lb.baseUrl, cookie, 'POST', '/api/settings', {
      rawBody: JSON.stringify({ settings: {} }),
      headers: { Origin: lb.baseUrl, 'Content-Type': 'text/plain' },
    });
    expect(res.status).toBe(415);
    expect((res.data as { error?: string }).error).toContain('application/json');

    // Bodyless mutations (run/toggle/validate/logout) are exempt.
    const logoutProbe = await cookieRequest(lb.baseUrl, cookie, 'POST', '/api/auth/logout', {
      headers: { Origin: lb.baseUrl },
    });
    expect(logoutProbe.status).toBe(200);
  });

  test('logout clears the session cookie (stateless: a replayed token stays valid)', async () => {
    const leaveClient = await LbClient.create('lb');
    await leaveClient.login(LB_PASSWORD);
    expect((await leaveClient.get('/api/backups')).status).toBe(200);

    const logout = await leaveClient.post('/api/auth/logout');
    expect(logout.status).toBe(200);
    expect((logout.data as { ok?: boolean }).ok).toBe(true);
    const setCookie = logout.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain('lb_session=');
    expect(setCookie.toLowerCase()).toContain('max-age=0');

    // The client cookie jar honors Max-Age=0: the next request is anonymous.
    await leaveClient.get('/api/backups', { allowError: true }).then((res) => {
      expect(res.status).toBe(401);
    });

    // Documented stateless session (api-contracts §1.3): logout is caller-local.
    // A copy of the old cookie value still verifies until it expires or a
    // password change bumps the session epoch.
    const cookie = await loginCookie(lb.baseUrl, LB_PASSWORD);
    const logoutRaw = await cookieRequest(lb.baseUrl, cookie, 'POST', '/api/auth/logout', {
      headers: { Origin: lb.baseUrl },
    });
    expect(logoutRaw.status).toBe(200);
    const replay = await cookieRequest(lb.baseUrl, cookie, 'GET', '/api/backups');
    expect(replay.status).toBe(200);

    const anonLogout = await cookieRequest(lb.baseUrl, '', 'POST', '/api/auth/logout', {
      headers: { Origin: lb.baseUrl },
    });
    expect(anonLogout.status).toBe(401);
  });
});
