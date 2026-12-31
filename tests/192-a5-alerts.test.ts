/**
 * 192 — A5: actionable alerts, extra webhook + email channels, warning event,
 * per-backup success ping retry and real test-button failure reasons.
 *
 * Uses the compose `webhook` receiver (added /flaky/ and /slow/ paths) and the
 * new tiny `smtp` sink service. Checks payload fields (serverName/url/
 * instanceName), one slow broken channel not blocking a good one, `backup.warning`
 * delivered to channels while off for the main webhook by default, per-backup
 * ping retried once after a 500, real scrubbed reasons from the test routes,
 * and that the SMTP password appears in no API answer, log or export.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  clearWebhookRequests,
  readWebhookRequests,
  restoreSettings,
  setSettings,
  sleep,
  snapshotSettings,
  uniqueSuffix,
  waitFor,
  waitForRunTerminal,
  webhookUrl,
  type WebhookRequest,
} from '../src/lib/auth-notify';
import {
  SERVICES,
  execInService,
  serviceLogs,
  shQuote,
} from '../src/lib/env';
import { writeTextFile } from '../src/lib/fixtures';
import { LbClient } from '../src/lib/lb';
import { RUN_TIMEOUT_MS, TEST_TIMEOUT_MS } from '../src/lib/server-paths';

const TIMEOUT = 420_000;
const SMTP_SERVICE = 'smtp';

type ChannelView = {
  id: string;
  name: string;
  type: 'webhook' | 'email';
  enabled: boolean;
  config: Record<string, unknown>;
  events: string[];
  hasPassword: boolean;
  lastError: string | null;
  lastSentAt: string | null;
};

let lb: LbClient;
let id = '';
let smtpPassword = '';
let settingsSnapshot: Awaited<ReturnType<typeof snapshotSettings>> = {};
const createdChannels: string[] = [];
const configIds: string[] = [];
const serverIds: string[] = [];
const sshKeyIds: string[] = [];
const cleanupDirs: string[] = [];

function parseBody(request: WebhookRequest): Record<string, unknown> {
  try {
    return JSON.parse(request.body) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function decodeMail(data: string): string {
  return data
    .replace(/=\r?\n/g, '')
    .replace(/=([0-9A-Fa-f]{2})/g, (_match, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16))
    );
}

async function smtpMessages(): Promise<Array<{ from: string; to: string[]; data: string }>> {
  const res = await execInService(
    SMTP_SERVICE,
    'if [ -f /tmp/smtp/messages.jsonl ]; then cat /tmp/smtp/messages.jsonl; fi',
    { allowFailure: true }
  );
  const messages: Array<{ from: string; to: string[]; data: string }> = [];
  for (const line of res.stdout.split('\n')) {
    if (!line.trim()) continue;
    try {
      messages.push(JSON.parse(line));
    } catch {
      // tail truncated
    }
  }
  return messages;
}

async function clearSmtpMessages(): Promise<void> {
  await execInService(SMTP_SERVICE, "printf '' > /tmp/smtp/messages.jsonl");
}

async function waitForSmtpMessage(
  predicate: (message: { from: string; to: string[]; data: string; text: string }) => boolean,
  label: string,
  timeoutMs = 30_000
): Promise<{ from: string; to: string[]; data: string; text: string }> {
  return waitFor(
    async () => {
      const messages = await smtpMessages();
      for (const message of messages) {
        const text = decodeMail(message.data);
        if (predicate({ ...message, text })) return { ...message, text };
      }
      return null;
    },
    { timeoutMs, intervalMs: 200, label }
  );
}

async function createChannel(body: Record<string, unknown>): Promise<ChannelView> {
  const res = await lb.post<ChannelView>('/api/settings/channels', body);
  expect(res.status, res.text.slice(0, 800)).toBe(201);
  createdChannels.push(res.data.id);
  return res.data;
}

async function webhookRequestsForPathSince(path: string, sinceCount: number): Promise<WebhookRequest[]> {
  const all = await readWebhookRequests();
  return all.filter((request) => request.path === path).slice(sinceCount);
}

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  id = uniqueSuffix();
  smtpPassword = `A5-Smtp-Secret-${id}`;

  await waitFor(
    async () => {
      const res = await execInService(
        SMTP_SERVICE,
        'curl -fsS http://127.0.0.1:8081/health',
        { allowFailure: true }
      );
      return res.code === 0;
    },
    { timeoutMs: 60_000, intervalMs: 300, label: 'smtp sink health' }
  );
  await clearSmtpMessages();
  await clearWebhookRequests();

  const keys = [
    'failureWebhookUrl',
    'failureWebhookMethod',
    'failureWebhookHeaders',
    'failureWebhookBody',
    'successPingUrl',
    'successPingMethod',
    'successPingHeaders',
    'successPingBody',
    'publicUrl',
    'instanceName',
    'failureWebhookWarnings',
  ] as const;
  settingsSnapshot = await snapshotSettings(lb, keys);
}, TEST_TIMEOUT_MS);

afterAll(async () => {
  for (const channelId of createdChannels) {
    await lb.del(`/api/settings/channels/${channelId}`, { allowError: true }).catch(() => undefined);
  }
  for (const configId of configIds) {
    await lb.del(`/api/backups/${configId}`, { allowError: true }).catch(() => undefined);
  }
  for (const serverId of serverIds) {
    await lb.del(`/api/servers/${serverId}`, { allowError: true }).catch(() => undefined);
  }
  for (const keyId of sshKeyIds) {
    await lb.del(`/api/ssh-keys/${keyId}`, { allowError: true }).catch(() => undefined);
  }
  await restoreSettings(lb, settingsSnapshot).catch(() => undefined);
  for (const dir of cleanupDirs) {
    await execInService(SERVICES.lb, `rm -rf ${shQuote(dir)}`, { allowFailure: true }).catch(
      () => undefined
    );
  }
  await clearWebhookRequests().catch(() => undefined);
  await clearSmtpMessages().catch(() => undefined);
}, TEST_TIMEOUT_MS);

describe('192 actionable alerts (A5)', () => {
  test(
    'webhook + email channels get serverName/url; warning event; SMTP password never exposed',
    async () => {
      const mainUrl = await webhookUrl(`/main-a5-${id}`);
      const goodUrl = await webhookUrl(`/good-a5-${id}`);
      await setSettings(lb, {
        publicUrl: 'https://lazy.example.test',
        instanceName: 'A5 Box',
        failureWebhookWarnings: 'false',
        failureWebhookUrl: mainUrl,
        failureWebhookMethod: 'POST',
        failureWebhookHeaders: '',
        failureWebhookBody: '',
      });

      const goodChannel = await createChannel({
        name: `a5-good-${id}`,
        type: 'webhook',
        config: { url: goodUrl, method: 'POST' },
        events: ['backup.failed', 'backup.warning', 'restore.failed'],
      });
      expect(goodChannel.id).toBeTruthy();

      const createEmail = await lb.post<ChannelView>('/api/settings/channels', {
        name: `a5-email-${id}`,
        type: 'email',
        config: {
          host: SMTP_SERVICE,
          port: 2525,
          tls: 'none',
          user: 'a5user',
          password: smtpPassword,
          from: 'lazybackup@example.test',
          to: ['ops@example.test'],
        },
        events: ['backup.failed', 'backup.warning'],
      });
      expect(createEmail.status, createEmail.text.slice(0, 800)).toBe(201);
      const emailChannel = createEmail.data;
      createdChannels.push(emailChannel.id);
      expect(createEmail.text).not.toContain(smtpPassword);
      expect(emailChannel.hasPassword).toBe(true);
      expect(emailChannel.config.password).toBeUndefined();

      // Read-only/API surfaces never return the SMTP password.
      const channelsList = await lb.get<ChannelView[]>('/api/settings/channels');
      expect(channelsList.text).not.toContain(smtpPassword);
      const channelDetail = await lb.get<ChannelView>(
        `/api/settings/channels/${emailChannel.id}`
      );
      expect(channelDetail.text).not.toContain(smtpPassword);
      expect(channelDetail.data.hasPassword).toBe(true);
      const settingsRes = await lb.get('/api/settings');
      expect(settingsRes.text).not.toContain(smtpPassword);
      const exported = await lb.get('/api/settings/export');
      expect(exported.status).toBe(200);
      expect(exported.text).not.toContain(smtpPassword);

      // Send test button for email really delivers through the sink.
      const emailTest = await lb.post<{ success?: boolean; error?: string }>(
        `/api/settings/channels/${emailChannel.id}/test`,
        { type: 'email', config: emailChannel.config }
      );
      expect(emailTest.status, emailTest.text.slice(0, 600)).toBe(200);
      expect(emailTest.data.success).toBe(true);
      const testMail = await waitForSmtpMessage(
        (message) =>
          message.data.includes('Subject: [LazyBackup] Backup failed') &&
          message.text.includes('LazyBackup test notification'),
        'test email delivered'
      );
      expect(testMail.to.join(',')).toContain('ops@example.test');
      expect(testMail.data).not.toContain(smtpPassword);

      // Failing backup on a server source: serverName/url/instanceName fields.
      const key = await lb.createSshKey(`a5-key-${id}`, await (await import('../src/lib/env')).testSshPrivateKey());
      sshKeyIds.push(key.id);
      const serverName = `a5-server-${id}`;
      const server = await lb.createServer({
        name: serverName,
        host: SERVICES.sshA,
        port: 22,
        username: 'root',
        authType: 'key',
        sshKeyId: key.id,
      });
      serverIds.push(server.id);
      const missingSource = `/data/a5-missing-${id}`;
      const failConfig = await lb.createBackup({
        name: `a5-fail-${id}`,
        sourceKind: 'server',
        serverId: server.id,
        sourceType: 'path',
        sourcePath: missingSource,
        destinationKind: 'local',
        destinationPath: `/backups/a5-fail-${id}`,
        schedule: '0 3 * * *',
        enabled: false,
        enableEncryption: false,
        enableDedup: false,
        deleteExtraneous: false,
        enableVersioning: false,
        enableFileRetention: false,
      });
      configIds.push(failConfig.id);
      cleanupDirs.push(`/backups/a5-fail-${id}`);

      await clearWebhookRequests();
      await clearSmtpMessages();
      const failHistoryId = await lb.runBackup(failConfig.id);
      const failedRun = await waitForRunTerminal(lb, failHistoryId, { timeoutMs: RUN_TIMEOUT_MS });
      expect(failedRun.status).toBe('failed');

      const mainFailure = await waitFor(
        async () => {
          const rows = await readWebhookRequests();
          return rows.find(
            (request) =>
              request.path === `/main-a5-${id}` &&
              parseBody(request).event === 'backup.failed' &&
              parseBody(request).historyId === failHistoryId
          );
        },
        { timeoutMs: 30_000, intervalMs: 200, label: 'main webhook backup.failed' }
      );
      const goodFailure = await waitFor(
        async () => {
          const rows = await readWebhookRequests();
          return rows.find(
            (request) =>
              request.path === `/good-a5-${id}` &&
              parseBody(request).event === 'backup.failed' &&
              parseBody(request).historyId === failHistoryId
          );
        },
        { timeoutMs: 30_000, intervalMs: 200, label: 'good channel backup.failed' }
      );
      for (const request of [mainFailure, goodFailure]) {
        const payload = parseBody(request);
        expect(payload.event).toBe('backup.failed');
        expect(payload.backupName).toBe(`a5-fail-${id}`);
        expect(payload.configId).toBe(failConfig.id);
        expect(payload.serverName).toBe(serverName);
        expect(String(payload.source)).toContain(serverName);
        expect(String(payload.source)).toContain(missingSource);
        expect(String(payload.destination)).toContain('/backups/a5-fail-');
        expect(payload.url).toBe(`https://lazy.example.test/history/${failHistoryId}`);
        expect(payload.instanceName).toBe('A5 Box');
      }

      const failMail = await waitForSmtpMessage(
        (message) => message.data.includes(`Subject: [LazyBackup] Backup failed`) &&
          message.text.includes(`https://lazy.example.test/history/${failHistoryId}`),
        'failure email delivered'
      );
      expect(failMail.text).toContain(`Server: ${serverName}`);
      expect(failMail.text).toContain('Instance: A5 Box');
      expect(failMail.text).toContain('Destination: This host: /backups/a5-fail-');

      // Warning event: success with warnings goes to the subscribed channel and
      // email, not to the main webhook while failureWebhookWarnings is false.
      const warnSource = `/data/a5-warn-src-${id}`;
      const warnDest = `/backups/a5-warn-dst-${id}`;
      cleanupDirs.push(warnSource, warnDest);
      await writeTextFile(SERVICES.lb, `${warnSource}/file.txt`, 'warning run\n');
      const warnConfig = await lb.createBackup({
        name: `a5-warn-${id}`,
        sourceKind: 'local',
        sourceType: 'path',
        sourcePath: warnSource,
        destinationKind: 'local',
        destinationPath: warnDest,
        schedule: '0 3 * * *',
        enabled: false,
        enableEncryption: false,
        enableDedup: false,
        deleteExtraneous: false,
        enableVersioning: false,
        enableFileRetention: false,
        postBackupCommands: 'exit 3',
      });
      configIds.push(warnConfig.id);

      await clearWebhookRequests();
      await clearSmtpMessages();
      const warnRun = await lb.runBackupToCompletion(warnConfig.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(warnRun.status).toBe('success');
      expect(warnRun.hasWarnings).toBe(true);
      expect(warnRun.logOutput ?? '').toContain('Post-backup command failed (exit 3)');

      const warningRequest = await waitFor(
        async () => {
          const rows = await readWebhookRequests();
          return rows.find(
            (request) =>
              request.path === `/good-a5-${id}` &&
              parseBody(request).event === 'backup.warning' &&
              parseBody(request).historyId === warnRun.id
          );
        },
        { timeoutMs: 30_000, intervalMs: 200, label: 'warning channel delivery' }
      );
      const warningPayload = parseBody(warningRequest);
      expect(warningPayload.event).toBe('backup.warning');
      expect(warningPayload.serverName).toBe('This host');
      expect(warningPayload.url).toBe(`https://lazy.example.test/history/${warnRun.id}`);
      expect(warningPayload.instanceName).toBe('A5 Box');
      expect(String(warningPayload.errorMessage)).toContain('warnings');

      const warningMail = await waitForSmtpMessage(
        (message) =>
          message.data.includes('Subject: [LazyBackup] Backup finished with warnings') &&
          message.text.includes(`https://lazy.example.test/history/${warnRun.id}`),
        'warning email delivery'
      );
      expect(warningMail.text).toContain('Server: This host');

      // Main webhook must not have received backup.warning while the setting is off.
      await sleep(700);
      const rowsAfterWarning = await readWebhookRequests();
      const mainWarnings = rowsAfterWarning.filter(
        (request) =>
          request.path === `/main-a5-${id}` &&
          parseBody(request).event === 'backup.warning' &&
          parseBody(request).historyId === warnRun.id
      );
      expect(mainWarnings).toHaveLength(0);

      // Turning failureWebhookWarnings on sends the next warning to main too.
      await setSettings(lb, { failureWebhookWarnings: 'true' });
      await clearWebhookRequests();
      await sleep(1100);
      const warnRun2 = await lb.runBackupToCompletion(warnConfig.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(warnRun2.status).toBe('success');
      expect(warnRun2.hasWarnings).toBe(true);
      await waitFor(
        async () => {
          const rows = await readWebhookRequests();
          return rows.find(
            (request) =>
              request.path === `/main-a5-${id}` &&
              parseBody(request).event === 'backup.warning' &&
              parseBody(request).historyId === warnRun2.id
          );
        },
        { timeoutMs: 30_000, intervalMs: 200, label: 'main webhook warning opt-in' }
      );

      // The app container log never contains the SMTP password either.
      const logs = await serviceLogs(SERVICES.lb, 2000);
      expect(logs).not.toContain(smtpPassword);
      for (const historyId of [failHistoryId, warnRun.id, warnRun2.id]) {
        const entry = await lb.getHistory(historyId);
        expect(entry.logOutput ?? '').not.toContain(smtpPassword);
      }
    },
    TIMEOUT
  );

  test(
    'a slow broken webhook channel does not block the good one; test buttons return real reasons',
    async () => {
      const brokenPath = `/slow/4000/broken-a5-${id}`;
      const goodPath = `/good2-a5-${id}`;
      const mainPath = `/main2-a5-${id}`;
      await setSettings(lb, {
        failureWebhookUrl: await webhookUrl(mainPath),
        failureWebhookMethod: 'POST',
        publicUrl: 'https://lazy.example.test',
        failureWebhookWarnings: 'false',
      });
      const good = await createChannel({
        name: `a5-good2-${id}`,
        type: 'webhook',
        config: { url: await webhookUrl(goodPath), method: 'POST' },
        events: ['backup.failed'],
      });
      const broken = await createChannel({
        name: `a5-broken-${id}`,
        type: 'webhook',
        config: { url: await webhookUrl(brokenPath), method: 'POST' },
        events: ['backup.failed'],
      });

      const source = `/data/a5-broken-src-${id}`;
      const missing = `/data/a5-broken-missing-${id}`;
      const dest = `/backups/a5-broken-dst-${id}`;
      cleanupDirs.push(source, dest);
      await writeTextFile(SERVICES.lb, `${source}/a.txt`, 'a\n');
      const config = await lb.createBackup({
        name: `a5-broken-run-${id}`,
        sourceKind: 'local',
        sourceType: 'path',
        sourcePath: missing,
        destinationKind: 'local',
        destinationPath: dest,
        schedule: '0 3 * * *',
        enabled: false,
        enableEncryption: false,
        enableDedup: false,
        deleteExtraneous: false,
        enableVersioning: false,
        enableFileRetention: false,
      });
      configIds.push(config.id);

      await clearWebhookRequests();
      const historyId = await lb.runBackup(config.id);
      const failed = await waitForRunTerminal(lb, historyId, { timeoutMs: RUN_TIMEOUT_MS });
      expect(failed.status).toBe('failed');

      // The good channel delivers while the slow broken one is still waiting.
      const goodRequest = await waitFor(
        async () => {
          const rows = await readWebhookRequests();
          return rows.find(
            (request) =>
              request.path === goodPath && parseBody(request).historyId === historyId
          );
        },
        { timeoutMs: 15_000, intervalMs: 100, label: 'good channel while broken is slow' }
      );
      expect(parseBody(goodRequest).event).toBe('backup.failed');
      const brokenDuring = await lb.get<ChannelView>(
        `/api/settings/channels/${broken.id}`
      );
      expect(brokenDuring.data.lastError ?? null).toBeNull();
      expect(brokenDuring.data.lastSentAt ?? null).toBeNull();

      // Main webhook also got the failure.
      await waitFor(
        async () => {
          const rows = await readWebhookRequests();
          return rows.find(
            (request) =>
              request.path === mainPath &&
              parseBody(request).event === 'backup.failed' &&
              parseBody(request).historyId === historyId
          );
        },
        { timeoutMs: 15_000, intervalMs: 100, label: 'main webhook delivery' }
      );

      // After the slow reply (HTTP 500) the broken channel's lastError has the reason.
      const brokenAfter = await waitFor(
        async () => {
          const view = await lb.get<ChannelView>(`/api/settings/channels/${broken.id}`);
          return view.data.lastError ? view.data : null;
        },
        { timeoutMs: 15_000, intervalMs: 300, label: 'broken channel lastError' }
      );
      expect(brokenAfter.lastError).toContain('HTTP 500');
      expect(brokenAfter.lastError).not.toContain(smtpPassword);
      // The good channel has a successful lastSentAt and no error.
      const goodAfter = await lb.get<ChannelView>(`/api/settings/channels/${good.id}`);
      expect(goodAfter.data.lastError ?? null).toBeNull();
      expect(goodAfter.data.lastSentAt).toBeTruthy();

      // Send test returns the real reason (HTTP status), not a generic 502.
      const failingWebhook = await createChannel({
        name: `a5-testfail-${id}`,
        type: 'webhook',
        config: { url: await webhookUrl(`/flaky/a5-test-${id}`), method: 'POST' },
        events: ['backup.failed'],
      });
      const webhookTest = await lb.post<{ error?: string }>(
        `/api/settings/channels/${failingWebhook.id}/test`,
        {
          type: 'webhook',
          config: failingWebhook.config,
        },
        { allowError: true }
      );
      expect(webhookTest.status).toBe(502);
      expect(webhookTest.data.error).toContain('HTTP 500');
      expect(webhookTest.data.error).not.toBe('Notification failed');

      // Main webhook test route returns the real upstream status too.
      const mainTest = await lb.post<{ error?: string }>(
        '/api/settings/webhook-test',
        { url: await webhookUrl(`/flaky/a5-main-test-${id}`), method: 'POST' },
        { allowError: true }
      );
      expect(mainTest.status).toBe(502);
      expect(mainTest.data.error).toContain('HTTP 500');

      // Success ping test route returns the real reason.
      const pingTest = await lb.post<{ error?: string }>(
        '/api/settings/success-ping-test',
        { url: await webhookUrl(`/flaky/a5-ping-test-${id}`), method: 'GET' },
        { allowError: true }
      );
      expect(pingTest.status).toBe(502);
      expect(pingTest.data.error).toContain('HTTP 500');

      // Broken email connection returns the SMTP reason.
      const badEmail = await createChannel({
        name: `a5-bademail-${id}`,
        type: 'email',
        config: {
          host: SMTP_SERVICE,
          port: 1,
          tls: 'none',
          from: 'lazybackup@example.test',
          to: ['ops@example.test'],
        },
        events: ['backup.failed'],
      });
      const emailTest = await lb.post<{ error?: string }>(
        `/api/settings/channels/${badEmail.id}/test`,
        { type: 'email', config: badEmail.config },
        { allowError: true }
      );
      expect(emailTest.status).toBe(502);
      expect(String(emailTest.data.error ?? '')).toMatch(/SMTP/i);
    },
    TIMEOUT
  );

  test(
    'per-backup success ping retries once after a 500 and succeeds',
    async () => {
      const source = `/data/a5-ping-src-${id}`;
      const destination = `/backups/a5-ping-dst-${id}`;
      const pingPath = `/flaky/a5-backup-ping-${id}`;
      cleanupDirs.push(source, destination);
      await writeTextFile(SERVICES.lb, `${source}/file.txt`, 'ping content\n');
      const config = await lb.createBackup({
        name: `a5-ping-${id}`,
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
        successPingUrl: await webhookUrl(pingPath),
      });
      configIds.push(config.id);
      const stored = await lb.get<{ successPingUrl?: string | null }>(
        `/api/backups/${config.id}`
      );
      expect(stored.data.successPingUrl).toBe(await webhookUrl(pingPath));

      await clearWebhookRequests();
      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');

      const twoRequests = await waitFor(
        async () => {
          const rows = await readWebhookRequests();
          const matching = rows.filter((request) => request.path === pingPath);
          return matching.length >= 2 ? matching : null;
        },
        { timeoutMs: 20_000, intervalMs: 200, label: 'per-backup ping retried after HTTP 500' }
      );
      expect(twoRequests).toHaveLength(2);
      expect(parseBody(twoRequests[0]!)).toEqual(parseBody(twoRequests[1]!));
    },
    TIMEOUT
  );
});
