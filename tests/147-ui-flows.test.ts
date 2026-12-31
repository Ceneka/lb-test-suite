/**
 * 147 — main UI flows in real headless Chromium on a pristine instance.
 *
 * First-run password setup, add a server through the form (with Test
 * connection), create a backup through the form, Run now with a live log on
 * the history page, see the run in History, restore from the confirmation
 * dialog, open the Restore test dialog and see `Restore test passed`, save a
 * setting in Settings. The whole session fails on any console error, page
 * error or 5xx response, and finishes with a mobile-width pass over every
 * navbar page asserting no horizontal overflow.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  connectBrowser,
  normalizeText,
  saveFailureScreenshot,
  type TestBrowser,
} from '../src/lib/browser';
import { LB_PASSWORD, SERVICES, execInService, testSshPrivateKey } from '../src/lib/env';
import { readTextFile } from '../src/lib/fixtures';
import { LbClient } from '../src/lib/lb';
import { recreateService, serviceClient, waitFor } from '../src/lib/recovery';

const BASE = 'http://lb-ui:3000';
const TEST_TIMEOUT_MS = 420_000;

let browser: TestBrowser;
let api: LbClient;
let serverId = '';
let serverName = '';
let configId = '';
let sourcePath = '';
let destinationPath = '';
let restoredPath = '';
let runId = '';

beforeAll(async () => {
  await recreateService(SERVICES.lbUi, ['ui-data', 'ui-backups', 'ui-src']);
  api = await serviceClient(SERVICES.lbUi);
  browser = await connectBrowser();
}, 180_000);

afterAll(async () => {
  if (browser) await browser.close();
}, 120_000);

describe('147 UI flows', () => {
  test(
    'first run, server + backup forms, live run log, History, restore dialog, restore test dialog, Settings, mobile overflow',
    async () => {
      const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      const consoleErrors: string[] = [];
      const pageErrors: string[] = [];
      const serverErrors: string[] = [];
      const context = await browser.newContext();
      const page = await context.newPage();
      page.on('console', (message) => {
        if (message.type() === 'error') consoleErrors.push(`${message.text()} ${message.location().url}`.trim());
      });
      page.on('pageerror', (error) => pageErrors.push(String(error)));
      page.on('response', (response) => {
        if (response.status() >= 500) {
          serverErrors.push(`${response.status()} ${response.request().method()} ${response.url()}`);
        }
      });
      try {
        // --- 1. First run: set the app password through the real dialog ------
        await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
        const setupDialog = page.getByRole('alertdialog');
        await setupDialog.waitFor({ state: 'visible', timeout: 30_000 });
        expect(normalizeText(await setupDialog.innerText())).toContain('Protect LazyBackup?');
        await page.locator('#setup-password').fill(LB_PASSWORD);
        await page.locator('#setup-confirm').fill(LB_PASSWORD);
        await page.getByRole('button', { name: 'Set password', exact: true }).click();
        await page
          .getByText('Protect LazyBackup?', { exact: true })
          .waitFor({ state: 'detached', timeout: 30_000 });
        await api.login(LB_PASSWORD);
        const authStatus = await api.authStatus();
        expect(authStatus.authEnabled).toBe(true);
        expect(authStatus.hasPassword).toBe(true);

        // Seed a source tree on ssh-a and an SSH key in the vault (for the
        // server form's key picker).
        sourcePath = `/data/ui-src-${id}`;
        destinationPath = `/backups/ui-dst-${id}`;
        restoredPath = `/data/ui-restored-${id}`;
        await execInService(
          SERVICES.sshA,
          `set -eu; rm -rf ${JSON.stringify(sourcePath)}; mkdir -p ${JSON.stringify(
            `${sourcePath}/sub`
          )}; printf 'ui source file\\n' > ${JSON.stringify(
            `${sourcePath}/file.txt`
          )}; printf 'ui nested file\\n' > ${JSON.stringify(`${sourcePath}/sub/inner.txt`)}`
        );
        const key = await api.createSshKey(`ui-key-${id}`, await testSshPrivateKey());

        // --- 2. Create a server from the form --------------------------------
        serverName = `ui-server-${id}`;
        await page.goto(`${BASE}/servers/new`, { waitUntil: 'domcontentloaded' });
        await page.locator('#name').waitFor({ state: 'visible', timeout: 30_000 });
        await page.locator('#name').fill(serverName);
        await page.locator('#host').fill(SERVICES.sshA);
        await page.locator('#username').fill('root');
        await page.waitForFunction(
          (keyId) =>
            Boolean(document.querySelector(`#sshKeyId option[value="${keyId}"]`)),
          key.id,
          { timeout: 30_000 }
        );
        await page.locator('#sshKeyId').selectOption(key.id);
        await page.getByRole('button', { name: 'Test connection', exact: true }).click();
        await page
          .getByText('Connection OK', { exact: true })
          .waitFor({ state: 'visible', timeout: 60_000 });
        await page.getByRole('button', { name: 'Add server', exact: true }).click();
        await page.waitForURL((url) => url.pathname === '/connections', {
          timeout: 30_000,
        });
        const servers = await api.get<Array<{ id: string; name: string }>>('/api/servers');
        const createdServer = servers.data.find((item) => item.name === serverName);
        expect(createdServer, 'server created through the form must exist').toBeDefined();
        serverId = createdServer!.id;

        // --- 3. Create a backup from the form --------------------------------
        const backupName = `ui-backup-${id}`;
        await page.goto(`${BASE}/backups/new`, { waitUntil: 'domcontentloaded' });
        await page.locator('#name').waitFor({ state: 'visible', timeout: 30_000 });
        await page.locator('#name').fill(backupName);
        await page.locator('#from-server-select').selectOption(serverId);
        await page.locator('#from-path').fill(sourcePath);
        await page.locator('#to-path').fill(destinationPath);
        await page.getByRole('button', { name: 'Create backup', exact: true }).click();
        await page.waitForURL(
          (url) => /^\/backups\/[^/]+$/.test(url.pathname) && url.pathname !== '/backups/new',
          { timeout: 30_000 }
        );
        const createdId = page.url().split('/').pop()!;
        const created = await api.get<{ id: string; name: string; sourcePath: string; destinationPath: string }>(
          `/api/backups/${createdId}`
        );
        expect(created.data.name).toBe(backupName);
        expect(created.data.sourcePath).toBe(sourcePath);
        expect(created.data.destinationPath).toBe(destinationPath);
        configId = createdId;

        // Keep the run alive long enough to observe the live log card.
        await api.put(`/api/backups/${configId}`, { preBackupCommands: 'sleep 6' });

        // --- 4. Run now with a live log --------------------------------------
        await page.getByRole('button', { name: 'Run now', exact: true }).click();
        const viewLog = page.getByRole('link', { name: 'View log', exact: true }).first();
        await viewLog.waitFor({ state: 'visible', timeout: 30_000 });
        await viewLog.click();
        await page.waitForURL((url) => url.pathname.startsWith('/history/'), {
          timeout: 30_000,
        });
        runId = page.url().split('/').pop()!;
        await page.getByText('Live log', { exact: true }).waitFor({
          state: 'visible',
          timeout: 30_000,
        });
        const livePre = page.locator('pre').first();
        await waitFor(
          async () => {
            const text = await livePre.innerText().catch(() => '');
            return text.includes(`Starting backup: ${backupName}`) ? text : null;
          },
          { timeoutMs: 15_000, intervalMs: 200, label: 'live log to show the backup start' }
        );
        const finished = await waitFor(
          async () => {
            const entry = await api.getHistory(runId);
            return entry.status === 'success' || entry.status === 'failed' ? entry : null;
          },
          { timeoutMs: 120_000, intervalMs: 500, label: `backup run ${runId} to finish` }
        );
        expect(finished.status).toBe('success');
        expect(finished.logOutput ?? '').toContain('$ sleep 6');
        expect(finished.logOutput ?? '').toContain('Backup Transfer (rsync)');

        // --- 5. The run appears in History -----------------------------------
        await page.goto(`${BASE}/history`, { waitUntil: 'domcontentloaded' });
        const historyLink = page.getByRole('link', { name: backupName, exact: true });
        await historyLink.waitFor({ state: 'visible', timeout: 30_000 });
        expect(await historyLink.getAttribute('href')).toContain(`/history/${runId}`);
        await historyLink.click();
        await page.waitForURL((url) => url.pathname === `/history/${runId}`, {
          timeout: 30_000,
        });

        // --- 6. Restore from the dialog with confirmation --------------------
        const restoreTrigger = page.getByRole('button', { name: 'Restore path', exact: true });
        await restoreTrigger.waitFor({ state: 'visible', timeout: 30_000 });
        await restoreTrigger.click();
        const restoreDialog = page.getByRole('alertdialog');
        await restoreDialog.waitFor({ state: 'visible', timeout: 30_000 });
        expect(normalizeText(await restoreDialog.innerText())).toContain('Restore path tree?');
        const targetInput = restoreDialog.locator(`#restore-target-${runId}`);
        await targetInput.waitFor({ state: 'visible', timeout: 15_000 });
        await targetInput.fill(restoredPath);
        const retarget = restoreDialog
          .locator('label', { hasText: 'I understand this restores to' })
          .locator('input[type="checkbox"]');
        await retarget.waitFor({ state: 'visible', timeout: 15_000 });
        await retarget.check();
        await restoreDialog.getByRole('button', { name: 'Restore', exact: true }).click();
        await restoreDialog
          .getByText('Restore complete', { exact: false })
          .first()
          .waitFor({ state: 'visible', timeout: 90_000 });
        const doneText = normalizeText(await restoreDialog.innerText());
        expect(doneText).toContain('Restore complete');
        expect(doneText).toContain(restoredPath);
        await restoreDialog.getByRole('button', { name: 'Done', exact: true }).click();
        // The path backup's source is the ssh-a server, so the dialog defaults
        // to restoring onto that same host.
        expect(await readTextFile(SERVICES.sshA, `${restoredPath}/file.txt`)).toBe(
          'ui source file\n'
        );
        expect(await readTextFile(SERVICES.sshA, `${restoredPath}/sub/inner.txt`)).toBe(
          'ui nested file\n'
        );

        // --- 7. Restore test dialog shows the result --------------------------
        await page.goto(`${BASE}/backups/${configId}`, { waitUntil: 'domcontentloaded' });
        await page
          .getByRole('button', { name: 'Restore test', exact: true })
          .waitFor({ state: 'visible', timeout: 30_000 });
        await page.getByRole('button', { name: 'Restore test', exact: true }).click();
        const testDialog = page.getByRole('dialog');
        await testDialog.waitFor({ state: 'visible', timeout: 15_000 });
        expect(normalizeText(await testDialog.innerText())).toContain('Restore test');
        await testDialog.getByRole('button', { name: 'Run restore test', exact: true }).click();
        await testDialog
          .getByText('Restore test passed', { exact: true })
          .waitFor({ state: 'visible', timeout: 120_000 });
        const testText = normalizeText(await testDialog.innerText());
        expect(testText).toContain('Restore test passed');
        expect(testText).toMatch(/Path tree check|file/i);
        await testDialog.getByRole('button', { name: 'Close', exact: true }).click();
        await testDialog.waitFor({ state: 'detached', timeout: 15_000 });

        // --- 8. Settings saves a value ---------------------------------------
        await page.goto(`${BASE}/settings?tab=general`, { waitUntil: 'domcontentloaded' });
        const timezone = page.locator('#timezone');
        await timezone.waitFor({ state: 'visible', timeout: 30_000 });
        const currentTimezone = await timezone.inputValue();
        const nextTimezone =
          currentTimezone === 'Europe/Madrid' ? 'America/New_York' : 'Europe/Madrid';
        await timezone.selectOption(nextTimezone);
        await page.getByRole('button', { name: 'Save changes', exact: true }).click();
        await page
          .getByText('All changes saved', { exact: true })
          .waitFor({ state: 'visible', timeout: 15_000 });
        const settings = await api.get<Record<string, string>>('/api/settings');
        expect(settings.data.timezone).toBe(nextTimezone);

        // --- 9. No console errors, page errors or 5xx during the session -----
        expect(serverErrors, `5xx responses:\n${serverErrors.join('\n')}`).toEqual([]);
        expect(pageErrors, `page errors:\n${pageErrors.join('\n')}`).toEqual([]);
        expect(consoleErrors, `console errors:\n${consoleErrors.join('\n')}`).toEqual([]);

        // --- 10. Mobile-width pass over every navbar page ---------------------
        await page.setViewportSize({ width: 390, height: 844 });
        const navPages: Array<{ path: string; heading: string }> = [
          { path: '/', heading: 'Dashboard' },
          { path: '/connections', heading: 'Connections' },
          { path: '/backups', heading: 'Backup Configurations' },
          { path: '/history', heading: 'Backup History' },
          { path: '/status', heading: 'Status' },
          { path: '/settings', heading: 'Settings' },
        ];
        for (const item of navPages) {
          await page.goto(`${BASE}${item.path}`, { waitUntil: 'domcontentloaded' });
          await page
            .getByRole('heading', { name: item.heading, exact: true })
            .first()
            .waitFor({ state: 'visible', timeout: 30_000 });
          await page.waitForFunction(() => document.readyState === 'complete');
          const widths = await page.evaluate(() => ({
            doc: document.documentElement.scrollWidth,
            body: document.body.scrollWidth,
            viewport: document.documentElement.clientWidth,
          }));
          expect(
            widths.doc,
            `${item.path} horizontal overflow at 390px: doc=${widths.doc} body=${widths.body} viewport=${widths.viewport}`
          ).toBeLessThanOrEqual(widths.viewport + 1);
          expect(
            widths.body,
            `${item.path} body horizontal overflow at 390px: doc=${widths.doc} body=${widths.body} viewport=${widths.viewport}`
          ).toBeLessThanOrEqual(widths.viewport + 1);
        }
        expect(serverErrors, `5xx responses (including mobile pass):\n${serverErrors.join('\n')}`).toEqual([]);
        expect(pageErrors, `page errors (including mobile pass):\n${pageErrors.join('\n')}`).toEqual([]);
        expect(consoleErrors, `console errors (including mobile pass):\n${consoleErrors.join('\n')}`).toEqual([]);
      } catch (error) {
        await saveFailureScreenshot(page, 'ui-flows').catch(() => undefined);
        throw error;
      } finally {
        await context.close().catch(() => undefined);
      }
    },
    TEST_TIMEOUT_MS
  );
});
