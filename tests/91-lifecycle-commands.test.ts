/**
 * v0.8 — post-backup and on-failure commands ("lifecycle hooks",
 * `lib/backup/lifecycle-commands.ts`).
 *
 * All hooks run on the source's shell host (ssh-a for a server source, the
 * LazyBackup container for a local source) with `LB_BACKUP_ID`,
 * `LB_BACKUP_NAME`, `LB_HISTORY_ID`, `LB_STATUS`, `LB_ARTIFACT` and
 * `LB_ERROR` exported:
 *
 * - a successful run writes `$LB_STATUS $LB_HISTORY_ID $LB_BACKUP_NAME` to a
 *   marker on ssh-a and logs the `Post-Backup Commands` section;
 * - `exit 3` in a post command is logged as
 *   `Post-backup command failed (exit 3)` and the run stays `success`;
 * - a failed run (missing source path) writes `$LB_STATUS|$LB_ERROR` and logs
 *   the `On-Failure Commands` section;
 * - an operator cancel does not run on-failure commands at all;
 * - API tokens need `remote_exec` to set either field (plain token → 403,
 *   remote_exec token → 200), on create and update alike.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { bearerRequest, mintApiToken } from '../src/lib/auth-notify';
import { LB_PASSWORD, SERVICES, execInService, shQuote } from '../src/lib/env';
import { pathExists, readTextFile, writeTextFile } from '../src/lib/fixtures';
import { LbClient } from '../src/lib/lb';
import {
  artifactPathOf,
  createRootServer,
  pathBackupInput,
  TEST_TIMEOUT_MS,
  uniqueSuffix,
  waitForRunOutcome,
} from '../src/lib/server-paths';

const SLOW_BYTES = 30 * 1024 * 1024;
/** 150 KiB/s → a 30 MiB transfer takes minutes, leaving time to cancel. */
const SLOW_KBPS = 150;

let lb: LbClient;
let baseUrl = '';
let serverId = '';
let keyId = '';
let suffix = '';
const configIds: string[] = [];
const markerFiles: string[] = [];
const createdPaths: Array<{ service: string; path: string }> = [];

/** One-line form of the run's error message, as `LB_ERROR` receives it. */
function hookError(message: string | null | undefined): string {
  return (message ?? '').replace(/\s+/g, ' ').trim();
}

/** `LB_ERROR` caps the collapsed failure at 500 chars (499 + `…`). */
function hookErrorEnv(message: string | null | undefined): string {
  const collapsed = hookError(message);
  return collapsed.length <= 500 ? collapsed : `${collapsed.slice(0, 499)}…`;
}

/**
 * `POST /cancel` can race the run's AbortController registration; retry the
 * 404 "not active in this process" answer until the run is cancellable.
 */
async function cancelWhenActive(historyId: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const response = await lb.post(`/api/history/${historyId}/cancel`, undefined, {
      allowError: true,
    });
    if (response.status === 200) return;
    if (response.status !== 404) {
      throw new Error(
        `cancel(${historyId}) answered ${response.status}: ${response.text.slice(0, 500)}`
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`run ${historyId} never became cancellable`);
}

async function removeMarker(marker: string): Promise<void> {
  await execInService(SERVICES.sshA, `rm -f ${shQuote(marker)}`, { allowFailure: true });
  await execInService(SERVICES.lb, `rm -f ${shQuote(marker)}`, { allowFailure: true });
}

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  baseUrl = lb.baseUrl;
  suffix = uniqueSuffix();
  const server = await createRootServer(lb, SERVICES.sshA, 'lifecycle-ssh-a');
  serverId = server.serverId;
  keyId = server.keyId;
}, TEST_TIMEOUT_MS);

afterAll(async () => {
  for (const configId of configIds) {
    await lb.del(`/api/backups/${configId}`, { allowError: true });
  }
  for (const marker of markerFiles) {
    await removeMarker(marker);
  }
  for (const entry of createdPaths) {
    await execInService(entry.service, `rm -rf ${shQuote(entry.path)}`, { allowFailure: true });
  }
  await lb.del(`/api/servers/${serverId}`, { allowError: true });
  await lb.del(`/api/ssh-keys/${keyId}`, { allowError: true });
}, TEST_TIMEOUT_MS);

describe('91 post-backup and on-failure commands', () => {
  test(
    'post-backup commands run on the source with the documented environment',
    async () => {
      const id = uniqueSuffix();
      const source = `/data/lc-post-src-${id}`;
      const destination = `/backups/lc-post-dst-${id}`;
      const marker = `/data/lc-post-marker-${id}.txt`;
      markerFiles.push(marker);
      createdPaths.push({ service: SERVICES.sshA, path: source });

      await writeTextFile(SERVICES.sshA, `${source}/file.txt`, 'post hook fixture\n');

      const config = await lb.createBackup({
        ...pathBackupInput({
          name: `lc-post-${id}`,
          sourceKind: 'server',
          serverId,
          sourcePath: source,
          destinationKind: 'local',
          destinationPath: destination,
        }),
        postBackupCommands: `printf '%s %s %s\\n' "$LB_STATUS" "$LB_HISTORY_ID" "$LB_BACKUP_NAME" > ${marker}`,
      });
      configIds.push(config.id);

      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: 240_000 });
      expect(run.status).toBe('success');
      artifactPathOf(run);

      const markerContent = (await readTextFile(SERVICES.sshA, marker)).trimEnd();
      expect(markerContent).toBe(`success ${run.id} ${config.name}`);

      const log = run.logOutput ?? '';
      expect(log).toContain('========== Post-Backup Commands ==========');
      expect(log).toContain('exit code: 0');
      // The hook runs after the transfer, never before it.
      expect(log.indexOf('========== Post-Backup Commands ==========')).toBeGreaterThan(
        log.indexOf('========== Backup Transfer')
      );
    },
    TEST_TIMEOUT_MS
  );

  test(
    'a failing post-backup command is logged but the run stays successful',
    async () => {
      const id = uniqueSuffix();
      const source = `/data/lc-postfail-src-${id}`;
      const destination = `/backups/lc-postfail-dst-${id}`;
      createdPaths.push({ service: SERVICES.sshA, path: source });

      await writeTextFile(SERVICES.sshA, `${source}/file.txt`, 'post failure fixture\n');

      const config = await lb.createBackup({
        ...pathBackupInput({
          name: `lc-postfail-${id}`,
          sourceKind: 'server',
          serverId,
          sourcePath: source,
          destinationKind: 'local',
          destinationPath: destination,
        }),
        postBackupCommands: `printf 'post-hook-boom\\n' >&2; exit 3`,
      });
      configIds.push(config.id);

      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: 240_000 });
      expect(run.status).toBe('success');
      expect(run.errorMessage ?? null).toBeNull();
      const artifact = artifactPathOf(run);
      expect(await pathExists(SERVICES.lb, `${artifact}/file.txt`)).toBe(true);

      const log = run.logOutput ?? '';
      expect(log).toContain('========== Post-Backup Commands ==========');
      expect(log).toContain('Post-backup command failed (exit 3)');
      expect(log).toContain('post-hook-boom');
      expect(log).toContain('exit code: 3');
    },
    TEST_TIMEOUT_MS
  );

  test(
    'on-failure commands receive LB_STATUS=failed and the failure message',
    async () => {
      const id = uniqueSuffix();
      const missingSource = `/data/lc-onfail-missing-${id}`;
      const destination = `/backups/lc-onfail-dst-${id}`;
      const marker = `/data/lc-onfail-marker-${id}.txt`;
      markerFiles.push(marker);

      const config = await lb.createBackup({
        ...pathBackupInput({
          name: `lc-onfail-${id}`,
          sourceKind: 'server',
          serverId,
          sourcePath: missingSource,
          destinationKind: 'local',
          destinationPath: destination,
        }),
        onFailureCommands: `printf '%s|%s\\n' "$LB_STATUS" "$LB_ERROR" > ${marker}`,
      });
      configIds.push(config.id);

      const historyId = await lb.runBackup(config.id);
      const run = await waitForRunOutcome(lb, historyId);
      expect(run.status).toBe('failed');
      const errorMessage = typeof run.errorMessage === 'string' ? run.errorMessage : '';
      expect(errorMessage.length).toBeGreaterThan(0);

      const markerContent = (await readTextFile(SERVICES.sshA, marker)).trimEnd();
      expect(markerContent).toBe(`failed|${hookErrorEnv(errorMessage)}`);

      const log = run.logOutput ?? '';
      expect(log).toContain('========== On-Failure Commands ==========');
      expect(log).toContain('exit code: 0');
      expect(run.artifactPath ?? null).toBeNull();
    },
    TEST_TIMEOUT_MS
  );

  test(
    'an operator cancel skips on-failure commands',
    async () => {
      const id = uniqueSuffix();
      const source = `/data/lc-cancel-src-${id}`;
      const destination = `/data/lc-cancel-dst-${id}`;
      const marker = `/data/lc-cancel-marker-${id}.txt`;
      markerFiles.push(marker);
      createdPaths.push({ service: SERVICES.lb, path: source });
      createdPaths.push({ service: SERVICES.sshA, path: destination });

      await execInService(
        SERVICES.lb,
        `mkdir -p ${shQuote(source)} && head -c ${SLOW_BYTES} /dev/urandom >${shQuote(`${source}/big-random.bin`)}`
      );

      const config = await lb.createBackup({
        ...pathBackupInput({
          name: `lc-cancel-${id}`,
          sourceKind: 'local',
          sourcePath: source,
          destinationKind: 'server',
          destinationServerId: serverId,
          destinationPath: destination,
        }),
        bandwidthLimitKbps: SLOW_KBPS,
        onFailureCommands: `printf 'on-failure-ran\\n' > ${marker}`,
      });
      configIds.push(config.id);

      const historyId = await lb.runBackup(config.id);
      await cancelWhenActive(historyId);
      const run = await waitForRunOutcome(lb, historyId, 180_000);
      expect(run.status).toBe('failed');
      expect(run.errorMessage).toBe('Cancelled by user');

      // The deliberate stop must not look like a failure to external hooks.
      expect(await pathExists(SERVICES.lb, marker)).toBe(false);
      const log = run.logOutput ?? '';
      expect(log).not.toContain('========== On-Failure Commands ==========');
      expect(log).not.toContain('on-failure-ran');
    },
    TEST_TIMEOUT_MS
  );

  test(
    'API tokens need remote_exec to set post-backup / on-failure commands',
    async () => {
      const id = uniqueSuffix();
      const source = `/data/lc-token-src-${id}`;
      const destination = `/backups/lc-token-dst-${id}`;
      createdPaths.push({ service: SERVICES.sshA, path: source });
      await writeTextFile(SERVICES.sshA, `${source}/file.txt`, 'token hook fixture\n');

      const input = pathBackupInput({
        name: `lc-token-${id}`,
        sourceKind: 'server',
        serverId,
        sourcePath: source,
        destinationKind: 'local',
        destinationPath: destination,
      });
      const config = await lb.createBackup(input);
      configIds.push(config.id);

      const plain = await mintApiToken(lb, {
        name: `lc-plain-${id}`,
        permissions: [],
        currentPassword: LB_PASSWORD,
      });
      const remote = await mintApiToken(lb, {
        name: `lc-remote-${id}`,
        permissions: ['remote_exec'],
        currentPassword: LB_PASSWORD,
      });

      try {
        for (const field of ['postBackupCommands', 'onFailureCommands'] as const) {
          const denied = await bearerRequest<{ error?: string }>(
            baseUrl,
            plain.token,
            'PUT',
            `/api/backups/${config.id}`,
            { [field]: `printf 'denied\\n'` }
          );
          expect(denied.status, `${field} with a plain token`).toBe(403);
          expect(denied.data.error ?? '').toContain('remote_exec');
        }

        // Creation is gated the same way, so a token cannot smuggle a hook
        // into a brand-new config either.
        const deniedCreate = await bearerRequest<{ error?: string }>(
          baseUrl,
          plain.token,
          'POST',
          '/api/backups',
          {
            ...pathBackupInput({
              name: `lc-token-create-${id}`,
              sourceKind: 'server',
              serverId,
              sourcePath: source,
              destinationKind: 'local',
              destinationPath: `${destination}-created`,
            }),
            postBackupCommands: `printf 'denied-create\\n'`,
          }
        );
        expect(deniedCreate.status).toBe(403);
        expect(deniedCreate.data.error ?? '').toContain('remote_exec');

        const allowed = await bearerRequest<{
          postBackupCommands?: string | null;
          onFailureCommands?: string | null;
        }>(baseUrl, remote.token, 'PUT', `/api/backups/${config.id}`, {
          postBackupCommands: `printf 'remote-post\\n'`,
          onFailureCommands: `printf 'remote-fail\\n'`,
        });
        expect(allowed.status).toBe(200);
        expect(allowed.data.postBackupCommands).toBe(`printf 'remote-post\\n'`);
        expect(allowed.data.onFailureCommands).toBe(`printf 'remote-fail\\n'`);

        const stored = await lb.get<{
          postBackupCommands?: string | null;
          onFailureCommands?: string | null;
        }>(`/api/backups/${config.id}`);
        expect(stored.data.postBackupCommands).toBe(`printf 'remote-post\\n'`);
        expect(stored.data.onFailureCommands).toBe(`printf 'remote-fail\\n'`);
      } finally {
        await lb.del(`/api/api-tokens/${plain.id}`, { allowError: true });
        await lb.del(`/api/api-tokens/${remote.id}`, { allowError: true });
      }
    },
    TEST_TIMEOUT_MS
  );
});
