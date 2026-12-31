/**
 * 194 — A9/A10: switching the source clears fields that no longer apply (and
 * they do not come back or run after switching back), a per-profile LAN S3
 * opt-in on an instance WITHOUT ALLOW_PRIVATE_S3_ENDPOINTS (+ loopback still
 * refused, via UI too), and a failed run's "Run again" button with the run log
 * open by default.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  connectBrowser,
  LB_BROWSER_URL,
  loginThroughUiAt,
  normalizeText,
  saveFailureScreenshot,
  withLoggedInPage,
  type TestBrowser,
} from '../src/lib/browser';
import { uniqueSuffix, waitFor, waitForRunTerminal } from '../src/lib/auth-notify';
import {
  LB_PASSWORD,
  MINIO,
  SERVICES,
  execInService,
  shQuote,
} from '../src/lib/env';
import { pathExists, writeTextFile } from '../src/lib/fixtures';
import { REL, cleanupRelInstance, resetRelInstance, startRelInstance } from '../src/lib/instances';
import { LbClient } from '../src/lib/lb';
import { RUN_TIMEOUT_MS, TEST_TIMEOUT_MS } from '../src/lib/server-paths';

const LB = SERVICES.lb;
const TIMEOUT = 420_000;

let lb: LbClient;
let browser: TestBrowser;
let id = '';
let lan: LbClient;
const configIds: string[] = [];
const cleanupDirs: string[] = [];
const cleanupTmp: string[] = [];
const lanProfileIds: string[] = [];

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  id = uniqueSuffix();
  browser = await connectBrowser();
}, TEST_TIMEOUT_MS);

afterAll(async () => {
  if (browser) await browser.close().catch(() => undefined);
  for (const configId of configIds) {
    await lb.del(`/api/backups/${configId}`, { allowError: true }).catch(() => undefined);
  }
  for (const dir of cleanupDirs) {
    await execInService(LB, `rm -rf ${shQuote(dir)}`, { allowFailure: true }).catch(
      () => undefined
    );
  }
  for (const file of cleanupTmp) {
    await execInService(LB, `rm -f ${shQuote(file)}`, { allowFailure: true }).catch(
      () => undefined
    );
  }
  await cleanupRelInstance(REL.lan).catch(() => undefined);
  await resetRelInstance(REL.lan).catch(() => undefined);
}, TEST_TIMEOUT_MS);

describe('194 source switch leftovers, S3 LAN opt-in and Run again (A9/A10)', () => {
  test(
    'switching the source clears commands/excludes/allowEmptySource; they stay gone and do not run after switching back',
    async () => {
      const source = `/data/a9-src-${id}`;
      const destination = `/backups/a9-dst-${id}`;
      cleanupDirs.push(source, destination);
      const preMarker = `/tmp/a9-pre-${id}`;
      const postMarker = `/tmp/a9-post-${id}`;
      const failMarker = `/tmp/a9-fail-${id}`;
      cleanupTmp.push(preMarker, postMarker, failMarker);
      await writeTextFile(LB, `${source}/keep.txt`, 'keep\n');
      await writeTextFile(LB, `${source}/skip.skip`, 'should be copied after the switch\n');
      await execInService(LB, `rm -f ${[preMarker, postMarker, failMarker].map(shQuote).join(' ')}`);

      const created = await lb.createBackup({
        name: `a9-switch-${id}`,
        sourceKind: 'local',
        sourceType: 'path',
        sourcePath: source,
        destinationKind: 'local',
        destinationPath: destination,
        schedule: '0 3 * * *',
        enabled: false,
        enableEncryption: false,
        enableDedup: false,
        deleteExtraneous: false,
        enableVersioning: false,
        enableFileRetention: false,
        preBackupCommands: `touch ${preMarker}`,
        postBackupCommands: `touch ${postMarker}`,
        onFailureCommands: `touch ${failMarker}`,
        excludePatterns: '*.skip',
        allowEmptySource: true,
      });
      configIds.push(created.id);

      // An unrelated edit keeps every source-specific field.
      const renamed = await lb.put(`/api/backups/${created.id}`, {
        name: `a9-switch-renamed-${id}`,
      });
      expect(renamed.status).toBe(200);
      const beforeSwitch = await lb.get<Record<string, unknown>>(`/api/backups/${created.id}`);
      expect(beforeSwitch.data.preBackupCommands).toContain(preMarker);
      expect(beforeSwitch.data.postBackupCommands).toContain(postMarker);
      expect(beforeSwitch.data.onFailureCommands).toContain(failMarker);
      expect(beforeSwitch.data.excludePatterns).toBe('*.skip');
      expect(beforeSwitch.data.allowEmptySource).toBe(true);

      // Switch to a source type that supports none of them.
      const switched = await lb.put(`/api/backups/${created.id}`, {
        sourceType: 'lazybackup_instance',
      });
      expect(switched.status, switched.text.slice(0, 800)).toBe(200);
      const afterSwitch = await lb.get<Record<string, unknown>>(`/api/backups/${created.id}`);
      expect(afterSwitch.data.sourceType).toBe('lazybackup_instance');
      expect(afterSwitch.data.preBackupCommands ?? null).toBeNull();
      expect(afterSwitch.data.postBackupCommands ?? null).toBeNull();
      expect(afterSwitch.data.onFailureCommands ?? null).toBeNull();
      expect(afterSwitch.data.excludePatterns ?? null).toBeNull();
      expect(afterSwitch.data.allowEmptySource).toBe(false);

      // Switching back must not resurrect the old values.
      const back = await lb.put(`/api/backups/${created.id}`, {
        sourceType: 'path',
        sourcePath: source,
      });
      expect(back.status, back.text.slice(0, 800)).toBe(200);
      const afterBack = await lb.get<Record<string, unknown>>(`/api/backups/${created.id}`);
      expect(afterBack.data.sourceType).toBe('path');
      expect(afterBack.data.sourcePath).toBe(source);
      expect(afterBack.data.preBackupCommands ?? null).toBeNull();
      expect(afterBack.data.postBackupCommands ?? null).toBeNull();
      expect(afterBack.data.onFailureCommands ?? null).toBeNull();
      expect(afterBack.data.excludePatterns ?? null).toBeNull();
      expect(afterBack.data.allowEmptySource).toBe(false);

      const run = await lb.runBackupToCompletion(created.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');
      expect(await pathExists(LB, preMarker)).toBe(false);
      expect(await pathExists(LB, postMarker)).toBe(false);
      expect(await pathExists(LB, failMarker)).toBe(false);
      // The old exclude pattern is gone too: the .skip file was copied.
      expect(await pathExists(LB, `${destination}/skip.skip`)).toBe(true);
      expect(await pathExists(LB, `${destination}/keep.txt`)).toBe(true);
    },
    TIMEOUT
  );

  test(
    'dedicated instance without ALLOW_PRIVATE_S3_ENDPOINTS: LAN checkbox opens MinIO, loopback stays refused',
    async () => {
      await resetRelInstance(REL.lan);
      lan = await startRelInstance(REL.lan, { timeoutMs: 180_000 });
      await lan.bootstrap(LB_PASSWORD);
      const profile = {
        name: `a9-lan-${id}`,
        endpoint: MINIO.endpoint,
        region: MINIO.region,
        bucket: MINIO.destinationBucket,
        accessKeyId: MINIO.accessKeyId,
        secretAccessKey: MINIO.secretAccessKey,
        forcePathStyle: true,
      };

      // Without the checkbox, the private MinIO endpoint is refused at use time.
      const plainProfile = await lan.post<{ id: string }>('/api/s3-profiles', {
        ...profile,
        name: `a9-no-lan-${id}`,
      });
      if (plainProfile.status === 201) {
        lanProfileIds.push(plainProfile.data.id);
        const failedTest = await lan.get<{ error?: string }>(
          `/api/s3-profiles/${plainProfile.data.id}/test`,
          { allowError: true }
        );
        expect(failedTest.status).toBe(400);
        expect(String(failedTest.data.error ?? '')).toMatch(/local network/i);
      } else {
        expect(plainProfile.status).toBe(400);
        expect(plainProfile.text).toMatch(/local network/i);
      }
      const adHocFail = await lan.post<{ error?: string }>(
        '/api/s3-profiles/test',
        { ...profile, allowPrivateEndpoint: false },
        { allowError: true }
      );
      expect(adHocFail.status).toBe(400);
      expect(String(adHocFail.data.error ?? '')).toMatch(/local network/i);

      // With allowPrivateEndpoint the same connection works.
      const adHocOk = await lan.post<{ success?: boolean }>('/api/s3-profiles/test', {
        ...profile,
        allowPrivateEndpoint: true,
      });
      expect(adHocOk.status, adHocOk.text.slice(0, 800)).toBe(200);
      expect(adHocOk.data.success).toBe(true);

      const saved = await lan.post<{ id: string; allowPrivateEndpoint?: boolean }>(
        '/api/s3-profiles',
        { ...profile, allowPrivateEndpoint: true }
      );
      expect(saved.status, saved.text.slice(0, 800)).toBe(201);
      lanProfileIds.push(saved.data.id);
      expect(saved.data.allowPrivateEndpoint).toBe(true);
      const savedTest = await lan.get<{ success?: boolean }>(
        `/api/s3-profiles/${saved.data.id}/test`
      );
      expect(savedTest.status, savedTest.text.slice(0, 800)).toBe(200);
      expect(savedTest.data.success).toBe(true);

      // Loopback stays refused even with the checkbox on, at save and ad-hoc.
      for (const endpoint of ['http://127.0.0.1:9000', 'http://localhost:9000']) {
        const loopbackSave = await lan.post<{ error?: string }>(
          '/api/s3-profiles',
          { ...profile, name: `a9-loop-${id}`, endpoint, allowPrivateEndpoint: true },
          { allowError: true }
        );
        expect(loopbackSave.status).toBe(400);
        expect(loopbackSave.text.toLowerCase()).toContain('loopback');
        expect(loopbackSave.text).toMatch(/local-network checkbox|local network/i);

        const loopbackTest = await lan.post<{ error?: string }>(
          '/api/s3-profiles/test',
          { ...profile, endpoint, allowPrivateEndpoint: true },
          { allowError: true }
        );
        expect(loopbackTest.status).toBe(400);
        expect(loopbackTest.text.toLowerCase()).toContain('loopback');
      }

      // UI: tick the checkbox on /s3-profiles/new and save MinIO; loopback is refused visibly.
      const lanBase = `http://${REL.lan}:3000`;
      const context = await browser.newContext();
      const page = await context.newPage();
      try {
        await loginThroughUiAt(page, lanBase, LB_PASSWORD);
        await page.goto(`${lanBase}/s3-profiles/new`, { waitUntil: 'domcontentloaded' });
        await page.locator('#s3-name').waitFor({ state: 'visible', timeout: 30_000 });
        const fill = async (endpoint: string) => {
          const values: Array<[string, string]> = [
            ['#s3-name', `a9-ui-${id}`],
            ['#s3-endpoint', endpoint],
            ['#s3-bucket', profile.bucket],
            ['#s3-access', profile.accessKeyId],
            ['#s3-secret', profile.secretAccessKey],
          ];
          const checkbox = page
            .locator('label', { hasText: 'This storage is on my local network' })
            .locator('input[type="checkbox"]');
          // Text typed before React hydrates the page is dropped by the next
          // render, so fill the form until it stays.
          await waitFor(
            async () => {
              for (const [selector, value] of values) await page.locator(selector).fill(value);
              await checkbox.setChecked(true, { timeout: 2_000 }).catch(() => undefined);
              await page.waitForTimeout(100);
              for (const [selector, value] of values) {
                if ((await page.locator(selector).inputValue()) !== value) return false;
              }
              return checkbox.isChecked();
            },
            { timeoutMs: 30_000, label: 'the S3 form to keep its values' }
          );
        };
        await fill(MINIO.endpoint);
        await page.getByRole('button', { name: 'Add profile', exact: true }).click();
        await page.waitForURL((url) => url.pathname === '/connections', { timeout: 30_000 });
        const list = await lan.get<Array<{ id: string; name: string; allowPrivateEndpoint?: boolean }>>(
          '/api/s3-profiles'
        );
        const uiProfile = list.data.find((item) => item.name === `a9-ui-${id}`);
        expect(uiProfile, JSON.stringify(list.data)).toBeDefined();
        expect(uiProfile!.allowPrivateEndpoint).toBe(true);
        lanProfileIds.push(uiProfile!.id);

        await page.goto(`${lanBase}/s3-profiles/new`, { waitUntil: 'domcontentloaded' });
        await page.locator('#s3-name').waitFor({ state: 'visible', timeout: 30_000 });
        await fill('http://127.0.0.1:9000');
        await page.getByRole('button', { name: 'Add profile', exact: true }).click();
        await page
          .getByRole('alert')
          .filter({ hasText: /loopback/i })
          .waitFor({ state: 'visible', timeout: 15_000 });
        const errorText = normalizeText(await page.getByRole('alert').first().innerText());
        expect(errorText.toLowerCase()).toContain('loopback');
      } catch (error) {
        await saveFailureScreenshot(page, 'a9-lan-ui').catch(() => undefined);
        throw error;
      } finally {
        await context.close().catch(() => undefined);
      }
    },
    TIMEOUT
  );

  test(
    'failed run page opens the Run log by default and Run again starts a new run',
    async () => {
      const source = `/data/a10-src-${id}`;
      const destination = `/backups/a10-dst-${id}`;
      cleanupDirs.push(source, destination);
      await writeTextFile(LB, `${source}/file.txt`, 'run again source\n');
      const name = `a10-failed-${id}`;
      const config = await lb.createBackup({
        name,
        sourceKind: 'local',
        sourceType: 'path',
        sourcePath: source,
        destinationKind: 'local',
        destinationPath: destination,
        schedule: '0 3 * * *',
        enabled: false,
        enableEncryption: false,
        enableDedup: false,
        deleteExtraneous: false,
        enableVersioning: false,
        enableFileRetention: false,
        preBackupCommands: 'echo pre-fail-output; exit 1',
      });
      configIds.push(config.id);

      const failedId = await lb.runBackup(config.id);
      const failed = await waitForRunTerminal(lb, failedId, { timeoutMs: RUN_TIMEOUT_MS });
      expect(failed.status).toBe('failed');
      expect(failed.logOutput ?? '').toContain('pre-fail-output');

      // Fix the pre-backup command so "Run again" can actually succeed.
      const fixed = await lb.put(`/api/backups/${config.id}`, { preBackupCommands: null });
      expect(fixed.status).toBe(200);

      await withLoggedInPage(browser, 'a10-run-again', async (page) => {
        await page.goto(`${LB_BROWSER_URL}/history/${failedId}`, {
          waitUntil: 'domcontentloaded',
        });
        const trigger = page.getByRole('button', { name: 'Run log', exact: true });
        await trigger.waitFor({ state: 'visible', timeout: 30_000 });
        // The accordion starts open (aria-expanded=true) and shows the log.
        expect(await trigger.getAttribute('aria-expanded')).toBe('true');
        await page
          .getByText('pre-fail-output', { exact: false })
          .first()
          .waitFor({ state: 'visible', timeout: 15_000 });
        const bodyText = normalizeText(await page.locator('body').innerText());
        expect(bodyText.toLowerCase()).not.toContain('command output');
        expect(bodyText).toContain(name);
        const help = page.getByRole('link', { name: 'Help with failed runs', exact: false });
        await help.first().waitFor({ state: 'visible', timeout: 15_000 });

        const again = page.getByRole('button', { name: 'Run again', exact: true });
        await again.waitFor({ state: 'visible', timeout: 15_000 });
        await again.click();
        await page.waitForURL(
          (url) => url.pathname.startsWith('/history/') && url.pathname !== `/history/${failedId}`,
          { timeout: 30_000 }
        );
        const newId = page.url().split('/').pop()!;
        expect(newId).not.toBe(failedId);
        const newRun = await waitFor(
          async () => {
            const entry = await lb.getHistory(newId).catch(() => null);
            return entry && (entry.status === 'success' || entry.status === 'failed')
              ? entry
              : null;
          },
          { timeoutMs: RUN_TIMEOUT_MS, intervalMs: 300, label: 'Run again run to finish' }
        );
        expect(newRun.status).toBe('success');
        expect(newRun.configId).toBe(config.id);
      });
    },
    TIMEOUT
  );
});
