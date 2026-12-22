/**
 * 131 — the real cron scheduler on a private instance (`lb-rel-cron`).
 *
 * - `* * * * *` fires by itself once per minute (0–30 s deterministic jitter,
 *   verified against the product's FNV-1a jitter hash).
 * - Editing a backup's destination through the API without restarting is
 *   honoured on the very next tick; the previous version stays in the old
 *   destination. Disabling another backup stops its next tick.
 * - A daily `HH:MM` schedule computed in `Asia/Kolkata` (UTC+5:30, so its
 *   wall-clock minute differs from UTC) fires at that local time and reports
 *   `timezone: Asia/Kolkata` / the next run at the computed instant.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { setSettings, sleep, waitFor } from '../src/lib/auth-notify';
import { SERVICES, execInService, shQuote } from '../src/lib/env';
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

const SERVICE = REL.cron;
const TEST_TIMEOUT_MS = 300_000;
const TEST_IMAGE = 'lbt-lazybackup:dev';
const ZONE = 'Asia/Kolkata';

type HistoryRow = {
  id: string;
  status: string;
  startTime: string;
  endTime?: string | null;
  artifactPath?: string | null;
  logOutput?: string | null;
};

let lb: LbClient;
let suffix = '';
let a1: { id: string; source: string; oldDest: string; newDest: string; name: string };
let a2: { id: string; source: string; dest: string; name: string };
let tzCfg: { id: string; source: string; dest: string; name: string };
let targetMs = 0;
let tzSchedule = '';
let jitterA1 = 0;
let jitterA2 = 0;
let jitterTz = 0;
let tzInitial: Record<string, unknown> = {};

function hashConfigId(id: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < id.length; i += 1) {
    hash ^= id.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function jitterMs(configId: string): number {
  return hashConfigId(configId) % 30001;
}

function zonedParts(ms: number, timeZone: string): { hour: string; minute: string; date: string } {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(ms));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return {
    hour: get('hour'),
    minute: get('minute'),
    date: `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`,
  };
}

function zonedHHMM(ms: number, timeZone: string): string {
  const p = zonedParts(ms, timeZone);
  return `${p.hour}:${p.minute}`;
}

async function historyOf(configId: string): Promise<HistoryRow[]> {
  const res = await lb.get<{ history: HistoryRow[] }>(
    `/api/history?configId=${encodeURIComponent(configId)}&limit=50`
  );
  return res.data.history.slice().sort((x, y) => Date.parse(x.startTime) - Date.parse(y.startTime));
}

async function waitForSuccessCount(
  configId: string,
  count: number,
  timeoutMs: number,
  label: string
): Promise<HistoryRow[]> {
  return waitFor(
    async () => {
      const rows = await historyOf(configId);
      const failed = rows.find((r) => r.status === 'failed');
      if (failed) {
        const detail = await lb.getHistory(failed.id).catch(() => null);
        throw new Error(
          `${label}: run ${failed.id} failed: ${detail?.errorMessage ?? '(unknown)'}\n${detail?.logOutput ?? ''}`
        );
      }
      const successes = rows.filter((r) => r.status === 'success');
      return successes.length >= count ? rows : null;
    },
    { timeoutMs, intervalMs: 500, label }
  ).catch(async (error) => {
    const rows = await historyOf(configId).catch(() => []);
    throw new Error(`${error instanceof Error ? error.message : String(error)}\nhistory: ${JSON.stringify(rows)}`);
  });
}

function minuteConfig(input: {
  name: string;
  source: string;
  destination: string;
}): Record<string, unknown> {
  return {
    name: input.name,
    sourceKind: 'local',
    sourceType: 'path',
    sourcePath: input.source,
    destinationKind: 'local',
    destinationPath: input.destination,
    schedule: '* * * * *',
    enabled: true,
    enableEncryption: false,
    enableDedup: false,
    deleteExtraneous: false,
    enableVersioning: false,
    enableFileRetention: false,
  };
}

beforeAll(async () => {
  suffix = uniqueSuffix();
  await resetRelInstance(SERVICE);
  lb = await startRelInstance(SERVICE, { image: TEST_IMAGE });
  await lb.bootstrap();
  await setSettings(lb, {
    timezone: ZONE,
    scheduledRunRetries: '0',
  });

  // Next UTC minute boundary at least 20 s from now (so all three configs are
  // created before it); same instant is a minute boundary in Asia/Kolkata.
  const now = Date.now();
  let boundary = Math.floor(now / 60000 + 1) * 60000;
  if (boundary - now < 20_000) boundary += 60_000;
  targetMs = boundary;
  const local = zonedParts(targetMs, ZONE);
  tzSchedule = `${Number(local.minute)} ${Number(local.hour)} * * *`;

  a1 = {
    id: '',
    source: `/data/rel-cron-a1-src-${suffix}`,
    oldDest: `/backups/rel-cron-a1-old-${suffix}`,
    newDest: `/backups/rel-cron-a1-new-${suffix}`,
    name: `rel-cron-a1-${suffix}`,
  };
  a2 = {
    id: '',
    source: `/data/rel-cron-a2-src-${suffix}`,
    dest: `/backups/rel-cron-a2-${suffix}`,
    name: `rel-cron-a2-${suffix}`,
  };
  tzCfg = {
    id: '',
    source: `/data/rel-cron-tz-src-${suffix}`,
    dest: `/backups/rel-cron-tz-${suffix}`,
    name: `rel-cron-tz-${suffix}`,
  };
  for (const [source, name] of [
    [a1.source, 'a1.txt'],
    [a2.source, 'a2.txt'],
    [tzCfg.source, 'tz.txt'],
  ] as const) {
    await writeTextFile(SERVICE, `${source}/${name}`, `cron ${name}\n`);
  }

  const c1 = await lb.createBackup(minuteConfig({ name: a1.name, source: a1.source, destination: a1.oldDest }));
  a1.id = c1.id;
  const c2 = await lb.createBackup(minuteConfig({ name: a2.name, source: a2.source, destination: a2.dest }));
  a2.id = c2.id;
  const ct = await lb.createBackup({
    ...minuteConfig({ name: tzCfg.name, source: tzCfg.source, destination: tzCfg.dest }),
    schedule: tzSchedule,
  });
  tzCfg.id = ct.id;

  jitterA1 = jitterMs(a1.id);
  jitterA2 = jitterMs(a2.id);
  jitterTz = jitterMs(tzCfg.id);
  expect(jitterA1).toBeGreaterThanOrEqual(0);
  expect(jitterA1).toBeLessThanOrEqual(30_000);

  expect(Date.now(), 'configs must be created before the target minute').toBeLessThan(targetMs);
  expect((await historyOf(tzCfg.id)).length).toBe(0);
  tzInitial = (await lb.get<Record<string, unknown>>(`/api/backups/${tzCfg.id}`)).data;
}, 240_000);

afterAll(async () => {
  await stopRelInstance(SERVICE).catch(() => undefined);
}, 120_000);

describe('131 real cron scheduler', () => {
  test(
    'every-minute configs fire once per minute; destination edit and disable apply on the next tick',
    async () => {
      // Wait for the first tick of both every-minute configs.
      const [a1Run1, a2Run1] = await Promise.all([
        waitForSuccessCount(a1.id, 1, 180_000, `A1 first run (jitter ${jitterA1}ms)`),
        waitForSuccessCount(a2.id, 1, 180_000, `A2 first run (jitter ${jitterA2}ms)`),
      ]);
      expect(a1Run1.length).toBe(1);
      expect(a2Run1.length).toBe(1);
      const a1Start1 = Date.parse(a1Run1[0]!.startTime);
      const a2Start1 = Date.parse(a2Run1[0]!.startTime);
      expect(a1Run1[0]!.artifactPath ?? '').toStartWith(a1.oldDest);
      expect(await execInRel(SERVICE, `test -f ${shQuote(`${a1.oldDest}/a1.txt`)} && echo ok`)).toBeTruthy();

      // The rollover plus the deterministic jitter bounds the start time.
      const a1Scheduled = Math.floor(a1Start1 / 60000) * 60000;
      expect(a1Start1 - a1Scheduled).toBeLessThanOrEqual(35_000);
      expect(a2Start1 - Math.floor(a2Start1 / 60000) * 60000).toBeLessThanOrEqual(35_000);

      // No duplicate within the same minute: still exactly one run each.
      await sleep(2_000);
      expect((await historyOf(a1.id)).filter((r) => r.status === 'success').length).toBe(1);
      expect((await historyOf(a2.id)).filter((r) => r.status === 'success').length).toBe(1);

      // Edit A1's destination and disable A2 without restarting.
      await writeTextFile(SERVICE, `${a1.source}/new.txt`, 'added before second tick\n');
      const edited = await lb.put<Record<string, unknown>>(`/api/backups/${a1.id}`, {
        destinationPath: a1.newDest,
      });
      expect(edited.data.destinationPath).toBe(a1.newDest);
      expect(edited.data.enabled).toBe(true);
      const disabled = await lb.put<Record<string, unknown>>(`/api/backups/${a2.id}`, {
        enabled: false,
      });
      expect(disabled.data.enabled).toBe(false);
      expect(disabled.data.nextRun ?? null).toBeNull();

      // Second tick for A1 lands in the NEW destination exactly one minute after
      // the first tick; A2 must stay at one run past its would-be second tick.
      const a1Run2Promise = waitForSuccessCount(
        a1.id,
        2,
        180_000,
        `A1 second run after destination edit (jitter ${jitterA1}ms)`
      );
      const a2WouldBeSecondTick = a2Start1 + 60_000 + 8_000;
      await Promise.all([
        a1Run2Promise,
        (async () => {
          const remaining = a2WouldBeSecondTick - Date.now();
          if (remaining > 0) await sleep(remaining);
        })(),
      ]);
      const a1Rows = await historyOf(a1.id);
      expect(a1Rows.filter((r) => r.status === 'success').length, JSON.stringify(a1Rows)).toBe(2);
      const a1Start2 = Date.parse(a1Rows[1]!.startTime);
      expect(a1Start2 - a1Start1).toBeGreaterThanOrEqual(55_000);
      expect(a1Start2 - a1Start1).toBeLessThanOrEqual(65_000);
      expect(a1Rows[1]!.artifactPath ?? '').toBe(a1.newDest);
      expect(
        await execInRel(SERVICE, `test -f ${shQuote(`${a1.newDest}/new.txt`)} && echo ok`)
      ).toBeTruthy();
      // Old destination keeps the previous version and was not updated.
      expect(
        await execInRel(SERVICE, `test -f ${shQuote(`${a1.oldDest}/a1.txt`)} && test ! -e ${shQuote(`${a1.oldDest}/new.txt`)} && echo ok`)
      ).toBeTruthy();

      const a2Rows = await historyOf(a2.id);
      expect(
        a2Rows.length,
        `disabled A2 must not run its next tick; rows: ${JSON.stringify(a2Rows)}`
      ).toBe(1);
      expect(a2Rows[0]!.status).toBe('success');
      const a2Cfg = await lb.get<Record<string, unknown>>(`/api/backups/${a2.id}`);
      expect(a2Cfg.data.enabled).toBe(false);
      expect(a2Cfg.data.nextRun ?? null).toBeNull();
      // A1 itself keeps firing: it already has exactly 2 runs (next tick is ~60 s away).
      expect((await historyOf(a1.id)).filter((r) => r.status === 'success').length).toBe(2);
    },
    TEST_TIMEOUT_MS
  );

  test(
    'a daily schedule defined in Asia/Kolkata fires at that local HH:MM, not UTC',
    async () => {
      expect(tzInitial.timezone).toBe(ZONE);
      expect(tzInitial.schedule).toBe(tzSchedule);
      const nextRunMs = Date.parse(String(tzInitial.nextRun));
      expect(Number.isFinite(nextRunMs)).toBe(true);
      expect(Math.abs(nextRunMs - targetMs)).toBeLessThanOrEqual(2_000);

      const local = zonedParts(targetMs, ZONE);
      const utc = zonedParts(targetMs, 'UTC');
      expect(`${local.hour}:${local.minute}`).toBe(
        `${String(Number(tzSchedule.split(' ')[1])).padStart(2, '0')}:${String(
          Number(tzSchedule.split(' ')[0])
        ).padStart(2, '0')}`
      );
      // Half-hour offset makes the local minute differ from UTC: a scheduler
      // ignoring the timezone would fire at a different wall-clock minute.
      expect(`${local.hour}:${local.minute}`).not.toBe(`${utc.hour}:${utc.minute}`);

      // Nothing fires before the target minute.
      const beforeMs = targetMs - Date.now();
      if (beforeMs > 0) {
        await sleep(beforeMs - 300);
        expect((await historyOf(tzCfg.id)).length).toBe(0);
      }

      const rows = await waitForSuccessCount(
        tzCfg.id,
        1,
        Math.max(10_000, targetMs + jitterTz + 30_000 - Date.now()),
        `timezone config run (target ${new Date(targetMs).toISOString()}, jitter ${jitterTz}ms)`
      );
      expect(rows.length).toBeGreaterThanOrEqual(1);
      const run = rows[0]!;
      expect(run.status).toBe('success');
      const startMs = Date.parse(run.startTime);
      const offset = startMs - targetMs;
      // The tick waits the deterministic 0–30 s jitter before enqueueing.
      expect(offset).toBeGreaterThanOrEqual(0);
      expect(offset).toBeLessThanOrEqual(35_000);
      expect(Math.abs(offset - Math.floor(jitterTz / 1000) * 1000)).toBeLessThanOrEqual(3_000);
      // The run started in the scheduled local wall-clock minute in Kolkata,
      // while the UTC minute is different.
      expect(zonedHHMM(startMs, ZONE)).toBe(`${local.hour}:${local.minute}`);
      expect(zonedHHMM(startMs, 'UTC')).not.toBe(`${local.hour}:${local.minute}`);
      expect(run.artifactPath ?? '').toBe(tzCfg.dest);
    },
    TEST_TIMEOUT_MS
  );
});
