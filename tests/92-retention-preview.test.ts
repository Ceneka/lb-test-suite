/**
 * v0.8 — retention preview (`GET /api/backups/:id/retention-preview`).
 *
 * The preview lists the destination with the same listing code and the same
 * `planVersionRetention` selection the cleanup pass uses, overlays unsaved
 * form values from query parameters (validated with the save rules) and never
 * deletes anything.
 *
 * - local count mode keep 2 over four fabricated past versions: 2 keep / 2
 *   delete, reasons `within newest 2`, folders untouched;
 * - `versionRetentionMode=gfs&gfsKeepDaily=1…` changes the split to 1/3;
 * - invalid overrides answer 400 `Invalid retention policy`;
 * - `enableVersioning=false` reports `mode: none` with a reason;
 * - a real run deletes the preview's delete set plus the folder that falls
 *   out because the run itself adds one version (exact decomposition asserted);
 * - a `read_only` Bearer token may GET the preview;
 * - an S3 (MinIO) versioned prefix previews with `supported: true`.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  bearerRequest,
  mintApiToken,
  type MintedToken,
} from '../src/lib/auth-notify';
import { LB_PASSWORD, MINIO, SERVICES, execInService, shQuote } from '../src/lib/env';
import { listDir, readTextFile, writeTextFile } from '../src/lib/fixtures';
import { LbClient } from '../src/lib/lb';
import {
  artifactPathOf,
  localPathBackupInput,
  RUN_TIMEOUT_MS,
  uniqueSuffix,
} from '../src/lib/local-semantics';
import { mcRun, s3ObjectExists, seedS3Tree } from '../src/lib/s3';
import { TEST_TIMEOUT_MS } from '../src/lib/server-paths';

const VERSION_DIR_RE = /^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}(?:-\d+)?$/;
const OLDER = [
  '2020-01-01_00-00-00',
  '2020-01-02_00-00-00',
  '2020-01-03_00-00-00',
  '2020-01-04_00-00-00',
];

type PreviewItem = {
  name: string;
  date: string | null;
  keep: boolean;
  reasons: string[];
};

type RetentionPreview = {
  supported: boolean;
  destinationKind: string;
  mode: 'count' | 'gfs' | 'files' | 'none' | null;
  timeZone: string;
  keepCount: number;
  deleteCount: number;
  items: PreviewItem[];
  truncated: boolean;
  warnings: string[];
  reason?: string;
  policy: {
    versionRetention: Record<string, unknown> | null;
    fileRetention: Record<string, unknown> | null;
  };
};

let lb: LbClient;
let baseUrl = '';
let s3ProfileId = '';
let readOnlyToken: MintedToken;
let localConfigId = '';
let s3ConfigId = '';
let s3Prefix = '';
const createdDirs: string[] = [];

function versionNames(entries: string[]): string[] {
  return entries.filter((name) => VERSION_DIR_RE.test(name)).sort();
}

async function preview(configId: string, query = ''): Promise<RetentionPreview> {
  const response = await lb.get<RetentionPreview>(
    `/api/backups/${configId}/retention-preview${query}`
  );
  expect(response.status).toBe(200);
  return response.data;
}

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  baseUrl = lb.baseUrl;

  const suffix = uniqueSuffix();
  const profile = await lb.createS3Profile({
    name: `preview-minio-${suffix}`,
    endpoint: MINIO.endpoint,
    region: MINIO.region,
    bucket: MINIO.destinationBucket,
    accessKeyId: MINIO.accessKeyId,
    secretAccessKey: MINIO.secretAccessKey,
    forcePathStyle: true,
  });
  s3ProfileId = profile.id;
  expect((await lb.testS3Profile(s3ProfileId)).success).toBe(true);

  readOnlyToken = await mintApiToken(lb, {
    name: `preview-readonly-${suffix}`,
    permissions: ['read_only'],
    currentPassword: LB_PASSWORD,
  });
}, 120_000);

afterAll(async () => {
  if (localConfigId) await lb.del(`/api/backups/${localConfigId}`, { allowError: true });
  if (s3ConfigId) await lb.del(`/api/backups/${s3ConfigId}`, { allowError: true });
  if (readOnlyToken?.id) {
    await lb.del(`/api/api-tokens/${readOnlyToken.id}`, { allowError: true });
  }
  if (s3ProfileId) await lb.del(`/api/s3-profiles/${s3ProfileId}`, { allowError: true });
  for (const dir of createdDirs) {
    await execInService(SERVICES.lb, `rm -rf ${shQuote(dir)}`, { allowFailure: true });
  }
  if (s3Prefix) {
    await mcRun(
      `mc rm -r --force ${shQuote(`lbt/${MINIO.destinationBucket}/${s3Prefix}`)} >/dev/null 2>&1 || true`
    );
  }
}, TEST_TIMEOUT_MS);

describe('92 retention preview', () => {
  test(
    'local count preview reports keep/delete without deleting, and a run matches it',
    async () => {
      const id = uniqueSuffix();
      const source = `/data/prev-src-${id}`;
      const destination = `/backups/prev-dst-${id}`;
      createdDirs.push(source);
      await writeTextFile(SERVICES.lb, `${source}/file.txt`, 'retention preview fixture\n');

      for (const name of OLDER) {
        await execInService(
          SERVICES.lb,
          `mkdir -p ${shQuote(`${destination}/${name}`)} && printf '%s\\n' ${shQuote(name)} > ${shQuote(`${destination}/${name}/old.txt`)}`
        );
      }
      expect(versionNames(await listDir(SERVICES.lb, destination))).toEqual(OLDER);

      const config = await lb.createBackup({
        ...localPathBackupInput({
          name: `prev-${id}`,
          sourcePath: source,
          destinationPath: destination,
          enableVersioning: true,
          versionsToKeep: 2,
        }),
        versionRetentionMode: 'count',
      });
      localConfigId = config.id;

      const stored = await preview(config.id);
      expect(stored.supported).toBe(true);
      expect(stored.destinationKind).toBe('local');
      expect(stored.mode).toBe('count');
      expect(stored.keepCount).toBe(2);
      expect(stored.deleteCount).toBe(2);
      expect(stored.truncated).toBe(false);
      expect(stored.warnings).toEqual([]);
      expect(typeof stored.timeZone).toBe('string');
      expect(stored.timeZone.length).toBeGreaterThan(0);
      expect(stored.policy.versionRetention).toMatchObject({
        mode: 'count',
        versionsToKeep: 2,
      });

      // Newest first; the two oldest are selected for deletion.
      expect(stored.items.map((item) => item.name)).toEqual([...OLDER].reverse());
      expect(stored.items.filter((item) => item.keep).map((item) => item.name)).toEqual([
        OLDER[3]!,
        OLDER[2]!,
      ]);
      expect(stored.items.filter((item) => !item.keep).map((item) => item.name)).toEqual([
        OLDER[1]!,
        OLDER[0]!,
      ]);
      for (const item of stored.items) {
        const date = item.name.slice(0, 10);
        expect(item.date).toBe(date);
        if (item.keep) {
          expect(item.reasons).toContain('within newest 2');
        } else {
          expect(item.reasons).toEqual([]);
        }
      }

      // Read-only: every fabricated folder (and its file) is still there.
      expect(versionNames(await listDir(SERVICES.lb, destination))).toEqual(OLDER);
      expect(await readTextFile(SERVICES.lb, `${destination}/${OLDER[0]}/old.txt`)).toBe(
        `${OLDER[0]}\n`
      );

      // Query overrides are the unsaved form values: GFS with one daily bucket.
      const gfs = await preview(
        config.id,
        '?versionRetentionMode=gfs&gfsKeepDaily=1&gfsKeepWeekly=0&gfsKeepMonthly=0'
      );
      expect(gfs.mode).toBe('gfs');
      expect(gfs.keepCount).toBe(1);
      expect(gfs.deleteCount).toBe(3);
      expect(gfs.policy.versionRetention).toMatchObject({
        mode: 'gfs',
        keepDaily: 1,
        keepWeekly: 0,
        keepMonthly: 0,
      });
      const gfsKeep = gfs.items.find((item) => item.keep);
      expect(gfsKeep?.name).toBe(OLDER[3]);
      expect(gfsKeep?.date).toBe('2020-01-04');
      expect(gfsKeep?.reasons.some((reason) => reason.startsWith('daily '))).toBe(true);

      // Turning versioning off means nothing would be deleted.
      const none = await preview(config.id, '?enableVersioning=false');
      expect(none.mode).toBe('none');
      expect(none.supported).toBe(true);
      expect(none.deleteCount).toBe(0);
      expect(none.keepCount).toBe(0);
      expect(none.reason ?? '').toContain('No retention policy would delete anything');

      // Invalid overrides use the save rules and change nothing.
      for (const query of [
        '?versionsToKeep=0',
        '?enableVersioning=maybe',
        '?versionRetentionMode=gfs&gfsKeepDaily=0&gfsKeepWeekly=0&gfsKeepMonthly=0',
      ]) {
        const rejected = await lb.get<{ error?: string; details?: unknown[] }>(
          `/api/backups/${config.id}/retention-preview${query}`,
          { allowError: true }
        );
        expect(rejected.status, query).toBe(400);
        expect(rejected.data.error).toBe('Invalid retention policy');
        expect(Array.isArray(rejected.data.details)).toBe(true);
      }
      expect(versionNames(await listDir(SERVICES.lb, destination))).toEqual(OLDER);

      // A run adds one version, so it deletes the stored preview's delete set
      // plus the oldest folder that preview still kept (the fresh version takes
      // a slot). A preview with keep=1 models exactly that post-run window and
      // must equal the set the run deletes.
      const predictedDelete = stored.items
        .filter((item) => !item.keep)
        .map((item) => item.name);
      const oldestKept = stored.items.filter((item) => item.keep).at(-1)!.name;
      const incomingWindow = await preview(config.id, '?versionsToKeep=1');
      const incomingDelete = incomingWindow.items
        .filter((item) => !item.keep)
        .map((item) => item.name);
      expect(incomingDelete.sort()).toEqual([...predictedDelete, oldestKept].sort());

      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');
      const artifact = artifactPathOf(run);
      expect(artifact.startsWith(`${destination}/`)).toBe(true);

      const remaining = versionNames(await listDir(SERVICES.lb, destination));
      expect(remaining).toHaveLength(2);
      expect(remaining).toContain(artifact.slice(destination.length + 1));
      expect(remaining).toContain(OLDER[3]);

      const actualDeleted = OLDER.filter((name) => !remaining.includes(name));
      expect(actualDeleted.sort()).toEqual([...predictedDelete, oldestKept].sort());
      expect(actualDeleted.sort()).toEqual(incomingDelete.sort());
      for (const name of predictedDelete) {
        expect(remaining).not.toContain(name);
      }
      expect(await readTextFile(SERVICES.lb, `${artifact}/file.txt`)).toBe(
        'retention preview fixture\n'
      );
    },
    TEST_TIMEOUT_MS
  );

  test(
    'a read_only Bearer token may GET the preview',
    async () => {
      expect(localConfigId).toBeTruthy();
      const response = await bearerRequest<RetentionPreview>(
        baseUrl,
        readOnlyToken.token,
        'GET',
        `/api/backups/${localConfigId}/retention-preview`
      );
      expect(response.status).toBe(200);
      expect(response.data.supported).toBe(true);
      expect(response.data.destinationKind).toBe('local');
    },
    TEST_TIMEOUT_MS
  );

  test(
    'an S3 versioned destination previews through the real bucket listing',
    async () => {
      const id = uniqueSuffix();
      const source = `/data/prev-s3-src-${id}`;
      s3Prefix = `preview-s3-${id}`;
      createdDirs.push(source);
      await writeTextFile(SERVICES.lb, `${source}/file.txt`, 's3 preview fixture\n');

      for (const name of OLDER.slice(0, 3)) {
        await seedS3Tree(MINIO.destinationBucket, `${s3Prefix}/${name}`, [
          { path: 'old.txt', content: `old ${name}\n` },
        ]);
      }
      expect(
        await s3ObjectExists(
          MINIO.destinationBucket,
          `${s3Prefix}/${OLDER[0]}/old.txt`
        )
      ).toBe(true);

      const config = await lb.createBackup({
        name: `prev-s3-${id}`,
        sourceKind: 'local',
        sourceType: 'path',
        sourcePath: source,
        destinationKind: 's3',
        destinationS3ProfileId: s3ProfileId,
        destinationPath: s3Prefix,
        schedule: '0 3 * * *',
        enabled: false,
        enableEncryption: false,
        deleteExtraneous: false,
        enableVersioning: true,
        versionsToKeep: 2,
        versionRetentionMode: 'count',
        enableFileRetention: false,
        retentionMaxAge: 30,
        retentionMaxAgeUnit: 'days',
        retentionMinKeep: 5,
      });
      s3ConfigId = config.id;

      const result = await preview(config.id);
      expect(result.supported).toBe(true);
      expect(result.destinationKind).toBe('s3');
      expect(result.mode).toBe('count');
      expect(result.keepCount).toBe(2);
      expect(result.deleteCount).toBe(1);
      expect(result.items).toHaveLength(3);
      expect(result.items.find((item) => !item.keep)?.name).toBe(OLDER[0]);
      expect(result.warnings).toEqual([]);

      // Still read-only.
      expect(
        await s3ObjectExists(
          MINIO.destinationBucket,
          `${s3Prefix}/${OLDER[0]}/old.txt`
        )
      ).toBe(true);
    },
    TEST_TIMEOUT_MS
  );
});
