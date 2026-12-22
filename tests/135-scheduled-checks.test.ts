/**
 * 135 — scheduled deduplicated-store verification and scheduled restore tests.
 *
 * Gated behind `LBT_SCHEDULED_CHECKS=1`: the product's first scheduler tick
 * runs ~15 minutes after boot, so this file is skipped in a normal suite run
 * and run explicitly at least once per release.
 *
 * One private instance (`lb-rel-sched`) has two successful backups and the
 * instance settings `dedupVerifyIntervalDays: 1` + `dedupDeepVerifyIntervalDays: 1`:
 *   - config A: deduplicated path backup (subject to scheduled verify);
 *   - config B: plain path tree with `restoreTestIntervalDays: 1` (subject to
 *     scheduled restore tests).
 * The single ~15-minute tick must start BOTH a deep verification and a restore
 * test on its own (`triggeredBy: 'schedule'`, both `ok`).
 *
 * They live on separate configs because (KNOWN_ISSUES.md A13) a tick that starts
 * a verify job for a config reserves that config's single verify_jobs/registry
 * slot; the restore test for the SAME config then hits VerifyAlreadyRunningError
 * and is silently skipped until the next hourly tick.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { setSettings, sleep, waitFor } from '../src/lib/auth-notify';
import { shQuote } from '../src/lib/env';
import { writeTextFile } from '../src/lib/fixtures';
import {
  REL,
  execInRel,
  resetRelInstance,
  startRelInstance,
  stopRelInstance,
} from '../src/lib/instances';
import { LbClient } from '../src/lib/lb';
import { uniqueSuffix } from '../src/lib/server-paths';

const ENABLED = process.env.LBT_SCHEDULED_CHECKS === '1';
const SERVICE = REL.sched;
const TEST_IMAGE = 'lbt-lazybackup:dev';
const FIRST_TICK_MS = 15 * 60_000;
const TEST_TIMEOUT_MS = 1_100_000;

type RunSummary = {
  id: string;
  kind: string;
  readData?: boolean;
  status: string;
  triggeredBy: string | null;
  startTime: string;
  endTime?: string | null;
};

type VerifyDetail = RunSummary & {
  errorMessage?: string | null;
  result?: { ok?: boolean; readData?: boolean; errorCount?: number } | null;
  logOutput?: string | null;
};

let lb: LbClient;
let suffix = '';
let verifyConfigId = '';
let restoreConfigId = '';
let bootAt = 0;

beforeAll(async () => {
  if (!ENABLED) return;
  suffix = uniqueSuffix();
  await resetRelInstance(SERVICE);
  lb = await startRelInstance(SERVICE, { image: TEST_IMAGE });
  bootAt = Date.now();
  await lb.bootstrap();
  await setSettings(lb, {
    dedupVerifyIntervalDays: '1',
    dedupDeepVerifyIntervalDays: '1',
  });

  const sourceA = `/data/rel-sched-verify-${suffix}`;
  const destinationA = `/backups/rel-sched-verify-${suffix}`;
  await writeTextFile(SERVICE, `${sourceA}/notes.txt`, 'scheduled checks\n');
  await writeTextFile(SERVICE, `${sourceA}/sub/deep.txt`, 'deep file\n');
  await execInRel(SERVICE, `head -c 200000 /dev/urandom > ${shQuote(`${sourceA}/bin.dat`)}`);
  const cfgA = await lb.createBackup({
    name: `rel-sched-verify-${suffix}`,
    sourceKind: 'local',
    sourceType: 'path',
    sourcePath: sourceA,
    destinationKind: 'local',
    destinationPath: destinationA,
    schedule: '0 0 1 1 *', // far away: only the scheduler under test runs jobs
    enabled: true,
    enableEncryption: false,
    enableDedup: true,
    deleteExtraneous: false,
    enableVersioning: true,
    versionsToKeep: 5,
    enableFileRetention: false,
    restoreTestIntervalDays: null,
  });
  verifyConfigId = cfgA.id;
  const runA = await lb.runBackupToCompletion(verifyConfigId, {
    timeoutMs: 120_000,
    intervalMs: 200,
  });
  expect(runA.status).toBe('success');

  const sourceB = `/data/rel-sched-restore-${suffix}`;
  const destinationB = `/backups/rel-sched-restore-${suffix}`;
  await writeTextFile(SERVICE, `${sourceB}/a.txt`, 'scheduled restore test\n');
  await writeTextFile(SERVICE, `${sourceB}/sub/b.txt`, 'second file\n');
  const cfgB = await lb.createBackup({
    name: `rel-sched-restore-${suffix}`,
    sourceKind: 'local',
    sourceType: 'path',
    sourcePath: sourceB,
    destinationKind: 'local',
    destinationPath: destinationB,
    schedule: '0 0 1 1 *',
    enabled: true,
    enableEncryption: false,
    enableDedup: false,
    deleteExtraneous: false,
    enableVersioning: false,
    enableFileRetention: false,
    restoreTestIntervalDays: 1,
  });
  restoreConfigId = cfgB.id;
  const runB = await lb.runBackupToCompletion(restoreConfigId, {
    timeoutMs: 120_000,
    intervalMs: 200,
  });
  expect(runB.status).toBe('success');
  const cfgNow = (await lb.get<Record<string, unknown>>(`/api/backups/${restoreConfigId}`)).data;
  expect(cfgNow.restoreTestIntervalDays).toBe(1);
  expect(cfgNow.enabled).toBe(true);
}, 180_000);

afterAll(async () => {
  if (!ENABLED) return;
  await stopRelInstance(SERVICE).catch(() => undefined);
}, 120_000);

describe('135 scheduled verify and restore test', () => {
  test(
    ENABLED
      ? 'the ~15 min tick runs a deep verify and a restore test automatically (triggeredBy=schedule)'
      : 'skipped without LBT_SCHEDULED_CHECKS=1 (15-minute scheduler tick)',
    async () => {
      if (!ENABLED) return;
      const deadline = bootAt + FIRST_TICK_MS + 120_000;

      const scheduleRuns = await waitFor(
        async () => {
          const [verifySummary, restoreSummary] = await Promise.all([
            lb.get<{ runs: RunSummary[] }>(`/api/backups/${verifyConfigId}/verify`),
            lb.get<{ runs: RunSummary[] }>(`/api/backups/${restoreConfigId}/restore-test`),
          ]);
          const verify = verifySummary.data.runs.find(
            (r) => r.triggeredBy === 'schedule' && !['running', 'waiting'].includes(r.status)
          );
          const restore = restoreSummary.data.runs.find(
            (r) => r.triggeredBy === 'schedule' && !['running', 'waiting'].includes(r.status)
          );
          return verify && restore ? { verify, restore } : null;
        },
        {
          timeoutMs: Math.max(30_000, deadline - Date.now()),
          intervalMs: 2_000,
          label: 'first scheduler tick (verify + restore test)',
        }
      );

      expect(scheduleRuns.verify.kind).toBe('verify');
      expect(scheduleRuns.verify.readData).toBe(true);
      expect(scheduleRuns.verify.status).toBe('ok');
      expect(scheduleRuns.restore.kind).toBe('restore_test');
      expect(scheduleRuns.restore.status).toBe('ok');

      // Both were started by the first tick ~15 min after boot.
      expect(Date.parse(scheduleRuns.verify.startTime)).toBeGreaterThanOrEqual(
        bootAt + FIRST_TICK_MS - 60_000
      );
      expect(Date.parse(scheduleRuns.restore.startTime)).toBeGreaterThanOrEqual(
        bootAt + FIRST_TICK_MS - 60_000
      );

      const verifyDetail = (await lb.get<VerifyDetail>(
        `/api/verifications/${scheduleRuns.verify.id}`
      )).data;
      expect(verifyDetail.triggeredBy).toBe('schedule');
      expect(verifyDetail.status, `verify log:\n${verifyDetail.logOutput ?? ''}`).toBe('ok');
      expect(verifyDetail.result?.ok).toBe(true);
      expect(verifyDetail.result?.readData).toBe(true);
      expect(verifyDetail.result?.errorCount).toBe(0);

      const restoreDetail = (await lb.get<VerifyDetail>(
        `/api/verifications/${scheduleRuns.restore.id}`
      )).data;
      expect(restoreDetail.triggeredBy).toBe('schedule');
      expect(restoreDetail.status, `restore test log:\n${restoreDetail.logOutput ?? ''}`).toBe(
        'ok'
      );
      expect((restoreDetail.result as Record<string, unknown> | null)?.kind).toBe('restore_test');
      expect((restoreDetail.result as Record<string, unknown> | null)?.ok).toBe(true);

      // Only one of each: neither scheduler started duplicates on the same tick.
      const [verifyAll, restoreAll] = await Promise.all([
        lb.get<{ runs: RunSummary[] }>(`/api/backups/${verifyConfigId}/verify`),
        lb.get<{ runs: RunSummary[] }>(`/api/backups/${restoreConfigId}/restore-test`),
      ]);
      expect(verifyAll.data.runs.filter((r) => r.triggeredBy === 'schedule')).toHaveLength(1);
      expect(restoreAll.data.runs.filter((r) => r.triggeredBy === 'schedule')).toHaveLength(1);
    },
    TEST_TIMEOUT_MS
  );
});
