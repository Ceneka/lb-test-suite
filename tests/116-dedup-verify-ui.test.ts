/**
 * 116 — verify/repair in the real browser UI (headless Chromium).
 *
 * A deduplicated local backup has a damaged run-2 pack. On `/backups/:id`:
 * - the Verify dialog's Deep check reports problems ("Pack is damaged", the
 *   issue count) and exposes the Repair action;
 * - Repair asks for confirmation ("Repair this storage?") before starting;
 * - after confirming, the dialog reports the finished repair;
 * - History shows the `Damaged` badge on the affected run only, and the run's
 *   detail page shows the "Damaged backup data" alert linking back to the
 *   backup.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { normalizeText, connectBrowser, LB_BROWSER_URL, withLoggedInPage, type TestBrowser } from '../src/lib/browser';
import { localPathDedupInput, readChunkManifest, writeRandomFile } from '../src/lib/dedup';
import { corruptPackChunk, getHistoryWithDamage } from '../src/lib/dedup-verify';
import { SERVICES, execInService, shQuote } from '../src/lib/env';
import { manifest } from '../src/lib/fixtures';
import { LbClient } from '../src/lib/lb';
import {
  artifactPathOf,
  RUN_TIMEOUT_MS,
  TEST_TIMEOUT_MS,
  uniqueSuffix,
} from '../src/lib/local-semantics';

let lb: LbClient;
let browser: TestBrowser;
const configIds: string[] = [];
const cleanupPaths: string[] = [];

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
  for (const target of cleanupPaths) {
    await execInService(SERVICES.lb, `rm -rf ${shQuote(target)}`, { allowFailure: true }).catch(
      () => undefined
    );
  }
}, TEST_TIMEOUT_MS);

describe('116 dedup verify/repair UI', () => {
  test(
    'Verify dialog detects damage, Repair requires confirmation, History shows Damaged',
    async () => {
      const id = uniqueSuffix();
      const source = `/data/dv-ui-src-${id}`;
      const destination = `/backups/dv-ui-dst-${id}`;
      const configName = `dv-ui-${id}`;
      cleanupPaths.push(source, destination);

      await writeRandomFile(SERVICES.lb, `${source}/base.bin`, 512 * 1024);
      const config = await lb.createBackup(
        localPathDedupInput({
          name: configName,
          sourcePath: source,
          destinationPath: destination,
          enableVersioning: true,
          versionsToKeep: 10,
        })
      );
      configIds.push(config.id);

      const run1 = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run1.status).toBe('success');
      const artifact1 = artifactPathOf(run1);
      const manifest1 = await readChunkManifest(SERVICES.lb, artifact1);

      await writeRandomFile(SERVICES.lb, `${source}/persist.bin`, 1024 * 1024);
      const run2 = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run2.status).toBe('success');
      const artifact2 = artifactPathOf(run2);
      const manifest2 = await readChunkManifest(SERVICES.lb, artifact2);
      const addedPacks = manifest2.packs.filter((packId) => !manifest1.packs.includes(packId));
      expect(addedPacks).toHaveLength(1);
      await corruptPackChunk(SERVICES.lb, destination, addedPacks[0]!);

      await withLoggedInPage(browser, 'verify-repair', async (page) => {
        await page.goto(`${LB_BROWSER_URL}/backups/${config.id}`, {
          waitUntil: 'domcontentloaded',
        });
        const openVerify = page.getByRole('button', { name: 'Verify', exact: true });
        await openVerify.waitFor({ state: 'visible', timeout: 30_000 });
        await openVerify.click();

        const dialog = page.getByRole('dialog');
        await dialog.waitFor({ state: 'visible', timeout: 15_000 });
        const title = normalizeText(await dialog.locator('[data-slot="dialog-title"]').innerText());
        expect(title).toBe('Verify deduplicated storage');

        const deep = dialog.getByRole('button', { name: 'Deep check', exact: true });
        await deep.waitFor({ state: 'visible', timeout: 15_000 });
        await deep.click();

        // Deep check finishes and shows the problem + its plain-language label.
        await dialog
          .getByText(/Found \d+ problems?/)
          .first()
          .waitFor({ state: 'visible', timeout: 90_000 });
        await dialog
          .getByText('Pack is damaged', { exact: true })
          .first()
          .waitFor({ state: 'visible', timeout: 15_000 });
        await dialog
          .getByText(/Errors \(\d+\)/)
          .first()
          .waitFor({ state: 'visible', timeout: 15_000 });
        expect(
          normalizeText(await dialog.getByText('Pack is damaged', { exact: true }).first().innerText())
        ).toBe('Pack is damaged');

        // Repair opens a confirmation step before starting.
        const repairButton = dialog.getByRole('button', { name: 'Repair', exact: true });
        await repairButton.waitFor({ state: 'visible', timeout: 15_000 });
        await repairButton.click();
        const confirmation = page
          .getByRole('alert')
          .filter({ hasText: 'Repair this storage?' });
        await confirmation.waitFor({ state: 'visible', timeout: 15_000 });
        const confirmationText = normalizeText(await confirmation.innerText());
        expect(confirmationText).toContain('Repair this storage?');
        expect(confirmationText).toContain('Healthy chunks are kept.');
        await confirmation
          .getByRole('button', { name: 'Cancel', exact: true })
          .waitFor({ state: 'visible', timeout: 10_000 });

        await confirmation.getByRole('button', { name: 'Repair', exact: true }).click();

        // Repair runs to completion and the dialog reports retired items.
        await dialog
          .getByText(/Repair finished/)
          .first()
          .waitFor({ state: 'visible', timeout: 90_000 });
        // The live log says "pack(s) retired" before the result is shown.
        await dialog
          .getByText(/\d+ packs? retired/)
          .first()
          .waitFor({ state: 'visible', timeout: 15_000 });
        const repairText = normalizeText(await dialog.innerText());
        expect(repairText).toContain('Repair finished');
        expect(repairText).toMatch(/\d+ packs? retired/);

        // History list: only the affected run carries the Damaged badge.
        await page.goto(`${LB_BROWSER_URL}/history?configId=${config.id}`, {
          waitUntil: 'domcontentloaded',
        });
        // The list renders a mobile card and a desktop table; only one is
        // visible at the 1280px viewport.
        const badges = page.getByText('Damaged', { exact: true }).filter({ visible: true });
        await badges.first().waitFor({ state: 'visible', timeout: 30_000 });
        expect(await badges.count()).toBe(1);

        // History detail: damage alert with a link back to the backup.
        await page.goto(`${LB_BROWSER_URL}/history/${run2.id}`, {
          waitUntil: 'domcontentloaded',
        });
        const damageAlert = page.locator('[data-testid="artifact-damage-alert"]');
        await damageAlert.waitFor({ state: 'visible', timeout: 30_000 });
        const alertText = normalizeText(await damageAlert.innerText());
        expect(alertText).toContain('Damaged backup data');
        expect(alertText).toContain('Open backup');
        const damage = await getHistoryWithDamage(lb, run2.id);
        expect(damage.artifactDamage, 'run 2 must still be marked damaged after repair').not.toBeNull();
        const healthy = await getHistoryWithDamage(lb, run1.id);
        expect(healthy.artifactDamage ?? null).toBeNull();
      });
    },
    TEST_TIMEOUT_MS
  );
});
