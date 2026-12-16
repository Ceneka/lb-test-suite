/**
 * Deduplicated storage (`enableDedup`) — API guards.
 *
 * - `enableDedup` on a `lazybackup_instance` backup → 400;
 * - server/S3 destination paths with empty (`//`), `.` or `..` segments →
 *   400 with the normalized-path message;
 * - PUT `{enableDedup:true}` on a config with `deleteExtraneous:true` stores
 *   `deleteExtraneous:false` (dedup path backups are packed archives, so
 *   rsync `--delete` does not apply).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  DEDUP_INSTANCE_MESSAGE,
  DEDUP_NON_NORMALIZED_PATH_MESSAGE,
  localPathDedupInput,
} from '../src/lib/dedup';
import { createTestServer, removeCreatedResources } from '../src/lib/docker-db';
import { MINIO, SERVICES } from '../src/lib/env';
import { uniqueSuffix } from '../src/lib/local-semantics';
import { LbClient, type LbResponse } from '../src/lib/lb';

let lb: LbClient;
let serverId = '';
let sshKeyId = '';
let s3ProfileId = '';
const configIds: string[] = [];

type ValidationBody = {
  error?: string;
  details?: Array<{ path?: Array<string | number>; message?: string }>;
};

function expectIssue(
  response: LbResponse<unknown>,
  field: string,
  expectedMessage: string
): void {
  expect(response.status, `expected 400, got body ${response.text.slice(0, 400)}`).toBe(400);
  const body = response.data as ValidationBody;
  expect(body.error).toBe('Validation error');
  const issues = Array.isArray(body.details) ? body.details : [];
  const match = issues.find(
    (issue) =>
      Array.isArray(issue.path) &&
      issue.path.includes(field) &&
      issue.message === expectedMessage
  );
  expect(
    match,
    `expected ${field} issue ${JSON.stringify(expectedMessage)} in ${JSON.stringify(issues)}`
  ).toBeDefined();
}

function pathBackupPayload(options: {
  name: string;
  sourcePath: string;
  destinationKind: 'local' | 'server' | 's3';
  destinationPath: string;
  destinationServerId?: string;
  destinationS3ProfileId?: string;
  enableDedup?: boolean;
  deleteExtraneous?: boolean;
}): Record<string, unknown> {
  return {
    ...localPathDedupInput({
      name: options.name,
      sourcePath: options.sourcePath,
      destinationPath: options.destinationPath,
      deleteExtraneous: options.deleteExtraneous ?? false,
    }),
    enableDedup: options.enableDedup ?? true,
    destinationKind: options.destinationKind,
    ...(options.destinationServerId
      ? { destinationServerId: options.destinationServerId }
      : {}),
    ...(options.destinationS3ProfileId
      ? { destinationS3ProfileId: options.destinationS3ProfileId }
      : {}),
  };
}

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();

  const server = await createTestServer(lb, {
    name: `dedup-guard-server-${uniqueSuffix()}`,
    host: SERVICES.sshA,
  });
  serverId = server.serverId;
  sshKeyId = server.sshKeyId;

  const profile = await lb.createS3Profile({
    name: `dedup-guard-s3-${uniqueSuffix()}`,
    endpoint: MINIO.endpoint,
    region: MINIO.region,
    bucket: MINIO.destinationBucket,
    accessKeyId: MINIO.accessKeyId,
    secretAccessKey: MINIO.secretAccessKey,
    forcePathStyle: true,
  });
  s3ProfileId = profile.id;
}, 120_000);

afterAll(async () => {
  await removeCreatedResources(lb, {
    configIds,
    serverIds: serverId ? [serverId] : [],
    sshKeyIds: sshKeyId ? [sshKeyId] : [],
  });
  if (s3ProfileId) {
    await lb
      .del(`/api/s3-profiles/${s3ProfileId}`, { allowError: true })
      .catch(() => undefined);
  }
}, 120_000);

describe('97 dedup guards', () => {
  test('dedup rejected for lazybackup_instance backups', async () => {
    const id = uniqueSuffix();
    const res = await lb.post(
      '/api/backups',
      {
        name: `dedup-guard-instance-${id}`,
        sourceKind: 'local',
        sourceType: 'lazybackup_instance',
        sourcePath: '',
        destinationKind: 'local',
        destinationPath: `/backups/dedup-guard-instance-${id}`,
        schedule: '0 3 * * *',
        enabled: false,
        enableEncryption: false,
        enableDedup: true,
        deleteExtraneous: false,
        enableVersioning: false,
        enableFileRetention: false,
      },
      { allowError: true }
    );
    expectIssue(res, 'enableDedup', DEDUP_INSTANCE_MESSAGE);
  });

  test('dedup rejects non-normalized server and S3 destination paths', async () => {
    const id = uniqueSuffix();

    const serverPaths = [
      `/backups//dedup-guard-srv-${id}-1`,
      `/backups/./dedup-guard-srv-${id}-2`,
      `/backups/a/../dedup-guard-srv-${id}-3`,
    ];
    for (const [index, destinationPath] of serverPaths.entries()) {
      const res = await lb.post(
        '/api/backups',
        pathBackupPayload({
          name: `dedup-guard-srv-${id}-${index}`,
          sourcePath: `/data/dedup-guard-srv-src-${id}-${index}`,
          destinationKind: 'server',
          destinationServerId: serverId,
          destinationPath,
        }),
        { allowError: true }
      );
      expectIssue(res, 'destinationPath', DEDUP_NON_NORMALIZED_PATH_MESSAGE);
    }

    const s3Paths = [
      `dedup-guard-s3-${id}//dest`,
      `dedup-guard-s3-${id}/./dest`,
      `dedup-guard-s3-${id}/a/../dest`,
    ];
    for (const [index, destinationPath] of s3Paths.entries()) {
      const res = await lb.post(
        '/api/backups',
        pathBackupPayload({
          name: `dedup-guard-s3-${id}-${index}`,
          sourcePath: `/data/dedup-guard-s3-src-${id}-${index}`,
          destinationKind: 's3',
          destinationS3ProfileId: s3ProfileId,
          destinationPath,
        }),
        { allowError: true }
      );
      expectIssue(res, 'destinationPath', DEDUP_NON_NORMALIZED_PATH_MESSAGE);
    }
  });

  test('PUT enableDedup turns deleteExtraneous off and stores it', async () => {
    const id = uniqueSuffix();
    const created = (await lb.createBackup(
      pathBackupPayload({
        name: `dedup-guard-put-${id}`,
        sourcePath: `/data/dedup-guard-put-src-${id}`,
        destinationKind: 'local',
        destinationPath: `/backups/dedup-guard-put-dst-${id}`,
        enableDedup: false,
        deleteExtraneous: true,
      })
    )) as { id: string; enableDedup?: boolean; deleteExtraneous?: boolean };
    configIds.push(created.id);
    expect(created.enableDedup).toBe(false);
    expect(created.deleteExtraneous).toBe(true);

    const updatedRes = await lb.put(`/api/backups/${created.id}`, { enableDedup: true });
    expect(updatedRes.status).toBe(200);
    const updated = updatedRes.data as { enableDedup?: boolean; deleteExtraneous?: boolean };
    expect(updated.enableDedup).toBe(true);
    expect(updated.deleteExtraneous).toBe(false);

    const fetched = await lb.get<{ enableDedup?: boolean; deleteExtraneous?: boolean }>(
      `/api/backups/${created.id}`
    );
    expect(fetched.data.enableDedup).toBe(true);
    expect(fetched.data.deleteExtraneous).toBe(false);
  });
});
