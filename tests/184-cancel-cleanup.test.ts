/**
 * 184 — cancel cleanup with lifecycle hooks.
 *
 * When a run started its pre-backup commands (for example stopping a
 * service), an operator cancel must run the on-failure commands with
 * LB_STATUS=cancelled so the pre-backup work is undone. A cancel without
 * pre-backup commands still skips on-failure. Neither sends a failure webhook.
 *
 * Done for a server source (ssh-a) and a local source (the LazyBackup host),
 * cancelling while a bandwidth-limited transfer is really moving bytes.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  alertsForRun,
  FAILURE_WEBHOOK_KEYS,
  useFailureWebhook,
} from '../src/lib/data-safety';
import {
  restoreSettings,
  sleep,
  snapshotSettings,
  uniqueSuffix,
  waitFor,
  waitForWebhookReceiver,
  type SettingsSnapshot,
} from '../src/lib/auth-notify';
import { SERVICES, execInService, shQuote } from '../src/lib/env';
import { pathExists, readTextFile } from '../src/lib/fixtures';
import { LbClient } from '../src/lib/lb';
import {
  TEST_TIMEOUT_MS,
  createRootServer,
  pathBackupInput,
  waitForRunOutcome,
} from '../src/lib/server-paths';

const LB = SERVICES.lb;
const HOST = SERVICES.sshA;
const SLOW_BYTES = 6 * 1024 * 1024;
/** 150 KiB/s → a 6 MiB transfer takes ~41 s, leaving time to cancel. */
const SLOW_KBPS = 150;

let lb: LbClient;
let serverId = '';
let keyId = '';
let suffix = '';
let settings: SettingsSnapshot | null = null;
const configIds: string[] = [];
const cleanupPaths: Array<{ service: string; path: string }> = [];

async function cancelWhenActive(historyId: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const response = await lb.post(`/api/history/${historyId}/cancel`, undefined, {
      allowError: true,
    });
    if (response.status === 200) return;
    if (response.status !== 404) {
      throw new Error(
        `cancel(${historyId}) answered ${response.status}: ${response.text.slice(0, 500)}`
      );
    }
    await sleep(200);
  }
  throw new Error(`run ${historyId} never became cancellable`);
}

async function waitForPartialFile(service: string, destination: string): Promise<void> {
  await waitFor(
    async () => {
      const result = await execInService(
        service,
        `find ${shQuote(destination)} -type f 2>/dev/null | head -n 1`,
        { allowFailure: true }
      );
      return result.stdout.trim().length > 0;
    },
    { timeoutMs: 30_000, intervalMs: 150, label: `transfer into ${destination} to start` }
  );
}

async function runCancelScenario(options: {
  sourceKind: 'server' | 'local';
  withPreBackup: boolean;
}): Promise<void> {
  const id = uniqueSuffix();
  const fromServer = options.sourceKind === 'server';
  const sourceService = fromServer ? HOST : LB;
  const destinationService = fromServer ? LB : HOST;
  const hookService = fromServer ? HOST : LB;
  const source = `/data/cc-${options.sourceKind}-src-${id}`;
  const destination = fromServer
    ? `/backups/cc-${options.sourceKind}-dst-${id}`
    : `/data/cc-${options.sourceKind}-dst-${id}`;
  const marker = `/data/cc-${options.sourceKind}-stopped-${id}`;
  const statusFile = `/data/cc-${options.sourceKind}-status-${id}`;
  cleanupPaths.push(
    { service: sourceService, path: source },
    { service: destinationService, path: destination },
    { service: hookService, path: marker },
    { service: hookService, path: statusFile }
  );

  await execInService(
    sourceService,
    `mkdir -p ${shQuote(source)} && head -c ${SLOW_BYTES} /dev/urandom > ${shQuote(
      `${source}/big-random.bin`
    )}`
  );

  const input = fromServer
    ? pathBackupInput({
        name: `cc-${options.sourceKind}-${options.withPreBackup ? 'pre' : 'nopre'}-${id}`,
        sourceKind: 'server',
        serverId,
        sourcePath: source,
        destinationKind: 'local',
        destinationPath: destination,
      })
    : pathBackupInput({
        name: `cc-${options.sourceKind}-${options.withPreBackup ? 'pre' : 'nopre'}-${id}`,
        sourceKind: 'local',
        sourcePath: source,
        destinationKind: 'server',
        destinationServerId: serverId,
        destinationPath: destination,
      });

  const onFailureCommands = options.withPreBackup
    ? `printf '%s' "$LB_STATUS" > ${statusFile}; rm -f ${marker}`
    : `printf 'ran' > ${statusFile}`;
  const config = await lb.createBackup({
    ...input,
    bandwidthLimitKbps: SLOW_KBPS,
    ...(options.withPreBackup
      ? { preBackupCommands: `printf stopped > ${marker}` }
      : {}),
    onFailureCommands,
  });
  configIds.push(config.id);

  const historyId = await lb.runBackup(config.id);
  if (options.withPreBackup) {
    await waitFor(() => pathExists(hookService, marker), {
      timeoutMs: 30_000,
      intervalMs: 150,
      label: `pre-backup marker of ${config.name}`,
    });
  }
  await waitForPartialFile(destinationService, destination);
  await cancelWhenActive(historyId);
  const run = await waitForRunOutcome(lb, historyId, 120_000);

  expect(run.status).toBe('failed');
  expect(run.errorMessage).toBe('Cancelled by user');
  const log = run.logOutput ?? '';

  if (options.withPreBackup) {
    expect(log).toContain('========== On-Failure Commands ==========');
    expect(log).toContain('exit code: 0');
    expect(await readTextFile(hookService, statusFile)).toBe('cancelled');
    expect(await pathExists(hookService, marker)).toBe(false);
  } else {
    expect(log).not.toContain('========== On-Failure Commands ==========');
    expect(await pathExists(hookService, statusFile)).toBe(false);
  }

  await sleep(1500);
  expect(await alertsForRun(run.id), 'a cancel sends no failure webhook').toEqual([]);
}

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  suffix = uniqueSuffix();
  const server = await createRootServer(lb, HOST, 'cancel-cleanup');
  serverId = server.serverId;
  keyId = server.keyId;
  await waitForWebhookReceiver();
  settings = await snapshotSettings(lb, FAILURE_WEBHOOK_KEYS);
  await useFailureWebhook(lb, { path: `/cancel-cleanup-${suffix}` });
}, TEST_TIMEOUT_MS);

afterAll(async () => {
  for (const configId of configIds) {
    await lb.del(`/api/backups/${configId}`, { allowError: true }).catch(() => undefined);
  }
  for (const entry of cleanupPaths) {
    await execInService(entry.service, `rm -rf ${shQuote(entry.path)}`, {
      allowFailure: true,
    }).catch(() => undefined);
  }
  if (settings) await restoreSettings(lb, settings).catch(() => undefined);
  if (serverId) await lb.del(`/api/servers/${serverId}`, { allowError: true });
  if (keyId) await lb.del(`/api/ssh-keys/${keyId}`, { allowError: true });
}, TEST_TIMEOUT_MS);

describe('184 cancel cleanup', () => {
  test(
    'server source with pre-backup: cancel runs on-failure with LB_STATUS=cancelled and removes the marker',
    async () => {
      await runCancelScenario({ sourceKind: 'server', withPreBackup: true });
    },
    TEST_TIMEOUT_MS
  );

  test(
    'local source with pre-backup: cancel runs on-failure with LB_STATUS=cancelled and removes the marker',
    async () => {
      await runCancelScenario({ sourceKind: 'local', withPreBackup: true });
    },
    TEST_TIMEOUT_MS
  );

  test(
    'server source without pre-backup: cancel skips on-failure and sends no webhook',
    async () => {
      await runCancelScenario({ sourceKind: 'server', withPreBackup: false });
    },
    TEST_TIMEOUT_MS
  );

  test(
    'local source without pre-backup: cancel skips on-failure and sends no webhook',
    async () => {
      await runCancelScenario({ sourceKind: 'local', withPreBackup: false });
    },
    TEST_TIMEOUT_MS
  );
});
