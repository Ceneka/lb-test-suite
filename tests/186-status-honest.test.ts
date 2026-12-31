/**
 * 186 — Status checks tell the operator the truth about their own backups.
 *
 * Runs on a dedicated clean instance (`lb-status`, own data/backups/src
 * volumes) so global checks can be asserted exactly:
 * - a local -> local backup without versioning is in `single-restore-point`
 *   and `same-machine-copy` (both warn, naming it); an enabled linked copy to
 *   S3 with versioning clears both for that backup;
 * - two enabled backups: `restore-untested`, then a restore test on one gives
 *   `restore-partial` ("Restore proven for 1 of 2 backups", naming only the
 *   other), then a test on the second gives `restore-tested`;
 * - a linked copy whose latest run failed more than 24 h ago (row backdated in
 *   the instance SQLite) is listed in `latest-run-failed`;
 * - `webhook-missing` is a warn while an enabled backup exists and no failure
 *   webhook is set.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sleep, uniqueSuffix } from '../src/lib/auth-notify';
import {
  MINIO,
  execInService,
  shQuote,
} from '../src/lib/env';
import { writeTextFile } from '../src/lib/fixtures';
import {
  REL,
  cleanupRelInstance,
  resetRelInstance,
  startRelInstance,
} from '../src/lib/instances';
import { LbClient, type HistoryEntry } from '../src/lib/lb';
import {
  RUN_TIMEOUT_MS,
  localPathBackupInput,
} from '../src/lib/local-semantics';

const SVC = REL.status;
const TIMEOUT = 300_000;
const MAX_POLL_MS = 60_000;

type StatusCheck = {
  id: string;
  severity: 'ok' | 'info' | 'warn' | 'critical';
  title: string;
  detail: string;
};
type StatusPayload = {
  checks: StatusCheck[];
  backups: { enabled: number; total: number };
  notifications: { failureWebhookConfigured: boolean };
};

let lb: LbClient;

function checkById(status: StatusPayload, id: string): StatusCheck | undefined {
  return status.checks.find((check) => check.id === id);
}

async function getStatus(): Promise<StatusPayload> {
  return (await lb.get<StatusPayload>('/api/status')).data;
}

async function historiesFor(configId: string): Promise<HistoryEntry[]> {
  const res = await lb.get<{ history: HistoryEntry[] }>(
    `/api/history?configId=${encodeURIComponent(configId)}&limit=20`
  );
  return res.data.history;
}

async function waitForCopyOutcome(configId: string, timeoutMs = MAX_POLL_MS): Promise<HistoryEntry> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rows = await historiesFor(configId);
    const done = rows.find((row) => row.status === 'success' || row.status === 'failed');
    if (done) return done;
    await sleep(300);
  }
  throw new Error(`linked copy ${configId} did not finish within ${timeoutMs}ms`);
}

async function deleteBackups(ids: string[]): Promise<void> {
  for (const id of ids) {
    await lb.del(`/api/backups/${id}`, { allowError: true }).catch(() => undefined);
  }
}

async function sqlite(sql: string): Promise<string> {
  const res = await execInService(
    SVC,
    `sqlite3 -cmd '.timeout 5000' /app/data/data.db ${shQuote(sql)}`
  );
  return res.stdout.trim();
}

beforeAll(async () => {
  await resetRelInstance(SVC);
  lb = await startRelInstance(SVC, { timeoutMs: 180_000 });
  await lb.bootstrap();
}, TIMEOUT);

afterAll(async () => {
  await cleanupRelInstance(SVC).catch(() => undefined);
  await resetRelInstance(SVC).catch(() => undefined);
}, TIMEOUT);

describe('186 honest Status checks', () => {
  test(
    'single-restore-point and same-machine-copy warn, then a versioned linked copy to S3 clears both',
    async () => {
      const uid = uniqueSuffix();
      const name = `status-parent-${uid}`;
      const source = `/data/status-parent-src-${uid}`;
      const destination = `/backups/status-parent-dst-${uid}`;
      const copyName = `status-copy-${uid}`;
      const copyPrefix = `status-copy-${uid}`;
      const configIds: string[] = [];
      let profileId = '';
      try {
        await writeTextFile(SVC, `${source}/file.txt`, 'status parent fixture\n');
        const parent = await lb.createBackup(
          localPathBackupInput({
            name,
            sourcePath: source,
            destinationPath: destination,
            enabled: true,
          })
        );
        configIds.push(parent.id);
        expect((await lb.get<{ enableVersioning: boolean }>(`/api/backups/${parent.id}`)).data.enableVersioning).toBe(false);

        const before = await getStatus();
        const single = checkById(before, 'single-restore-point');
        expect(single, JSON.stringify(before.checks)).toBeDefined();
        expect(single!.severity).toBe('warn');
        expect(single!.detail).toContain(name);
        const same = checkById(before, 'same-machine-copy');
        expect(same, JSON.stringify(before.checks)).toBeDefined();
        expect(same!.severity).toBe('warn');
        expect(same!.detail).toContain(name);

        const profile = await lb.createS3Profile({
          name: `status-s3-${uid}`,
          endpoint: MINIO.endpoint,
          region: MINIO.region,
          bucket: MINIO.destinationBucket,
          accessKeyId: MINIO.accessKeyId,
          secretAccessKey: MINIO.secretAccessKey,
          forcePathStyle: true,
        });
        profileId = profile.id;
        expect((await lb.testS3Profile(profileId)).success).toBe(true);

        const copyRes = await lb.post<{ id: string }>('/api/backups', {
          name: copyName,
          copyOfConfigId: parent.id,
          destinationKind: 's3',
          destinationS3ProfileId: profileId,
          destinationPath: copyPrefix,
          schedule: '0 3 * * *',
          enabled: true,
          enableVersioning: true,
        });
        expect(copyRes.status, copyRes.text.slice(0, 600)).toBe(201);
        configIds.push(copyRes.data.id);

        const after = await getStatus();
        const singleAfter = checkById(after, 'single-restore-point');
        if (singleAfter) {
          expect(singleAfter.detail, 'parent must be cleared by the versioned copy').not.toContain(
            name
          );
        }
        const sameAfter = checkById(after, 'same-machine-copy');
        if (sameAfter) {
          expect(sameAfter.detail, 'parent must be cleared by the copy to S3').not.toContain(
            name
          );
        }
        // Only this parent exists on the clean instance.
        expect(singleAfter).toBeUndefined();
        expect(sameAfter).toBeUndefined();
      } finally {
        await deleteBackups(configIds.reverse());
        if (profileId) await lb.del(`/api/s3-profiles/${profileId}`, { allowError: true });
        await execInService(SVC, `rm -rf ${shQuote(source)} ${shQuote(destination)}`, {
          allowFailure: true,
        }).catch(() => undefined);
      }
    },
    TIMEOUT
  );

  test(
    'restore-untested, restore-partial 1 of 2 and restore-tested follow real restore tests',
    async () => {
      const uid = uniqueSuffix();
      const nameA = `status-rp-a-${uid}`;
      const nameB = `status-rp-b-${uid}`;
      const sourceA = `/data/status-rp-a-src-${uid}`;
      const sourceB = `/data/status-rp-b-src-${uid}`;
      const destA = `/backups/status-rp-a-dst-${uid}`;
      const destB = `/backups/status-rp-b-dst-${uid}`;
      const configIds: string[] = [];
      try {
        // A clean instance for this test: no other enabled backups exist.
        const existing = await lb.get<Array<{ enabled?: boolean; sourceType?: string }>>(
          '/api/backups'
        );
        expect(
          existing.data.filter((item) => item.enabled && item.sourceType !== 'lazybackup_instance')
        ).toHaveLength(0);

        await writeTextFile(SVC, `${sourceA}/a.txt`, 'restore proof A\n');
        await writeTextFile(SVC, `${sourceB}/b.txt`, 'restore proof B\n');
        const backupA = await lb.createBackup(
          localPathBackupInput({
            name: nameA,
            sourcePath: sourceA,
            destinationPath: destA,
            enabled: true,
          })
        );
        const backupB = await lb.createBackup(
          localPathBackupInput({
            name: nameB,
            sourcePath: sourceB,
            destinationPath: destB,
            enabled: true,
          })
        );
        configIds.push(backupA.id, backupB.id);
        expect(
          (await lb.runBackupToCompletion(backupA.id, { timeoutMs: RUN_TIMEOUT_MS })).status
        ).toBe('success');
        expect(
          (await lb.runBackupToCompletion(backupB.id, { timeoutMs: RUN_TIMEOUT_MS })).status
        ).toBe('success');

        const untested = await getStatus();
        const noProof = checkById(untested, 'restore-untested');
        expect(noProof, JSON.stringify(untested.checks)).toBeDefined();
        expect(noProof!.severity).toBe('warn');
        expect(noProof!.detail).toContain(nameA);
        expect(noProof!.detail).toContain(nameB);
        expect(checkById(untested, 'restore-partial')).toBeUndefined();
        expect(checkById(untested, 'restore-tested')).toBeUndefined();

        await sleep(1000);
        const firstTest = await lb.post<{ status?: string; kind?: string }>(
          `/api/backups/${backupA.id}/restore-test`,
          { wait: true }
        );
        expect(firstTest.status, firstTest.text.slice(0, 1000)).toBe(200);
        expect(firstTest.data.status, firstTest.text.slice(0, 1000)).toBe('ok');

        const partial = await getStatus();
        const partialCheck = checkById(partial, 'restore-partial');
        expect(partialCheck, JSON.stringify(partial.checks)).toBeDefined();
        expect(partialCheck!.severity).toBe('info');
        expect(partialCheck!.title).toBe('Restore proven for 1 of 2 backups');
        expect(partialCheck!.detail).toContain(nameB);
        expect(partialCheck!.detail).not.toContain(nameA);
        expect(checkById(partial, 'restore-untested')).toBeUndefined();
        expect(checkById(partial, 'restore-tested')).toBeUndefined();

        await sleep(1000);
        const secondTest = await lb.post<{ status?: string }>(
          `/api/backups/${backupB.id}/restore-test`,
          { wait: true }
        );
        expect(secondTest.status, secondTest.text.slice(0, 1000)).toBe(200);
        expect(secondTest.data.status, secondTest.text.slice(0, 1000)).toBe('ok');

        const tested = await getStatus();
        const done = checkById(tested, 'restore-tested');
        expect(done, JSON.stringify(tested.checks)).toBeDefined();
        expect(done!.severity).toBe('ok');
        expect(done!.title).toContain('2');
        expect(checkById(tested, 'restore-untested')).toBeUndefined();
        expect(checkById(tested, 'restore-partial')).toBeUndefined();
      } finally {
        await deleteBackups(configIds.slice().reverse());
        await execInService(
          SVC,
          `rm -rf ${shQuote(sourceA)} ${shQuote(sourceB)} ${shQuote(destA)} ${shQuote(destB)}`,
          { allowFailure: true }
        ).catch(() => undefined);
      }
    },
    TIMEOUT
  );

  test(
    'a linked copy whose latest run failed more than 24h ago is listed in latest-run-failed',
    async () => {
      const uid = uniqueSuffix();
      const parentName = `status-lrf-parent-${uid}`;
      const copyName = `status-lrf-copy-${uid}`;
      const source = `/data/status-lrf-src-${uid}`;
      const parentDest = `/backups/status-lrf-parent-${uid}`;
      const copyDest = `/backups/status-lrf-copy-${uid}`;
      const configIds: string[] = [];
      try {
        await writeTextFile(SVC, `${source}/file.txt`, 'latest run failed fixture\n');
        // Make the copy destination a regular file so the copy run cannot land.
        await writeTextFile(SVC, copyDest, 'not a directory\n');

        const parent = await lb.createBackup(
          localPathBackupInput({
            name: parentName,
            sourcePath: source,
            destinationPath: parentDest,
            enabled: true,
          })
        );
        configIds.push(parent.id);
        const copy = await lb.createBackup({
          name: copyName,
          copyOfConfigId: parent.id,
          destinationKind: 'local',
          destinationPath: copyDest,
          schedule: '0 3 * * *',
          enabled: true,
          enableVersioning: false,
        });
        configIds.push(copy.id);

        const parentRun = await lb.runBackupToCompletion(parent.id, { timeoutMs: RUN_TIMEOUT_MS });
        expect(parentRun.status).toBe('success');
        const copyRun = await waitForCopyOutcome(copy.id);
        expect(copyRun.status, copyRun.logOutput ?? '').toBe('failed');

        // Backdate the failed copy run past the 24 h window in the instance DB.
        const stored = await sqlite(
          `SELECT start_time || ' ' || coalesce(end_time, '') FROM backup_history WHERE id = '${copyRun.id}';`
        );
        const parts = stored.split(/\s+/).map(Number);
        expect(parts[0], `unexpected start_time ${stored}`).toBeGreaterThan(0);
        const inMs = parts[0]! > 1e12;
        const old = Math.floor(Date.now() / 1000) * 1000 - 48 * 60 * 60 * 1000;
        const oldValue = inMs ? old : Math.floor(old / 1000);
        const endValue = oldValue + (inMs ? 1000 : 1);
        await sqlite(
          `UPDATE backup_history SET start_time = ${oldValue}, end_time = ${endValue} WHERE id = '${copyRun.id}';`
        );

        const status = await getStatus();
        const failed = checkById(status, 'latest-run-failed');
        expect(failed, JSON.stringify(status.checks)).toBeDefined();
        expect(failed!.severity).toBe('warn');
        expect(failed!.detail).toContain(copyName);
        expect(failed!.detail).not.toContain(parentName);
      } finally {
        await deleteBackups(configIds.slice().reverse());
        await execInService(SVC, `rm -rf ${shQuote(source)} ${shQuote(parentDest)} ${shQuote(copyDest)}`, {
          allowFailure: true,
        }).catch(() => undefined);
      }
    },
    TIMEOUT
  );

  test(
    'webhook-missing is a warn with an enabled backup and no failure webhook',
    async () => {
      const uid = uniqueSuffix();
      const name = `status-webhook-${uid}`;
      const source = `/data/status-webhook-src-${uid}`;
      const destination = `/backups/status-webhook-dst-${uid}`;
      const configIds: string[] = [];
      try {
        await writeTextFile(SVC, `${source}/file.txt`, 'webhook status fixture\n');
        const config = await lb.createBackup(
          localPathBackupInput({
            name,
            sourcePath: source,
            destinationPath: destination,
            enabled: true,
          })
        );
        configIds.push(config.id);

        const status = await getStatus();
        expect(status.notifications.failureWebhookConfigured).toBe(false);
        const missing = checkById(status, 'webhook-missing');
        expect(missing, JSON.stringify(status.checks)).toBeDefined();
        expect(missing!.severity).toBe('warn');
        expect(missing!.detail).toContain('failure webhook');
        expect(missing!.title).toContain('No failure webhook');
        expect(checkById(status, 'webhook-ok')).toBeUndefined();
      } finally {
        await deleteBackups(configIds);
        await execInService(SVC, `rm -rf ${shQuote(source)} ${shQuote(destination)}`, {
          allowFailure: true,
        }).catch(() => undefined);
      }
    },
    TIMEOUT
  );
});
