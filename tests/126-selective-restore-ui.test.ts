/**
 * 126 — Browse files and selective restore in the real UI (headless Chromium).
 *
 * History detail → Browse files → enter `sub/` → search `deep` → select
 * `sub/nested/deep.txt` → Restore selected… → choose a target path and confirm.
 * The restored file matches the source, unselected files are not restored,
 * and the existing target root/parent metadata and neighbours stay intact.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  connectBrowser,
  LB_BROWSER_URL,
  normalizeText,
  withLoggedInPage,
  type TestBrowser,
} from '../src/lib/browser';
import { SERVICES, execInService, shQuote } from '../src/lib/env';
import { LbClient } from '../src/lib/lb';
import {
  localPathBackupInput,
  RUN_TIMEOUT_MS,
  TEST_TIMEOUT_MS,
  uniqueSuffix,
} from '../src/lib/local-semantics';
import {
  SELECTIVE_CONTENT,
  createSelectiveSource,
  pathExistsInService,
  prepareTargetFixture,
  readFileInService,
  statPath,
} from '../src/lib/selective';

let lb: LbClient;
let browser: TestBrowser;
const configIds: string[] = [];
const cleanupDirs: Array<{ service: string; path: string }> = [];

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  browser = await connectBrowser();
}, 180_000);

afterAll(async () => {
  if (browser) await browser.close();
  for (const configId of configIds) {
    await lb.del(`/api/backups/${configId}`, { allowError: true }).catch(() => undefined);
  }
  for (const dir of cleanupDirs) {
    await execInService(dir.service, `rm -rf ${shQuote(dir.path)}`, {
      allowFailure: true,
    }).catch(() => undefined);
  }
}, TEST_TIMEOUT_MS);

describe('126 selective restore UI', () => {
  test(
    'B8: Browse files, enter a folder, search, select a file and restore it',
    async () => {
      const id = uniqueSuffix();
      const source = `/data/ui-sel-src-${id}`;
      const destination = `/backups/ui-sel-dst-${id}`;
      const targetParent = `/data/ui-sel-target-${id}`;
      cleanupDirs.push(
        { service: SERVICES.lb, path: source },
        { service: SERVICES.lb, path: destination },
        { service: SERVICES.lb, path: targetParent }
      );
      await createSelectiveSource(SERVICES.lb, source);
      const config = await lb.createBackup(
        localPathBackupInput({
          name: `ui-sel-${id}`,
          sourcePath: source,
          destinationPath: destination,
        })
      );
      configIds.push(config.id);
      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');

      const meta = await prepareTargetFixture(SERVICES.lb, targetParent);

      await withLoggedInPage(browser, 'selective-restore', async (page) => {
        await page.goto(`${LB_BROWSER_URL}/history/${run.id}`, {
          waitUntil: 'domcontentloaded',
        });
        const browse = page.getByRole('button', { name: 'Browse files', exact: true });
        await browse.waitFor({ state: 'visible', timeout: 30_000 });
        await browse.click();

        const dialog = page.getByRole('dialog');
        await dialog.waitFor({ state: 'visible', timeout: 15_000 });
        const title = normalizeText(
          await dialog.locator('[data-slot="dialog-title"]').innerText()
        );
        expect(title).toBe('Browse backup files');

        await dialog.getByText('notes.txt', { exact: true }).first().waitFor({
          state: 'visible',
          timeout: 30_000,
        });
        const subFolder = dialog.getByRole('button', { name: 'sub/', exact: true });
        await subFolder.waitFor({ state: 'visible', timeout: 15_000 });
        await subFolder.click();

        await dialog.getByText('keep.txt', { exact: true }).first().waitFor({
          state: 'visible',
          timeout: 15_000,
        });
        await dialog.getByRole('button', { name: 'nested/', exact: true }).waitFor({
          state: 'visible',
          timeout: 15_000,
        });

        const search = dialog.getByLabel('Search files');
        await search.fill('deep');
        await dialog.getByText('deep.txt', { exact: true }).first().waitFor({
          state: 'visible',
          timeout: 15_000,
        });
        await dialog.getByText('sub/nested/deep.txt', { exact: true }).first().waitFor({
          state: 'visible',
          timeout: 15_000,
        });
        const checkbox = dialog.locator('input[aria-label="Select sub/nested/deep.txt"]');
        await checkbox.waitFor({ state: 'visible', timeout: 15_000 });
        await checkbox.check();
        await dialog.getByText('1 selected', { exact: true }).waitFor({
          state: 'visible',
          timeout: 10_000,
        });

        await dialog.getByRole('button', { name: 'Restore selected…', exact: true }).click();
        const restoreDialog = page.getByRole('alertdialog');
        await restoreDialog.waitFor({ state: 'visible', timeout: 15_000 });
        const restoreText = normalizeText(await restoreDialog.innerText());
        expect(restoreText).toContain('Restore selected files?');
        expect(restoreText).toContain('Selected files (1)');
        expect(restoreText).toContain('sub/nested/deep.txt');

        const targetInput = restoreDialog.locator(`#restore-target-${run.id}`);
        await targetInput.waitFor({ state: 'visible', timeout: 10_000 });
        await targetInput.fill(meta.root);

        const retarget = restoreDialog
          .locator('label', { hasText: 'I understand this restores to' })
          .locator('input[type="checkbox"]');
        await retarget.waitFor({ state: 'visible', timeout: 10_000 });
        await retarget.check();

        await restoreDialog.getByRole('button', { name: 'Restore', exact: true }).click();
        await restoreDialog
          .getByText('Restore complete', { exact: false })
          .first()
          .waitFor({ state: 'visible', timeout: 90_000 });
        const doneText = normalizeText(await restoreDialog.innerText());
        expect(doneText).toContain('Restore complete');
        expect(doneText).toContain(meta.root);
        await restoreDialog.getByRole('button', { name: 'Done', exact: true }).click();
      });

      // Restored file content + metadata, unselected files absent, neighbours
      // and root/parent metadata intact.
      const restoredFile = `${meta.root}/sub/nested/deep.txt`;
      expect(await pathExistsInService(SERVICES.lb, restoredFile)).toBe(true);
      expect(await readFileInService(SERVICES.lb, restoredFile)).toBe(SELECTIVE_CONTENT.deep);
      expect(await pathExistsInService(SERVICES.lb, `${meta.root}/notes.txt`)).toBe(false);
      expect(await pathExistsInService(SERVICES.lb, `${meta.root}/sub/nested/extra.txt`)).toBe(false);
      const restoredStat = await statPath(SERVICES.lb, restoredFile);
      expect(restoredStat.mode).toBe('644');
      const rootStat = await statPath(SERVICES.lb, meta.root);
      expect(`${rootStat.mode} ${rootStat.mtime}`).toBe(`${meta.rootMode} ${meta.rootMtime}`);
      const subStat = await statPath(SERVICES.lb, `${meta.root}/sub`);
      expect(`${subStat.mode} ${subStat.mtime}`).toBe(`${meta.subMode} ${meta.subMtime}`);
      expect(await readFileInService(SERVICES.lb, `${meta.root}/preexisting.txt`)).toBe(
        meta.preexistingContent
      );
      expect(await readFileInService(SERVICES.lb, `${meta.root}/other.txt`)).toBe(
        meta.otherContent
      );
    },
    TEST_TIMEOUT_MS
  );
});
