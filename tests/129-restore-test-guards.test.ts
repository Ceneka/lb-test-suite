/**
 * 129 — restore-test guards and unavailable outcomes.
 *
 * C11. `lazybackup_instance` → 400; `read_only` token → 403 on POST (GET
 *      allowed); Bro Space peer destination → `unavailable`; no Docker on
 *      this host → `unavailable`; neither unavailable outcome sends a failure
 *      webhook. MCP `test_restore` works for a normal token.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  bearerRequest,
  clearWebhookRequests,
  mcpRequest,
  mintApiToken,
  readWebhookRequests,
  restoreSettings,
  setSettings,
  sleep,
  snapshotSettings,
  waitForWebhookReceiver,
  webhookUrl,
  type MintedToken,
  type SettingsSnapshot,
  type WebhookRequest,
} from '../src/lib/auth-notify';
import {
  ensureAgeVault,
  ensureBroPairing,
  peerBackupInput,
  waitForDelivery,
  type BroPair,
} from '../src/lib/bro';
import {
  POSTGRES_CHECKSUM_SQL,
  RUN_TIMEOUT_MS,
  TEST_TIMEOUT_MS,
  idSuffix,
  postgresSeedSql,
  uniqueSuffix,
} from '../src/lib/docker-db';
import { LB_PASSWORD, POSTGRES, SERVICES, compose, execInService, shQuote } from '../src/lib/env';
import { writeTextFile } from '../src/lib/fixtures';
import { LbClient } from '../src/lib/lb';
import {
  instanceBackupInput,
  localPathBackupInput,
  RUN_TIMEOUT_MS as LOCAL_RUN_TIMEOUT_MS,
} from '../src/lib/local-semantics';
import {
  assertNoRestoreTestLeftovers,
  listLazybackupTmpEntries,
  restoreTestAndWait,
  waitFor,
} from '../src/lib/restore-test';

const WEBHOOK_KEYS = [
  'failureWebhookUrl',
  'failureWebhookMethod',
  'failureWebhookHeaders',
  'failureWebhookBody',
] as const;

type ToolCallResult = {
  result?: { content?: Array<{ type: string; text?: string }>; isError?: boolean };
  error?: { code: number; message: string };
};

let lb: LbClient;
let peer: LbClient;
let pair: BroPair;
let previousSettings: SettingsSnapshot;
let hookPath = '';
let readOnlyToken: MintedToken;
let plainToken: MintedToken;
let pathConfigId = '';
let pathConfigName = '';
let instanceConfigId = '';
let peerConfigId = '';
let peerRunId = '';
let pgConfigId = '';
let pgDatabase = '';
const configIds: string[] = [];
const cleanupDirs: Array<{ service: string; path: string }> = [];

async function postgresSql(database: string, sql: string): Promise<string> {
  const b64 = Buffer.from(sql, 'utf8').toString('base64');
  const res = await execInService(
    SERVICES.postgres,
    `printf '%s' ${shQuote(b64)} | base64 -d | PGPASSWORD=lbtpass psql -X -q -tA -v ON_ERROR_STOP=1 -h 127.0.0.1 -U lbt -d ${shQuote(database)}`
  );
  return res.stdout.trim();
}

function parseBody(request: WebhookRequest): Record<string, unknown> | null {
  try {
    return JSON.parse(request.body) as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function noWebhookFor(verifyId: string): Promise<void> {
  await sleep(400);
  const requests = (await readWebhookRequests())
    .filter((request) => request.path === hookPath)
    .map(parseBody)
    .filter((body) => body && body.historyId === verifyId);
  expect(
    requests,
    `unexpected webhook for restore test ${verifyId}: ${JSON.stringify(requests)}`
  ).toHaveLength(0);
}

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  peer = await LbClient.create('lb-peer');
  await peer.bootstrap();
  previousSettings = await snapshotSettings(lb, WEBHOOK_KEYS);
  await waitForWebhookReceiver();
  hookPath = `/rt-guards-${uniqueSuffix()}`;
  await clearWebhookRequests();
  await setSettings(lb, {
    failureWebhookUrl: await webhookUrl(hookPath),
    failureWebhookMethod: 'POST',
    failureWebhookHeaders: JSON.stringify({
      'X-LBT-Event': '{{event}}',
      'X-LBT-Title': '{{title}}',
    }),
    failureWebhookBody: '',
  });

  await ensureAgeVault(lb);
  pair = await ensureBroPairing(lb, peer);

  const suffix = uniqueSuffix();
  readOnlyToken = await mintApiToken(lb, {
    name: `rt-ro-${suffix}`,
    permissions: ['read_only'],
    currentPassword: LB_PASSWORD,
  });
  plainToken = await mintApiToken(lb, {
    name: `rt-plain-${suffix}`,
    permissions: [],
    currentPassword: LB_PASSWORD,
  });

  // Path tree backup for guards, read_only and MCP test_restore.
  const pathSource = `/data/rt-guard-src-${suffix}`;
  const pathDestination = `/backups/rt-guard-dst-${suffix}`;
  cleanupDirs.push(
    { service: SERVICES.lb, path: pathSource },
    { service: SERVICES.lb, path: pathDestination }
  );
  await writeTextFile(SERVICES.lb, `${pathSource}/a.txt`, 'guard a\n');
  await writeTextFile(SERVICES.lb, `${pathSource}/sub/b.txt`, 'guard b\n');
  pathConfigName = `rt-guard-${suffix}`;
  const pathConfig = await lb.createBackup(
    localPathBackupInput({
      name: pathConfigName,
      sourcePath: pathSource,
      destinationPath: pathDestination,
    })
  );
  pathConfigId = pathConfig.id;
  configIds.push(pathConfigId);
  const pathRun = await lb.runBackupToCompletion(pathConfigId, {
    timeoutMs: LOCAL_RUN_TIMEOUT_MS,
  });
  expect(pathRun.status).toBe('success');

  // lazybackup_instance config (rejected with 400 before any run).
  const instanceDestination = `/backups/rt-guard-inst-${suffix}`;
  cleanupDirs.push({ service: SERVICES.lb, path: instanceDestination });
  const instanceConfig = await lb.createBackup(
    instanceBackupInput({
      name: `rt-guard-inst-${suffix}`,
      destinationPath: instanceDestination,
    })
  );
  instanceConfigId = instanceConfig.id;
  configIds.push(instanceConfigId);

  // Peer destination backup (unavailable restore test).
  const peerSource = `/data/rt-guard-peer-src-${suffix}`;
  cleanupDirs.push({ service: SERVICES.lb, path: peerSource });
  await writeTextFile(SERVICES.lb, `${peerSource}/file.txt`, 'peer guard fixture\n');
  const peerConfig = await lb.createBackup(
    peerBackupInput({
      name: `rt-guard-peer-${suffix}`,
      sourcePath: peerSource,
      destinationPath: `rt-guard-peer-${suffix}`,
      destinationPeerId: pair.lbSide.id,
    })
  );
  peerConfigId = peerConfig.id;
  configIds.push(peerConfigId);
  const peerRun = await lb.runBackupToCompletion(peerConfigId, { timeoutMs: RUN_TIMEOUT_MS });
  expect(peerRun.status).toBe('success');
  peerRunId = peerRun.id;
  const delivered = await waitForDelivery({
    client: lb,
    peerClient: peer,
    friendPeerId: pair.peerSide.id,
    historyId: peerRunId,
  });
  expect(delivered.mailboxPending).toBe(false);

  // PostgreSQL backup for the "no Docker" unavailable case.
  const pgId = idSuffix();
  pgDatabase = `rtnopg${pgId}`;
  await postgresSql('postgres', `CREATE DATABASE "${pgDatabase}" OWNER lbt;`);
  await postgresSql(pgDatabase, postgresSeedSql(20));
  const pgDestination = `/backups/rt-nopg-${pgId}`;
  cleanupDirs.push({ service: SERVICES.lb, path: pgDestination });
  const pgConfig = await lb.createBackup({
    name: `rt-nopg-${pgId}`,
    sourceKind: 'local',
    sourceType: 'database',
    dbEngine: 'postgres',
    dbClient: 'native',
    dbHost: POSTGRES.host,
    dbPort: POSTGRES.port,
    dbUser: POSTGRES.user,
    dbPassword: POSTGRES.password,
    sourcePath: pgDatabase,
    destinationKind: 'local',
    destinationPath: pgDestination,
    schedule: '0 3 * * *',
    enabled: false,
    enableEncryption: false,
    enableDedup: false,
    enableVersioning: false,
    enableFileRetention: false,
  });
  pgConfigId = pgConfig.id;
  configIds.push(pgConfigId);
  const pgRun = await lb.runBackupToCompletion(pgConfigId, { timeoutMs: RUN_TIMEOUT_MS });
  expect(pgRun.status).toBe('success');
}, 240_000);

afterAll(async () => {
  for (const configId of configIds) {
    await lb.del(`/api/backups/${configId}`, { allowError: true }).catch(() => undefined);
  }
  if (readOnlyToken?.id) {
    await lb.del(`/api/api-tokens/${readOnlyToken.id}`, { allowError: true }).catch(() => undefined);
  }
  if (plainToken?.id) {
    await lb.del(`/api/api-tokens/${plainToken.id}`, { allowError: true }).catch(() => undefined);
  }
  if (pgDatabase) {
    await postgresSql('postgres', `DROP DATABASE IF EXISTS "${pgDatabase}" WITH (FORCE);`).catch(
      () => undefined
    );
  }
  for (const dir of cleanupDirs) {
    await execInService(dir.service, `rm -rf ${shQuote(dir.path)}`, {
      allowFailure: true,
    }).catch(() => undefined);
  }
  await restoreSettings(lb, previousSettings).catch(() => undefined);
}, TEST_TIMEOUT_MS);

describe('129 restore test guards', () => {
  test(
    'C11: instance backups are 400; read_only GET 200 / POST 403; MCP test_restore works',
    async () => {
      const instanceRes = await lb.post<{ error?: string }>(
        `/api/backups/${instanceConfigId}/restore-test`,
        { wait: true },
        { allowError: true }
      );
      expect(instanceRes.status).toBe(400);
      expect(String(instanceRes.data.error ?? '')).toContain(
        'not available for LazyBackup instance backups'
      );

      const summaryRo = await bearerRequest<{ runs: unknown[] }>(
        lb.baseUrl,
        readOnlyToken.token,
        'GET',
        `/api/backups/${pathConfigId}/restore-test`
      );
      expect(summaryRo.status).toBe(200);
      expect(Array.isArray(summaryRo.data.runs)).toBe(true);

      const postRo = await bearerRequest<{ error?: string }>(
        lb.baseUrl,
        readOnlyToken.token,
        'POST',
        `/api/backups/${pathConfigId}/restore-test`,
        { wait: true }
      );
      expect(postRo.status).toBe(403);
      expect(String(postRo.data.error ?? '')).toMatch(/read_only/i);

      // MCP tools/list for read_only hides test_restore / list_backup_files.
      const roTools = await mcpRequest<{ result?: { tools?: Array<{ name: string }> } }>(
        lb.baseUrl,
        readOnlyToken.token,
        { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }
      );
      const roNames = (roTools.json?.result?.tools ?? []).map((tool) => tool.name);
      expect(roNames).not.toContain('test_restore');
      expect(roNames).not.toContain('list_backup_files');

      // Normal token can call MCP test_restore.
      const mcp = await mcpRequest<ToolCallResult>(
        lb.baseUrl,
        plainToken.token,
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'test_restore',
            arguments: { id: pathConfigId, wait: true },
          },
        }
      );
      expect(mcp.status).toBe(200);
      expect(mcp.json?.error).toBeUndefined();
      expect(mcp.json?.result?.isError).toBeFalsy();
      const text = mcp.json?.result?.content?.[0]?.text ?? '';
      const row = JSON.parse(text) as {
        id: string;
        kind: string;
        status: string;
        triggeredBy: string;
        result?: { ok?: boolean; status?: string };
      };
      expect(row.kind).toBe('restore_test');
      expect(row.status).toBe('ok');
      expect(row.triggeredBy).toBe('mcp');
      expect(row.result?.ok).toBe(true);
      expect(row.result?.status).toBe('ok');
    },
    TEST_TIMEOUT_MS
  );

  test(
    'C11: Bro Space peer destination reports unavailable without a webhook',
    async () => {
      const baseline = await listLazybackupTmpEntries('lb');
      const row = await restoreTestAndWait(lb, peerConfigId, { historyId: peerRunId });
      expect(row.status).toBe('unavailable');
      const result = row.result!;
      expect(result.kind).toBe('restore_test');
      expect(result.ok).toBe(false);
      expect(result.status).toBe('unavailable');
      expect(String(result.unavailableReason)).toContain('Bro Space peer destinations');
      expect(String(row.errorMessage)).toContain('Bro Space peer destinations');
      expect(row.logOutput ?? '').toContain('Restore test could not run here');
      await assertNoRestoreTestLeftovers(baseline);
      await noWebhookFor(row.id);
    },
    TEST_TIMEOUT_MS
  );

  test(
    'C11: no Docker available reports unavailable without a webhook; source DB stays intact',
    async () => {
      const baseline = await listLazybackupTmpEntries('lb');
      const checksumBefore = await postgresSql(pgDatabase, POSTGRES_CHECKSUM_SQL);
      await compose(['stop', SERVICES.dind]);
      try {
        const row = await restoreTestAndWait(lb, pgConfigId, { timeoutMs: 120_000 });
        expect(row.status, `log:\n${row.logOutput ?? ''}\nerror: ${row.errorMessage ?? ''}`).toBe(
          'unavailable'
        );
        const result = row.result!;
        expect(result.kind).toBe('restore_test');
        expect(result.ok).toBe(false);
        expect(result.status).toBe('unavailable');
        expect(String(result.unavailableReason)).toMatch(/No Docker engine is available/i);
        expect(String(row.errorMessage)).toMatch(/No Docker engine is available/i);
        expect(row.logOutput ?? '').toContain('Restore test could not run here');
        expect(row.logOutput ?? '').toMatch(/Docker is not available/i);
        await assertNoRestoreTestLeftovers(baseline, { checkContainers: false });
        await noWebhookFor(row.id);
      } finally {
        await compose(['start', SERVICES.dind]);
        await waitFor(
          async () => {
            const res = await execInService(SERVICES.lb, 'docker info >/dev/null 2>&1', {
              allowFailure: true,
            });
            return res.code === 0 ? true : null;
          },
          { timeoutMs: 180_000, intervalMs: 1_000, label: 'dind to come back after restart' }
        );
      }
      expect(await postgresSql(pgDatabase, POSTGRES_CHECKSUM_SQL)).toBe(checksumBefore);
    },
    TEST_TIMEOUT_MS
  );
});
