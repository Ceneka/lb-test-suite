/**
 * 115 — permissions and API guards for dedup verification/repair.
 *
 * - A `read_only` API token may run a quick verification (metadata only), but
 *   a deep verification (reads every pack) is 403 and repair is 403.
 * - Repair without `confirm: true` is 400 (both an empty body and false).
 * - Repair with no repairable damage after a clean verification is 409.
 * - Repair while a backup of the same config is running is 409 (and a manual
 *   verification during that backup is also 409).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  bearerRequest,
  mintApiToken,
  type MintedToken,
} from '../src/lib/auth-notify';
import { localPathDedupInput, writeRandomFile } from '../src/lib/dedup';
import {
  verifyAndWait,
  waitFor,
  type VerifyRunDetail,
} from '../src/lib/dedup-verify';
import { LB_PASSWORD, SERVICES, execInService, shQuote } from '../src/lib/env';
import { pathExists, writeTextFile } from '../src/lib/fixtures';
import { LbClient } from '../src/lib/lb';
import { RUN_TIMEOUT_MS, TEST_TIMEOUT_MS, uniqueSuffix } from '../src/lib/local-semantics';

let lb: LbClient;
let readOnlyToken: MintedToken | null = null;
const configIds: string[] = [];
const cleanupPaths: string[] = [];

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  readOnlyToken = await mintApiToken(lb, {
    name: `dv-readonly-${uniqueSuffix()}`,
    permissions: ['read_only'],
    currentPassword: LB_PASSWORD,
  });
}, 120_000);

afterAll(async () => {
  for (const configId of configIds) {
    await lb.del(`/api/backups/${configId}`, { allowError: true }).catch(() => undefined);
  }
  if (readOnlyToken) {
    await lb.del(`/api/api-tokens/${readOnlyToken.id}`, { allowError: true }).catch(() => undefined);
  }
  for (const target of cleanupPaths) {
    await execInService(SERVICES.lb, `rm -rf ${shQuote(target)}`, { allowFailure: true }).catch(
      () => undefined
    );
  }
}, TEST_TIMEOUT_MS);

describe('115 dedup verify/repair permissions', () => {
  test(
    'read_only token: quick verify 200, deep verify 403, repair 403',
    async () => {
      const id = uniqueSuffix();
      const source = `/data/dv-perm-src-${id}`;
      const destination = `/backups/dv-perm-dst-${id}`;
      cleanupPaths.push(source, destination);
      await writeRandomFile(SERVICES.lb, `${source}/data.bin`, 256 * 1024);
      const config = await lb.createBackup(
        localPathDedupInput({
          name: `dv-perm-${id}`,
          sourcePath: source,
          destinationPath: destination,
        })
      );
      configIds.push(config.id);
      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');

      const token = readOnlyToken!.token;
      const summary = await bearerRequest<{ runs: unknown[] }>(
        lb.baseUrl,
        token,
        'GET',
        `/api/backups/${config.id}/verify`
      );
      expect(summary.status).toBe(200);
      expect(Array.isArray(summary.data.runs)).toBe(true);

      // Quick verification is on the read_only exception list.
      const quick = await bearerRequest<VerifyRunDetail>(
        lb.baseUrl,
        token,
        'POST',
        `/api/backups/${config.id}/verify`,
        { readData: false, wait: true }
      );
      expect(quick.status).toBe(200);
      expect(quick.data.status).toBe('ok');
      expect(quick.data.readData).toBe(false);
      expect(quick.data.triggeredBy).toBe(readOnlyToken!.name);

      const quickDetail = await bearerRequest<VerifyRunDetail>(
        lb.baseUrl,
        token,
        'GET',
        `/api/verifications/${quick.data.id}`
      );
      expect(quickDetail.status).toBe(200);
      expect(quickDetail.data.id).toBe(quick.data.id);

      // Deep verification reads every pack and is refused for read_only tokens.
      const deep = await bearerRequest<{ error?: string }>(
        lb.baseUrl,
        token,
        'POST',
        `/api/backups/${config.id}/verify`,
        { readData: true, wait: true }
      );
      expect(deep.status).toBe(403);
      expect(String(deep.data.error ?? '')).toContain('read_only');
      expect(String(deep.data.error ?? '')).toContain('Deep verification');

      // Repair is a mutation and refused by the middleware for read_only.
      const repair = await bearerRequest<{ error?: string }>(
        lb.baseUrl,
        token,
        'POST',
        `/api/backups/${config.id}/repair`,
        { confirm: true }
      );
      expect(repair.status).toBe(403);
      expect(String(repair.data.error ?? '')).toContain('read_only');
    },
    TEST_TIMEOUT_MS
  );

  test(
    'repair guards: missing confirm 400, no damage 409, running backup 409',
    async () => {
      const id = uniqueSuffix();
      const source = `/data/dv-guard-src-${id}`;
      const destination = `/backups/dv-guard-dst-${id}`;
      cleanupPaths.push(source, destination);
      await writeRandomFile(SERVICES.lb, `${source}/data.bin`, 256 * 1024);
      const config = await lb.createBackup(
        localPathDedupInput({
          name: `dv-guard-${id}`,
          sourcePath: source,
          destinationPath: destination,
        })
      );
      configIds.push(config.id);
      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');

      // Missing / false confirmation is 400.
      for (const body of [{}, { confirm: false }, { confirm: 'yes' }]) {
        const missingConfirm = await lb.post<{ error?: string }>(
          `/api/backups/${config.id}/repair`,
          body,
          { allowError: true }
        );
        expect(missingConfirm.status).toBe(400);
        expect(String(missingConfirm.data.error ?? '')).toContain('confirm=true');
      }

      // A clean deep verification leaves nothing to repair -> 409.
      const clean = await verifyAndWait(lb, config.id, true);
      expect(clean.status).toBe('ok');
      expect((clean.result as { ok: boolean }).ok).toBe(true);
      const noDamage = await lb.post<{ error?: string }>(
        `/api/backups/${config.id}/repair`,
        { confirm: true },
        { allowError: true }
      );
      expect(noDamage.status).toBe(409);
      expect(String(noDamage.data.error ?? '')).toContain('no repairable damage');

      // A backup held in its pre-backup command blocks repair and manual verify.
      const holdSource = `/data/dv-guard-hold-src-${id}`;
      const holdDestination = `/backups/dv-guard-hold-dst-${id}`;
      const started = `/data/dv-guard-started-${id}`;
      const release = `/data/dv-guard-release-${id}`;
      cleanupPaths.push(holdSource, holdDestination, started, release);
      await writeTextFile(SERVICES.lb, `${holdSource}/file.txt`, 'hold fixture\n');

      const holdConfig = await lb.createBackup({
        ...localPathDedupInput({
          name: `dv-guard-hold-${id}`,
          sourcePath: holdSource,
          destinationPath: holdDestination,
        }),
        preBackupCommands: [
          `touch ${shQuote(started)}`,
          `while [ ! -f ${shQuote(release)} ]; do sleep 0.2; done`,
        ].join('\n'),
      });
      configIds.push(holdConfig.id);

      let historyId = '';
      try {
        historyId = await lb.runBackup(holdConfig.id);
        await waitFor(
          async () => ((await pathExists(SERVICES.lb, started)) ? true : null),
          { timeoutMs: 30_000, intervalMs: 200, label: 'backup pre-command to start' }
        );
        const runningRow = await lb.getHistory(historyId);
        expect(runningRow.status).toBe('running');

        const blockedRepair = await lb.post<{ error?: string }>(
          `/api/backups/${holdConfig.id}/repair`,
          { confirm: true },
          { allowError: true }
        );
        expect(blockedRepair.status).toBe(409);
        expect(String(blockedRepair.data.error ?? '')).toContain('Cannot repair while a backup');

        const blockedVerify = await lb.post<{ error?: string }>(
          `/api/backups/${holdConfig.id}/verify`,
          { readData: false, wait: true },
          { allowError: true }
        );
        expect(blockedVerify.status).toBe(409);
        expect(String(blockedVerify.data.error ?? '')).toContain('Cannot verify while a backup');
      } finally {
        await writeTextFile(SERVICES.lb, release, 'release\n').catch(() => undefined);
        if (historyId) {
          const finished = await lb
            .waitForRun(historyId, { timeoutMs: RUN_TIMEOUT_MS })
            .catch(() => null);
          expect(finished?.status ?? 'success').toBe('success');
        }
      }
      expect((await lb.getHistory(historyId)).status).toBe('success');
    },
    TEST_TIMEOUT_MS
  );
});
