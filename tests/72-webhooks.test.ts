/**
 * P0-09 — a failing pre-backup command aborts the run and fires the failure
 * webhook with rendered {{tag}} templates; POST /api/settings/webhook-test also
 * reaches the configured receiver.
 *
 * P1-14 — a successful run fires exactly one success ping (templates rendered);
 * a failed run fires none (only the failure webhook).
 *
 * The receiver is the `webhook` compose sidecar; see src/lib/auth-notify.ts.
 * Webhook settings are global: the previous values are restored in afterAll.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  clearWebhookRequests,
  localPathBackupInput,
  readWebhookRequests,
  restoreSettings,
  runBackupTerminal,
  setSettings,
  sleep,
  snapshotSettings,
  uniqueSuffix,
  waitForRunTerminal,
  waitForWebhookReceiver,
  waitForWebhookRequest,
  webhookUrl,
  type SettingsSnapshot,
  type WebhookRequest,
} from '../src/lib/auth-notify';
import { SERVICES } from '../src/lib/env';
import { writeTextFile } from '../src/lib/fixtures';
import { LbClient } from '../src/lib/lb';

const SETTINGS_KEYS = [
  'failureWebhookUrl',
  'failureWebhookMethod',
  'failureWebhookHeaders',
  'failureWebhookBody',
  'successPingUrl',
  'successPingMethod',
  'successPingHeaders',
  'successPingBody',
] as const;

let lb: LbClient;
let previousSettings: SettingsSnapshot;
const createdConfigIds: string[] = [];

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  previousSettings = await snapshotSettings(lb, SETTINGS_KEYS);
  await waitForWebhookReceiver();
  await clearWebhookRequests();
}, 120_000);

afterAll(async () => {
  for (const id of createdConfigIds) {
    await lb.del(`/api/backups/${id}`, { allowError: true });
  }
  await restoreSettings(lb, previousSettings);
});

function jsonBody(request: WebhookRequest): Record<string, unknown> {
  try {
    return JSON.parse(request.body) as Record<string, unknown>;
  } catch {
    throw new Error(`Webhook body is not JSON: ${JSON.stringify(request.body)}`);
  }
}

function queryOf(request: WebhookRequest): URLSearchParams {
  return new URLSearchParams(request.query.replace(/^\?/, ''));
}

describe('72 webhooks', () => {
  test(
    'P0-09 failed pre-backup aborts and posts the failure webhook with tags',
    async () => {
      const id = uniqueSuffix();
      const hookPath = `/fail-${id}`;
      const hookUrl = await webhookUrl(hookPath);

      await setSettings(lb, {
        failureWebhookUrl: hookUrl,
        failureWebhookMethod: 'POST',
        failureWebhookHeaders: JSON.stringify({
          'X-LBT-Event': '{{event}}',
          'X-LBT-History': '{{historyId}}',
          'X-LBT-Backup': '{{backupName}}',
        }),
        failureWebhookBody: JSON.stringify({
          event: '{{event}}',
          historyId: '{{historyId}}',
          configId: '{{configId}}',
          backupName: '{{backupName}}',
          error: '{{errorMessage}}',
          endedAt: '{{endedAt}}',
        }),
      });

      const source = `/data/wh-fail-src-${id}`;
      const destination = `/backups/wh-fail-dst-${id}`;
      await writeTextFile(SERVICES.lb, `${source}/notes.txt`, 'webhook source\n');

      const config = await lb.createBackup({
        ...localPathBackupInput({
          name: `wh-fail-${id}`,
          sourcePath: source,
          destinationPath: destination,
        }),
        preBackupCommands: 'echo boom >&2; exit 3',
      });
      createdConfigIds.push(config.id);

      const run = await runBackupTerminal(lb, config.id);
      expect(run.status).toBe('failed');
      expect(run.errorMessage ?? '').toStartWith('Pre-backup command failed (exit 3)');
      expect(run.errorMessage ?? '').toContain('boom');
      expect(run.artifactPath ?? null).toBeNull();
      expect(run.logOutput ?? '').toContain('$ echo boom >&2; exit 3');
      expect(run.logOutput ?? '').toContain('exit code: 3');
      expect(run.logOutput ?? '').toContain('--- stderr ---');
      expect(run.logOutput ?? '').toContain('boom');

      const delivered = await waitForWebhookRequest(
        (request) => request.path === hookPath,
        { label: `failure webhook ${hookPath}` }
      );
      expect(delivered.method).toBe('POST');
      expect(delivered.headers['x-lbt-event']).toBe('backup.failed');
      expect(delivered.headers['x-lbt-history']).toBe(run.id);
      expect(delivered.headers['x-lbt-backup']).toBe(`wh-fail-${id}`);

      const body = jsonBody(delivered);
      expect(body.event).toBe('backup.failed');
      expect(body.historyId).toBe(run.id);
      expect(body.configId).toBe(config.id);
      expect(body.backupName).toBe(`wh-fail-${id}`);
      expect(String(body.error)).toStartWith('Pre-backup command failed (exit 3)');
      expect(Number.isNaN(Date.parse(String(body.endedAt)))).toBe(false);

      // The Settings → “Send test” path reaches the same stored receiver.
      const testResponse = await lb.post<{ success: boolean; message: string }>(
        '/api/settings/webhook-test',
        {}
      );
      expect(testResponse.data.success).toBe(true);
      expect(testResponse.data.message).toBe('Test notification sent');

      const testDelivery = await waitForWebhookRequest(
        (request) =>
          request.path === hookPath && jsonBody(request).historyId === 'test',
        { label: `webhook test notification ${hookPath}` }
      );
      const testBody = jsonBody(testDelivery);
      expect(testBody.event).toBe('backup.failed');
      expect(testBody.backupName).toBe('LazyBackup test notification');
      expect(testBody.error).toBe('This is a test notification from LazyBackup');
      expect(testDelivery.headers['x-lbt-event']).toBe('backup.failed');

      const requestsOnPath = (await readWebhookRequests()).filter(
        (request) => request.path === hookPath
      );
      expect(requestsOnPath.length).toBe(2);
    },
    180_000
  );

  test(
    'P1-14 success ping fires exactly once; a failed run fires none',
    async () => {
      const id = uniqueSuffix();
      const pingPath = `/ping-${id}`;
      const failPath = `/failping-${id}`;
      const pingUrl = await webhookUrl(pingPath);

      await setSettings(lb, {
        successPingUrl: `${pingUrl}?event={{event}}&history={{historyId}}&name={{backupName}}`,
        successPingMethod: 'GET',
        successPingHeaders: JSON.stringify({
          'X-LBT-Event': '{{event}}',
          'X-LBT-Backup': '{{backupName}}',
        }),
        successPingBody: '',
        failureWebhookUrl: await webhookUrl(failPath),
        failureWebhookMethod: 'POST',
        failureWebhookHeaders: '',
        failureWebhookBody: '',
      });

      const successSource = `/data/wh-ping-src-${id}`;
      await writeTextFile(SERVICES.lb, `${successSource}/file.txt`, 'ping source\n');
      const successConfig = await lb.createBackup(
        localPathBackupInput({
          name: `wh-ping-${id}`,
          sourcePath: successSource,
          destinationPath: `/backups/wh-ping-dst-${id}`,
        })
      );
      createdConfigIds.push(successConfig.id);

      const successRun = await runBackupTerminal(lb, successConfig.id);
      expect(successRun.status).toBe('success');

      const ping = await waitForWebhookRequest(
        (request) => request.path === pingPath,
        { label: `success ping ${pingPath}` }
      );
      expect(ping.method).toBe('GET');
      expect(ping.headers['x-lbt-event']).toBe('backup.succeeded');
      expect(ping.headers['x-lbt-backup']).toBe(`wh-ping-${id}`);
      const pingQuery = queryOf(ping);
      expect(pingQuery.get('event')).toBe('backup.succeeded');
      expect(pingQuery.get('history')).toBe(successRun.id);
      expect(pingQuery.get('name')).toBe(`wh-ping-${id}`);

      // A successful run must not have fired the failure webhook either.
      const failRequestsAfterSuccess = (await readWebhookRequests()).filter(
        (request) => request.path === failPath
      );
      expect(failRequestsAfterSuccess.length).toBe(0);

      const failingConfig = await lb.createBackup({
        ...localPathBackupInput({
          name: `wh-noping-${id}`,
          sourcePath: `/data/wh-noping-src-${id}`,
          destinationPath: `/backups/wh-noping-dst-${id}`,
        }),
        preBackupCommands: 'exit 4',
      });
      createdConfigIds.push(failingConfig.id);
      const historyId = await lb.runBackup(failingConfig.id);
      const failedRun = await waitForRunTerminal(lb, historyId);
      expect(failedRun.status).toBe('failed');

      // The failure webhook proves the notification path ran for this run.
      const failureDelivery = await waitForWebhookRequest(
        (request) =>
          request.path === failPath && jsonBody(request).historyId === failedRun.id,
        { label: `failure webhook for ${failedRun.id}` }
      );
      expect(failureDelivery.method).toBe('POST');

      await sleep(1_000);

      const all = await readWebhookRequests();
      const pings = all.filter((request) => request.path === pingPath);
      expect(pings.length).toBe(1);
      expect(
        pings.filter((request) => queryOf(request).get('history') === failedRun.id)
      ).toHaveLength(0);
    },
    180_000
  );

  test(
    'A10: a failure webhook on a plain LAN hostname is accepted and delivered',
    async () => {
      const id = uniqueSuffix();
      const hookPath = `/lan-host-${id}`;
      // `webhook` is a compose DNS name (a private address), not a literal IP.
      // A10 was that save-time validation refused every plain-http hostname;
      // the guard now defers the name check to delivery, where it resolves.
      const hookUrl = `http://webhook:8080${hookPath}`;

      await setSettings(lb, {
        failureWebhookUrl: hookUrl,
        failureWebhookMethod: 'GET',
        failureWebhookHeaders: '',
        failureWebhookBody: '',
      });
      const stored = (await lb.get<Record<string, string>>('/api/settings')).data;
      expect(stored.failureWebhookUrl).toBe(hookUrl);

      const config = await lb.createBackup({
        ...localPathBackupInput({
          name: `wh-lan-${id}`,
          sourcePath: `/data/wh-lan-src-${id}`,
          destinationPath: `/backups/wh-lan-dst-${id}`,
        }),
        preBackupCommands: 'exit 5',
      });
      createdConfigIds.push(config.id);

      const run = await runBackupTerminal(lb, config.id);
      expect(run.status).toBe('failed');
      expect(run.errorMessage ?? '').toStartWith('Pre-backup command failed (exit 5)');

      const delivered = await waitForWebhookRequest(
        (request) => request.path === hookPath,
        { label: `LAN-hostname failure webhook ${hookPath}` }
      );
      expect(delivered.method).toBe('GET');
    },
    180_000
  );
});
