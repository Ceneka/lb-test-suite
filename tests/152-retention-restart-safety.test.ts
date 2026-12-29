/**
 * 152 — nothing that looks like a backup is lost, and nothing that is not one
 * counts as one: version slots, storage mode changes, delete permissions,
 * SIGKILL in the middle of runs, undelivered alerts and damaged chunk stores.
 *
 * Runs on its own instance (`lb-rel-safety`) because it is killed on the way.
 * The ~5 minute alert resend test is gated behind `LBT_SCHEDULED_CHECKS=1`
 * (like scenario 135); by default we check the alert stayed in `alert_outbox`
 * across the restart.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  sleep,
  setSettings,
  waitFor,
  waitForWebhookReceiver,
  webhookIp,
} from '../src/lib/auth-notify';
import {
  addMinioProfile,
  addServer,
  alertsForRun,
  describeRun,
  expectRestores,
  historyRows,
  runAny,
  runOk,
  safetyBackup,
  sh,
  useFailureWebhook,
  versionFolders,
  versionNameOf,
  waitAny,
  type SafetyEndpoint,
} from '../src/lib/data-safety';
import { chunkStoreFiles } from '../src/lib/dedup';
import { verifyPayloadOf, type VerifyRunDetail } from '../src/lib/dedup-verify';
import {
  LB_PASSWORD,
  MINIO,
  SERVICES,
  execInService,
  shQuote,
  testSshPrivateKey,
} from '../src/lib/env';
import { createDataset, mutateDatasetToV2, pathExists } from '../src/lib/fixtures';
import {
  REL,
  cleanupRelInstance,
  killRelInstance,
  resetRelInstance,
  startRelInstance,
} from '../src/lib/instances';
import type { HistoryEntry, LbClient } from '../src/lib/lb';
import { uniqueSuffix } from '../src/lib/local-semantics';
import { mcRun } from '../src/lib/s3';
import { treeManifest } from '../src/lib/server-paths';

const ENABLED = process.env.LBT_SCHEDULED_CHECKS === '1';
const LB = REL.safety;
const TIMEOUT = 300_000;
const INTERRUPTED = 'Interrupted: LazyBackup restarted while this run was in progress.';
const DEAD_PORT = 8090;
const id = uniqueSuffix();

let lb: LbClient;
let sshA = '';
let sshB = '';
let sshAUser = '';
let sshBUser = '';
let alertPath = '';
/** The failure that happened while the webhook endpoint was down. */
let undelivered = '';

/** A second receiver on a port that was dead until now, same request log. */
async function startLateReceiver(): Promise<void> {
  const code = `
const fs = require('node:fs');
Bun.serve({ port: ${DEAD_PORT}, hostname: '0.0.0.0', async fetch(req) {
  const url = new URL(req.url);
  if (url.pathname === '/health') return new Response('ok');
  const body = await req.text();
  fs.appendFileSync('/tmp/webhook/requests.jsonl', JSON.stringify({ n: 0, method: req.method, path: url.pathname, query: url.search, headers: {}, body }) + '\\n');
  return new Response('ok');
}});`;
  await execInService(
    'webhook',
    `nohup /usr/local/bin/bun -e ${shQuote(code)} >/tmp/late-receiver.log 2>&1 & echo $! > /tmp/late-receiver.pid`
  );
  await waitFor(
    async () =>
      (
        await execInService('webhook', `curl -fsS http://127.0.0.1:${DEAD_PORT}/health`, {
          allowFailure: true,
        })
      ).code === 0,
    { label: 'the late webhook receiver' }
  );
}

async function sqlite(sql: string): Promise<string> {
  return (await sh(LB, `sqlite3 -cmd '.timeout 5000' /app/data/data.db ${shQuote(sql)}`)).trim();
}

/** Verify now; a check already started by a finished run is waited out. */
async function verify(configId: string, readData: boolean): Promise<VerifyRunDetail> {
  return waitFor(
    async () => {
      const res = await lb.post<VerifyRunDetail>(
        `/api/backups/${configId}/verify`,
        { readData, wait: true },
        { allowError: true }
      );
      if (res.status === 409) return null;
      expect(res.status, res.text.slice(0, 500)).toBe(200);
      return res.data;
    },
    { timeoutMs: 60_000, label: `a verification of ${configId}` }
  );
}

async function expectStoreOk(configId: string): Promise<void> {
  const row = await verify(configId, true);
  expect(row.status, JSON.stringify(verifyPayloadOf(row.result)?.issues ?? row.errorMessage)).toBe('ok');
}

beforeAll(async () => {
  await resetRelInstance(LB);
  lb = await startRelInstance(LB);
  await lb.bootstrap();
  await setSettings(lb, { timezone: 'UTC', scheduledRunRetries: '1' });
  await waitForWebhookReceiver();
  alertPath = `/safety-${id}`;
  await useFailureWebhook(lb, { url: `http://${await webhookIp()}:${DEAD_PORT}${alertPath}` });
  const key = (await lb.createSshKey(`safety-${id}`, await testSshPrivateKey())).id;
  sshA = await addServer(lb, { host: 'ssh-a', keyId: key, label: `a-${id}` });
  sshB = await addServer(lb, { host: 'ssh-b', keyId: key, label: `b-${id}` });
  sshAUser = await addServer(lb, { host: 'ssh-a', keyId: key, label: `au-${id}`, username: 'lbt' });
  sshBUser = await addServer(lb, { host: 'ssh-b', keyId: key, label: `bu-${id}`, username: 'lbt' });
}, TIMEOUT);

afterAll(async () => {
  await execInService('webhook', 'kill "$(cat /tmp/late-receiver.pid)" 2>/dev/null; true', {
    allowFailure: true,
  });
  await cleanupRelInstance(LB);
}, TIMEOUT);

describe('152 retention, restarts and damaged stores', () => {
  test(
    'SIGKILL during a scheduled and a manual run: one retry, one alert, partial versions do not count',
    async () => {
      const make = async (name: string, destination: SafetyEndpoint, service: string) => {
        const source = `/data/${name}-${id}`;
        await createDataset(LB, source);
        const config = await lb.createBackup(
          safetyBackup({
            name: `${name}-${id}`,
            source: { kind: 'local', path: source },
            destination,
            enableVersioning: true,
            versionsToKeep: 2,
          })
        );
        const good: Array<{ run: HistoryEntry; tree: Awaited<ReturnType<typeof treeManifest>> }> = [];
        for (let i = 0; i < 2; i += 1) {
          // Different sizes: two writes in one second are scenario 151's subject.
          await sh(LB, `echo run-${'x'.repeat(i + 1)} > ${source}/run.txt`);
          good.push({ tree: await treeManifest(LB, source), run: await runOk(lb, config.id) });
        }
        // Only new bytes are sent slowly: enough of them to be cut in the middle.
        await sh(LB, `head -c 40000000 /dev/urandom > ${source}/slow.bin`);
        return { source, config, destination: destination.path, service, good };
      };
      const scheduled = await make('killed-cron', { kind: 'local', path: `/backups/killed-cron-${id}` }, LB);
      const manual = await make(
        'killed-manual',
        { kind: 'server', serverId: sshB, path: `/data/killed-manual-${id}` },
        SERVICES.sshB
      );

      // The webhook endpoint is down: the alert is stored, not lost.
      const broken = await lb.createBackup(
        safetyBackup({
          name: `broken-${id}`,
          source: { kind: 'local', path: `/data/never-existed-${id}` },
          destination: { kind: 'local', path: `/backups/broken-${id}` },
        })
      );
      const failure = await runAny(lb, broken.id);
      expect(failure.status).toBe('failed');
      undelivered = failure.id;
      await waitFor(
        async () => (await sqlite('SELECT id FROM alert_outbox WHERE attempts > 0')).includes(undelivered),
        { label: 'the alert in the outbox' }
      );
      expect(await alertsForRun(undelivered)).toHaveLength(0);
      await startLateReceiver();

      await lb.put(`/api/backups/${manual.config.id}`, { bandwidthLimitKbps: 256 });
      await lb.put(`/api/backups/${scheduled.config.id}`, {
        bandwidthLimitKbps: 256,
        schedule: '* * * * *',
        enabled: true,
      });
      const cutCron = await waitFor(
        async () => (await historyRows(lb, scheduled.config.id)).find((row) => row.status === 'running'),
        { timeoutMs: 120_000, label: 'the scheduled run' }
      );
      const cutManual = await lb.runBackup(manual.config.id);
      for (const entry of [scheduled, manual]) {
        await waitFor(
          async () => (await versionFolders(entry.service, entry.destination)).length === 3,
          { label: `a partial version in ${entry.destination}` }
        );
      }
      // The retry and the next runs go at full speed, and no other tick fires.
      await lb.put(`/api/backups/${manual.config.id}`, { bandwidthLimitKbps: null });
      await lb.put(`/api/backups/${scheduled.config.id}`, {
        bandwidthLimitKbps: null,
        schedule: '0 0 1 1 *',
      });
      await sleep(1_000);
      expect((await lb.getHistory(cutCron.id)).status).toBe('running');
      expect((await lb.getHistory(cutManual)).status).toBe('running');
      const partials = [scheduled, manual].map(async (entry) => {
        const good = entry.good.map(({ run }) => versionNameOf(run));
        const names = await versionFolders(entry.service, entry.destination);
        return names.find((name) => !good.includes(name))!;
      });
      const [partialCron, partialManual] = await Promise.all(partials);

      await killRelInstance(LB);
      lb = await startRelInstance(LB);
      await lb.login(LB_PASSWORD);
      // The stored alert survived the restart; the endpoint works again, so it
      // is due at the next check.
      expect(await sqlite('SELECT id FROM alert_outbox WHERE attempts > 0')).toContain(undelivered);
      await sqlite('UPDATE alert_outbox SET next_attempt_at = 0');

      // Scheduled: exactly one automatic retry, no alert.
      const recovered = await waitFor(
        async () => {
          const row = await lb.getHistory(cutCron.id);
          return row.retryState === 'recovered' ? row : null;
        },
        { timeoutMs: 120_000, label: 'the retry of the interrupted scheduled run' }
      );
      expect(recovered.status).toBe('failed');
      expect(recovered.errorMessage).toContain(INTERRUPTED);
      const cronRows = await historyRows(lb, scheduled.config.id);
      expect(cronRows.map((row) => row.status)).toEqual(['success', 'success', 'failed', 'success']);
      expect(recovered.recoveredByHistoryId).toBe(cronRows[3]!.id);
      const retry = await lb.getHistory(cronRows[3]!.id);
      expect(await alertsForRun(cutCron.id)).toHaveLength(0);

      // Manual: exactly one alert, no retry.
      await waitFor(async () => (await alertsForRun(cutManual)).length > 0, {
        label: 'the alert for the interrupted manual run',
      });
      const cutRow = await lb.getHistory(cutManual);
      expect(cutRow.status).toBe('failed');
      expect(cutRow.errorMessage).toContain(INTERRUPTED);
      expect(await historyRows(lb, manual.config.id)).toHaveLength(3);
      const next = await runOk(lb, manual.config.id);
      expect(await historyRows(lb, manual.config.id)).toHaveLength(4);
      expect(await alertsForRun(cutManual)).toHaveLength(1);

      // The partial folder is gone; it never took the slot of a good version.
      for (const [entry, last, partial] of [
        [scheduled, retry, partialCron!],
        [manual, next, partialManual!],
      ] as const) {
        expect(last.logOutput).toContain('incomplete version folder(s)');
        expect(last.logOutput).toContain(partial);
        expect(await versionFolders(entry.service, entry.destination)).toEqual(
          [versionNameOf(entry.good[1]!.run), versionNameOf(last)].sort()
        );
        await expectRestores(lb, entry.good[1]!.run, {
          service: LB,
          targetPath: `${entry.source}-good`,
          expected: entry.good[1]!.tree,
          label: 'the good version from before the kill',
        });
        await expectRestores(lb, last, {
          service: LB,
          targetPath: `${entry.source}-last`,
          expected: await treeManifest(LB, entry.source),
          label: 'the run after the kill',
        });
      }
    },
    TIMEOUT
  );

  test(
    'failing SSH → SSH versioned runs do not push good versions out',
    async () => {
      const source = `/data/slots-${id}`;
      const destination = `/data/slots-dst-${id}`;
      await createDataset(SERVICES.sshA, source);
      await sh(SERVICES.sshA, `chown -R lbt:lbt ${source}`);
      const config = await lb.createBackup(
        safetyBackup({
          name: `slots-${id}`,
          source: { kind: 'server', serverId: sshAUser, path: source },
          destination: { kind: 'server', serverId: sshB, path: destination },
          enableVersioning: true,
          versionsToKeep: 2,
        })
      );
      const tree1 = await treeManifest(SERVICES.sshA, source);
      const run1 = await runOk(lb, config.id);
      await sh(SERVICES.sshA, `echo two > ${source}/two.txt; chown lbt:lbt ${source}/two.txt`);
      const run2 = await runOk(lb, config.id);
      await sh(SERVICES.sshA, `echo x > ${source}/locked; chmod 000 ${source}/locked`);
      for (let i = 0; i < 4; i += 1) {
        const run = await runAny(lb, config.id);
        expect(run.status, describeRun(run)).toBe('failed');
      }
      const kept = await versionFolders(SERVICES.sshB, destination);
      expect(kept).toContain(versionNameOf(run1));
      expect(kept).toContain(versionNameOf(run2));
      await expectRestores(lb, run1, {
        service: SERVICES.sshA,
        targetServerId: sshA,
        targetPath: `${source}-restored`,
        expected: tree1,
        label: 'oldest kept version after four failures',
      });

      await sh(SERVICES.sshA, `rm -f ${source}/locked`);
      const run3 = await runOk(lb, config.id);
      expect(await versionFolders(SERVICES.sshB, destination)).toEqual(
        [versionNameOf(run2), versionNameOf(run3)].sort()
      );
    },
    TIMEOUT
  );

  test(
    'versioned → deduplicated → plain mirror with deletes on one destination: every stage restores',
    async () => {
      for (const target of [
        { label: 'local', service: LB as string, base: `/backups/stages-${id}` },
        { label: 'ssh', service: SERVICES.sshB as string, base: `/data/stages-${id}` },
      ]) {
        const source = `/data/stages-${target.label}-${id}`;
        await createDataset(LB, source);
        const config = await lb.createBackup(
          safetyBackup({
            name: `stages-${target.label}-${id}`,
            source: { kind: 'local', path: source },
            destination:
              target.label === 'local'
                ? { kind: 'local', path: target.base }
                : { kind: 'server', serverId: sshB, path: target.base },
            enableVersioning: true,
            versionsToKeep: 5,
          })
        );
        const stages: Array<{ run: HistoryEntry; tree: Awaited<ReturnType<typeof treeManifest>> }> = [];
        const stage = async () => {
          const tree = await treeManifest(LB, source);
          stages.push({ tree, run: await runOk(lb, config.id) });
        };
        await stage();
        await mutateDatasetToV2(LB, source);
        await lb.put(`/api/backups/${config.id}`, { enableVersioning: false, enableDedup: true });
        await stage();
        await lb.put(`/api/backups/${config.id}`, { enableDedup: false, deleteExtraneous: true });
        await sh(LB, `echo mirror > ${source}/mirror-only.txt`);
        await runOk(lb, config.id);
        expect(await pathExists(target.service, `${target.base}/mirror-only.txt`)).toBe(true);
        await sh(LB, `rm ${source}/mirror-only.txt; echo three > ${source}/three.txt`);
        await stage();
        // Still a mirror: what left the source left the destination.
        expect(await pathExists(target.service, `${target.base}/mirror-only.txt`)).toBe(false);
        expect(stages[2]!.run.logOutput).toContain('Mirror deletes: kept');

        for (const [index, entry] of stages.entries()) {
          await expectRestores(lb, entry.run, {
            service: LB,
            targetPath: `${source}-restored-${index + 1}`,
            expected: entry.tree,
            label: `${target.label}: stage ${index + 1}`,
          });
        }
      }
    },
    TIMEOUT
  );

  test(
    'an S3 key that may not delete: the run succeeds, the failure is logged, the version stays usable',
    async () => {
      const user = `lbt-nodelete-${id}`;
      const secret = `lbt-nodelete-secret-${id}`;
      const policy = JSON.stringify({
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Action: [
              's3:GetBucketLocation',
              's3:ListBucket',
              's3:ListBucketMultipartUploads',
              's3:GetObject',
              's3:PutObject',
              's3:AbortMultipartUpload',
              's3:ListMultipartUploadParts',
            ],
            Resource: [
              `arn:aws:s3:::${MINIO.destinationBucket}`,
              `arn:aws:s3:::${MINIO.destinationBucket}/*`,
            ],
          },
        ],
      });
      await mcRun(`printf '%s' ${shQuote(policy)} > /tmp/policy.json
mc admin policy create lbt ${user} /tmp/policy.json
mc admin user add lbt ${user} ${secret}
mc admin policy attach lbt ${user} --user ${user}`);
      try {
        const profileId = await addMinioProfile(lb, {
          name: user,
          bucket: MINIO.destinationBucket,
          accessKeyId: user,
          secretAccessKey: secret,
        });
        const source = `/data/nodelete-${id}`;
        await createDataset(LB, source);
        const tree = await treeManifest(LB, source);
        const config = await lb.createBackup(
          safetyBackup({
            name: user,
            source: { kind: 'local', path: source },
            destination: { kind: 's3', profileId, path: `nodelete-${id}` },
            enableVersioning: true,
            versionsToKeep: 1,
          })
        );
        const first = await runOk(lb, config.id);
        await sh(LB, `echo two > ${source}/notes.txt`);
        const second = await runOk(lb, config.id);
        expect(second.logOutput).toContain('Retention failed');
        expect((await lb.getHistory(first.id)).artifactRemoved).toBeFalsy();
        await expectRestores(lb, first, {
          service: LB,
          targetPath: `${source}-restored`,
          expected: tree,
          label: 'the version that could not be deleted',
          contentOnly: true,
        });
      } finally {
        await mcRun(
          `mc admin user remove lbt ${user}; mc admin policy remove lbt ${user}`,
          { allowFailure: true }
        );
      }
    },
    TIMEOUT
  );

  test(
    'file retention deletes old archives that left the source, never one still in it',
    async () => {
      for (const direction of ['push', 'pull'] as const) {
        const from = direction === 'push' ? LB : SERVICES.sshA;
        const to = direction === 'push' ? SERVICES.sshB : LB;
        const source = `/data/ages-${direction}-${id}`;
        const destination = direction === 'push' ? `/data/ages-dst-${id}` : `/backups/ages-${id}`;
        await sh(
          from,
          `mkdir -p ${source}
for n in 1 2 3 4; do head -c 5000 /dev/urandom > ${source}/old-$n.tar.gz; touch -d "@$(( $(date +%s) - 86400 * (50 + n) ))" ${source}/old-$n.tar.gz; done
echo new > ${source}/readme.txt`
        );
        const config = await lb.createBackup(
          safetyBackup({
            name: `ages-${direction}-${id}`,
            source:
              direction === 'push'
                ? { kind: 'local', path: source }
                : { kind: 'server', serverId: sshA, path: source },
            destination:
              direction === 'push'
                ? { kind: 'server', serverId: sshB, path: destination }
                : { kind: 'local', path: destination },
            enableFileRetention: true,
            retentionMaxAge: 30,
            retentionMaxAgeUnit: 'days',
            retentionMinKeep: 1,
          })
        );
        const tree = await treeManifest(from, source);
        const run1 = await runOk(lb, config.id);
        await expectRestores(lb, run1, {
          service: from,
          ...(direction === 'pull' ? { targetServerId: sshA } : {}),
          targetPath: `${source}-restored`,
          expected: tree,
          label: `${direction}: old files still at the source`,
        });
        await sh(from, `rm ${source}/old-2.tar.gz`);
        await runOk(lb, config.id);
        const names = (await sh(to, `ls -1 ${destination}`)).split('\n').filter(Boolean).sort();
        expect(names, direction).toEqual(['old-1.tar.gz', 'old-3.tar.gz', 'old-4.tar.gz', 'readme.txt']);
      }
    },
    TIMEOUT
  );

  test(
    'a chunk pack deleted behind our back: verify reports it and the next run stores it again',
    async () => {
      for (const target of [
        { label: 'local', service: LB as string, base: `/backups/lostpack-${id}` },
        { label: 'ssh', service: SERVICES.sshB as string, base: `/data/lostpack-${id}` },
      ]) {
        const source = `/data/lostpack-${target.label}-${id}`;
        await createDataset(LB, source);
        await sh(LB, `head -c 3000000 /dev/urandom > ${source}/random.bin`);
        const config = await lb.createBackup(
          safetyBackup({
            name: `lostpack-${target.label}-${id}`,
            source: { kind: 'local', path: source },
            destination:
              target.label === 'local'
                ? { kind: 'local', path: target.base }
                : { kind: 'server', serverId: sshB, path: target.base },
            enableDedup: true,
            enableVersioning: true,
            versionsToKeep: 5,
          })
        );
        const tree1 = await treeManifest(LB, source);
        const run1 = await runOk(lb, config.id);
        const { packs } = await chunkStoreFiles(target.service, target.base);
        expect(packs.length).toBeGreaterThan(0);
        await sh(target.service, `rm ${packs.map((pack) => shQuote(pack.path)).join(' ')}`);
        if (target.label === 'local') {
          const damaged = await verify(config.id, false);
          expect(damaged.status).toBe('problems');
          expect(verifyPayloadOf(damaged.result)?.chunks.missing).toBeGreaterThan(0);
        }

        // Run 1 can come back only while the source still has everything it held.
        if (target.label === 'ssh') await sh(LB, `echo small > ${source}/small.txt`);
        const tree2 = await treeManifest(LB, source);
        const run2 = await runOk(lb, config.id);
        for (const [run, tree, name] of [
          [run2, tree2, 'new'] as const,
          ...(target.label === 'local' ? [[run1, tree1, 'old'] as const] : []),
        ]) {
          await expectRestores(lb, run, {
            service: LB,
            targetPath: `${source}-restored-${name}`,
            expected: tree,
            label: `${target.label}: ${name} run after losing a pack`,
          });
        }
        if (target.label === 'local') await expectStoreOk(config.id);
      }
    },
    TIMEOUT
  );

  test(
    'a root-only lost+found at a deduplicated SSH destination does not stop cleanup or checks',
    async () => {
      const destination = `/data/disk-${id}`;
      await sh(
        SERVICES.sshB,
        `mkdir -p ${destination}/lost+found; chown lbt:lbt ${destination}; chmod 700 ${destination}/lost+found`
      );
      const source = `/data/lostfound-${id}`;
      await createDataset(LB, source);
      const config = await lb.createBackup(
        safetyBackup({
          name: `lostfound-${id}`,
          source: { kind: 'local', path: source },
          destination: { kind: 'server', serverId: sshBUser, path: destination },
          enableDedup: true,
          enableVersioning: true,
          versionsToKeep: 1,
        })
      );
      for (let i = 0; i < 2; i += 1) {
        await sh(LB, `head -c 300000 /dev/urandom > ${source}/changes.bin`);
        await runOk(lb, config.id);
      }
      // Packs only the first two runs used become garbage; make them old enough.
      await sh(
        SERVICES.sshB,
        `find ${destination}/.lazybackup-chunks -type f -exec touch -d "@$(( $(date +%s) - 7200 ))" {} +`
      );
      const before = (await chunkStoreFiles(SERVICES.sshB, destination)).packs.map((pack) => pack.name);
      await sh(LB, `head -c 300000 /dev/urandom > ${source}/changes.bin`);
      const last = await runOk(lb, config.id);
      expect(last.logOutput).not.toMatch(/Chunk GC: skipped|Chunk GC warning/);
      const after = (await chunkStoreFiles(SERVICES.sshB, destination)).packs.map((pack) => pack.name);
      expect(before.some((name) => !after.includes(name)), describeRun(last)).toBe(true);
      await expectStoreOk(config.id);
      await expectRestores(lb, last, {
        service: LB,
        targetPath: `${source}-restored`,
        expected: await treeManifest(LB, source),
        label: 'dedup next to lost+found',
      });
    },
    TIMEOUT
  );

  test(
    ENABLED
      ? 'the alert that could not be sent arrives exactly once when the endpoint is back'
      : 'skipped without LBT_SCHEDULED_CHECKS=1 (5-minute alert resend)',
    async () => {
      if (!ENABLED) return;
      await waitFor(async () => (await alertsForRun(undelivered)).length > 0, {
        timeoutMs: 400_000,
        intervalMs: 2_000,
        label: 'the stored alert',
      });
      await waitFor(async () => (await sqlite('SELECT count(*) FROM alert_outbox')) === '0', {
        label: 'an empty outbox',
      });
      await sleep(2_000);
      expect(await alertsForRun(undelivered)).toHaveLength(1);
      expect((await waitAny(lb, undelivered)).status).toBe('failed');
    },
    450_000
  );
});
