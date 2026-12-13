/**
 * v0.8 / A5 — instance backup passphrase is validated at save time.
 *
 * `lazybackup_instance` archives are protected by their passphrase wrap, so a
 * non-local destination (server, S3, peer) without one used to save fine and
 * fail only at run time. The create/update schema now enforces the same rule
 * the runner uses, with the same message:
 *
 *   Instance backups require an archive passphrase unless the destination is
 *   local and under BACKUP_STORAGE_PATH
 *
 * A local destination under `/backups` (BACKUP_STORAGE_PATH) stays allowed
 * without a passphrase. Adding one is accepted for every destination.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { MINIO, SERVICES } from '../src/lib/env';
import { LbClient } from '../src/lib/lb';
import { uniqueSuffix } from '../src/lib/local-semantics';
import { TEST_TIMEOUT_MS, createRootServer } from '../src/lib/server-paths';

const PASSPHRASE_REQUIRED =
  'Instance backups require an archive passphrase unless the destination is local and under BACKUP_STORAGE_PATH';

type ValidationBody = {
  error?: string;
  details?: Array<{ message?: string; path?: Array<string | number> }>;
};

type InstanceInputOptions = {
  name: string;
  destinationKind: 'local' | 'server' | 's3';
  destinationPath: string;
  destinationServerId?: string | null;
  destinationS3ProfileId?: string | null;
  passphrase?: string | null;
};

function instanceInput(options: InstanceInputOptions): Record<string, unknown> {
  return {
    name: options.name,
    sourceKind: 'local',
    sourceType: 'lazybackup_instance',
    sourcePath: '',
    destinationKind: options.destinationKind,
    destinationPath: options.destinationPath,
    destinationServerId: options.destinationServerId ?? null,
    destinationS3ProfileId: options.destinationS3ProfileId ?? null,
    instanceBackupPassphrase: options.passphrase ?? null,
    schedule: '0 3 * * *',
    enabled: false,
    enableEncryption: false,
    deleteExtraneous: false,
    enableVersioning: false,
    enableFileRetention: false,
  };
}

function passphraseIssue(body: unknown): { message?: string; path?: Array<string | number> } | null {
  const details = (body as ValidationBody | null)?.details;
  if (!Array.isArray(details)) return null;
  return (
    details.find((issue) => (issue.path ?? []).includes('instanceBackupPassphrase')) ?? null
  );
}

let lb: LbClient;
let suffix = '';
let serverId = '';
let keyId = '';
let s3ProfileId = '';
const configIds: string[] = [];

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  suffix = uniqueSuffix();

  const server = await createRootServer(lb, SERVICES.sshB, 'a5-instance');
  serverId = server.serverId;
  keyId = server.keyId;

  const profile = await lb.createS3Profile({
    name: `a5-minio-${suffix}`,
    endpoint: MINIO.endpoint,
    region: MINIO.region,
    bucket: MINIO.destinationBucket,
    accessKeyId: MINIO.accessKeyId,
    secretAccessKey: MINIO.secretAccessKey,
    forcePathStyle: true,
  });
  s3ProfileId = profile.id;
  const tested = await lb.testS3Profile(s3ProfileId);
  expect(tested.success).toBe(true);
}, TEST_TIMEOUT_MS);

afterAll(async () => {
  for (const configId of configIds) {
    await lb.del(`/api/backups/${configId}`, { allowError: true });
  }
  await lb.del(`/api/s3-profiles/${s3ProfileId}`, { allowError: true });
  await lb.del(`/api/servers/${serverId}`, { allowError: true });
  await lb.del(`/api/ssh-keys/${keyId}`, { allowError: true });
}, TEST_TIMEOUT_MS);

describe('88 instance passphrase at save time', () => {
  test(
    'S3 destination: rejected without a passphrase, accepted with one',
    async () => {
      const rejected = await lb.post<ValidationBody>(
        '/api/backups',
        instanceInput({
          name: `a5-s3-nopass-${suffix}`,
          destinationKind: 's3',
          destinationS3ProfileId: s3ProfileId,
          destinationPath: `a5-instance-${suffix}`,
        }),
        { allowError: true }
      );
      expect(rejected.status).toBe(400);
      expect(rejected.data.error).toBe('Validation error');
      const issue = passphraseIssue(rejected.data);
      expect(issue, JSON.stringify(rejected.data)).not.toBeNull();
      expect(issue!.message).toBe(PASSPHRASE_REQUIRED);

      const accepted = await lb.post<{ id: string }>('/api/backups', instanceInput({
        name: `a5-s3-pass-${suffix}`,
        destinationKind: 's3',
        destinationS3ProfileId: s3ProfileId,
        destinationPath: `a5-instance-${suffix}`,
        passphrase: `a5-s3-passphrase-${suffix}`,
      }));
      expect(accepted.status).toBe(201);
      configIds.push(accepted.data.id);
    },
    TEST_TIMEOUT_MS
  );

  test(
    'SSH destination: rejected without a passphrase, accepted with one',
    async () => {
      const rejected = await lb.post<ValidationBody>(
        '/api/backups',
        instanceInput({
          name: `a5-ssh-nopass-${suffix}`,
          destinationKind: 'server',
          destinationServerId: serverId,
          destinationPath: `/data/a5-instance-nopass-${suffix}`,
        }),
        { allowError: true }
      );
      expect(rejected.status).toBe(400);
      expect(rejected.data.error).toBe('Validation error');
      const issue = passphraseIssue(rejected.data);
      expect(issue, JSON.stringify(rejected.data)).not.toBeNull();
      expect(issue!.message).toBe(PASSPHRASE_REQUIRED);

      const accepted = await lb.post<{ id: string }>('/api/backups', instanceInput({
        name: `a5-ssh-pass-${suffix}`,
        destinationKind: 'server',
        destinationServerId: serverId,
        destinationPath: `/data/a5-instance-pass-${suffix}`,
        passphrase: `a5-ssh-passphrase-${suffix}`,
      }));
      expect(accepted.status).toBe(201);
      configIds.push(accepted.data.id);
    },
    TEST_TIMEOUT_MS
  );

  test(
    'a local destination under BACKUP_STORAGE_PATH still needs no passphrase',
    async () => {
      const accepted = await lb.post<{ id: string }>(
        '/api/backups',
        instanceInput({
          name: `a5-local-nopass-${suffix}`,
          destinationKind: 'local',
          destinationPath: `/backups/a5-instance-local-${suffix}`,
        })
      );
      expect(accepted.status).toBe(201);
      configIds.push(accepted.data.id);
    },
    TEST_TIMEOUT_MS
  );
});
