/**
 * 185 — History download for instance backups and versioning defaults in the
 * new-backup form (real headless Chromium via the Playwright service).
 *
 * - A LazyBackup instance run in History shows a visible Download button and
 *   no Restore button; clicking Download really downloads a non-empty archive.
 * - /backups/new has versioning ticked by default and shows the "only one
 *   restore point" warning after unticking it.
 * - At 390px width the new-backup page (also with the warning shown) does not
 *   scroll sideways.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  connectBrowser,
  LB_BROWSER_URL,
  withLoggedInPage,
  type TestBrowser,
} from '../src/lib/browser';
import { SERVICES, execInService, shQuote } from '../src/lib/env';
import { LbClient } from '../src/lib/lb';
import {
  RUN_TIMEOUT_MS,
  instanceBackupInput,
  uniqueSuffix,
} from '../src/lib/local-semantics';

const TEST_TIMEOUT_MS = 300_000;
const WARNING_TEXT = 'You will have only one restore point';

let lb: LbClient;
let browser: TestBrowser;
let id = '';
let configId = '';
let destinationPath = '';
let runId = '';

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  id = uniqueSuffix();
  destinationPath = `/backups/ui-instance-download-${id}`;

  const config = await lb.createBackup(
    instanceBackupInput({
      name: `ui-instance-backup-${id}`,
      destinationPath,
    })
  );
  configId = config.id;
  const run = await lb.runBackupToCompletion(configId, { timeoutMs: RUN_TIMEOUT_MS });
  expect(run.status).toBe('success');
  expect(typeof run.artifactPath).toBe('string');
  runId = run.id;

  browser = await connectBrowser();
}, TEST_TIMEOUT_MS);

afterAll(async () => {
  if (browser) await browser.close().catch(() => undefined);
  if (configId) await lb.del(`/api/backups/${configId}`, { allowError: true }).catch(() => undefined);
  if (destinationPath) {
    await execInService(SERVICES.lb, `rm -rf ${shQuote(destinationPath)}`, {
      allowFailure: true,
    }).catch(() => undefined);
  }
}, 120_000);

describe('185 instance download UI and versioning defaults', () => {
  test(
    'instance run in History has Download and no Restore; Download delivers a non-empty archive',
    async () => {
      await withLoggedInPage(browser, 'instance-history-download', async (page) => {
        await page.goto(`${LB_BROWSER_URL}/history/${runId}`, {
          waitUntil: 'domcontentloaded',
        });
        const downloadLink = page.locator(`a[href="/api/history/${runId}/download"]`);
        await downloadLink.waitFor({ state: 'visible', timeout: 30_000 });
        expect(await downloadLink.isVisible()).toBe(true);
        expect((await downloadLink.innerText()).trim().length).toBeGreaterThan(0);

        // Instance backups are restored by hand: no restore action is offered.
        expect(await page.getByRole('button', { name: /^Restore/ }).count()).toBe(0);
        const note = page.getByText('Instance backups are restored by hand', {
          exact: false,
        });
        await note.first().waitFor({ state: 'visible', timeout: 15_000 });

        const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbt-185-'));
        try {
          const downloadPromise = page.waitForEvent('download', { timeout: 60_000 });
          await downloadLink.click();
          const download = await downloadPromise;
          expect(download.suggestedFilename()).toMatch(/\.tar\.gz(\.age)?$/);
          const savedPath = path.join(tmpDir, download.suggestedFilename());
          await download.saveAs(savedPath);
          const stat = await fs.stat(savedPath);
          expect(stat.size).toBeGreaterThan(0);
        } finally {
          await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
        }
      });
    },
    TEST_TIMEOUT_MS
  );

  test(
    'new-backup form ticks versioning by default, warns when unticked and does not overflow at 390px',
    async () => {
      await withLoggedInPage(browser, 'versioning-default-ui', async (page) => {
        const errors: string[] = [];
        page.on('pageerror', (error) => errors.push(`pageerror: ${String(error)}`));
        page.on('console', (message) => {
          if (message.type() === 'error') errors.push(`console: ${message.text()}`);
        });

        await page.goto(`${LB_BROWSER_URL}/backups/new`, {
          waitUntil: 'domcontentloaded',
        });
        const versioning = page.locator('#enableVersioning');
        await versioning.waitFor({ state: 'visible', timeout: 30_000 });
        expect(await versioning.isChecked()).toBe(true);
        expect(
          await page.getByText(WARNING_TEXT, { exact: false }).count(),
          'warning must not be shown while versioning is on'
        ).toBe(0);

        await versioning.uncheck();
        await page
          .getByText(WARNING_TEXT, { exact: false })
          .first()
          .waitFor({ state: 'visible', timeout: 15_000 });

        // Back to the default (checked) and check the required mobile width.
        await versioning.check();
        await page.setViewportSize({ width: 390, height: 844 });
        await page.goto(`${LB_BROWSER_URL}/backups/new`, {
          waitUntil: 'domcontentloaded',
        });
        await versioning.waitFor({ state: 'visible', timeout: 30_000 });
        await page.waitForFunction(() => document.readyState === 'complete');
        expect(await versioning.isChecked()).toBe(true);

        const assertNoOverflow = async (label: string) => {
          const widths = await page.evaluate(() => ({
            doc: document.documentElement.scrollWidth,
            body: document.body.scrollWidth,
            inner: window.innerWidth,
            client: document.documentElement.clientWidth,
          }));
          expect(
            widths.doc,
            `${label} horizontal overflow at 390px: ${JSON.stringify(widths)}`
          ).toBeLessThanOrEqual(widths.inner + 1);
          expect(
            widths.body,
            `${label} body horizontal overflow at 390px: ${JSON.stringify(widths)}`
          ).toBeLessThanOrEqual(widths.inner + 1);
        };

        await assertNoOverflow('new backup form');
        await versioning.uncheck();
        await page
          .getByText(WARNING_TEXT, { exact: false })
          .first()
          .waitFor({ state: 'visible', timeout: 15_000 });
        await assertNoOverflow('new backup form with versioning warning');
        expect(errors, errors.join('\n')).toEqual([]);
      });
    },
    TEST_TIMEOUT_MS
  );
});
