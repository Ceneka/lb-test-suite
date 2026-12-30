/**
 * 171 — backups list grouping/view, Browse files on the backup page, replaced
 * run link and the "Only some folders" create-form field, in a real browser.
 *
 * Seeds ~8 backups across two servers (ssh-a, ssh-b) and this host: an active
 * parent with an enabled linked copy, a second active backup on the first
 * server, a paused backup and a failed backup on the second server, two
 * deduplicated local backups and a local backup run twice (its first run is
 * replaced by the second).
 *
 * Covers:
 * - default list (no group headers, cards);
 * - Group by Source, copy sits right after its parent, group summary badges,
 *   Group by Destination option;
 * - List view, collapsing a group, preferences persisted in
 *   localStorage (`lazybackup.backupsList`) across reload, search expanding a
 *   collapsed group;
 * - Browse files on a deduplicated backup's page lists that run's files;
 * - a replaced history run shows "This backup is no longer available: Replaced
 *   by a newer run" and links to the latest available run;
 * - create form: "Only some folders…" reveals the textarea and saves.
 *
 * Screenshots (both 1280x900 and 390x844) are written only when
 * LBT_UI_SHOTS_DIR is set; the 390px horizontal-overflow check always runs.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { Locator, Page } from 'playwright-core';
import { waitFor } from '../src/lib/auth-notify';
import {
  connectBrowser,
  detailFieldValue,
  LB_BROWSER_URL,
  normalizeText,
  withLoggedInPage,
  type TestBrowser,
} from '../src/lib/browser';
import { localPathDedupInput } from '../src/lib/dedup';
import { SERVICES } from '../src/lib/env';
import { writeTextFile } from '../src/lib/fixtures';
import { LbClient, type HistoryEntry } from '../src/lib/lb';
import { localPathBackupInput } from '../src/lib/local-semantics';
import {
  createRootServer,
  pathBackupInput,
  RUN_TIMEOUT_MS,
  TEST_TIMEOUT_MS,
  uniqueSuffix,
  waitForRunOutcome,
  type RootServer,
} from '../src/lib/server-paths';

const SHOTS_DIR = process.env.LBT_UI_SHOTS_DIR?.trim() || '';
const PREFS_KEY = 'lazybackup.backupsList';

type SeededBackup = { id: string; name: string };

let lb: LbClient;
let browser: TestBrowser;
let id = '';
let serverA: RootServer;
let serverB: RootServer;
let formSource = '';
let parentA: SeededBackup;
let copyA: SeededBackup;
let secondA: SeededBackup;
let pausedB: SeededBackup;
let failedB: SeededBackup;
let dedup1: SeededBackup;
let dedup2: SeededBackup;
let replaced: SeededBackup;
let replacedFirstRunId = '';
let replacedSecondRunId = '';
const configIds: string[] = [];

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function historyForConfig(configId: string): Promise<HistoryEntry[]> {
  const res = await lb.get<{ history: HistoryEntry[] }>(
    `/api/history?configId=${encodeURIComponent(configId)}&limit=20`
  );
  return res.data.history;
}

async function waitForCopyRun(copyId: string, parentRunId: string): Promise<HistoryEntry> {
  const row = await waitFor(
    async () => {
      const rows = await historyForConfig(copyId);
      return rows.find((entry) => entry.status === 'success' || entry.status === 'failed') ?? null;
    },
    { timeoutMs: RUN_TIMEOUT_MS, intervalMs: 500, label: 'linked copy run' }
  );
  const detail = await lb.getHistory(row.id);
  expect(detail.status, detail.logOutput ?? '(empty)').toBe('success');
  const raw = detail.configSnapshot;
  const snapshot = (typeof raw === 'string' ? JSON.parse(raw) : raw ?? {}) as {
    parentHistoryId?: string;
  };
  expect(snapshot.parentHistoryId).toBe(parentRunId);
  return detail;
}

async function settle(page: Page): Promise<void> {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      })
  );
}

/**
 * Capture a state at 1280x900 and 390x844 (when LBT_UI_SHOTS_DIR is set) and
 * always assert the page does not overflow horizontally at 390px.
 */
async function captureState(
  page: Page,
  name: string,
  scrollTo?: () => Locator
): Promise<void> {
  const sizes = [
    { width: 1280, height: 900, label: '1280x900' },
    { width: 390, height: 844, label: '390x844' },
  ];
  for (const size of sizes) {
    await page.setViewportSize({ width: size.width, height: size.height });
    // Let responsive layout/animations finish (a resized open dialog keeps its
    // old geometry for a moment before snapping to the phone full-screen box).
    await page.waitForTimeout(300);
    await settle(page);
    if (scrollTo) {
      await scrollTo().scrollIntoViewIfNeeded().catch(() => undefined);
      await page.waitForTimeout(100);
      await settle(page);
    }
    if (size.width === 390) {
      const widths = await page.evaluate(() => ({
        doc: document.documentElement.scrollWidth,
        body: document.body.scrollWidth,
        inner: window.innerWidth,
        client: document.documentElement.clientWidth,
      }));
      expect(
        widths.doc,
        `${name} horizontal overflow at 390px: ${JSON.stringify(widths)}`
      ).toBeLessThanOrEqual(widths.inner);
      expect(
        widths.body,
        `${name} body horizontal overflow at 390px: ${JSON.stringify(widths)}`
      ).toBeLessThanOrEqual(widths.inner);
    }
    if (SHOTS_DIR) {
      await fs.mkdir(SHOTS_DIR, { recursive: true });
      await page.screenshot({
        path: path.join(SHOTS_DIR, `${name}-${size.label}.png`),
        fullPage: false,
      });
    }
  }
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.waitForTimeout(300);
  await settle(page);
  if (scrollTo) {
    await scrollTo().scrollIntoViewIfNeeded().catch(() => undefined);
    await page.waitForTimeout(100);
    await settle(page);
  }
}

beforeAll(async () => {
  id = uniqueSuffix();
  lb = await LbClient.create('lb');
  await lb.bootstrap();

  serverA = await createRootServer(lb, SERVICES.sshA, 'ui-list-a');
  serverB = await createRootServer(lb, SERVICES.sshB, 'ui-list-b');

  const srcA = `/data/ui-list-a-${id}`;
  const srcA2 = `/data/ui-list-a2-${id}`;
  const srcB = `/data/ui-list-b-${id}`;
  const srcMissing = `/data/ui-list-missing-${id}`;
  const srcDedup1 = `/data/ui-list-dedup1-${id}`;
  const srcDedup2 = `/data/ui-list-dedup2-${id}`;
  const srcReplaced = `/data/ui-list-replaced-${id}`;
  formSource = `/data/ui-list-form-${id}`;

  await writeTextFile(SERVICES.sshA, `${srcA}/file-a.txt`, 'source a\n');
  await writeTextFile(SERVICES.sshA, `${srcA2}/file-a2.txt`, 'source a2\n');
  await writeTextFile(SERVICES.sshB, `${srcB}/file-b.txt`, 'source b\n');
  await writeTextFile(SERVICES.lb, `${srcDedup1}/notes.txt`, 'dedup one\n');
  await writeTextFile(SERVICES.lb, `${srcDedup1}/sub/inner.txt`, 'inner\n');
  await writeTextFile(SERVICES.lb, `${srcDedup2}/second.txt`, 'dedup two\n');
  await writeTextFile(SERVICES.lb, `${srcReplaced}/version.txt`, 'v1\n');
  await writeTextFile(SERVICES.lb, `${formSource}/files/a.txt`, 'form a\n');
  await writeTextFile(SERVICES.lb, `${formSource}/public/b.txt`, 'form b\n');
  await writeTextFile(SERVICES.lb, `${formSource}/other/c.txt`, 'form c\n');

  // Parent + enabled linked copy (the copy has no source of its own).
  parentA = await lb.createBackup({
    ...pathBackupInput({
      name: `list-parent-a-${id}`,
      sourceKind: 'server',
      serverId: serverA.serverId,
      sourcePath: srcA,
      destinationKind: 'local',
      destinationPath: `/backups/ui-list-parent-${id}`,
    }),
    enabled: true,
  });
  configIds.push(parentA.id);

  copyA = await lb.createBackup({
    name: `list-copy-a-${id}`,
    copyOfConfigId: parentA.id,
    destinationKind: 'local',
    destinationPath: `/backups/ui-list-copy-${id}`,
    schedule: '0 3 * * *',
    enabled: true,
    enableEncryption: false,
    enableVersioning: false,
    enableFileRetention: false,
  });
  configIds.push(copyA.id);

  secondA = await lb.createBackup({
    ...pathBackupInput({
      name: `list-second-a-${id}`,
      sourceKind: 'server',
      serverId: serverA.serverId,
      sourcePath: srcA2,
      destinationKind: 'local',
      destinationPath: `/backups/ui-list-second-a-${id}`,
    }),
    enabled: true,
  });
  configIds.push(secondA.id);

  pausedB = await lb.createBackup({
    ...pathBackupInput({
      name: `list-paused-b-${id}`,
      sourceKind: 'server',
      serverId: serverB.serverId,
      sourcePath: srcB,
      destinationKind: 'local',
      destinationPath: `/backups/ui-list-paused-b-${id}`,
    }),
    enabled: false,
  });
  configIds.push(pausedB.id);

  failedB = await lb.createBackup({
    ...pathBackupInput({
      name: `list-failed-b-${id}`,
      sourceKind: 'server',
      serverId: serverB.serverId,
      sourcePath: srcMissing,
      destinationKind: 'local',
      destinationPath: `/backups/ui-list-failed-b-${id}`,
    }),
    enabled: true,
  });
  configIds.push(failedB.id);
  const failedHistoryId = await lb.runBackup(failedB.id);
  const failedRow = await waitForRunOutcome(lb, failedHistoryId, RUN_TIMEOUT_MS);
  expect(failedRow.status).toBe('failed');

  dedup1 = await lb.createBackup({
    ...localPathDedupInput({
      name: `list-dedup-1-${id}`,
      sourcePath: srcDedup1,
      destinationPath: `/backups/ui-list-dedup-1-${id}`,
    }),
    enabled: true,
  });
  configIds.push(dedup1.id);
  expect(
    (await lb.runBackupToCompletion(dedup1.id, { timeoutMs: RUN_TIMEOUT_MS })).status
  ).toBe('success');

  dedup2 = await lb.createBackup({
    ...localPathDedupInput({
      name: `list-dedup-2-${id}`,
      sourcePath: srcDedup2,
      destinationPath: `/backups/ui-list-dedup-2-${id}`,
    }),
    enabled: true,
  });
  configIds.push(dedup2.id);
  expect(
    (await lb.runBackupToCompletion(dedup2.id, { timeoutMs: RUN_TIMEOUT_MS })).status
  ).toBe('success');

  replaced = await lb.createBackup({
    ...localPathBackupInput({
      name: `list-replaced-${id}`,
      sourcePath: srcReplaced,
      destinationPath: `/backups/ui-list-replaced-${id}`,
    }),
    enabled: true,
  });
  configIds.push(replaced.id);

  const parentRun = await lb.runBackupToCompletion(parentA.id, { timeoutMs: RUN_TIMEOUT_MS });
  expect(parentRun.status).toBe('success');
  await waitForCopyRun(copyA.id, parentRun.id);

  const first = await lb.runBackupToCompletion(replaced.id, { timeoutMs: RUN_TIMEOUT_MS });
  expect(first.status).toBe('success');
  replacedFirstRunId = first.id;
  const second = await lb.runBackupToCompletion(replaced.id, { timeoutMs: RUN_TIMEOUT_MS });
  expect(second.status).toBe('success');
  replacedSecondRunId = second.id;
  const firstAfter = await lb.getHistory(first.id);
  expect(firstAfter.artifactRemoved).toBe(true);
  expect(firstAfter.artifactRemovedReason).toBe('Replaced by a newer run');

  browser = await connectBrowser();
}, 300_000);

afterAll(async () => {
  if (browser) await browser.close().catch(() => undefined);
  for (const configId of [...configIds].reverse()) {
    await lb.del(`/api/backups/${configId}`, { allowError: true }).catch(() => undefined);
  }
  if (serverA) {
    await lb.del(`/api/servers/${serverA.serverId}`, { allowError: true }).catch(() => undefined);
    await lb.del(`/api/ssh-keys/${serverA.keyId}`, { allowError: true }).catch(() => undefined);
  }
  if (serverB) {
    await lb.del(`/api/servers/${serverB.serverId}`, { allowError: true }).catch(() => undefined);
    await lb.del(`/api/ssh-keys/${serverB.keyId}`, { allowError: true }).catch(() => undefined);
  }
}, 120_000);

describe('171 backup list UI', () => {
  test(
    'grouping, view toggle, collapse persistence, search, Browse files, replaced link and includePaths form',
    async () => {
      const consoleErrors: string[] = [];
      const pageErrors: string[] = [];
      const serverErrors: string[] = [];
      await withLoggedInPage(browser, 'backup-list-ui', async (page) => {
        page.on('console', (message) => {
          if (message.type() === 'error') consoleErrors.push(message.text());
        });
        page.on('pageerror', (error) => pageErrors.push(String(error)));
        page.on('response', (response) => {
          if (response.status() >= 500) {
            serverErrors.push(
              `${response.status()} ${response.request().method()} ${response.url()}`
            );
          }
        });

        const groupHeaders = () => page.locator('h2 > button[aria-expanded]');
        const groupHeader = (name: string) =>
          groupHeaders().filter({ hasText: name }).first();
        const groupSection = (name: string) =>
          groupHeader(name).locator('xpath=ancestor::section[1]');
        const backupLink = (name: string) => page.locator(`a[aria-label="${name}"]`);
        const visibleNames = [
          parentA.name,
          copyA.name,
          secondA.name,
          pausedB.name,
          failedB.name,
          dedup1.name,
          dedup2.name,
          replaced.name,
        ];

        // --- 1. Default look: no groups, cards, all seeded backups visible ----
        await page.goto(`${LB_BROWSER_URL}/backups`, { waitUntil: 'domcontentloaded' });
        await page.getByRole('heading', { name: 'Backup Configurations', exact: true }).waitFor({
          state: 'visible',
          timeout: 30_000,
        });
        await page.locator('#backups-group-by').waitFor({ state: 'visible', timeout: 30_000 });
        for (const name of visibleNames) {
          await backupLink(name).waitFor({ state: 'visible', timeout: 30_000 });
        }
        expect(await page.locator('#backups-group-by').inputValue()).toBe('none');
        expect(
          await page.getByRole('button', { name: 'Card view', exact: true }).getAttribute('aria-pressed')
        ).toBe('true');
        expect(await groupHeaders().count()).toBe(0);
        await captureState(page, '01-list-default');

        // --- 2. Group by source: groups, badges, copy next to parent ----------
        const groupOptions = await page
          .locator('#backups-group-by option')
          .evaluateAll((options) => options.map((option) => (option as HTMLOptionElement).value));
        expect(groupOptions).toEqual(['none', 'source', 'destination']);
        await page.locator('#backups-group-by').selectOption('source');
        await page.waitForFunction(
          (names) => {
            const texts = Array.from(
              document.querySelectorAll('h2 > button[aria-expanded]')
            ).map((button) => button.textContent ?? '');
            return names.every((name) => texts.some((text) => text.includes(name)));
          },
          [serverA.serverName, serverB.serverName, 'This host'],
          { timeout: 30_000 }
        );
        expect(await groupHeader(serverA.serverName).getAttribute('aria-expanded')).toBe('true');
        expect(await groupHeader(serverB.serverName).getAttribute('aria-expanded')).toBe('true');
        expect(await groupHeader('This host').getAttribute('aria-expanded')).toBe('true');

        const aHeaderText = normalizeText(await groupHeader(serverA.serverName).innerText());
        expect(aHeaderText).toMatch(
          new RegExp(`${escapeRegExp(serverA.serverName)}\\s+3(?:\\s|$)`)
        );
        const bHeaderText = normalizeText(await groupHeader(serverB.serverName).innerText());
        expect(bHeaderText).toMatch(
          new RegExp(`${escapeRegExp(serverB.serverName)}\\s+2(?:\\s|$)`)
        );
        expect(bHeaderText).toContain('1 failed');
        expect(bHeaderText).toContain('1 paused');

        const aLabels = await groupSection(serverA.serverName)
          .locator('a[aria-label]')
          .evaluateAll((links) => links.map((link) => link.getAttribute('aria-label')));
        expect(aLabels).toContain(parentA.name);
        expect(aLabels).toContain(copyA.name);
        expect(aLabels).toContain(secondA.name);
        expect(aLabels.indexOf(copyA.name)).toBe(aLabels.indexOf(parentA.name) + 1);
        await groupSection(serverA.serverName)
          .getByText(`Copy of ${parentA.name}`, { exact: true })
          .first()
          .waitFor({ state: 'visible', timeout: 10_000 });

        const localSection = groupSection('This host');
        for (const name of [dedup1.name, dedup2.name, replaced.name]) {
          await localSection.locator(`a[aria-label="${name}"]`).waitFor({
            state: 'visible',
            timeout: 10_000,
          });
        }
        await captureState(page, '02-grouped-cards', () => groupHeaders().first());

        // Group by Destination (all seeded backups go to local disks).
        await page.locator('#backups-group-by').selectOption('destination');
        await page.waitForFunction(
          (names) => {
            const headers = Array.from(document.querySelectorAll('h2 > button[aria-expanded]'));
            const local = headers.find((header) => (header.textContent ?? '').trim().startsWith('This host'));
            if (!local) return false;
            const section = local.closest('section');
            if (!section) return false;
            const labels = Array.from(section.querySelectorAll('a[aria-label]')).map((link) =>
              link.getAttribute('aria-label')
            );
            return names.every((name) => labels.includes(name));
          },
          visibleNames,
          { timeout: 30_000 }
        );
        await page.locator('#backups-group-by').selectOption('source');
        await page.waitForFunction(
          (name) =>
            Array.from(document.querySelectorAll('h2 > button[aria-expanded]')).some((header) =>
              (header.textContent ?? '').includes(name)
            ),
          serverA.serverName,
          { timeout: 30_000 }
        );

        // --- 3. List view + collapse one group, persisted across reload ------
        await page.getByRole('button', { name: 'List view', exact: true }).click();
        expect(
          await page.getByRole('button', { name: 'List view', exact: true }).getAttribute('aria-pressed')
        ).toBe('true');
        await page
          .locator('div.divide-y.overflow-hidden.rounded-lg')
          .first()
          .waitFor({ state: 'visible', timeout: 10_000 });
        expect(await page.locator('div.grid.grid-cols-1.gap-4').count()).toBe(0);

        const collapsedKey = `source:server:${serverA.serverId}`;
        await groupHeader(serverA.serverName).click();
        expect(await groupHeader(serverA.serverName).getAttribute('aria-expanded')).toBe('false');
        expect(await groupSection(serverA.serverName).locator('a[aria-label]').count()).toBe(0);
        await page.waitForFunction(
          ({ key, groupKey }) => {
            try {
              const parsed = JSON.parse(localStorage.getItem(key) ?? 'null') as {
                groupBy?: string;
                view?: string;
                collapsedGroups?: string[];
              } | null;
              return (
                parsed?.groupBy === 'source' &&
                parsed?.view === 'list' &&
                Boolean(parsed?.collapsedGroups?.includes(groupKey))
              );
            } catch {
              return false;
            }
          },
          { key: PREFS_KEY, groupKey: collapsedKey },
          { timeout: 10_000 }
        );
        await captureState(page, '03-grouped-rows-collapsed', () =>
          groupHeader(serverA.serverName)
        );

        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForFunction(
          ({ name }) => {
            const select = document.querySelector('#backups-group-by') as HTMLSelectElement | null;
            if (!select || select.value !== 'source') return false;
            const listButton = document.querySelector('button[aria-label="List view"]');
            if (!listButton || listButton.getAttribute('aria-pressed') !== 'true') return false;
            const header = Array.from(
              document.querySelectorAll('h2 > button[aria-expanded]')
            ).find((button) => (button.textContent ?? '').includes(name));
            return Boolean(header) && header!.getAttribute('aria-expanded') === 'false';
          },
          { name: serverA.serverName },
          { timeout: 30_000 }
        );
        expect(await groupSection(serverA.serverName).locator('a[aria-label]').count()).toBe(0);
        await backupLink(pausedB.name).waitFor({ state: 'visible', timeout: 10_000 });

        // --- 4. Search expands the collapsed group (and disables toggling) ----
        const search = page.getByLabel('Search backups');
        await search.fill(parentA.name);
        await backupLink(parentA.name).waitFor({ state: 'visible', timeout: 15_000 });
        await page.waitForFunction(
          ({ name }) => {
            const header = Array.from(
              document.querySelectorAll('h2 > button[aria-expanded]')
            ).find((button) => (button.textContent ?? '').includes(name));
            return (
              Boolean(header) &&
              header!.getAttribute('aria-expanded') === 'true' &&
              (header as HTMLButtonElement).disabled
            );
          },
          { name: serverA.serverName },
          { timeout: 15_000 }
        );
        expect(await groupHeader(serverA.serverName).getAttribute('title')).toContain(
          'Clear the search and status filter to collapse groups'
        );
        await search.fill('');
        await page.waitForFunction(
          ({ name }) => {
            const header = Array.from(
              document.querySelectorAll('h2 > button[aria-expanded]')
            ).find((button) => (button.textContent ?? '').includes(name));
            return (
              Boolean(header) &&
              header!.getAttribute('aria-expanded') === 'false' &&
              !(header as HTMLButtonElement).disabled
            );
          },
          { name: serverA.serverName },
          { timeout: 15_000 }
        );
        expect(await backupLink(parentA.name).count()).toBe(0);

        // --- 5. Browse files on a deduplicated backup's page ------------------
        await page.goto(`${LB_BROWSER_URL}/backups/${dedup1.id}`, {
          waitUntil: 'domcontentloaded',
        });
        const browse = page.getByRole('button', { name: 'Browse files', exact: true });
        await browse.waitFor({ state: 'visible', timeout: 30_000 });
        expect(await detailFieldValue(page, 'Storage')).toBe('Deduplicated (chunks)');
        await browse.click();
        const dialog = page.getByRole('dialog');
        await dialog.waitFor({ state: 'visible', timeout: 15_000 });
        expect(
          normalizeText(await dialog.locator('[data-slot="dialog-title"]').innerText())
        ).toBe('Browse backup files');
        await dialog.getByText('notes.txt', { exact: true }).first().waitFor({
          state: 'visible',
          timeout: 60_000,
        });
        await dialog.getByRole('button', { name: 'sub/', exact: true }).waitFor({
          state: 'visible',
          timeout: 15_000,
        });
        await captureState(page, '04-backup-browse-files');
        await dialog.getByRole('button', { name: 'Close', exact: true }).click();
        await dialog.waitFor({ state: 'detached', timeout: 15_000 });

        // --- 6. The replaced run links to the latest available run ------------
        await page.goto(`${LB_BROWSER_URL}/history/${replacedFirstRunId}`, {
          waitUntil: 'domcontentloaded',
        });
        await page
          .getByText('This backup is no longer available: Replaced by a newer run', {
            exact: true,
          })
          .waitFor({ state: 'visible', timeout: 30_000 });
        const latestLink = page.getByRole('link', {
          name: 'Open latest available run',
          exact: true,
        });
        await latestLink.waitFor({ state: 'visible', timeout: 30_000 });
        expect(await latestLink.getAttribute('href')).toBe(`/history/${replacedSecondRunId}`);
        await latestLink.click();
        await page.waitForURL((url) => url.pathname === `/history/${replacedSecondRunId}`, {
          timeout: 30_000,
        });
        await page.getByRole('link', { name: 'View backup', exact: true }).waitFor({
          state: 'visible',
          timeout: 30_000,
        });
        expect(
          await page.getByText('This backup is no longer available', { exact: false }).count()
        ).toBe(0);

        // --- 7. Create form: "Only some folders…" reveals and saves -----------
        const formName = `list-form-${id}`;
        const formDestination = `/backups/ui-list-form-${id}`;
        await page.goto(`${LB_BROWSER_URL}/backups/new`, { waitUntil: 'domcontentloaded' });
        await page.locator('#name').waitFor({ state: 'visible', timeout: 30_000 });
        await page.locator('#from-local').click();
        await page.locator('#from-path').waitFor({ state: 'visible', timeout: 15_000 });
        await page.locator('#name').fill(formName);
        await page.locator('#from-path').fill(formSource);
        await page.locator('#to-path').fill(formDestination);
        expect(await page.locator('#includePaths').count()).toBe(0);
        const reveal = page.getByRole('button', { name: /Only some folders/ });
        await reveal.waitFor({ state: 'visible', timeout: 15_000 });
        await reveal.click();
        const includePaths = page.locator('#includePaths');
        await includePaths.waitFor({ state: 'visible', timeout: 15_000 });
        expect(
          normalizeText(await page.locator('label[for="includePaths"]').innerText())
        ).toBe('Only these folders');
        await includePaths.fill('files\npublic');
        expect(
          normalizeText(await includePaths.locator('xpath=following-sibling::p[1]').innerText())
        ).toContain('One per line, relative to the source folder.');
        await captureState(page, '05-form-only-some-folders', () =>
          page.locator('#includePaths')
        );

        await page.getByRole('button', { name: 'Create backup', exact: true }).click();
        await page.waitForURL(
          (url) => /^\/backups\/[^/]+$/.test(url.pathname) && url.pathname !== '/backups/new',
          { timeout: 30_000 }
        );
        const createdId = page.url().split('/').pop()!;
        configIds.push(createdId);
        const created = await lb.get<{ name?: string; includePaths?: string | null }>(
          `/api/backups/${createdId}`
        );
        expect(created.data.name).toBe(formName);
        expect(created.data.includePaths).toBe('files\npublic');
        const onlyField = await detailFieldValue(page, 'Only these folders');
        expect(onlyField).toContain('files');
        expect(onlyField).toContain('public');

        expect(serverErrors, `5xx responses:\n${serverErrors.join('\n')}`).toEqual([]);
        expect(pageErrors, `page errors:\n${pageErrors.join('\n')}`).toEqual([]);
        expect(consoleErrors, `console errors:\n${consoleErrors.join('\n')}`).toEqual([]);
      });
    },
    TEST_TIMEOUT_MS
  );
});
