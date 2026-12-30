/**
 * 172 — coloured bars of the last runs, and successful runs with warnings.
 *
 * One local backup runs five times: clean, with a post-backup command that
 * only prints "WARNING", with one that fails, against a missing source, and
 * clean again. Covers `recentRuns` / `hasWarnings` in the API, the bars in the
 * cards and in the rows, the click on a bar, and the notice on the run page.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { connectBrowser, LB_BROWSER_URL, withLoggedInPage, type TestBrowser } from '../src/lib/browser';
import { SERVICES } from '../src/lib/env';
import { writeTextFile } from '../src/lib/fixtures';
import { LbClient, type HistoryEntry } from '../src/lib/lb';
import { localPathBackupInput } from '../src/lib/local-semantics';
import {
  RUN_TIMEOUT_MS,
  TEST_TIMEOUT_MS,
  uniqueSuffix,
  waitForRunOutcome,
} from '../src/lib/server-paths';

type RecentRun = { id: string; outcome: string; startTime: string };

const id = uniqueSuffix();
const name = `run-bars-${id}`;
const source = `/data/run-bars-${id}`;
let lb: LbClient;
let browser: TestBrowser;
let configId = '';
/** Oldest first. */
const runs: (HistoryEntry & { hasWarnings?: boolean | null })[] = [];

async function runWith(changes: Record<string, unknown>): Promise<void> {
  await lb.put(`/api/backups/${configId}`, changes);
  runs.push(await waitForRunOutcome(lb, await lb.runBackup(configId), RUN_TIMEOUT_MS));
  // History sorts by whole seconds.
  await Bun.sleep(1100);
}

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  await writeTextFile(SERVICES.lb, `${source}/notes.txt`, 'notes\n');
  const created = await lb.createBackup(
    localPathBackupInput({
      name,
      sourcePath: source,
      destinationPath: `/backups/run-bars-${id}`,
      enableVersioning: true,
    })
  );
  configId = created.id;
  await runWith({});
  await runWith({ postBackupCommands: "echo 'WARNING: printed by a user command'" });
  await runWith({ postBackupCommands: "echo 'hook-boom' >&2; exit 3" });
  await runWith({ postBackupCommands: null, sourcePath: `${source}-missing` });
  await runWith({ sourcePath: source });
  browser = await connectBrowser();
}, 180_000);

afterAll(async () => {
  if (browser) await browser.close().catch(() => undefined);
  if (configId) await lb.del(`/api/backups/${configId}`, { allowError: true }).catch(() => undefined);
}, 60_000);

test('the API tells clean runs from runs with warnings', async () => {
  expect(runs.map((run) => run.status)).toEqual(['success', 'success', 'success', 'failed', 'success']);
  expect(runs.map((run) => run.hasWarnings ?? null)).toEqual([false, false, true, null, false]);
  const list = await lb.get<{ id: string; recentRuns: RecentRun[] }[]>('/api/backups');
  const recent = list.data.find((backup) => backup.id === configId)!.recentRuns;
  expect(recent.map((run) => [run.id, run.outcome])).toEqual([
    [runs[4]!.id, 'success'],
    [runs[3]!.id, 'failed'],
    [runs[2]!.id, 'warning'],
    [runs[1]!.id, 'success'],
    [runs[0]!.id, 'success'],
  ]);
}, TEST_TIMEOUT_MS);

test('cards and rows draw the bars, and a bar opens its run', async () => {
  await withLoggedInPage(browser, 'run-history-bars', async (page) => {
    const bars = () =>
      page
        .locator(`a[aria-label="${name}"] + div, a[aria-label="${name}"] ~ div`)
        .locator('a[title]')
        .evaluateAll((links) =>
          links
            .filter((link) => link.getAttribute('href')?.startsWith('/history/'))
            .map((link) => [
              link.getAttribute('href')!.slice('/history/'.length),
              link.getAttribute('title')!.split(' · ')[0],
            ])
        );
    const expected = [
      [runs[0]!.id, 'Success'],
      [runs[1]!.id, 'Success'],
      [runs[2]!.id, 'Success with warnings'],
      [runs[3]!.id, 'Failed'],
      [runs[4]!.id, 'Success'],
    ];

    await page.goto(`${LB_BROWSER_URL}/backups`, { waitUntil: 'domcontentloaded' });
    await page.locator(`a[aria-label="${name}"]`).waitFor({ timeout: 30_000 });
    expect(await bars()).toEqual(expected);

    await page.getByRole('button', { name: 'List view', exact: true }).click();
    await page.locator(`a[aria-label="${name}"]`).waitFor({ timeout: 30_000 });
    expect(await bars()).toEqual(expected);

    await page.locator(`a[href="/history/${runs[2]!.id}"]`).click();
    await page.waitForURL(`**/history/${runs[2]!.id}`, { timeout: 30_000 });
    await page.getByText('This backup finished with warnings').waitFor({ timeout: 30_000 });
    await page.getByText(/Post-backup command failed \(exit 3\)/).first().waitFor({ timeout: 30_000 });

    await page.goto(`${LB_BROWSER_URL}/history/${runs[1]!.id}`, { waitUntil: 'domcontentloaded' });
    await page.getByText('Log Output').first().waitFor({ timeout: 30_000 });
    expect(await page.getByText('This backup finished with warnings').count()).toBe(0);
  });
}, TEST_TIMEOUT_MS);
