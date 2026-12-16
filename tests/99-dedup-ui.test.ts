/**
 * Deduplicated storage (`enableDedup`) UI in a real browser.
 *
 * Scenario 99 drives the real LazyBackup UI in headless Chromium (running in
 * the `playwright` compose service) against the main `lb` instance:
 * 1. `/backups/new`: dedup checkbox + hint, the local/SSH mirror hint, checking
 *    dedup hides `#deleteExtraneous` and forces it off, and choosing the
 *    LazyBackup instance source disables dedup with the "Not available…" text.
 * 2. Edit via UI: a path backup created through the API with dedup off (and
 *    deleteExtraneous on) is opened at `/backups/<id>/edit`, dedup is checked
 *    and saved; the API then returns `enableDedup: true` and
 *    `deleteExtraneous: false`.
 * 3. Backup detail shows "Storage: Deduplicated (chunks)".
 * 4. History detail of a real waiting dedup Bro run (LazyBro stopped) shows
 *    "N of M files delivered" with M >= 3, then after LazyBro syncs and the
 *    page reloads it shows "Stored on <friend>'s LazyBro.".
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  connectBrowser,
  detailFieldValue,
  LB_BROWSER_URL,
  normalizeText,
  withLoggedInPage,
  type TestBrowser,
} from '../src/lib/browser';
import {
  ensureAgeVault,
  peerBackupInput,
  uniqueSuffix,
  type PeerInfo,
} from '../src/lib/bro';
import { localPathDedupInput, type DedupHistoryEntry } from '../src/lib/dedup';
import { RUN_TIMEOUT_MS, localPathBackupInput } from '../src/lib/local-semantics';
import {
  ensureLazyBroStarted,
  pairLazyBro,
  startLazyBro,
  stopLazyBro,
  waitForLazyBroDelivery,
  withLazyBroLock,
} from '../src/lib/lazybro';
import { SERVICES } from '../src/lib/env';
import { createDataset, writeTextFile } from '../src/lib/fixtures';
import { LbClient } from '../src/lib/lb';

const TEST_TIMEOUT_MS = 300_000;
const RESTORE_WAIT_MS = 180_000;

const DEDUP_LABEL_TEXT =
  'Deduplicate storage ' +
  'Stores only the blocks that changed between runs in .lazybackup-chunks/. ' +
  'Folder backups become a single .tar.gz archive, not a browsable mirror at the destination.';
const MIRROR_HINT_TEXT =
  'For folders on local or SSH destinations the standard mirror (hard-linked versions) ' +
  'is usually better: browsable and deduplicated per file.';
const INSTANCE_DEDUP_HINT = 'Not available for LazyBackup instance backups.';

let lb: LbClient;
let browser: TestBrowser;
let lazyPeer: PeerInfo;
const createdConfigs: string[] = [];

async function deleteCreatedConfigs(): Promise<void> {
  for (const configId of createdConfigs) {
    await lb.del(`/api/backups/${configId}`, { allowError: true }).catch(() => undefined);
  }
}

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  await ensureAgeVault(lb);
  lazyPeer = await withLazyBroLock(async () => {
    await ensureLazyBroStarted();
    return pairLazyBro(lb);
  });
  browser = await connectBrowser();
}, 180_000);

afterAll(async () => {
  if (browser) await browser.close();
  await deleteCreatedConfigs();
  await withLazyBroLock(() => ensureLazyBroStarted()).catch(() => undefined);
}, 120_000);

type BackupFlags = {
  id: string;
  enableDedup?: boolean;
  deleteExtraneous?: boolean;
  sourcePath?: string;
  destinationPath?: string;
};

async function getBackup(configId: string): Promise<BackupFlags> {
  return (await lb.get<BackupFlags>(`/api/backups/${configId}`)).data;
}

describe('99 dedup UI', () => {
  test(
    'new backup form: dedup hint, mirror hint, deleteExtraneous toggle, instance disable',
    async () => {
      await withLoggedInPage(browser, 'new-backup-form', async (page) => {
        await page.goto(`${LB_BROWSER_URL}/backups/new`, { waitUntil: 'domcontentloaded' });
        const dedup = page.locator('#enableDedup');
        await dedup.waitFor({ state: 'visible', timeout: 30_000 });

        // Pick a local path source (the form defaults to a server source).
        await page.locator('#from-local').click();
        await page.locator('#from-path').waitFor({ state: 'visible', timeout: 15_000 });
        expect(await page.locator('#from-source-type').inputValue()).toBe('path');

        // Dedup checkbox + full hint.
        expect(await dedup.isChecked()).toBe(false);
        const dedupLabel = page.locator('label[for="enableDedup"]');
        const labelText = normalizeText(await dedupLabel.innerText());
        expect(labelText).toContain(DEDUP_LABEL_TEXT);

        // Mirror hint for path + local destination.
        const mirrorHint = page.locator('p', {
          hasText: 'For folders on local or SSH destinations the standard mirror',
        });
        await mirrorHint.first().waitFor({ state: 'visible', timeout: 15_000 });
        expect(normalizeText(await mirrorHint.first().innerText())).toBe(MIRROR_HINT_TEXT);

        // Checking dedup hides `#deleteExtraneous` ...
        const deleteExtraneous = page.locator('#deleteExtraneous');
        await deleteExtraneous.waitFor({ state: 'visible', timeout: 15_000 });
        await deleteExtraneous.check();
        expect(await deleteExtraneous.isChecked()).toBe(true);
        await dedup.check();
        await deleteExtraneous.waitFor({ state: 'detached', timeout: 10_000 });
        expect(await page.locator('#deleteExtraneous').count()).toBe(0);

        // ... and forces it off: unchecking dedup brings it back unchecked.
        await dedup.uncheck();
        await page.locator('#deleteExtraneous').waitFor({ state: 'visible', timeout: 10_000 });
        expect(await page.locator('#deleteExtraneous').isChecked()).toBe(false);

        // LazyBackup instance source disables the checkbox with the reason text.
        await page.locator('#from-source-type').selectOption('lazybackup_instance');
        await page.waitForFunction(
          () => {
            const el = document.querySelector('#enableDedup') as HTMLInputElement | null;
            return Boolean(el?.disabled);
          },
          undefined,
          { timeout: 15_000 }
        );
        expect(await dedup.isDisabled()).toBe(true);
        expect(await dedup.isChecked()).toBe(false);
        const instanceLabel = normalizeText(await dedupLabel.innerText());
        expect(instanceLabel).toContain('Deduplicate storage');
        expect(instanceLabel).toContain(INSTANCE_DEDUP_HINT);
        expect(instanceLabel).not.toContain('Stores only the blocks that changed');
      });
    },
    TEST_TIMEOUT_MS
  );

  test(
    'edit form: check dedup and save through the UI; API stores enableDedup true, deleteExtraneous false',
    async () => {
      const id = uniqueSuffix();
      const configName = `ui-dedup-edit-${id}`;
      const source = `/data/ui-dedup-edit-src-${id}`;
      const destination = `/backups/ui-dedup-edit-dest-${id}`;
      await writeTextFile(SERVICES.lb, `${source}/notes.txt`, 'ui edit source\n');

      const created = await lb.createBackup({
        ...localPathBackupInput({
          name: configName,
          sourcePath: source,
          destinationPath: destination,
          deleteExtraneous: true,
        }),
        enableDedup: false,
      });
      createdConfigs.push(created.id);
      const before = await getBackup(created.id);
      expect(before.enableDedup).toBe(false);
      expect(before.deleteExtraneous).toBe(true);

      await withLoggedInPage(browser, 'edit-backup', async (page) => {
        await page.goto(`${LB_BROWSER_URL}/backups/${created.id}/edit`, {
          waitUntil: 'domcontentloaded',
        });
        await page.waitForFunction(
          (expected) => {
            const el = document.querySelector('#name') as HTMLInputElement | null;
            return el?.value === expected;
          },
          configName,
          { timeout: 30_000 }
        );
        const dedup = page.locator('#enableDedup');
        await dedup.waitFor({ state: 'visible', timeout: 15_000 });
        expect(await dedup.isChecked()).toBe(false);
        // Initial `deleteExtraneous` is on, so the checkbox is rendered.
        const deleteExtraneous = page.locator('#deleteExtraneous');
        await deleteExtraneous.waitFor({ state: 'visible', timeout: 15_000 });
        expect(await deleteExtraneous.isChecked()).toBe(true);

        await dedup.check();
        await page.locator('#deleteExtraneous').waitFor({ state: 'detached', timeout: 10_000 });
        const save = page.getByRole('button', { name: 'Save changes', exact: true });
        await Promise.all([
          page.waitForURL((url) => url.pathname === `/backups/${created.id}`, {
            timeout: 30_000,
          }),
          save.click(),
        ]);
      });

      const after = await getBackup(created.id);
      expect(after.enableDedup).toBe(true);
      expect(after.deleteExtraneous).toBe(false);
      expect(after.sourcePath).toBe(source);
      expect(after.destinationPath).toBe(destination);
    },
    TEST_TIMEOUT_MS
  );

  test(
    'backup detail shows Storage: Deduplicated (chunks)',
    async () => {
      const id = uniqueSuffix();
      const config = await lb.createBackup(
        localPathDedupInput({
          name: `ui-dedup-detail-${id}`,
          sourcePath: `/data/ui-dedup-detail-src-${id}`,
          destinationPath: `/backups/ui-dedup-detail-dest-${id}`,
        })
      );
      createdConfigs.push(config.id);

      await withLoggedInPage(browser, 'backup-detail', async (page) => {
        await page.goto(`${LB_BROWSER_URL}/backups/${config.id}`, {
          waitUntil: 'domcontentloaded',
        });
        expect(await detailFieldValue(page, 'Storage')).toBe('Deduplicated (chunks)');
      });
    },
    TEST_TIMEOUT_MS
  );

  test(
    'history detail: waiting dedup run shows N of M files delivered, then stored after LazyBro sync',
    async () => {
      const id = uniqueSuffix();
      const configName = `ui-dedup-history-${id}`;
      const source = `/data/ui-dedup-history-src-${id}`;
      const prefix = `ui-dedup-history-${id}`;
      await createDataset(SERVICES.lb, source);
      const config = await lb.createBackup({
        ...peerBackupInput({
          name: configName,
          sourcePath: source,
          destinationPath: prefix,
          destinationPeerId: lazyPeer.id,
          versioning: true,
          versionsToKeep: 2,
        }),
        enableDedup: true,
      });
      createdConfigs.push(config.id);

      await withLazyBroLock(async () => {
        try {
          await stopLazyBro();
          const run = (await lb.runBackupToCompletion(config.id, {
            timeoutMs: RUN_TIMEOUT_MS,
            intervalMs: 100,
          })) as unknown as DedupHistoryEntry;
          expect(run.status).toBe('success');
          expect(run.logOutput ?? '').toContain('Deduplicated storage:');
          expect(run.mailboxPending).toBe(true);
          expect(run.deliveryState).toBe('waiting');
          expect(run.deliveryProgress).toBeTruthy();
          const progress = run.deliveryProgress!;
          expect(progress.delivered).toBeLessThan(progress.total);
          expect(progress.total).toBeGreaterThanOrEqual(3);
          expect(
            run.artifactPath?.startsWith(`peer://${lazyPeer.id}/`),
            `expected artifact on LazyBro peer ${lazyPeer.id}, got ${String(run.artifactPath)}`
          ).toBe(true);
          expect(run.artifactPath?.endsWith('.chunks.json')).toBe(true);
          const progressText = `${progress.delivered} of ${progress.total} files delivered`;
          const waitingText = `Waiting for ${lazyPeer.name}'s LazyBro`;
          const storedText = `Stored on ${lazyPeer.name}'s LazyBro.`;

          await withLoggedInPage(browser, 'history-delivery', async (page) => {
            await page.goto(`${LB_BROWSER_URL}/history/${run.id}`, {
              waitUntil: 'domcontentloaded',
            });
            await page
              .getByText(progressText, { exact: false })
              .first()
              .waitFor({ state: 'visible', timeout: 30_000 });
            await page
              .getByText(waitingText, { exact: false })
              .first()
              .waitFor({ state: 'visible', timeout: 15_000 });

            await startLazyBro();
            const delivered = await waitForLazyBroDelivery({
              client: lb,
              historyId: run.id,
              timeoutMs: RESTORE_WAIT_MS,
            });
            expect(delivered.mailboxPending).toBe(false);
            expect(delivered.deliveryState).toBe('stored');

            await page.reload({ waitUntil: 'domcontentloaded' });
            await page
              .getByText(storedText, { exact: true })
              .first()
              .waitFor({ state: 'visible', timeout: 30_000 });
            expect(await page.getByText(progressText, { exact: false }).count()).toBe(0);
            expect(await page.getByText(waitingText, { exact: false }).count()).toBe(0);
          });
        } finally {
          await ensureLazyBroStarted().catch(() => undefined);
        }
      });
    },
    TEST_TIMEOUT_MS
  );
});
