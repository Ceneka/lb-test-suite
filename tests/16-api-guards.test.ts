/**
 * P0-16 — API guards that keep local backup/restore safe.
 *
 * - duplicate destination path -> 409, with trailing slashes, `.`, `..` and
 *   duplicate-slash aliases collapsed (B3 fixed in v0.8),
 * - nonexistent referenced endpoint ids -> 400 with the offending field,
 * - restore to forbidden local targets (/, /proc, storage root, instance data
 *   dir, the DB file, and the backup's own destination) -> 400,
 * - unnormalized restore target -> 400.
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import { SERVICES } from '../src/lib/env';
import { createDataset } from '../src/lib/fixtures';
import { LbClient } from '../src/lib/lb';
import {
  localPathBackupInput,
  RUN_TIMEOUT_MS,
  TEST_TIMEOUT_MS,
  uniqueSuffix,
} from '../src/lib/local-semantics';

let lb: LbClient;

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
});

type GuardConfig = {
  id: string;
  name?: string;
  destinationPath?: string;
  versionsToKeep?: number | null;
  enabled?: boolean;
};

describe('16 API guards', () => {
  test(
    'duplicate local destination is 409 (slashes and . / .. normalized)',
    async () => {
      const id = uniqueSuffix();
      const destination = `/backups/guard-dup-${id}`;
      const source = `/data/guard-dup-src-${id}`;

      const original = await lb.createBackup(
        localPathBackupInput({
          name: `guard-dup-${id}`,
          sourcePath: source,
          destinationPath: destination,
        })
      );

      for (const alias of [
        `${destination}/`,
        `${destination}///`,
        `/backups/./guard-dup-${id}`,
        `/backups/${id}/../guard-dup-${id}`,
        `${destination}/.`,
      ]) {
        const duplicate = await lb.post(
          '/api/backups',
          localPathBackupInput({
            name: `guard-dup-alias-${id}`,
            sourcePath: `${source}-alias`,
            destinationPath: alias,
          }),
          { allowError: true }
        );
        expect(duplicate.status, `alias ${alias} must conflict`).toBe(409);
        const body = duplicate.data as {
          error?: string;
          conflictingBackup?: { id?: string; name?: string };
        };
        expect(body.error).toContain('Destination path is already used by backup');
        expect(body.conflictingBackup?.id).toBe(original.id);
      }

      // PUT checks the same endpoint key, so moving another config onto it fails.
      const other = await lb.createBackup(
        localPathBackupInput({
          name: `guard-dup-other-${id}`,
          sourcePath: `/data/guard-dup-other-${id}`,
          destinationPath: `/backups/guard-dup-other-${id}`,
        })
      );
      const retarget = await lb.put(
        `/api/backups/${other.id}`,
        { destinationPath: `${destination}/` },
        { allowError: true }
      );
      expect(retarget.status).toBe(409);
      expect((retarget.data as { error?: string }).error).toContain(
        'Destination path is already used by backup'
      );
      const unchanged = (await lb.get(`/api/backups/${other.id}`)).data as GuardConfig;
      expect(unchanged.destinationPath).toBe(`/backups/guard-dup-other-${id}`);
    },
    TEST_TIMEOUT_MS
  );

  test('nonexistent referenced endpoint ids are rejected with 400', async () => {
    const id = uniqueSuffix();
    const base = localPathBackupInput({
      name: `guard-ref-${id}`,
      sourcePath: `/data/guard-ref-src-${id}`,
      destinationPath: `/backups/guard-ref-dst-${id}`,
    });

    const cases: Array<{ label: string; body: Record<string, unknown>; message: string }> = [
      {
        label: 'source server',
        body: { ...base, sourceKind: 'server', serverId: `missing-server-${id}` },
        message: 'Server not found',
      },
      {
        label: 'destination server',
        body: {
          ...base,
          destinationKind: 'server',
          destinationServerId: `missing-server-${id}`,
        },
        message: 'Server not found',
      },
      {
        label: 'source S3 profile',
        body: { ...base, sourceKind: 's3', sourceS3ProfileId: `missing-s3-${id}`, sourcePath: 'p' },
        message: 'S3 profile not found',
      },
      {
        label: 'destination S3 profile',
        body: {
          ...base,
          destinationKind: 's3',
          destinationS3ProfileId: `missing-s3-${id}`,
          destinationPath: 'p',
        },
        message: 'S3 profile not found',
      },
      {
        label: 'source Git repo',
        body: {
          ...base,
          sourceKind: 'git',
          sourceType: 'git_repo',
          sourceGitRepoId: `missing-git-${id}`,
          sourcePath: '',
        },
        message: 'Git repository not found',
      },
      {
        label: 'destination peer',
        body: {
          ...base,
          destinationKind: 'peer',
          destinationPeerId: `missing-peer-${id}`,
          destinationPath: 'p',
        },
        message: 'Bro peer not found',
      },
    ];

    for (const testCase of cases) {
      const res = await lb.post('/api/backups', testCase.body, { allowError: true });
      expect(res.status, `${testCase.label} must be a 400`).toBe(400);
      const serialized = JSON.stringify(res.data);
      expect(serialized, `${testCase.label} should report "${testCase.message}"`).toContain(
        testCase.message
      );
    }
  });

  test(
    'restore refuses forbidden local targets and unnormalized paths',
    async () => {
      const id = uniqueSuffix();
      const source = `/data/guard-restore-src-${id}`;
      const destination = `/backups/guard-restore-dst-${id}`;
      await createDataset(SERVICES.lb, source);
      const config = await lb.createBackup(
        localPathBackupInput({
          name: `guard-restore-${id}`,
          sourcePath: source,
          destinationPath: destination,
        })
      );
      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');

      const forbiddenTargets = [
        '/',
        '/proc',
        '/backups',
        '/app/data',
        '/app/data/data.db',
        destination, // the backup's own destination is protected too
      ];
      for (const targetPath of forbiddenTargets) {
        const res = await lb.post(
          `/api/history/${run.id}/restore?wait=1`,
          { confirm: true, allowRetarget: true, targetPath },
          { allowError: true }
        );
        expect(res.status, `restore to ${targetPath} must be refused`).toBe(400);
        const error = (res.data as { error?: string }).error ?? '';
        expect(error, `restore to ${targetPath} error: ${error}`).toContain(
          'Refusing to restore onto'
        );
        expect(error).toContain(targetPath);
      }

      // `..` / `.` segments are refused before any write (normalized paths only).
      const unnormalized = await lb.post(
        `/api/history/${run.id}/restore?wait=1`,
        { confirm: true, allowRetarget: true, targetPath: '/backups/x/../y' },
        { allowError: true }
      );
      expect(unnormalized.status).toBe(400);
      expect((unnormalized.data as { error?: string }).error).toBe(
        'Target path must be normalized'
      );
    },
    TEST_TIMEOUT_MS
  );
});
