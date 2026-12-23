/**
 * 133 — opt-in startup catch-up (`runMissedBackupsAfterStartup`).
 *
 * Two private instances run the same setup side by side: one with the setting
 * on (`lb-rel-catchup-on`), one off (`lb-rel-catchup-off`). Each has a backup
 * scheduled for one specific minute; both instances are stopped before that
 * minute and restarted after it is more than the 60 s missed-run margin old.
 *
 * - enabled: the instance runs the missed backup ONCE (~30 s after boot)
 *   and no more;
 * - disabled: the instance does not run it at all.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { setSettings, sleep, waitFor } from '../src/lib/auth-notify';
import { writeTextFile } from '../src/lib/fixtures';
import {
  REL,
  resetRelInstance,
  startRelInstance,
  stopRelInstance,
} from '../src/lib/instances';
import { LbClient } from '../src/lib/lb';
import { uniqueSuffix } from '../src/lib/server-paths';

const TEST_IMAGE = 'lbt-lazybackup:dev';
const TEST_TIMEOUT_MS = 300_000;
const CATCH_UP_DELAY_MS = 30_000;
const MISSED_MARGIN_MS = 60_000;

type HistoryRow = {
  id: string;
  status: string;
  startTime: string;
  artifactPath?: string | null;
};

let on: LbClient;
let off: LbClient;
let suffix = '';
let targetMs = 0;
let schedule = '';
let onCfg = { id: '', source: '', destination: '', name: '' };
let offCfg = { id: '', source: '', destination: '', name: '' };

async function historyOf(client: LbClient, configId: string): Promise<HistoryRow[]> {
  const res = await client.get<{ history: HistoryRow[] }>(
    `/api/history?configId=${encodeURIComponent(configId)}&limit=50`
  );
  return res.data.history;
}

async function login(service: typeof REL.catchupOn | typeof REL.catchupOff): Promise<LbClient> {
  const client = await startRelInstance(service, { image: TEST_IMAGE });
  await client.login('lbt-test-password-123');
  return client;
}

/** Taken right before both instances are started again. */
let startedAt = 0;

beforeAll(async () => {
  suffix = uniqueSuffix();
  // Both instances are reset/created before choosing the target minute so the
  // schedule has comfortable creation margin.
  await resetRelInstance(REL.catchupOn);
  await resetRelInstance(REL.catchupOff);
  const [a, b] = await Promise.all([
    startRelInstance(REL.catchupOn, { image: TEST_IMAGE }),
    startRelInstance(REL.catchupOff, { image: TEST_IMAGE }),
  ]);
  on = a;
  off = b;
  await Promise.all([on.bootstrap(), off.bootstrap()]);
  await Promise.all([
    setSettings(on, { runMissedBackupsAfterStartup: 'true' }),
    setSettings(off, { runMissedBackupsAfterStartup: 'false' }),
  ]);

  const now = Date.now();
  targetMs = Math.floor(now / 60_000 + 1) * 60_000;
  if (targetMs - now < 12_000) targetMs += 60_000;
  const d = new Date(targetMs);
  schedule = `${d.getUTCMinutes()} ${d.getUTCHours()} * * *`;

  const make = async (
    client: LbClient,
    service: string,
    label: string
  ): Promise<typeof onCfg> => {
    const source = `/data/rel-catchup-${label}-src-${suffix}`;
    const destination = `/backups/rel-catchup-${label}-dst-${suffix}`;
    await writeTextFile(service, `${source}/file.txt`, `catch-up ${label}\n`);
    const cfg = await client.createBackup({
      name: `rel-catchup-${label}-${suffix}`,
      sourceKind: 'local',
      sourceType: 'path',
      sourcePath: source,
      destinationKind: 'local',
      destinationPath: destination,
      schedule,
      enabled: true,
      enableEncryption: false,
      enableDedup: false,
      deleteExtraneous: false,
      enableVersioning: false,
      enableFileRetention: false,
    });
    const detail = (await client.get<Record<string, unknown>>(`/api/backups/${cfg.id}`)).data;
    expect(detail.nextRun).toBeTruthy();
    expect(Math.abs(Date.parse(String(detail.nextRun)) - targetMs)).toBeLessThanOrEqual(2_000);
    return { id: cfg.id, source, destination, name: `rel-catchup-${label}-${suffix}` };
  };
  [onCfg, offCfg] = await Promise.all([
    make(on, REL.catchupOn, 'on'),
    make(off, REL.catchupOff, 'off'),
  ]);

  // Stop both instances before the scheduled minute (well before targetMs).
  expect(Date.now()).toBeLessThan(targetMs);
  await Promise.all([stopRelInstance(REL.catchupOn), stopRelInstance(REL.catchupOff)]);

  // Restart after the scheduled fire is older than the 60 s missed-run margin.
  const restartAt = targetMs + MISSED_MARGIN_MS + 5_000;
  const waitMs = restartAt - Date.now();
  if (waitMs > 0) await sleep(waitMs);
  startedAt = Date.now();
  const [newOn, newOff] = await Promise.all([login(REL.catchupOn), login(REL.catchupOff)]);
  on = newOn;
  off = newOff;
}, 300_000);

afterAll(async () => {
  await Promise.all([
    stopRelInstance(REL.catchupOn).catch(() => undefined),
    stopRelInstance(REL.catchupOff).catch(() => undefined),
  ]);
}, 120_000);

describe('133 startup catch-up', () => {
  test(
    'enabled instance runs the missed backup once; disabled instance does not run it',
    async () => {
      const onRows = await waitFor(
        async () => {
          const rows = await historyOf(on, onCfg.id);
          const failed = rows.find((r) => r.status === 'failed');
          if (failed) throw new Error(`catch-up run ${failed.id} failed`);
          return rows.find((r) => r.status === 'success') ?? null;
        },
        {
          timeoutMs: CATCH_UP_DELAY_MS + 45_000,
          intervalMs: 500,
          label: 'catch-up run on enabled instance',
        }
      );
      expect(onRows.status).toBe('success');
      expect(onRows.startTime).toBeTruthy();
      // The catch-up timer waits ~30 s after boot before queuing. The instance
      // booted after `startedAt`; stored times are truncated to the second.
      expect(Date.parse(onRows.startTime)).toBeGreaterThanOrEqual(startedAt + CATCH_UP_DELAY_MS - 1_000);
      expect(onRows.artifactPath ?? '').toBe(onCfg.destination);

      // Wait past the catch-up delay for the disabled instance and for any
      // duplicate on the enabled instance.
      const settleUntil = Math.max(
        Date.now() + 5_000,
        (() => {
          const rows = onRows;
          return Date.parse(rows.startTime) + 8_000;
        })()
      );
      const waitMs = settleUntil - Date.now();
      if (waitMs > 0) await sleep(waitMs);

      const onFinal = await historyOf(on, onCfg.id);
      expect(onFinal.length, `enabled instance must run the miss exactly once: ${JSON.stringify(onFinal)}`).toBe(1);
      expect(onFinal[0]!.status).toBe('success');

      const offRows = await historyOf(off, offCfg.id);
      expect(
        offRows,
        `disabled instance must not run the missed backup: ${JSON.stringify(offRows)}`
      ).toEqual([]);
      const offCfgAfter = (await off.get<Record<string, unknown>>(`/api/backups/${offCfg.id}`)).data;
      expect(offCfgAfter.enabled).toBe(true);

      // The landed artifact is real.
      const landed = await on.getHistory(onRows.id);
      expect(landed.status).toBe('success');
      expect(landed.artifactPath).toBe(onCfg.destination);
    },
    TEST_TIMEOUT_MS
  );
});
