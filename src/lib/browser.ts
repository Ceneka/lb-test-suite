/**
 * Real-browser helpers for UI checks.
 *
 * The suite runs Chromium in the `playwright` compose service (official
 * Playwright image, connected over `playwright-core`'s WebSocket transport) so
 * nothing has to be installed on the host. The browser opens the LazyBackup
 * instance through the compose network (`http://lb:3000`) while the test
 * drives it from the host.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import { compose, execInService, LB_PASSWORD, publishedPort, REPO_ROOT, SERVICES } from './env';

export const PLAYWRIGHT_SERVER_PORT = 3001;
export const LB_BROWSER_URL = 'http://lb:3000';
export const UI_ARTIFACTS_DIR = path.join(REPO_ROOT, '.work', 'artifacts');

export type TestBrowser = {
  browser: Browser;
  newContext(): Promise<BrowserContext>;
  close(): Promise<void>;
};

/** Connect to the Playwright server's WebSocket endpoint on 127.0.0.1. */
export async function connectBrowser(timeoutMs = 60_000): Promise<TestBrowser> {
  const port = await publishedPort(SERVICES.playwright, PLAYWRIGHT_SERVER_PORT);
  const browser = await chromium.connect(`ws://127.0.0.1:${port}/`, { timeout: timeoutMs });
  return {
    browser,
    async newContext() {
      return browser.newContext({ viewport: { width: 1280, height: 900 } });
    },
    async close() {
      await browser.close().catch(() => {});
    },
  };
}

/** Log in through the real `/login` page with the suite app password. */
export async function loginThroughUi(page: Page, password = LB_PASSWORD): Promise<void> {
  await loginThroughUiAt(page, LB_BROWSER_URL, password);
}

/** Log in through `/login` on an explicit browser origin (e.g. http://localhost:3000). */
export async function loginThroughUiAt(
  page: Page,
  baseUrl: string,
  password = LB_PASSWORD
): Promise<void> {
  await page.goto(`${baseUrl}/login`, { waitUntil: 'domcontentloaded' });
  const passwordInput = page.locator('#password');
  await passwordInput.waitFor({ state: 'visible', timeout: 30_000 });
  await passwordInput.fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.waitForURL((url) => url.pathname !== '/login', { timeout: 30_000 });
}

/**
 * The Playwright container reaches LazyBackup on the compose network, where
 * `http://lb-passkey:3000` is not a secure context for WebAuthn. Start a tiny
 * Node reverse proxy inside that container on `http://localhost:3000`
 * (potentially trustworthy origin) forwarding to `targetService:3000`.
 */
export async function ensurePlaywrightLocalhostProxy(
  targetService = SERVICES.lbPasskey,
  targetPort = 3000
): Promise<void> {
  const check = await execInService(
    SERVICES.playwright,
    'curl -fsS --max-time 2 http://localhost:3000/api/health >/dev/null 2>&1',
    { allowFailure: true }
  );
  if (check.code === 0) return;
  const script = `
const http = require("http");
const server = http.createServer((req, res) => {
  const upstream = http.request(
    {
      host: ${JSON.stringify(targetService)},
      port: ${targetPort},
      path: req.url,
      method: req.method,
      headers: { ...req.headers, host: "localhost:3000" },
    },
    (response) => {
      res.writeHead(response.statusCode || 502, response.headers);
      response.pipe(res);
    }
  );
  upstream.on("error", (error) => {
    if (!res.headersSent) res.writeHead(502);
    res.end(String(error));
  });
  req.pipe(upstream);
});
server.on("error", () => process.exit(0));
server.listen(3000);
`;
  await compose(['exec', '-d', SERVICES.playwright, 'node', '-e', script]);
  const deadline = Date.now() + 15_000;
  let last = '';
  while (Date.now() < deadline) {
    const res = await execInService(
      SERVICES.playwright,
      'curl -fsS --max-time 2 http://localhost:3000/api/health',
      { allowFailure: true }
    );
    if (res.code === 0) return;
    last = res.output;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`localhost proxy inside playwright container did not start: ${last}`);
}

/** Save a full-page screenshot under `.work/artifacts/` (gitignored). */
export async function saveFailureScreenshot(page: Page, label: string): Promise<string> {
  await fs.mkdir(UI_ARTIFACTS_DIR, { recursive: true });
  const safe = label.replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 80) || 'failure';
  const file = path.join(UI_ARTIFACTS_DIR, `ui-${safe}-${Date.now()}.png`);
  await page.screenshot({ path: file, fullPage: true }).catch(() => undefined);
  return file;
}

/**
 * Open a fresh browser context, log in through `/login`, run `fn`, and close
 * the context afterwards. On failure a screenshot is written to
 * `.work/artifacts/` before rethrowing.
 */
export async function withLoggedInPage<T>(
  browser: TestBrowser,
  label: string,
  fn: (page: Page) => Promise<T>
): Promise<T> {
  const context = await browser.newContext();
  const page = await context.newPage();
  try {
    await loginThroughUi(page);
    return await fn(page);
  } catch (error) {
    const shot = await saveFailureScreenshot(page, label);
    console.error(`[browser] saved failure screenshot: ${shot}`);
    throw error;
  } finally {
    await context.close().catch(() => {});
  }
}

/** Collapse HTML whitespace for text assertions. */
export function normalizeText(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

/** Wait until `page` contains exact-visible text and return its locator. */
export async function waitForText(
  page: Page,
  text: string,
  timeoutMs = 30_000
): Promise<void> {
  await page.getByText(text, { exact: false }).first().waitFor({ state: 'visible', timeout: timeoutMs });
}

/** Read the value of a detail field (`<dt>label</dt><dd>value</dd>`). */
export async function detailFieldValue(page: Page, label: string): Promise<string> {
  const value = page.locator(`xpath=//dt[normalize-space()=${JSON.stringify(label)}]/following-sibling::dd[1]`);
  await value.waitFor({ state: 'visible', timeout: 30_000 });
  return normalizeText(await value.innerText());
}
