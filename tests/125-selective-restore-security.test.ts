/**
 * 125 — selective-restore security guards.
 *
 * B7. Traversal (`../`), absolute paths and symlink escapes in a local or SSH
 *     backup tree are rejected for listing, download and restore without
 *     reading anything outside the backup root; a `read_only` API token gets
 *     403 on file listing and download.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  bearerRequest,
  mintApiToken,
  uniqueSuffix,
  type MintedToken,
} from '../src/lib/auth-notify';
import { LB_PASSWORD, SERVICES, execInService, shQuote } from '../src/lib/env';
import { LbClient } from '../src/lib/lb';
import { localPathBackupInput, RUN_TIMEOUT_MS, TEST_TIMEOUT_MS } from '../src/lib/local-semantics';
import {
  createSelectiveSource,
  pathExistsInService,
  requestFilesDownloadRaw,
  requestFilesListing,
} from '../src/lib/selective';
import { createRootServer, pathBackupInput } from '../src/lib/server-paths';

let lb: LbClient;
let serverId = '';
let keyId = '';
let readOnlyToken: MintedToken;
const configIds: string[] = [];
const cleanupDirs: Array<{ service: string; path: string }> = [];

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  const server = await createRootServer(lb, SERVICES.sshA, 'selective-security');
  serverId = server.serverId;
  keyId = server.keyId;
  readOnlyToken = await mintApiToken(lb, {
    name: `sel-ro-${uniqueSuffix()}`,
    permissions: ['read_only'],
    currentPassword: LB_PASSWORD,
  });
}, 180_000);

afterAll(async () => {
  for (const configId of configIds) {
    await lb.del(`/api/backups/${configId}`, { allowError: true }).catch(() => undefined);
  }
  if (readOnlyToken?.id) {
    await lb.del(`/api/api-tokens/${readOnlyToken.id}`, { allowError: true }).catch(() => undefined);
  }
  for (const dir of cleanupDirs) {
    await execInService(dir.service, `rm -rf ${shQuote(dir.path)}`, {
      allowFailure: true,
    }).catch(() => undefined);
  }
  if (serverId) await lb.del(`/api/servers/${serverId}`, { allowError: true }).catch(() => undefined);
  if (keyId) await lb.del(`/api/ssh-keys/${keyId}`, { allowError: true }).catch(() => undefined);
}, TEST_TIMEOUT_MS);

describe('125 selective restore security', () => {
  test(
    'B7: local tree rejects ../, absolute paths and symlink escapes; read_only token gets 403',
    async () => {
      const id = uniqueSuffix();
      const source = `/data/sec-local-src-${id}`;
      const destination = `/backups/sec-local-dst-${id}`;
      const outside = `/data/sec-local-outside-${id}`;
      const secret = `OUTSIDE-SECRET-LOCAL-${id}`;
      cleanupDirs.push(
        { service: SERVICES.lb, path: source },
        { service: SERVICES.lb, path: destination },
        { service: SERVICES.lb, path: outside }
      );
      await createSelectiveSource(SERVICES.lb, source);
      await execInService(
        SERVICES.lb,
        `mkdir -p ${shQuote(outside)} && printf '%s\\n' ${shQuote(secret)} > ${shQuote(`${outside}/secret.txt`)}`
      );

      const config = await lb.createBackup(
        localPathBackupInput({
          name: `sec-local-${id}`,
          sourcePath: source,
          destinationPath: destination,
        })
      );
      configIds.push(config.id);
      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');

      // Plant escaping symlinks directly in the stored tree.
      await execInService(
        SERVICES.lb,
        `ln -s ${shQuote(outside)} ${shQuote(`${destination}/escape`)} && ln -s ${shQuote(
          `${outside}/secret.txt`
        )} ${shQuote(`${destination}/escape-file`)}`
      );

      const assertRejected = (
        status: number,
        text: string,
        label: string,
        pattern?: RegExp
      ) => {
        expect(status, `${label}: ${text.slice(0, 500)}`).toBe(400);
        expect(text, `${label} leaked outside content`).not.toContain(secret);
        if (pattern) expect(text, `${label}: ${text.slice(0, 500)}`).toMatch(pattern);
      };

      // Listing traversal / absolute / symlink.
      for (const [label, params, pattern] of [
        ['listing ../', { path: '../outside' }, /must not contain/i],
        ['listing absolute', { path: '/etc' }, /must be relative/i],
        ['listing symlink dir', { path: 'escape' }, /symlink/i],
        ['listing symlink file', { path: 'escape/secret.txt' }, /symlink/i],
        ['listing symlink file direct', { path: 'escape-file' }, /symlink/i],
      ] as const) {
        const res = await requestFilesListing(lb, run.id, params);
        assertRejected(res.httpStatus, JSON.stringify(res.data), label, pattern);
      }

      // Download traversal / absolute / symlink.
      for (const [label, paths, pattern] of [
        ['download ../', ['../outside/secret.txt'], /must not contain/i],
        ['download absolute', ['/etc/passwd'], /must be relative/i],
        ['download symlink dir', ['escape/secret.txt'], /symlink/i],
        ['download symlink file', ['escape-file'], /symlink/i],
        ['download symlink dir itself', ['escape'], /symlink/i],
      ] as const) {
        const res = await requestFilesDownloadRaw(lb, run.id, paths);
        assertRejected(res.status, res.text, label, pattern);
        expect(new TextDecoder().decode(res.bytes)).not.toContain(secret);
      }
      const checkRes = await requestFilesDownloadRaw(
        lb,
        run.id,
        ['../outside/secret.txt'],
        { check: true }
      );
      assertRejected(checkRes.status, checkRes.text, 'download check ../');

      // Restore traversal / absolute / symlink.
      for (const [label, includePaths, pattern] of [
        ['restore ../', ['../outside/secret.txt'], /must not contain/i],
        ['restore absolute', ['/etc/passwd'], /must be relative/i],
        ['restore symlink', ['escape/secret.txt'], /symlink/i],
      ] as const) {
        const target = `/data/sec-local-restore-${id}-${label.replace(/[^a-z0-9]+/gi, '-')}`;
        cleanupDirs.push({ service: SERVICES.lb, path: target });
        const res = await lb.post<{ error?: string }>(
          `/api/history/${run.id}/restore?wait=1`,
          {
            confirm: true,
            allowRetarget: true,
            targetPath: target,
            includePaths: [...includePaths],
          },
          { allowError: true }
        );
        assertRejected(res.status, res.text, label, pattern);
        expect(await pathExistsInService(SERVICES.lb, target)).toBe(false);
      }

      // read_only token: listing and download are data, 403.
      const listing = await bearerRequest<{ error?: string }>(
        lb.baseUrl,
        readOnlyToken.token,
        'GET',
        `/api/history/${run.id}/files`
      );
      expect(listing.status).toBe(403);
      expect(String(listing.data.error ?? '')).toMatch(/read_only/i);
      const download = await bearerRequest<{ error?: string }>(
        lb.baseUrl,
        readOnlyToken.token,
        'GET',
        `/api/history/${run.id}/files/download?path=notes.txt`
      );
      expect(download.status).toBe(403);
      expect(String(download.data.error ?? '')).toMatch(/read_only/i);
      const downloadCheck = await bearerRequest<{ error?: string }>(
        lb.baseUrl,
        readOnlyToken.token,
        'GET',
        `/api/history/${run.id}/files/download?path=notes.txt&check=1`
      );
      expect(downloadCheck.status).toBe(403);

      // The browser session still lists the backup normally.
      const ok = await requestFilesListing(lb, run.id, {});
      expect(ok.httpStatus).toBe(200);
      expect(JSON.stringify(ok.data)).toContain('notes.txt');
    },
    TEST_TIMEOUT_MS
  );

  test(
    'B7: SSH tree rejects traversal and symlink escapes without leaking outside files',
    async () => {
      const id = uniqueSuffix();
      const source = `/data/sec-ssh-src-${id}`;
      const destination = `/data/sec-ssh-dst-${id}`;
      const outside = `/data/sec-ssh-outside-${id}`;
      const secret = `OUTSIDE-SECRET-SSH-${id}`;
      const restored = `/data/sec-ssh-restored-${id}`;
      cleanupDirs.push(
        { service: SERVICES.lb, path: source },
        { service: SERVICES.sshA, path: destination },
        { service: SERVICES.sshA, path: outside },
        { service: SERVICES.lb, path: restored }
      );
      await createSelectiveSource(SERVICES.lb, source);
      await execInService(
        SERVICES.sshA,
        `mkdir -p ${shQuote(outside)} && printf '%s\\n' ${shQuote(secret)} > ${shQuote(`${outside}/secret.txt`)}`
      );

      const config = await lb.createBackup(
        pathBackupInput({
          name: `sec-ssh-${id}`,
          sourceKind: 'local',
          sourcePath: source,
          destinationKind: 'server',
          destinationServerId: serverId,
          destinationPath: destination,
        })
      );
      configIds.push(config.id);
      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');

      await execInService(
        SERVICES.sshA,
        `ln -s ${shQuote(outside)} ${shQuote(`${destination}/escape`)} && ln -s ${shQuote(
          `${outside}/secret.txt`
        )} ${shQuote(`${destination}/escape-file`)}`
      );

      const assertRejected = (status: number, text: string, label: string) => {
        expect(status, `${label}: ${text.slice(0, 500)}`).toBe(400);
        expect(text, `${label} leaked outside content`).not.toContain(secret);
        expect(text, `${label}: ${text.slice(0, 500)}`).toMatch(/symlink|must not contain|must be relative/i);
      };

      for (const [label, params] of [
        ['ssh listing ../', { path: '../outside' }],
        ['ssh listing absolute', { path: '/etc' }],
        ['ssh listing symlink dir', { path: 'escape' }],
        ['ssh listing symlink file', { path: 'escape/secret.txt' }],
        ['ssh listing symlink file direct', { path: 'escape-file' }],
      ] as const) {
        const res = await requestFilesListing(lb, run.id, params);
        assertRejected(res.httpStatus, JSON.stringify(res.data), label);
      }

      for (const [label, paths] of [
        ['ssh download ../', ['../outside/secret.txt']],
        ['ssh download absolute', ['/etc/passwd']],
        ['ssh download symlink dir', ['escape/secret.txt']],
        ['ssh download symlink file', ['escape-file']],
      ] as const) {
        const res = await requestFilesDownloadRaw(lb, run.id, paths);
        assertRejected(res.status, res.text, label);
        expect(new TextDecoder().decode(res.bytes)).not.toContain(secret);
      }

      for (const [label, includePaths] of [
        ['ssh restore ../', ['../outside/secret.txt']],
        ['ssh restore absolute', ['/etc/passwd']],
        ['ssh restore symlink', ['escape/secret.txt']],
        ['ssh restore symlink file', ['escape-file']],
      ] as const) {
        const target = `${restored}-${label.replace(/[^a-z0-9]+/gi, '-')}`;
        cleanupDirs.push({ service: SERVICES.lb, path: target });
        const res = await lb.post<{ error?: string }>(
          `/api/history/${run.id}/restore?wait=1`,
          {
            confirm: true,
            allowRetarget: true,
            targetPath: target,
            includePaths: [...includePaths],
          },
          { allowError: true }
        );
        assertRejected(res.status, res.text, label);
        expect(await pathExistsInService(SERVICES.lb, target)).toBe(false);
      }
    },
    TEST_TIMEOUT_MS
  );
});
