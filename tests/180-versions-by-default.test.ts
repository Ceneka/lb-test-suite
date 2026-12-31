/**
 * 180 — versioning is on by default for new backups.
 *
 * `LbClient.createBackup` pins `enableVersioning: false` on purpose, so these
 * cases POST /api/backups directly without the flag:
 * - a local folder -> local backup keeps timestamped versions (default
 *   versionsToKeep 7); after changing a file, both versions restore byte for
 *   byte with the old and new content;
 * - omitted flag with enableFileRetention: true or deleteExtraneous: true
 *   resolves to false; an explicit false wins;
 * - PUT that omits enableVersioning keeps the stored value;
 * - MCP create_backup gives the same defaults.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { compareManifests } from '../src/lib/assert';
import {
  mcpRequest,
  mintApiToken,
  sleep,
  uniqueSuffix,
} from '../src/lib/auth-notify';
import { LB_PASSWORD, SERVICES, execInService, shQuote } from '../src/lib/env';
import {
  manifest,
  readTextFile,
  writeTextFile,
  type ManifestEntry,
} from '../src/lib/fixtures';
import { LbClient } from '../src/lib/lb';
import { RUN_TIMEOUT_MS, TEST_TIMEOUT_MS } from '../src/lib/server-paths';

const LB = SERVICES.lb;

let lb: LbClient;
let id = '';
const configIds: string[] = [];
const stalePaths: string[] = [];
let tokenId = '';
let mcpToken = '';

type BackupRecord = {
  id: string;
  name: string;
  enableVersioning: boolean;
  versionsToKeep: number;
  enableFileRetention?: boolean;
  deleteExtraneous?: boolean;
};

function backupBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const suffix = uniqueSuffix();
  const sourcePath = `/data/vdef-src-${suffix}`;
  const destinationPath = `/backups/vdef-dst-${suffix}`;
  stalePaths.push(sourcePath, destinationPath);
  return {
    name: `vdef-${suffix}`,
    sourceKind: 'local',
    sourceType: 'path',
    sourcePath,
    destinationKind: 'local',
    destinationPath,
    schedule: '0 3 * * *',
    enabled: false,
    enableEncryption: false,
    enableDedup: false,
    enableFileRetention: false,
    deleteExtraneous: false,
    ...overrides,
  };
}

async function directCreate(body: Record<string, unknown>): Promise<BackupRecord> {
  const res = await lb.post<BackupRecord>('/api/backups', body);
  expect(res.status, res.text.slice(0, 600)).toBe(201);
  configIds.push(res.data.id);
  return res.data;
}

async function getBackup(configId: string): Promise<BackupRecord> {
  return (await lb.get<BackupRecord>(`/api/backups/${configId}`)).data;
}

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  id = uniqueSuffix();
  const minted = await mintApiToken(lb, {
    name: `vdef-mcp-${id}`,
    permissions: ['remote_exec'],
    currentPassword: LB_PASSWORD,
  });
  tokenId = minted.id;
  mcpToken = minted.token;
}, TEST_TIMEOUT_MS);

afterAll(async () => {
  for (const configId of configIds) {
    await lb.del(`/api/backups/${configId}`, { allowError: true }).catch(() => undefined);
  }
  if (tokenId) await lb.del(`/api/api-tokens/${tokenId}`, { allowError: true });
  for (const target of stalePaths) {
    await execInService(LB, `rm -rf ${shQuote(target)}`, { allowFailure: true }).catch(
      () => undefined
    );
  }
}, TEST_TIMEOUT_MS);

describe('180 versions are on by default', () => {
  test(
    'local folder -> local without enableVersioning keeps both versions and restores them byte for byte',
    async () => {
      const suffix = uniqueSuffix();
      const source = `/data/vdef-src-${suffix}`;
      const destination = `/backups/vdef-dst-${suffix}`;
      const restoreOld = `/data/vdef-old-${suffix}`;
      const restoreNew = `/data/vdef-new-${suffix}`;
      stalePaths.push(source, destination, restoreOld, restoreNew);

      await writeTextFile(LB, `${source}/notes.txt`, 'old content v1\n');
      await writeTextFile(LB, `${source}/only-v1.txt`, 'only in the first version\n');
      const tree1 = await manifest(LB, source);

      const body = backupBody({
        name: `vdef-two-versions-${suffix}`,
        sourcePath: source,
        destinationPath: destination,
      });
      // Deliberately omit both enableVersioning and versionsToKeep.
      expect('enableVersioning' in body).toBe(false);
      expect('versionsToKeep' in body).toBe(false);
      const created = await directCreate(body);
      expect(created.enableVersioning).toBe(true);
      expect(created.versionsToKeep).toBe(7);
      const stored = await getBackup(created.id);
      expect(stored.enableVersioning).toBe(true);
      expect(stored.versionsToKeep).toBe(7);

      const run1 = await lb.runBackupToCompletion(created.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run1.status).toBe('success');
      expect(typeof run1.artifactPath).toBe('string');

      await sleep(1100);
      await writeTextFile(LB, `${source}/notes.txt`, 'new content v2\n');
      await writeTextFile(LB, `${source}/added-v2.txt`, 'added in the second run\n');
      await execInService(LB, `rm -f ${shQuote(`${source}/only-v1.txt`)}`);
      const tree2 = await manifest(LB, source);

      const run2 = await lb.runBackupToCompletion(created.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run2.status).toBe('success');
      expect(run2.artifactPath).not.toBe(run1.artifactPath);

      const oldRestore = await lb.restore(run1.id, {
        targetPath: restoreOld,
        allowRetarget: true,
      });
      expect(oldRestore.success).toBe(true);
      compareManifests(tree1, await manifest(LB, restoreOld), 'restore of version 1');
      expect(await readTextFile(LB, `${restoreOld}/notes.txt`)).toBe('old content v1\n');
      expect(await readTextFile(LB, `${restoreOld}/only-v1.txt`)).toBe(
        'only in the first version\n'
      );

      const newRestore = await lb.restore(run2.id, {
        targetPath: restoreNew,
        allowRetarget: true,
      });
      expect(newRestore.success).toBe(true);
      compareManifests(tree2, await manifest(LB, restoreNew), 'restore of version 2');
      expect(await readTextFile(LB, `${restoreNew}/notes.txt`)).toBe('new content v2\n');
      expect(await readTextFile(LB, `${restoreNew}/added-v2.txt`)).toBe(
        'added in the second run\n'
      );
    },
    TEST_TIMEOUT_MS
  );

  test(
    'omitted flag resolves to false for file retention or deleteExtraneous; explicit false wins',
    async () => {
      const withFileRetention = await directCreate(
        backupBody({
          enableFileRetention: true,
          retentionMaxAge: 30,
          retentionMaxAgeUnit: 'days',
          retentionMinKeep: 5,
        })
      );
      expect(withFileRetention.enableVersioning).toBe(false);
      expect((await getBackup(withFileRetention.id)).enableVersioning).toBe(false);

      const withDelete = await directCreate(backupBody({ deleteExtraneous: true }));
      expect(withDelete.enableVersioning).toBe(false);
      expect(withDelete.deleteExtraneous).toBe(true);
      expect((await getBackup(withDelete.id)).enableVersioning).toBe(false);

      const explicitFalse = await directCreate(backupBody({ enableVersioning: false }));
      expect(explicitFalse.enableVersioning).toBe(false);
      expect((await getBackup(explicitFalse.id)).enableVersioning).toBe(false);
    },
    TEST_TIMEOUT_MS
  );

  test(
    'PUT that omits enableVersioning keeps the stored value',
    async () => {
      const defaultsOn = await directCreate(backupBody());
      expect(defaultsOn.enableVersioning).toBe(true);
      const putOn = await lb.put<BackupRecord>(`/api/backups/${defaultsOn.id}`, {
        name: `${defaultsOn.name}-renamed`,
        schedule: '0 4 * * *',
      });
      expect(putOn.status, putOn.text.slice(0, 500)).toBe(200);
      const afterOn = await getBackup(defaultsOn.id);
      expect(afterOn.enableVersioning).toBe(true);
      expect(afterOn.versionsToKeep).toBe(7);

      const explicitOff = await directCreate(backupBody({ enableVersioning: false }));
      expect(explicitOff.enableVersioning).toBe(false);
      const putOff = await lb.put<BackupRecord>(`/api/backups/${explicitOff.id}`, {
        name: `${explicitOff.name}-renamed`,
      });
      expect(putOff.status, putOff.text.slice(0, 500)).toBe(200);
      expect((await getBackup(explicitOff.id)).enableVersioning).toBe(false);
    },
    TEST_TIMEOUT_MS
  );

  test(
    'MCP create_backup gives the same defaults',
    async () => {
      const call = async (config: Record<string, unknown>) => {
        const response = await mcpRequest<{
          result?: { content?: Array<{ text?: string }>; isError?: boolean };
          error?: unknown;
        }>(lb.baseUrl, mcpToken, {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'create_backup', arguments: { config } },
        });
        const text = response.json?.result?.content?.[0]?.text ?? '';
        expect(response.json?.result?.isError, text || response.raw.slice(0, 500)).toBeFalsy();
        return JSON.parse(text) as { created: BackupRecord };
      };

      const defaultBody = backupBody();
      delete defaultBody.enableFileRetention;
      const created = await call(defaultBody);
      configIds.push(created.created.id);
      expect(created.created.enableVersioning).toBe(true);
      expect(created.created.versionsToKeep).toBe(7);

      const withDelete = await call(backupBody({ deleteExtraneous: true }));
      configIds.push(withDelete.created.id);
      expect(withDelete.created.enableVersioning).toBe(false);

      const withRetention = await call(
        backupBody({
          enableFileRetention: true,
          retentionMaxAge: 30,
          retentionMaxAgeUnit: 'days',
          retentionMinKeep: 5,
        })
      );
      configIds.push(withRetention.created.id);
      expect(withRetention.created.enableVersioning).toBe(false);
    },
    TEST_TIMEOUT_MS
  );
});
