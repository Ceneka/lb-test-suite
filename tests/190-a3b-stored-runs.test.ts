/**
 * 190 — A3b: find and import backups in storage that History does not know.
 *
 * For local, SSH and S3 destinations and all three storage formats (plain
 * versioned tree, encrypted archive, deduplicated manifest): two runs, delete
 * the history rows without touching the files, scan (GET stored-runs), import,
 * restore both versions and compare bytes; the second scan/import adds
 * nothing. On the local deduplicated config a next run with retention keep 2
 * deletes the oldest imported version, runs chunk GC, and the kept imported
 * version still restores byte for byte.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { compareManifests } from '../src/lib/assert';
import { ensureAgeVault } from '../src/lib/bro';
import { sleep, uniqueSuffix } from '../src/lib/auth-notify';
import {
  MINIO,
  SERVICES,
  execInService,
  shQuote,
} from '../src/lib/env';
import { manifest, pathExists, writeTextFile } from '../src/lib/fixtures';
import { createTestServer } from '../src/lib/docker-db';
import { LbClient } from '../src/lib/lb';
import { RUN_TIMEOUT_MS } from '../src/lib/server-paths';

const LB = SERVICES.lb;
const TIMEOUT = 900_000;

type Format = 'tree' | 'encrypted' | 'dedup';
type Destination = 'local' | 'server' | 's3';

type StoredRunItem = {
  id: string;
  kind: 'archive' | 'dedup' | 'tree';
  versionName: string | null;
  artifactPath: string;
  createdAt: string;
  complete: boolean;
  encrypted: boolean;
};

let lb: LbClient;
let id = '';
let s3ProfileId = '';
let sshDest: { serverId: string; sshKeyId: string; serverName: string } | null = null;
let sshKeyId = '';
const configIds: string[] = [];
const cleanupLocalDirs: string[] = [];
const cleanupSshDirs: string[] = [];

const V1_TEXT = `version one ${Date.now()}\n`;
const V2_TEXT = `version two ${Date.now()}\n`;

async function deleteHistoryRows(configId: string): Promise<void> {
  await execInService(
    LB,
    `sqlite3 -cmd '.timeout 5000' /app/data/data.db ${shQuote(
      `DELETE FROM backup_history WHERE config_id = '${configId}';`
    )}`
  );
  const history = await lb.get<{ history: unknown[] }>(
    `/api/history?configId=${encodeURIComponent(configId)}&limit=20`
  );
  expect(history.data.history).toHaveLength(0);
}

function backupBody(
  destination: Destination,
  format: Format,
  sourcePath: string,
  destinationPath: string
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    name: `a3b-${destination}-${format}-${id}`,
    sourceKind: 'local',
    sourceType: 'path',
    sourcePath,
    destinationKind: destination,
    destinationPath,
    schedule: '0 3 * * *',
    enabled: false,
    enableEncryption: format === 'encrypted',
    enableDedup: format === 'dedup',
    deleteExtraneous: false,
    enableVersioning: true,
    versionsToKeep: 5,
    enableFileRetention: false,
  };
  if (destination === 'server') {
    body.destinationServerId = sshDest!.serverId;
    cleanupSshDirs.push(destinationPath);
  } else if (destination === 's3') {
    body.destinationS3ProfileId = s3ProfileId;
  } else {
    cleanupLocalDirs.push(destinationPath);
  }
  return body;
}

async function seedSource(label: string): Promise<{
  source: string;
  v1: Awaited<ReturnType<typeof manifest>>;
}> {
  const source = `/data/a3b-src-${label}-${id}`;
  cleanupLocalDirs.push(source);
  await execInService(
    LB,
    `mkdir -p ${shQuote(source)} && head -c 200000 /dev/zero | tr '\\0' 'c' > ${shQuote(
      `${source}/common.txt`
    )}`
  );
  await writeTextFile(LB, `${source}/first.txt`, V1_TEXT);
  await writeTextFile(LB, `${source}/sub/nested.txt`, 'nested file\n');
  const v1 = await manifest(LB, source);
  return { source, v1 };
}

async function mutateSource(source: string): Promise<Awaited<ReturnType<typeof manifest>>> {
  await sleep(1100);
  await writeTextFile(LB, `${source}/first.txt`, V2_TEXT);
  await execInService(LB, `rm -f ${shQuote(`${source}/sub/nested.txt`)}`);
  await writeTextFile(LB, `${source}/second.txt`, 'added in v2\n');
  return manifest(LB, source);
}

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  await ensureAgeVault(lb);
  id = uniqueSuffix();

  const profile = await lb.createS3Profile({
    name: `a3b-s3-${id}`,
    endpoint: MINIO.endpoint,
    region: MINIO.region,
    bucket: MINIO.destinationBucket,
    accessKeyId: MINIO.accessKeyId,
    secretAccessKey: MINIO.secretAccessKey,
    forcePathStyle: true,
  });
  s3ProfileId = profile.id;
  expect((await lb.testS3Profile(s3ProfileId)).success).toBe(true);

  const dest = await createTestServer(lb, { name: `a3b-ssh-${id}`, host: SERVICES.sshA });
  sshDest = dest;
  sshKeyId = dest.sshKeyId;
  const probe = await lb.testServer(dest.serverId);
  expect(probe.success, probe.message ?? '').toBe(true);
}, 180_000);

afterAll(async () => {
  for (const configId of configIds) {
    await lb.del(`/api/backups/${configId}`, { allowError: true }).catch(() => undefined);
  }
  if (sshDest) {
    await lb.del(`/api/servers/${sshDest.serverId}`, { allowError: true }).catch(() => undefined);
  }
  if (sshKeyId) {
    await lb.del(`/api/ssh-keys/${sshKeyId}`, { allowError: true }).catch(() => undefined);
  }
  if (s3ProfileId) {
    await lb.del(`/api/s3-profiles/${s3ProfileId}`, { allowError: true }).catch(() => undefined);
  }
  for (const dir of cleanupLocalDirs) {
    await execInService(LB, `rm -rf ${shQuote(dir)}`, { allowFailure: true }).catch(
      () => undefined
    );
  }
  for (const dir of cleanupSshDirs) {
    await execInService(SERVICES.sshA, `rm -rf ${shQuote(dir)}`, { allowFailure: true }).catch(
      () => undefined
    );
  }
}, 300_000);

const combinations: Array<{ destination: Destination; format: Format }> = [
  { destination: 'local', format: 'tree' },
  { destination: 'local', format: 'encrypted' },
  { destination: 'local', format: 'dedup' },
  { destination: 'server', format: 'tree' },
  { destination: 'server', format: 'encrypted' },
  { destination: 'server', format: 'dedup' },
  { destination: 's3', format: 'tree' },
  { destination: 's3', format: 'encrypted' },
  { destination: 's3', format: 'dedup' },
];

describe('190 stored runs scan/import (A3b)', () => {
  test(
    'scan, import, restore and second-scan for every format on local, SSH and S3',
    async () => {
      for (const combo of combinations) {
        const label = `${combo.destination}-${combo.format}`;
        const { source, v1 } = await seedSource(label);
        const destinationPath =
          combo.destination === 's3'
            ? `a3b-${label}-${id}`
            : combo.destination === 'server'
              ? `/data/a3b-${label}-${id}`
              : `/backups/a3b-${label}-${id}`;

        const config = await lb.createBackup(
          backupBody(combo.destination, combo.format, source, destinationPath)
        );
        configIds.push(config.id);

        const run1 = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
        expect(run1.status, `${label} run 1`).toBe('success');
        const v2 = await mutateSource(source);
        const run2 = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
        expect(run2.status, `${label} run 2`).toBe('success');
        expect(run2.artifactPath).not.toBe(run1.artifactPath);
        if (combo.format === 'dedup') {
          expect(String(run1.artifactPath)).toMatch(/\.chunks\.json$/);
        } else if (combo.format === 'encrypted') {
          expect(String(run1.artifactPath)).toMatch(/\.tar\.gz\.age$/);
        }

        await deleteHistoryRows(config.id);

        const scanRes = await lb.get<{
          items: StoredRunItem[];
          warnings: string[];
        }>(`/api/backups/${config.id}/stored-runs`);
        expect(scanRes.status, scanRes.text.slice(0, 800)).toBe(200);
        expect(scanRes.data.warnings, label).toEqual([]);
        expect(scanRes.data.items, label).toHaveLength(2);
        const items = scanRes.data.items
          .slice()
          .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
        const expectedKind =
          combo.format === 'tree' ? 'tree' : combo.format === 'encrypted' ? 'archive' : 'dedup';
        for (const item of items) {
          expect(item.kind, `${label} kind`).toBe(expectedKind);
          expect(item.encrypted, `${label} encrypted`).toBe(combo.format === 'encrypted');
          if (combo.format === 'tree') {
            expect(item.complete, `${label} tree completeness`).toBe(
              combo.destination === 's3'
            );
          } else {
            expect(item.complete, `${label} completeness`).toBe(true);
          }
        }
        expect(items.map((item) => item.artifactPath)).toContain(String(run1.artifactPath));
        expect(items.map((item) => item.artifactPath)).toContain(String(run2.artifactPath));

        const ids = items.map((item) => item.id);
        const importRes = await lb.post<{
          imported: Array<{ id: string; historyId: string; artifactPath: string }>;
          skipped: unknown[];
        }>(`/api/backups/${config.id}/stored-runs/import`, { confirm: true, ids });
        expect(importRes.status, importRes.text.slice(0, 800)).toBe(200);
        expect(importRes.data.imported, label).toHaveLength(2);
        expect(importRes.data.skipped, label).toEqual([]);
        const importedByPath = new Map(
          importRes.data.imported.map((row) => [row.artifactPath, row])
        );
        const imported1 = importedByPath.get(String(run1.artifactPath))!;
        const imported2 = importedByPath.get(String(run2.artifactPath))!;
        expect(imported1).toBeDefined();
        expect(imported2).toBeDefined();

        for (const [imported, expected, tag] of [
          [imported1, v1, 'v1'],
          [imported2, v2, 'v2'],
        ] as const) {
          const row = await lb.getHistory(imported.historyId);
          expect(row.status, `${label} ${tag} imported status`).toBe('success');
          expect(row.artifactPath).toBe(imported.artifactPath);
          expect(row.logOutput ?? '').toContain('Imported from storage on ');
          const snapshot = JSON.parse(String(row.configSnapshot)) as Record<string, unknown>;
          expect(snapshot.enableDedup, `${label} ${tag} dedup snapshot`).toBe(
            combo.format === 'dedup'
          );
          expect(snapshot.enableEncryption, `${label} ${tag} encryption snapshot`).toBe(
            combo.format === 'encrypted'
          );

          const target = `/data/a3b-restore-${label}-${tag}-${id}`;
          cleanupLocalDirs.push(target);
          const restore = await lb.restore(imported.historyId, {
            targetPath: target,
            allowRetarget: true,
          });
          expect(restore.success, `${label} ${tag} restore`).toBe(true);
          const actual = await manifest(LB, target);
          if (combo.destination === 's3' && combo.format === 'tree') {
            // Plain S3 trees store regular files only (scenario 30): compare
            // the file bytes/paths, not empty directories or modes.
            const filesOnly = (entries: typeof expected) =>
              entries.filter((entry) => entry.type === 'file');
            compareManifests(
              filesOnly(expected),
              filesOnly(actual),
              `${label} ${tag} restored files`
            );
          } else {
            compareManifests(expected, actual, `${label} ${tag} restored bytes`);
          }
        }

        // Second scan adds nothing; repeating the import is safe.
        const secondScan = await lb.get<{ items: StoredRunItem[] }>(
          `/api/backups/${config.id}/stored-runs`
        );
        expect(secondScan.status).toBe(200);
        expect(secondScan.data.items, `${label} second scan`).toHaveLength(0);
        const secondImport = await lb.post<{ imported: unknown[]; skipped: unknown[] }>(
          `/api/backups/${config.id}/stored-runs/import`,
          { confirm: true, ids }
        );
        expect(secondImport.status).toBe(200);
        expect(secondImport.data.imported, `${label} second import`).toHaveLength(0);
        expect(secondImport.data.skipped, `${label} second import skipped`).toHaveLength(2);

        if (combo.destination === 'local' && combo.format === 'dedup') {
          // Next run + retention (keep 2) + chunk GC: the oldest imported
          // version goes away, the newer imported one survives and restores.
          const put = await lb.put(`/api/backups/${config.id}`, { versionsToKeep: 2 });
          expect(put.status).toBe(200);
          await sleep(1100);
          await writeTextFile(LB, `${source}/first.txt`, `version three ${Date.now()}\n`);
          await writeTextFile(LB, `${source}/third.txt`, 'added in v3\n');
          const v3 = await manifest(LB, source);
          const run3 = await lb.runBackupToCompletion(config.id, {
            timeoutMs: RUN_TIMEOUT_MS,
          });
          expect(run3.status).toBe('success');

          const deletedRow = await lb.getHistory(imported1.historyId);
          expect(deletedRow.artifactRemoved, 'oldest imported version removed by retention').toBe(
            true
          );
          expect(
            await pathExists(LB, String(items[0]!.artifactPath)),
            'removed manifest file gone'
          ).toBe(false);

          const keptRow = await lb.getHistory(imported2.historyId);
          expect(keptRow.artifactRemoved ?? false).toBe(false);
          const keptTarget = `/data/a3b-restore-${label}-v2-after-${id}`;
          cleanupLocalDirs.push(keptTarget);
          const keptRestore = await lb.restore(imported2.historyId, {
            targetPath: keptTarget,
            allowRetarget: true,
          });
          expect(keptRestore.success, 'imported v2 still restores after next run + GC').toBe(true);
          compareManifests(v2, await manifest(LB, keptTarget), 'v2 after GC');

          const v3Target = `/data/a3b-restore-${label}-v3-${id}`;
          cleanupLocalDirs.push(v3Target);
          const v3Restore = await lb.restore(run3.id, {
            targetPath: v3Target,
            allowRetarget: true,
          });
          expect(v3Restore.success).toBe(true);
          compareManifests(v3, await manifest(LB, v3Target), 'v3 after GC');
        }
      }
    },
    TIMEOUT
  );
});
