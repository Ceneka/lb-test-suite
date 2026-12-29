/**
 * v0.8 — cancel a running backup (`POST /api/history/:id/cancel`) and the
 * optional per-backup run time limit (`runTimeoutMinutes`).
 *
 * Both runs copy a 12 MiB random file from the LazyBackup host to ssh-b with a
 * 150 KiB/s bandwidth limit, so the transfer alone takes ~82 s. That
 * makes the abort observable while rsync is really moving bytes:
 *
 * - cancel → 200 `{success, historyId}`; the run ends `failed` with
 *   errorMessage exactly `Cancelled by user`, no artifactPath, no webhook (not
 *   asserted here, covered by execute-backup unit tests).
 * - a second cancel is 409 "Run already finished"; an unknown id is 404.
 * - `runTimeoutMinutes: 1` stops the second run with
 *   `Cancelled: run exceeded its time limit of 1 min`.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { SERVICES, execInService, shQuote } from '../src/lib/env';
import { LbClient, type LbResponse } from '../src/lib/lb';
import {
  TEST_TIMEOUT_MS,
  createRootServer,
  pathBackupInput,
  uniqueSuffix,
  waitForRunOutcome,
} from '../src/lib/server-paths';

const SLOW_BYTES = 12 * 1024 * 1024;
/** 150 KiB/s → a 12 MiB transfer needs ~82 s (past the 1 min timeout). */
const SLOW_KBPS = 150;
const RUN_TIMEOUT_MINUTES = 1;

let lb: LbClient;
let serverId = '';
let keyId = '';
let suffix = '';
const configIds: string[] = [];
const createdDirs: Array<{ service: string; path: string }> = [];

async function createSlowSource(service: string, root: string): Promise<void> {
  await execInService(
    service,
    `mkdir -p ${shQuote(root)} && head -c ${SLOW_BYTES} /dev/urandom >${shQuote(`${root}/big-random.bin`)}`
  );
  createdDirs.push({ service, path: root });
}

/**
 * `POST /cancel` can race the run registration (the history row exists before
 * `executeBackup` registers its AbortController). Retry the 404 "not active in
 * this process" answer until the controller is registered; a 409 means the run
 * already finished, which would make the slow-transfer fixture useless.
 */
async function cancelWhenActive(historyId: string): Promise<LbResponse> {
  const deadline = Date.now() + 20_000;
  let last: LbResponse | null = null;
  while (Date.now() < deadline) {
    const response = await lb.post(`/api/history/${historyId}/cancel`, undefined, {
      allowError: true,
    });
    if (response.status === 200) return response;
    if (response.status !== 404) {
      throw new Error(
        `cancel(${historyId}) answered ${response.status}: ${response.text.slice(0, 500)}`
      );
    }
    last = response;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(
    `run ${historyId} never became cancellable: ${last?.text.slice(0, 300) ?? 'no response'}`
  );
}

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  suffix = uniqueSuffix();
  const server = await createRootServer(lb, SERVICES.sshB, 'cancel-ssh-b');
  serverId = server.serverId;
  keyId = server.keyId;
}, TEST_TIMEOUT_MS);

afterAll(async () => {
  for (const configId of configIds) {
    await lb.del(`/api/backups/${configId}`, { allowError: true });
  }
  for (const dir of createdDirs) {
    await execInService(dir.service, `rm -rf ${shQuote(dir.path)}`, { allowFailure: true });
  }
  await lb.del(`/api/servers/${serverId}`, { allowError: true });
  await lb.del(`/api/ssh-keys/${keyId}`, { allowError: true });
}, TEST_TIMEOUT_MS);

describe('85 cancel and run time limit', () => {
  test(
    'a running transfer is cancelled: failed, "Cancelled by user", no artifact',
    async () => {
      const id = uniqueSuffix();
      const source = `/data/cancel-src-${id}`;
      const destination = `/data/cancel-dst-${id}`;
      await createSlowSource(SERVICES.lb, source);
      createdDirs.push({ service: SERVICES.sshB, path: destination });

      const config = await lb.createBackup({
        ...pathBackupInput({
          name: `cancel-${id}`,
          sourceKind: 'local',
          sourcePath: source,
          destinationKind: 'server',
          destinationServerId: serverId,
          destinationPath: destination,
        }),
        bandwidthLimitKbps: SLOW_KBPS,
      });
      configIds.push(config.id);

      const historyId = await lb.runBackup(config.id);
      const cancelled = await cancelWhenActive(historyId);
      expect(cancelled.status).toBe(200);
      const body = cancelled.data as {
        success: boolean;
        message: string;
        historyId: string;
      };
      expect(body.success).toBe(true);
      expect(body.message).toBe('Cancellation requested');
      expect(body.historyId).toBe(historyId);

      const run = await waitForRunOutcome(lb, historyId, 180_000);
      expect(run.status).toBe('failed');
      expect(run.errorMessage).toBe('Cancelled by user');
      expect(run.artifactPath ?? null).toBeNull();
      expect(run.logOutput ?? '').toContain('Cancelled by user');

      // Already finished: nothing left to cancel.
      const again = await lb.post(`/api/history/${historyId}/cancel`, undefined, {
        allowError: true,
      });
      expect(again.status).toBe(409);
      expect((again.data as { error?: string }).error).toBe(
        'Run already finished; nothing to cancel'
      );

      // Unknown history id (never existed) is a 404.
      const unknown = await lb.post(
        `/api/history/cancel-unknown-${suffix}/cancel`,
        undefined,
        { allowError: true }
      );
      expect(unknown.status).toBe(404);
      expect((unknown.data as { error?: string }).error).toBe(
        'Backup history entry not found'
      );
    },
    TEST_TIMEOUT_MS
  );

  test(
    'runTimeoutMinutes stops an overrunning run with the documented message',
    async () => {
      const id = uniqueSuffix();
      const source = `/data/timeout-src-${id}`;
      const destination = `/data/timeout-dst-${id}`;
      await createSlowSource(SERVICES.lb, source);
      createdDirs.push({ service: SERVICES.sshB, path: destination });

      const config = await lb.createBackup({
        ...pathBackupInput({
          name: `timeout-${id}`,
          sourceKind: 'local',
          sourcePath: source,
          destinationKind: 'server',
          destinationServerId: serverId,
          destinationPath: destination,
        }),
        bandwidthLimitKbps: SLOW_KBPS,
        runTimeoutMinutes: RUN_TIMEOUT_MINUTES,
      });
      configIds.push(config.id);

      const startedAt = Date.now();
      const historyId = await lb.runBackup(config.id);
      const run = await waitForRunOutcome(lb, historyId, 200_000);
      const elapsedMs = Date.now() - startedAt;

      expect(run.status).toBe('failed');
      expect(run.errorMessage).toBe(
        `Cancelled: run exceeded its time limit of ${RUN_TIMEOUT_MINUTES} min`
      );
      expect(run.artifactPath ?? null).toBeNull();
      // The timer is one minute; an early abort for another reason would have
      // a different message, but keep a lower bound to prove the wait.
      expect(elapsedMs).toBeGreaterThanOrEqual(55_000);
    },
    TEST_TIMEOUT_MS
  );
});
