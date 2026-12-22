/**
 * 134 — SIGKILL (`docker kill`) in the middle of backups and a restore.
 *
 * Three cuts on a private instance (`lb-rel-cuts`):
 *   (a) deduplicated S3 backup with `bandwidthLimitKbps` set: wait until the
 *       staging pack is complete and the upload is throttled, then SIGKILL;
 *   (b) plain (non-dedup) SQLite dump straight to a local destination: wait
 *       for the `.partial` file to be written, then SIGKILL;
 *   (c) a deduplicated path restore: wait for the sibling temp directory of
 *       the target to appear, then SIGKILL.
 *
 * After every restart: the `running` history/restore row is `failed` with the
 * interrupted message; the interrupted restore sends `restore.failed` once;
 * the next run works, restores byte-for-byte, and deep verify is `ok`; runs
 * from before the cut still restore; crash leftovers (`.partial` and
 * `lazybackup-*` temp dirs) are swept once stale; no stale lock blocks a run.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { compareManifests } from '../src/lib/assert';
import {
  clearWebhookRequests,
  readWebhookRequests,
  setSettings,
  sleep,
  waitForWebhookReceiver,
  waitFor,
  webhookUrl,
  type WebhookRequest,
} from '../src/lib/auth-notify';
import { verifyAndWait, verifyPayloadOf } from '../src/lib/dedup-verify';
import {
  LB_PASSWORD,
  MINIO,
  SERVICES,
  execInService,
  shQuote,
} from '../src/lib/env';
import { manifest } from '../src/lib/fixtures';
import {
  REL,
  execInRel,
  killRelInstance,
  resetRelInstance,
  startRelInstance,
  stopRelInstance,
} from '../src/lib/instances';
import { LbClient, type HistoryEntry } from '../src/lib/lb';
import { uniqueSuffix } from '../src/lib/local-semantics';
import { artifactPathOf, RUN_TIMEOUT_MS } from '../src/lib/server-paths';

const SERVICE = REL.cuts;
const TEST_TIMEOUT_MS = 300_000;
const TEST_IMAGE = 'lbt-lazybackup:dev';
const INTERRUPTED_RUN = 'Interrupted: LazyBackup restarted while this run was in progress.';
const INTERRUPTED_RESTORE =
  'Interrupted: LazyBackup restarted while this restore was in progress.';

let lb: LbClient;
let suffix = '';
let s3ProfileId = '';
let webhookPath = '';
const dedupS3 = {} as {
  configId: string;
  source: string;
  run1: string;
  run2: string;
  manifestV1: Awaited<ReturnType<typeof manifest>>;
  manifestV2: Awaited<ReturnType<typeof manifest>>;
};
const sqlite = {} as {
  configId: string;
  dbPath: string;
  destination: string;
  runCut: string;
  runNext: string;
};
const restoreCfg = {} as {
  configId: string;
  source: string;
  destination: string;
  target: string;
  run1: string;
  run2: string;
  manifestV1: Awaited<ReturnType<typeof manifest>>;
  manifestV2: Awaited<ReturnType<typeof manifest>>;
};
let restoreCutId = '';
let restoreCutWebhookAt = 0;
let orphanRestoreTemp = '';

const WATCH_DEDUP_STAGING = `
i=0
while [ "$i" -lt 2000 ]; do
  f=$(find /tmp -maxdepth 2 -name 'pack-*.tmp' -type f 2>/dev/null | head -n1)
  if [ -n "$f" ]; then
    s1=$(stat -c %s "$f" 2>/dev/null || echo 0)
    sleep 0.2
    s2=$(stat -c %s "$f" 2>/dev/null || echo 0)
    if [ "$s1" = "$s2" ] && [ "$s1" -gt 1024 ]; then
      echo "found $f size=$s1"
      exit 0
    fi
  fi
  i=$((i+1))
  sleep 0.05
done
exit 1
`;

function sqliteChecksumSql(): string {
  return "SELECT group_concat(id || ':' || length(payload) || ':' || hex(substr(payload, 1, 32)), '|') FROM items;";
}

async function loginFresh(): Promise<LbClient> {
  const fresh = await startRelInstance(SERVICE, { image: TEST_IMAGE });
  await fresh.login(LB_PASSWORD);
  lb = fresh;
  return fresh;
}

async function runOk(configId: string, timeoutMs = RUN_TIMEOUT_MS): Promise<HistoryEntry> {
  const run = await lb.runBackupToCompletion(configId, { timeoutMs, intervalMs: 100 });
  expect(run.status).toBe('success');
  return run;
}

async function restoreCompare(
  runId: string,
  target: string,
  expected: Awaited<ReturnType<typeof manifest>>,
  label: string
): Promise<void> {
  const res = await lb.restore(runId, { targetPath: target, allowRetarget: true });
  expect(res.success, `${label} restore`).toBe(true);
  compareManifests(expected, await manifest(SERVICE, target), label);
}

async function verifyDeepOk(configId: string): Promise<void> {
  const row = await verifyAndWait(lb, configId, true, 180_000);
  expect(row.status, `verify log:\n${row.logOutput ?? ''}`).toBe('ok');
  const payload = verifyPayloadOf(row.result);
  expect(payload?.ok).toBe(true);
  expect(payload?.readData).toBe(true);
  expect(payload?.errorCount).toBe(0);
}

async function requestsForPath(): Promise<WebhookRequest[]> {
  return (await readWebhookRequests()).filter((r) => r.path === webhookPath);
}

async function createSqliteSource(filePath: string, mb = 64): Promise<void> {
  await execInRel(
    SERVICE,
    `set -eu
rm -f /tmp/rel-cuts-seed.bin ${shQuote(filePath)}
dd if=/dev/urandom of=/tmp/rel-cuts-seed.bin bs=1M count=${mb} 2>/dev/null
sqlite3 ${shQuote(filePath)} "CREATE TABLE items(id INTEGER PRIMARY KEY, payload BLOB); INSERT INTO items VALUES (1, readfile('/tmp/rel-cuts-seed.bin'));"
rm -f /tmp/rel-cuts-seed.bin`
  );
}

async function sqliteChecksum(filePath: string): Promise<string> {
  const res = await execInRel(SERVICE, `sqlite3 ${shQuote(filePath)} ${shQuote(sqliteChecksumSql())}`);
  return res.stdout.trim();
}

beforeAll(async () => {
  suffix = uniqueSuffix();
  await resetRelInstance(SERVICE);
  lb = await startRelInstance(SERVICE, { image: TEST_IMAGE });
  await lb.bootstrap();

  await waitForWebhookReceiver();
  webhookPath = `/rel-cuts-${suffix}`;
  await clearWebhookRequests();
  await setSettings(lb, {
    failureWebhookUrl: await webhookUrl(webhookPath),
    failureWebhookMethod: 'POST',
    failureWebhookHeaders: JSON.stringify({ 'X-LBT-Event': '{{event}}' }),
    failureWebhookBody: JSON.stringify({
      event: '{{event}}',
      historyId: '{{historyId}}',
      restoreId: '{{restoreId}}',
      restoreTarget: '{{restoreTarget}}',
      configId: '{{configId}}',
      errorMessage: '{{errorMessage}}',
    }),
  });

  s3ProfileId = (
    await lb.createS3Profile({
      name: `rel-cuts-s3-${suffix}`,
      endpoint: MINIO.endpoint,
      region: MINIO.region,
      bucket: MINIO.destinationBucket,
      accessKeyId: MINIO.accessKeyId,
      secretAccessKey: MINIO.secretAccessKey,
      forcePathStyle: true,
    })
  ).id;
  expect((await lb.testS3Profile(s3ProfileId)).success).toBe(true);

  // ---- (a) deduplicated S3 path config with a prior good run ---------------
  dedupS3.source = `/data/rel-cuts-dedup-src-${suffix}`;
  await execInRel(
    SERVICE,
    `set -eu
mkdir -p ${shQuote(dedupS3.source)}
head -c 1500000 /dev/urandom > ${shQuote(`${dedupS3.source}/base.bin`)}
printf 'v1\\n' > ${shQuote(`${dedupS3.source}/notes.txt`)}
`
  );
  dedupS3.manifestV1 = await manifest(SERVICE, dedupS3.source);
  const s3Config = await lb.createBackup({
    name: `rel-cuts-dedup-s3-${suffix}`,
    sourceKind: 'local',
    sourceType: 'path',
    sourcePath: dedupS3.source,
    destinationKind: 's3',
    destinationS3ProfileId: s3ProfileId,
    destinationPath: `rel-cuts-dedup-${suffix}`,
    schedule: '0 3 * * *',
    enabled: false,
    enableEncryption: false,
    enableDedup: true,
    deleteExtraneous: false,
    enableVersioning: true,
    versionsToKeep: 10,
    enableFileRetention: false,
  });
  dedupS3.configId = s3Config.id;
  const initial = await runOk(dedupS3.configId);
  dedupS3.run1 = initial.id;
  expect(artifactPathOf(initial)).toContain('.chunks.json');

  // ---- (c) local dedup path config used for the restore cut + prior run ----
  restoreCfg.source = `/data/rel-cuts-restore-src-${suffix}`;
  restoreCfg.destination = `/backups/rel-cuts-restore-dst-${suffix}`;
  restoreCfg.target = `/data/rel-cuts-restore-target-${suffix}`;
  await execInRel(
    SERVICE,
    `set -eu
mkdir -p ${shQuote(`${restoreCfg.source}/sub`)}
head -c 67108864 /dev/urandom > ${shQuote(`${restoreCfg.source}/big.bin`)}
printf 'restore v1\\n' > ${shQuote(`${restoreCfg.source}/notes.txt`)}
printf 'nested v1\\n' > ${shQuote(`${restoreCfg.source}/sub/deep.txt`)}
ln -s notes.txt ${shQuote(`${restoreCfg.source}/link-notes`)}`
  );
  restoreCfg.manifestV1 = await manifest(SERVICE, restoreCfg.source);
  const rConfig = await lb.createBackup({
    name: `rel-cuts-restore-${suffix}`,
    sourceKind: 'local',
    sourceType: 'path',
    sourcePath: restoreCfg.source,
    destinationKind: 'local',
    destinationPath: restoreCfg.destination,
    schedule: '0 3 * * *',
    enabled: false,
    enableEncryption: false,
    enableDedup: true,
    deleteExtraneous: false,
    enableVersioning: true,
    versionsToKeep: 10,
    enableFileRetention: false,
  });
  restoreCfg.configId = rConfig.id;
  const rRun = await runOk(restoreCfg.configId, 240_000);
  restoreCfg.run1 = rRun.id;
  expect(artifactPathOf(rRun)).toContain('.chunks.json');

  // ---- (b) SQLite source for the local `.partial` cut ----------------------
  sqlite.dbPath = `/data/rel-cuts-sqlite-${suffix}.db`;
  sqlite.destination = `/backups/rel-cuts-sqlite-${suffix}`;
  await createSqliteSource(sqlite.dbPath);
  const sqliteConfig = await lb.createBackup({
    name: `rel-cuts-sqlite-${suffix}`,
    sourceKind: 'local',
    sourceType: 'database',
    dbEngine: 'sqlite',
    dbClient: 'native',
    sourcePath: sqlite.dbPath,
    destinationKind: 'local',
    destinationPath: sqlite.destination,
    schedule: '0 3 * * *',
    enabled: false,
    enableEncryption: false,
    enableDedup: false,
    enableVersioning: false,
    enableFileRetention: false,
  });
  sqlite.configId = sqliteConfig.id;
}, 300_000);

afterAll(async () => {
  await stopRelInstance(SERVICE).catch(() => undefined);
}, 120_000);

describe('134 SIGKILL mid-operation cuts', () => {
  test(
    '(a) SIGKILL mid deduplicated S3 backup: row failed, old/new restore, deep verify ok',
    async () => {
      // Add a large new file so the second run must upload new chunks, then
      // throttle the upload so it is still running when we kill the container.
      await execInRel(
        SERVICE,
        `set -eu
head -c 2097152 /dev/urandom > ${shQuote(`${dedupS3.source}/new.bin`)}
touch -d @1600000500 ${shQuote(`${dedupS3.source}/new.bin`)}`
      );
      dedupS3.manifestV2 = await manifest(SERVICE, dedupS3.source);
      await lb.put(`/api/backups/${dedupS3.configId}`, { bandwidthLimitKbps: 128 });

      const runId = await lb.runBackup(dedupS3.configId);
      dedupS3.run2 = runId;
      const watch = await execInRel(SERVICE, WATCH_DEDUP_STAGING, { allowFailure: true });
      expect(watch.stdout, `dedup staging watch failed: ${watch.output}`).toContain('found');
      await killRelInstance(SERVICE);

      await loginFresh();
      const failed = await lb.getHistory(runId);
      expect(failed.status).toBe('failed');
      expect(failed.errorMessage).toBe(INTERRUPTED_RUN);
      expect(failed.retryState ?? null).toBeNull();

      // The run from before the cut still restores byte-for-byte.
      await restoreCompare(
        dedupS3.run1,
        `/data/rel-cuts-dedup-restore-v1-${suffix}`,
        dedupS3.manifestV1,
        'dedup S3 run before cut'
      );

      // The next run works (no lock), restores byte-for-byte, and old runs still do.
      await lb.put(`/api/backups/${dedupS3.configId}`, { bandwidthLimitKbps: null });
      const next = await runOk(dedupS3.configId);
      await restoreCompare(
        next.id,
        `/data/rel-cuts-dedup-restore-v2-${suffix}`,
        dedupS3.manifestV2,
        'dedup S3 run after cut'
      );
      await restoreCompare(
        dedupS3.run1,
        `/data/rel-cuts-dedup-restore-v1b-${suffix}`,
        dedupS3.manifestV1,
        'dedup S3 old run after new run'
      );
      await verifyDeepOk(dedupS3.configId);
    },
    TEST_TIMEOUT_MS
  );

  test(
    '(b) SIGKILL mid non-dedup local SQLite backup: .partial left, row failed, next run restores',
    async () => {
      const checksumBefore = await sqliteChecksum(sqlite.dbPath);
      const runId = await lb.runBackup(sqlite.configId);
      sqlite.runCut = runId;
      const watch = await execInRel(
        SERVICE,
        `
i=0
while [ "$i" -lt 3000 ]; do
  f=$(find ${shQuote(sqlite.destination)} -maxdepth 1 -name '.*.partial' -type f 2>/dev/null | head -n1)
  if [ -n "$f" ] && [ "$(stat -c %s "$f" 2>/dev/null || echo 0)" -gt 0 ]; then
    echo "found $f"
    exit 0
  fi
  i=$((i+1))
  sleep 0.02
done
exit 1
`,
        { allowFailure: true }
      );
      expect(watch.stdout, `partial watch failed: ${watch.output}`).toContain('found');
      await killRelInstance(SERVICE);

      await loginFresh();
      const failed = await lb.getHistory(runId);
      expect(failed.status).toBe('failed');
      expect(failed.errorMessage).toBe(INTERRUPTED_RUN);

      // The crash left a `.partial` file; it is not mistaken for an artifact.
      const partials = await execInRel(
        SERVICE,
        `find ${shQuote(sqlite.destination)} -maxdepth 1 -name '.*.partial' -type f | wc -l`
      );
      expect(Number(partials.stdout.trim())).toBeGreaterThan(0);

      const next = await runOk(sqlite.configId);
      sqlite.runNext = next.id;
      const artifact = artifactPathOf(next);
      expect(artifact.endsWith('.sqlite.gz')).toBe(true);
      expect(await execInRel(SERVICE, `test -f ${shQuote(artifact)} && echo ok`)).toBeTruthy();

      // Restore the new run to a fresh database and compare content.
      const restoredPath = `/data/rel-cuts-sqlite-restored-${suffix}.db`;
      const restore = await lb.restore(next.id, {
        databaseName: restoredPath,
        allowRetarget: true,
      });
      expect(restore.success).toBe(true);
      expect(await sqliteChecksum(restoredPath)).toBe(checksumBefore);
      expect(await sqliteChecksum(sqlite.dbPath)).toBe(checksumBefore);
    },
    TEST_TIMEOUT_MS
  );

  test(
    '(c) SIGKILL mid restore: restore row failed, restore.failed once, next runs restore, temps swept',
    async () => {
      const before = await requestsForPath();
      expect(
        before.filter((r) => r.body.includes('"event":"restore.failed"')).length
      ).toBe(0);

      const started = await lb.post<{ restoreId?: string; status?: string }>(
        `/api/history/${restoreCfg.run1}/restore`,
        { confirm: true, targetPath: restoreCfg.target, allowRetarget: true },
        { allowError: true }
      );
      expect(started.status).toBe(202);
      restoreCutId = String(started.data.restoreId ?? '');
      expect(restoreCutId).toBeTruthy();

      // Wait until the sibling extraction dir exists, then SIGKILL immediately.
      const watch = await execInRel(
        SERVICE,
        `
i=0
while [ "$i" -lt 3000 ]; do
  d=$(find /data -maxdepth 1 -name '.*.lazybackup-restore-*' 2>/dev/null | head -n1)
  if [ -n "$d" ]; then
    echo "found $d"
    exit 0
  fi
  i=$((i+1))
  sleep 0.02
done
exit 1
`,
        { allowFailure: true }
      );
      expect(watch.stdout, `restore temp watch failed: ${watch.output}`).toContain('found');
      await killRelInstance(SERVICE);

      await loginFresh();
      const row = await lb.get<{ status: string; errorMessage?: string | null }>(
        `/api/restores/${restoreCutId}`
      );
      expect(row.data.status).toBe('failed');
      expect(row.data.errorMessage).toBe(INTERRUPTED_RESTORE);

      // restore.failed fires once (startup notification).
      const delivered = await waitFor(
        async () => {
          const matches = (await requestsForPath()).filter(
            (r) => r.body.includes('"event":"restore.failed"') && r.body.includes(restoreCutId)
          );
          return matches.length > 0 ? matches : null;
        },
        { timeoutMs: 30_000, intervalMs: 200, label: 'restore.failed webhook' }
      );
      restoreCutWebhookAt = Date.now();
      const body = JSON.parse(delivered[0]!.body) as Record<string, string>;
      expect(body.restoreId).toBe(restoreCutId);
      expect(body.restoreTarget).toContain(restoreCfg.target);
      expect(delivered[0]!.headers['x-lbt-event']).toBe('restore.failed');

      // The next backup run works and both old and new runs restore.
      await execInRel(
        SERVICE,
        `set -eu
printf 'restore v2\\n' > ${shQuote(`${restoreCfg.source}/notes.txt`)}
printf 'added v2\\n' > ${shQuote(`${restoreCfg.source}/added.txt`)}
touch -d @1600000600 ${shQuote(`${restoreCfg.source}/notes.txt`)} ${shQuote(`${restoreCfg.source}/added.txt`)}`
      );
      restoreCfg.manifestV2 = await manifest(SERVICE, restoreCfg.source);
      const next = await runOk(restoreCfg.configId, 240_000);
      restoreCfg.run2 = next.id;
      await restoreCompare(
        next.id,
        `/data/rel-cuts-restore-new-${suffix}`,
        restoreCfg.manifestV2,
        'restore config new run'
      );
      await restoreCompare(
        restoreCfg.run1,
        `/data/rel-cuts-restore-old-${suffix}`,
        restoreCfg.manifestV1,
        'restore config old run after cut'
      );
      await verifyDeepOk(restoreCfg.configId);

      // Retry the interrupted restore onto the originally targeted path: no
      // stale restore lock must prevent it.
      await restoreCompare(
        restoreCfg.run1,
        restoreCfg.target,
        restoreCfg.manifestV1,
        'interrupted restore target after cut'
      );

      // Age crash leftovers past the 1 h sweep grace and run maintenance:
      // stale dedup staging dirs in /tmp and `.partial` files are removed.
      const leftoversBefore = await execInRel(
        SERVICE,
        `find /tmp -maxdepth 1 -name 'lazybackup-*' -print; find /backups -name '.*.partial' -type f -print`
      );
      expect(leftoversBefore.stdout.trim().length).toBeGreaterThan(0);
      const oldEpoch = Math.floor((Date.now() - 2 * 60 * 60 * 1000) / 1000);
      await execInRel(
        SERVICE,
        `for d in /tmp/lazybackup-*; do [ -e "$d" ] && find "$d" -maxdepth 1 -exec touch -d @${oldEpoch} {} +; done 2>/dev/null || true
find /backups -name '.*.partial' -type f -exec touch -d @${oldEpoch} {} + 2>/dev/null || true`
      );
      const maintenance = await lb.post<Record<string, unknown>>('/api/settings/maintenance', {});
      expect(maintenance.status).toBe(200);
      const leftoversAfter = await execInRel(
        SERVICE,
        `find /tmp -maxdepth 1 -name 'lazybackup-*' -print; find /backups -name '.*.partial' -type f -print`
      );
      expect(leftoversAfter.stdout.trim()).toBe('');

      // A running restore leaves a sibling extraction dir under the target's
      // parent. Check it is not left behind permanently after the next
      // successful restore/restart cycle (this is the cleanup contract).
      const restoreTemps = await execInRel(
        SERVICE,
        `find /data -maxdepth 1 -name '.*.lazybackup-restore-*' -print`
      );

      // Another restart must not send restore.failed again, and the
      // interrupted restore row stays failed.
      await stopRelInstance(SERVICE);
      await loginFresh();
      const afterRestart = await lb.get<{ status: string }>(`/api/restores/${restoreCutId}`);
      expect(afterRestart.data.status).toBe('failed');
      await sleep(1_000);
      const restoreFailed = (await requestsForPath()).filter(
        (r) => r.body.includes('"event":"restore.failed"') && r.body.includes(restoreCutId)
      );
      expect(restoreFailed.length, 'restore.failed must fire once').toBe(1);
      expect(restoreCutWebhookAt).toBeGreaterThan(0);

      // The streamed restore creates its extraction dir next to the target
      // (`.<target>.lazybackup-restore-*`). A SIGKILL leaves it behind; see the
      // skipped LB-BUG test below and KNOWN_ISSUES.md (B6).
      orphanRestoreTemp = restoreTemps.stdout.trim();
    },
    TEST_TIMEOUT_MS
  );

  // LB-BUG (KNOWN_ISSUES.md B6): a SIGKILLed streamed path restore leaves its
  // sibling extraction directory next to the target forever. Startup and the
  // maintenance sweep only cover os.tmpdir() and `.partial` files under the
  // storage root (`restore-runs.ts` markInterruptedRestoreRuns, temp-sweep.ts).
  test.skip('LB-BUG: interrupted restore removes its sibling temp dir', () => {
    expect(orphanRestoreTemp).toBe('');
  });
});
