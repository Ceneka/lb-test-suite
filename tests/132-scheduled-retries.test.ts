/**
 * 132 — automatic retries for failed scheduled runs.
 *
 * A scheduled run to a down SSH destination fails:
 *   - row `failed` with `retryState=scheduled` and `retryAt` ≈ 5 min later,
 *     and NO failure webhook yet (deferred while the chain is alive);
 *   - restarting the instance before `retryAt` keeps the chain (persisted in
 *     SQLite). While stopped, the test advances `retry_at` to a few seconds
 *     ahead in the instance SQLite so it does not wait the full 5-minute
 *     backoff (the original 5-minute value is asserted first);
 *   - repairing the destination (server host/port) lets the retry run; it
 *     succeeds, the failed row becomes `recovered` with `recoveredByHistoryId`,
 *     the retry log starts with the retry marker, and still no failure webhook
 *     arrived.
 * Another scheduled config keeps failing until the single allowed retry is
 * exhausted: the failure webhook fires exactly ONCE with `retryAttempts=1`.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  clearWebhookRequests,
  readWebhookRequests,
  setSettings,
  sleep,
  waitFor,
  waitForWebhookReceiver,
  waitForWebhookRequest,
  webhookUrl,
  type WebhookRequest,
} from '../src/lib/auth-notify';
import { SSH, execInService, shQuote, testSshPrivateKey } from '../src/lib/env';
import { writeTextFile } from '../src/lib/fixtures';
import {
  REL,
  resetRelInstance,
  runInRelInstance,
  startRelInstance,
  stopRelInstance,
} from '../src/lib/instances';
import { LbClient } from '../src/lib/lb';
import { uniqueSuffix } from '../src/lib/server-paths';

const SERVICE = REL.retry;
const TEST_IMAGE = 'lbt-lazybackup:dev';
const TEST_TIMEOUT_MS = 300_000;
const FAR_SCHEDULE = '0 0 1 1 *';

type RetryHistory = {
  id: string;
  configId: string;
  status: string;
  startTime: string;
  endTime?: string | null;
  errorMessage?: string | null;
  logOutput?: string | null;
  artifactPath?: string | null;
  retryState?: string | null;
  retryAt?: string | null;
  retryAttempt?: number | null;
  recoveredByHistoryId?: string | null;
};

let lb: LbClient;
let suffix = '';
let webhookPath = '';
let keyId = '';
let serverId = '';
let serverName = '';
let bServerId = '';
let bServerName = '';
let aCfg = { id: '', name: '', source: '', destination: '' };
let bCfg = { id: '', name: '', source: '', destination: '' };
let aFailedId = '';
let bFailedId = '';

async function historyOf(configId: string): Promise<RetryHistory[]> {
  const res = await lb.get<{ history: RetryHistory[] }>(
    `/api/history?configId=${encodeURIComponent(configId)}&limit=50`
  );
  return res.data.history.slice().sort((x, y) => Date.parse(x.startTime) - Date.parse(y.startTime));
}

async function detailOf(historyId: string): Promise<RetryHistory> {
  return (await lb.get<RetryHistory>(`/api/history/${historyId}`)).data;
}

async function requests(): Promise<WebhookRequest[]> {
  return (await readWebhookRequests()).filter((r) => r.path === webhookPath);
}

async function waitForFirstFailure(configId: string, timeoutMs = 180_000): Promise<RetryHistory> {
  return waitFor(
    async () => {
      const rows = await historyOf(configId);
      const success = rows.find((r) => r.status === 'success');
      if (success) {
        throw new Error(`expected failure but run ${success.id} succeeded`);
      }
      return rows.find((r) => r.status === 'failed') ?? null;
    },
    { timeoutMs, intervalMs: 500, label: `first scheduled failure of ${configId}` }
  );
}

function assertScheduledFiveMin(row: RetryHistory): void {
  expect(row.status).toBe('failed');
  expect(row.retryState).toBe('scheduled');
  expect(row.retryAt).toBeTruthy();
  const retryAtMs = Date.parse(String(row.retryAt));
  const endedMs = row.endTime ? Date.parse(row.endTime) : Date.now();
  expect(Number.isFinite(retryAtMs)).toBe(true);
  const diff = retryAtMs - endedMs;
  expect(diff, `retryAt should be ~5 min after failure, got ${diff}ms`).toBeGreaterThan(4 * 60_000);
  expect(diff).toBeLessThan(6 * 60_000);
}

async function stopAndAccelerateRetry(historyId: string, secondsAhead = 20): Promise<void> {
  expect(/^[A-Za-z0-9_-]+$/.test(historyId), `unsafe history id ${historyId}`).toBe(true);
  const newEpoch = Math.floor(Date.now() / 1000) + secondsAhead;
  await stopRelInstance(SERVICE);
  await runInRelInstance(
    SERVICE,
    `sqlite3 /app/data/data.db "UPDATE backup_history SET retry_at = ${newEpoch} WHERE id = '${historyId}';"`,
    { image: TEST_IMAGE }
  );
}

async function restartAndLogin(): Promise<void> {
  const fresh = await startRelInstance(SERVICE, { image: TEST_IMAGE });
  await fresh.login('lbt-test-password-123');
  lb = fresh;
}

beforeAll(async () => {
  suffix = uniqueSuffix();
  await resetRelInstance(SERVICE);
  lb = await startRelInstance(SERVICE, { image: TEST_IMAGE });
  await lb.bootstrap();

  await waitForWebhookReceiver();
  webhookPath = `/rel-retry-${suffix}`;
  await clearWebhookRequests();
  await setSettings(lb, {
    scheduledRunRetries: '1',
    failureWebhookUrl: await webhookUrl(webhookPath),
    failureWebhookMethod: 'POST',
    failureWebhookHeaders: JSON.stringify({ 'X-LBT-Event': '{{event}}' }),
    failureWebhookBody: JSON.stringify({
      event: '{{event}}',
      historyId: '{{historyId}}',
      configId: '{{configId}}',
      retryAttempts: '{{retryAttempts}}',
      title: '{{title}}',
    }),
  });

  keyId = (await lb.createSshKey(`rel-retry-key-${suffix}`, await testSshPrivateKey())).id;
  serverName = `rel-retry-down-${suffix}`;
  const down = await lb.createServer({
    name: serverName,
    host: 'ssh-a',
    port: 22222, // nothing listens here → connection refused (retryable)
    username: SSH.root.username,
    authType: 'key',
    sshKeyId: keyId,
  });
  serverId = down.id;
  bServerName = `rel-retry-down-b-${suffix}`;
  const downB = await lb.createServer({
    name: bServerName,
    host: 'ssh-a',
    port: 22222,
    username: SSH.root.username,
    authType: 'key',
    sshKeyId: keyId,
  });
  bServerId = downB.id;

  const makeCfg = async (label: string, destinationServerId: string) => {
    const source = `/data/rel-retry-${label}-src-${suffix}`;
    const destination = `/data/rel-retry-${label}-dst-${suffix}`;
    await writeTextFile(SERVICE, `${source}/file.txt`, `retry ${label}\n`);
    const cfg = await lb.createBackup({
      name: `rel-retry-${label}-${suffix}`,
      sourceKind: 'local',
      sourceType: 'path',
      sourcePath: source,
      destinationKind: 'server',
      destinationServerId,
      destinationPath: destination,
      schedule: '* * * * *',
      enabled: true,
      enableEncryption: false,
      enableDedup: false,
      deleteExtraneous: false,
      enableVersioning: false,
      enableFileRetention: false,
    });
    return { id: cfg.id, name: `rel-retry-${label}-${suffix}`, source, destination };
  };
  aCfg = await makeCfg('a', serverId);
  bCfg = await makeCfg('b', bServerId);

  // Both fire on the next minute boundary; once their first scheduled runs
  // fail, move their schedules far away so no extra tick races the test.
  const [aFailed, bFailed] = await Promise.all([
    waitForFirstFailure(aCfg.id),
    waitForFirstFailure(bCfg.id),
  ]);
  aFailedId = aFailed.id;
  bFailedId = bFailed.id;
  await lb.put(`/api/backups/${aCfg.id}`, { schedule: FAR_SCHEDULE });
  await lb.put(`/api/backups/${bCfg.id}`, { schedule: FAR_SCHEDULE });
  assertScheduledFiveMin(aFailed);
  assertScheduledFiveMin(bFailed);
}, 240_000);

afterAll(async () => {
  await stopRelInstance(SERVICE).catch(() => undefined);
}, 120_000);

describe('132 scheduled retries', () => {
  test(
    'deferred failure survives a restart, destination repair lets the retry succeed; no webhook',
    async () => {
      // No failure webhook yet while the retry chain is alive.
      await sleep(500);
      expect((await requests()).filter((r) => r.body.includes(aFailedId))).toHaveLength(0);

      // Restart before retryAt with the persisted retry_at advanced in SQLite
      // (the original ≈5 min value was asserted in beforeAll).
      await stopAndAccelerateRetry(aFailedId);
      await restartAndLogin();

      // Repair the destination: point the server row at the real ssh-a:22.
      const repaired = await lb.put(`/api/servers/${serverId}`, {
        name: serverName,
        host: 'ssh-a',
        port: SSH.port,
        username: SSH.root.username,
        authType: 'key',
        sshKeyId: keyId,
      });
      expect(repaired.status).toBe(200);

      // The re-armed retry runs and succeeds.
      const success = await waitFor(
        async () => {
          const rows = await historyOf(aCfg.id);
          const failedAgain = rows.find((r) => r.status === 'failed' && r.id !== aFailedId);
          if (failedAgain) {
            throw new Error(`retry run ${failedAgain.id} failed: ${failedAgain.errorMessage}`);
          }
          return rows.find((r) => r.status === 'success') ?? null;
        },
        { timeoutMs: 90_000, intervalMs: 500, label: 'retry run for A to succeed' }
      );
      // Wait until the retry log header is written (it is prepended after the
      // backup finishes, right after the success row appears).
      const successDetail = await waitFor(
        async () => {
          const row = await detailOf(success.id);
          return row.logOutput?.includes(`Retry 1 of 1 after failed run ${aFailedId}`)
            ? row
            : null;
        },
        { timeoutMs: 15_000, intervalMs: 200, label: 'retry marker in A log' }
      );
      expect(successDetail.retryAttempt).toBe(1);
      expect(successDetail.status).toBe('success');
      expect(successDetail.artifactPath ?? '').toContain(`rel-retry-a-dst-${suffix}`);

      const recovered = await detailOf(aFailedId);
      expect(recovered.status).toBe('failed');
      expect(recovered.retryState).toBe('recovered');
      expect(recovered.recoveredByHistoryId).toBe(success.id);
      expect(recovered.retryAt ?? null).toBeNull();

      // The repaired destination really received the file.
      const landed = await execInService(
        'ssh-a',
        `cat ${shQuote(`${aCfg.destination}/file.txt`)}`
      );
      expect(landed.stdout).toBe('retry a\n');

      // No failure webhook for the recovered chain (even after a settle wait).
      await sleep(1_000);
      const aRequests = (await requests()).filter(
        (r) => r.body.includes(aCfg.id) || r.body.includes(aFailedId)
      );
      expect(aRequests, JSON.stringify(aRequests)).toHaveLength(0);

      await lb.put(`/api/backups/${aCfg.id}`, { enabled: false });
    },
    TEST_TIMEOUT_MS
  );

  test(
    'exhausted retry chain sends the failure webhook exactly once',
    async () => {
      await clearWebhookRequests();
      expect((await requests()).length).toBe(0);

      // Restart before B's retryAt with the persisted retry_at advanced.
      await stopAndAccelerateRetry(bFailedId);
      await restartAndLogin();

      // The single retry runs (still against the down destination), fails,
      // the chain is exhausted and the failure webhook fires.
      const secondFailure = await waitFor(
        async () => {
          const rows = await historyOf(bCfg.id);
          return rows.find((r) => r.id !== bFailedId && r.status === 'failed') ?? null;
        },
        { timeoutMs: 90_000, intervalMs: 500, label: 'exhausted retry run for B' }
      );
      expect(secondFailure.retryAttempt).toBe(1);
      expect(secondFailure.startTime).toBeTruthy();
      const secondDetail = await detailOf(secondFailure.id);
      expect(secondDetail.logOutput ?? '').toContain(
        `Retry 1 of 1 after failed run ${bFailedId}`
      );

      const delivered = await waitForWebhookRequest(
        (r) => r.path === webhookPath && r.body.includes('"event":"backup.failed"'),
        { label: `exhausted failure webhook for B`, timeoutMs: 30_000 }
      );
      const body = JSON.parse(delivered.body) as Record<string, string>;
      expect(body.event).toBe('backup.failed');
      expect(body.configId).toBe(bCfg.id);
      expect(body.historyId).toBe(secondFailure.id);
      expect(body.retryAttempts).toBe('1');
      expect(body.title).toBe('Backup failed');
      expect(delivered.headers['x-lbt-event']).toBe('backup.failed');

      // Exactly one webhook: settle, then still one request.
      await sleep(2_000);
      const all = await requests();
      expect(all.length, JSON.stringify(all.map((r) => r.body))).toBe(1);

      // Both failed rows are resolved as exhausted.
      const first = await detailOf(bFailedId);
      const second = await detailOf(secondFailure.id);
      expect(first.retryState).toBe('exhausted');
      expect(first.retryAt ?? null).toBeNull();
      expect(second.retryState).toBe('exhausted');
      await lb.put(`/api/backups/${bCfg.id}`, { enabled: false });
    },
    TEST_TIMEOUT_MS
  );
});
