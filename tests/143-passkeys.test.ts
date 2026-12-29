/**
 * 143 — passkeys with Chromium's virtual authenticator on a dedicated instance.
 *
 * `lb-passkey` sets AUTH_PUBLIC_URL=http://localhost:3000; a tiny proxy inside
 * the Playwright container exposes it as a secure-context localhost origin.
 * Covers: registration (rpID/origin from AUTH_PUBLIC_URL), logout + passkey
 * login, an instance locked only by a passkey (password removed), passkey
 * step-up to mint an API token, refusing to delete the last passkey without a
 * password, deleting it after restoring a password, and 401 on an anonymous API.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  connectBrowser,
  ensurePlaywrightLocalhostProxy,
  loginThroughUiAt,
  normalizeText,
  saveFailureScreenshot,
  type TestBrowser,
} from '../src/lib/browser';
import { bearerRequest, uniqueSuffix } from '../src/lib/auth-notify';
import { LB_PASSWORD, SERVICES } from '../src/lib/env';
import { LbClient } from '../src/lib/lb';
import { recreateService, serviceClient, waitFor } from '../src/lib/recovery';

const LOCAL_ORIGIN = 'http://localhost:3000';
const TEST_TIMEOUT_MS = 300_000;

let api: LbClient;
let browser: TestBrowser;
let passkeyId = '';

beforeAll(async () => {
  await recreateService(SERVICES.lbPasskey, [
    'passkey-data',
    'passkey-backups',
    'passkey-src',
  ]);
  await ensurePlaywrightLocalhostProxy(SERVICES.lbPasskey);
  api = await serviceClient(SERVICES.lbPasskey);
  await api.bootstrap(LB_PASSWORD);
  browser = await connectBrowser();
}, 180_000);

afterAll(async () => {
  if (browser) await browser.close();
}, 120_000);

describe('143 passkeys', () => {
  test(
    'register, logout/login with passkey, passkey-only lock, step-up API token, delete passkey, anonymous 401',
    async () => {
      const id = uniqueSuffix();
      const context = await browser.newContext();
      const page = await context.newPage();
      try {
        const cdp = await context.newCDPSession(page);
        await cdp.send('WebAuthn.enable');
        const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
          options: {
            protocol: 'ctap2',
            transport: 'internal',
            hasResidentKey: true,
            hasUserVerification: true,
            isUserVerified: true,
            automaticPresenceSimulation: true,
          },
        });
        expect(authenticatorId).toBeTruthy();

        // Secure context + login through the real UI on localhost.
        await page.goto(`${LOCAL_ORIGIN}/login`, { waitUntil: 'domcontentloaded' });
        expect(await page.evaluate(() => window.isSecureContext)).toBe(true);
        expect(await page.evaluate(() => window.location.origin)).toBe(LOCAL_ORIGIN);
        await loginThroughUiAt(page, LOCAL_ORIGIN, LB_PASSWORD);

        // The WebAuthn options advertise the rpID/origin from AUTH_PUBLIC_URL.
        const regOptions = await page.evaluate(async () => {
          const res = await fetch('/api/auth/webauthn/register');
          return { status: res.status, body: await res.json() };
        });
        expect(regOptions.status).toBe(200);
        expect((regOptions.body as { rp?: { id?: string } }).rp?.id).toBe('localhost');

        // --- Register a passkey through Settings → Sign-in & access ----------
        await page.goto(`${LOCAL_ORIGIN}/settings?tab=security`, {
          waitUntil: 'domcontentloaded',
        });
        const nameInput = page.locator('#passkey-name');
        await nameInput.waitFor({ state: 'visible', timeout: 30_000 });
        const passwordInput = page.locator('#passkey-current-password');
        // Text typed before React hydrates the page is dropped by the next
        // render, so fill both until they stay.
        await waitFor(
          async () => {
            await nameInput.fill(`virtual-key-${id}`);
            await passwordInput.fill(LB_PASSWORD);
            await page.waitForTimeout(100);
            return (
              (await nameInput.inputValue()) === `virtual-key-${id}` &&
              (await passwordInput.inputValue()) === LB_PASSWORD
            );
          },
          { timeoutMs: 30_000, label: 'the passkey form to keep its values' }
        );
        await page.getByRole('button', { name: 'Register passkey', exact: true }).click();
        await page
          .getByText(`virtual-key-${id}`, { exact: true })
          .first()
          .waitFor({ state: 'visible', timeout: 30_000 });
        expect(normalizeText(await page.locator('#passkeys').innerText())).toContain(
          `virtual-key-${id}`
        );

        const creds = await api.get<{ passkeys: Array<{ id: string; name: string }> }>(
          '/api/auth/webauthn/credentials'
        );
        expect(creds.data.passkeys).toHaveLength(1);
        expect(creds.data.passkeys[0]!.name).toBe(`virtual-key-${id}`);
        passkeyId = creds.data.passkeys[0]!.id;

        // --- Logout, then sign in with the passkey ----------------------------
        await page.getByRole('button', { name: 'Logout', exact: true }).first().click();
        await page.waitForURL((url) => url.pathname === '/login', { timeout: 30_000 });
        await page.getByRole('button', { name: 'Sign in with passkey', exact: true }).waitFor({
          state: 'visible',
          timeout: 30_000,
        });
        await page.getByRole('button', { name: 'Sign in with passkey', exact: true }).click();
        await page.waitForURL((url) => url.pathname !== '/login', { timeout: 30_000 });
        const loggedIn = await page.evaluate(async () => {
          const res = await fetch('/api/auth/status');
          return res.json();
        });
        expect((loggedIn as { authenticated?: boolean }).authenticated).toBe(true);
        expect((loggedIn as { hasPasskeys?: boolean }).hasPasskeys).toBe(true);

        // --- Instance locked only by the passkey (remove the password) --------
        const removed = await api.post<{ ok?: boolean; authEnabled?: boolean }>(
          '/api/auth/password',
          { action: 'remove', currentPassword: LB_PASSWORD }
        );
        expect(removed.status).toBe(200);
        expect(removed.data.authEnabled).toBe(true);
        const statusOnlyPasskey = await api.authStatus();
        expect(statusOnlyPasskey.authEnabled).toBe(true);
        expect(statusOnlyPasskey.hasPassword).toBe(false);
        expect(statusOnlyPasskey.hasPasskeys).toBe(true);

        // Password login is refused on a passkey-only instance.
        const passwordTry = await LbClient.create('lb-passkey');
        const badPassword = await passwordTry.post(
          '/api/auth/login',
          { password: LB_PASSWORD },
          { allowError: true }
        );
        expect(badPassword.status).not.toBe(200);
        expect(passwordTry.hasSession).toBe(false);

        // UI login page offers only the passkey.
        await page.getByRole('button', { name: 'Logout', exact: true }).first().click();
        await page.waitForURL((url) => url.pathname === '/login', { timeout: 30_000 });
        await page
          .getByText('Sign in with your passkey to continue', { exact: true })
          .waitFor({ state: 'visible', timeout: 30_000 });
        expect(await page.locator('#password').count()).toBe(0);
        await page.getByRole('button', { name: 'Sign in with passkey', exact: true }).click();
        await page.waitForURL((url) => url.pathname !== '/login', { timeout: 30_000 });
        expect(
          ((await page.evaluate(async () => (await fetch('/api/auth/status')).json())) as {
            authenticated?: boolean;
          }).authenticated
        ).toBe(true);

        // --- Step-up with the passkey to create an API token ------------------
        await page.goto(`${LOCAL_ORIGIN}/settings?tab=api`, {
          waitUntil: 'domcontentloaded',
        });
        const tokenName = `passkey-stepup-${id}`;
        await page.locator('#token-name').fill(tokenName);
        await page.locator('#token-access-read_only').check();
        await page.getByRole('button', { name: 'Verify with passkey', exact: true }).click();
        await page
          .getByText('Passkey verified', { exact: false })
          .first()
          .waitFor({ state: 'visible', timeout: 30_000 });
        const responsePromise = page.waitForResponse(
          (res) =>
            res.url().endsWith('/api/api-tokens') && res.request().method() === 'POST',
          { timeout: 30_000 }
        );
        await page.getByRole('button', { name: 'Create token', exact: true }).click();
        const tokenResponse = await responsePromise;
        expect(tokenResponse.status()).toBe(201);
        const created = (await tokenResponse.json()) as {
          name: string;
          token: string;
          permissions: string[];
        };
        expect(created.name).toBe(tokenName);
        expect(created.token.length).toBeGreaterThan(20);
        expect(created.permissions).toContain('read_only');
        const bearer = await bearerRequest<unknown>(
          api.baseUrl,
          created.token,
          'GET',
          '/api/backups'
        );
        expect(bearer.status).toBe(200);

        // --- Deleting the last passkey without a password is refused ----------
        const refusedDelete = await page.evaluate(async (pkId) => {
          const res = await fetch(`/api/auth/webauthn/credentials?id=${encodeURIComponent(pkId)}`, {
            method: 'DELETE',
          });
          return { status: res.status, body: await res.json() };
        }, passkeyId);
        expect(refusedDelete.status).toBe(400);
        expect(JSON.stringify(refusedDelete.body)).toContain(
          'Add a password before removing the last passkey'
        );

        // Restore an app password, then delete the passkey.
        const setPassword = await page.evaluate(async (password) => {
          const res = await fetch('/api/auth/password', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'set', password }),
          });
          return { status: res.status, body: await res.json() };
        }, LB_PASSWORD);
        expect(setPassword.status).toBe(200);
        const deleted = await page.evaluate(async (pkId) => {
          const res = await fetch(`/api/auth/webauthn/credentials?id=${encodeURIComponent(pkId)}`, {
            method: 'DELETE',
          });
          return { status: res.status, body: await res.json() };
        }, passkeyId);
        expect(deleted.status).toBe(200);
        const afterDelete = await page.evaluate(async () => {
          const res = await fetch('/api/auth/webauthn/credentials');
          return res.json();
        });
        expect((afterDelete as { passkeys: unknown[] }).passkeys).toHaveLength(0);
        const authAfter = await api.authStatus();
        expect(authAfter.hasPasskeys).toBe(false);
        expect(authAfter.hasPassword).toBe(true);
        expect(authAfter.passkeyCount).toBe(0);

        // Reloading the settings page shows the passkey is gone.
        await page.goto(`${LOCAL_ORIGIN}/settings?tab=security`, {
          waitUntil: 'domcontentloaded',
        });
        await page
          .getByText('No passkeys registered', { exact: false })
          .first()
          .waitFor({ state: 'visible', timeout: 30_000 });
        expect(await page.locator('#passkeys').innerText()).not.toContain(`virtual-key-${id}`);

        // --- Anonymous API request is 401 -------------------------------------
        const anon = new LbClient(api.baseUrl);
        const anonymous = await anon.get('/api/backups', { allowError: true });
        expect(anonymous.status).toBe(401);
        const anonymousSettings = await anon.get('/api/settings', { allowError: true });
        expect(anonymousSettings.status).toBe(401);
      } catch (error) {
        await saveFailureScreenshot(page, 'passkeys').catch(() => undefined);
        throw error;
      } finally {
        await context.close().catch(() => undefined);
      }
    },
    TEST_TIMEOUT_MS
  );
});
