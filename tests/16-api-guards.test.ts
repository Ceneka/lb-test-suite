/**
 * P0-16 — API guards that keep local backup/restore safe.
 *
 * - duplicate destination path -> 409, with trailing slashes normalized,
 * - invalid cron -> 400 (5-field requirement),
 * - nonexistent referenced endpoint ids -> 400 with the offending field,
 * - restore to forbidden local targets (/, /proc, storage root, instance data
 *   dir, the DB file, and the backup's own destination) -> 400,
 * - unnormalized restore target -> 400,
 * - PUT merge semantics: omitted keeps, null resets.
 *
 * Known LazyBackup bug (skipped test at the bottom): absolute destination
 * paths with `.`/`..` segments bypass the duplicate-destination 409.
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
    'duplicate local destination is 409 (trailing slashes normalized)',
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

      for (const alias of [`${destination}/`, `${destination}///`]) {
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

  test('invalid cron expressions are rejected with 400', async () => {
    const id = uniqueSuffix();
    for (const schedule of ['every minute', '0 0 3 * * *', '0 3 * *']) {
      const res = await lb.post(
        '/api/backups',
        {
          ...localPathBackupInput({
            name: `guard-cron-${id}`,
            sourcePath: `/data/guard-cron-src-${id}`,
            destinationPath: `/backups/guard-cron-dst-${id}`,
          }),
          schedule,
        },
        { allowError: true }
      );
      expect(res.status, `schedule ${JSON.stringify(schedule)} must be rejected`).toBe(400);
      expect(JSON.stringify(res.data)).toContain('Invalid cron expression');
    }
  });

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
          `/api/history/${run.id}/restore`,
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
        `/api/history/${run.id}/restore`,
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

  test('PUT merges: omitted key keeps the stored value, null resets it', async () => {
    const id = uniqueSuffix();
    const name = `guard-merge-${id}`;
    const destination = `/backups/guard-merge-${id}`;
    const config = await lb.createBackup(
      localPathBackupInput({
        name,
        sourcePath: `/data/guard-merge-src-${id}`,
        destinationPath: destination,
        enableVersioning: true,
        versionsToKeep: 5,
      })
    ) as GuardConfig;

    // Value update: only versionsToKeep changes.
    const updated = (await lb.put(`/api/backups/${config.id}`, { versionsToKeep: 7 }))
      .data as GuardConfig;
    expect(updated.versionsToKeep).toBe(7);
    expect(updated.name).toBe(name);
    expect(updated.destinationPath).toBe(destination);
    expect(updated.enabled).toBe(false);

    const reread = (await lb.get(`/api/backups/${config.id}`)).data as GuardConfig;
    expect(reread.versionsToKeep).toBe(7);
    expect(reread.name).toBe(name);

    // null resets the nullable column.
    const cleared = (await lb.put(`/api/backups/${config.id}`, { versionsToKeep: null }))
      .data as GuardConfig;
    expect(cleared.versionsToKeep).toBeNull();
    expect(cleared.name).toBe(name);
    expect(cleared.destinationPath).toBe(destination);
    expect(((await lb.get(`/api/backups/${config.id}`)).data as GuardConfig).versionsToKeep)
      .toBeNull();

    // Omitted afterwards still keeps the null; the explicit value changes.
    const renamed = (await lb.put(`/api/backups/${config.id}`, { name: `${name}-renamed` }))
      .data as GuardConfig;
    expect(renamed.versionsToKeep).toBeNull();
    expect(renamed.name).toBe(`${name}-renamed`);
    expect(renamed.destinationPath).toBe(destination);
    expect(renamed.enabled).toBe(false);
  });

  // LB-BUG: the local duplicate-destination guard misses `.`/`..` segments in
  // absolute paths. `resolveLocalBackupPath` (src/lib/backup/destination.ts:22-44)
  // only expands `~`, relative paths and trailing slashes; execution instead
  // runs `path.resolve` via `expandLocalPath` (src/lib/backup/local-paths.ts:15-22),
  // which collapses `.`/`..`. Repro: POST a config with destinationPath
  // `/backups/probe-dot`, then POST another with `/backups/./probe-dot` -> 201
  // instead of 409, and both runs report artifactPath `/backups/probe-dot`
  // (their files mix in one folder). The guard should compare fully normalized
  // absolute paths (e.g. `path.posix.normalize`).
  test.skip(
    'duplicate local destination with . or .. segments is 409',
    async () => {
      const id = uniqueSuffix();
      const destination = `/backups/guard-dot-${id}`;
      await lb.createBackup(
        localPathBackupInput({
          name: `guard-dot-${id}`,
          sourcePath: `/data/guard-dot-src-${id}`,
          destinationPath: destination,
        })
      );

      const aliases = [
        `/backups/./guard-dot-${id}`,
        `/backups/${id}/../guard-dot-${id}`,
        `${destination}/.`,
      ];
      for (const alias of aliases) {
        const duplicate = await lb.post(
          '/api/backups',
          localPathBackupInput({
            name: `guard-dot-alias-${id}`,
            sourcePath: `/data/guard-dot-alias-src-${id}`,
            destinationPath: alias,
          }),
          { allowError: true }
        );
        expect(duplicate.status, `alias ${alias} resolves to the same directory`).toBe(409);
      }
    },
    TEST_TIMEOUT_MS
  );
});
