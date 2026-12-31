/**
 * 183 — deduplicated server path backups with unnamed numeric owners.
 *
 * GNU find prints an owner without a name as its numeric uid/gid, while GNU
 * tar leaves the header name empty. The incremental source must compare both
 * forms as equal: run 1 catalogs the files, run 2 fetches 0 files, logs no
 * "changed while being read" warning and hasWarnings false. Restoring keeps
 * the content and the numeric owner (23456:23456).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { compareManifests } from '../src/lib/assert';
import { SERVICES, execInService, shQuote } from '../src/lib/env';
import { readTextFile } from '../src/lib/fixtures';
import { LbClient } from '../src/lib/lb';
import {
  RUN_TIMEOUT_MS,
  TEST_TIMEOUT_MS,
  createRootServer,
  pathBackupInput,
  treeManifest,
  uniqueSuffix,
} from '../src/lib/server-paths';

const HOST = SERVICES.sshA;
const LB = SERVICES.lb;
const UID = 23456;
const GID = 23456;

let lb: LbClient;
let id = '';
let serverId = '';
let keyId = '';
const configIds: string[] = [];
const cleanupPaths: Array<{ service: string; path: string }> = [];

function parseIncrementalLine(log: string): {
  listed: number;
  fetched: number;
  reused: number;
} {
  const match =
    /Incremental source: (\d+) entries listed, (\d+) files fetched \(([^)]*)\), (\d+) reused from catalog/.exec(
      log
    );
  if (!match) {
    throw new Error(`Run log has no incremental source summary line:\n${log.slice(-4000)}`);
  }
  return {
    listed: Number(match[1]),
    fetched: Number(match[2]),
    reused: Number(match[4]),
  };
}

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  const server = await createRootServer(lb, SERVICES.sshA, 'unnamed-owner');
  serverId = server.serverId;
  keyId = server.keyId;
  id = uniqueSuffix();
}, TEST_TIMEOUT_MS);

afterAll(async () => {
  for (const configId of configIds) {
    await lb.del(`/api/backups/${configId}`, { allowError: true }).catch(() => undefined);
  }
  for (const entry of cleanupPaths) {
    await execInService(entry.service, `rm -rf ${shQuote(entry.path)}`, {
      allowFailure: true,
    }).catch(() => undefined);
  }
  if (serverId) await lb.del(`/api/servers/${serverId}`, { allowError: true });
  if (keyId) await lb.del(`/api/ssh-keys/${keyId}`, { allowError: true });
}, TEST_TIMEOUT_MS);

describe('183 unnamed owner in deduplicated server backups', () => {
  test(
    'second run fetches 0 files without warnings and restore keeps content and numeric owner',
    async () => {
      const source = `/data/unnamed-owner-src-${id}`;
      const destination = `/backups/unnamed-owner-dst-${id}`;
      const restored = `/data/unnamed-owner-restored-${id}`;
      cleanupPaths.push(
        { service: HOST, path: source },
        { service: HOST, path: restored },
        { service: LB, path: destination }
      );

      // The ids must have no name on ssh-a.
      const named = await execInService(
        HOST,
        `awk -F: '$3 == ${UID} || $4 == ${GID} {print $1}' /etc/passwd /etc/group 2>/dev/null || true`,
        { allowFailure: true }
      );
      expect(named.stdout.trim()).toBe('');

      const files: Array<[string, string]> = [
        ['top.txt', 'unnamed owner top\n'],
        ['sub/nested.txt', 'unnamed owner nested\n'],
        ['sub/deep/binary.bin', 'binary-ish payload 0123456789\n'],
      ];
      const script = [
        'set -eu',
        `rm -rf ${shQuote(source)} ${shQuote(restored)}`,
        `mkdir -p ${shQuote(`${source}/sub/deep`)}`,
        ...files.map(
          ([rel, content]) =>
            `printf '%s' ${shQuote(content)} > ${shQuote(`${source}/${rel}`)}`
        ),
        `chown -R ${UID}:${GID} ${shQuote(source)}`,
        `chmod 640 ${shQuote(`${source}/top.txt`)}`,
      ].join('\n');
      await execInService(HOST, script);
      const before = await treeManifest(HOST, source);

      const config = await lb.createBackup({
        ...pathBackupInput({
          name: `unnamed-owner-${id}`,
          sourceKind: 'server',
          serverId,
          sourcePath: source,
          destinationKind: 'local',
          destinationPath: destination,
        }),
        enableDedup: true,
      });
      configIds.push(config.id);

      const run1 = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run1.status).toBe('success');
      const inc1 = parseIncrementalLine(run1.logOutput ?? '');
      expect(inc1.fetched).toBe(files.length);
      expect(inc1.reused).toBe(0);

      const run2 = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run2.status).toBe('success');
      const log2 = run2.logOutput ?? '';
      const inc2 = parseIncrementalLine(log2);
      expect(inc2.fetched).toBe(0);
      expect(inc2.reused).toBe(files.length);
      expect(log2).not.toContain('changed while being read');
      expect(log2).not.toMatch(/warning:/i);
      expect(run2.hasWarnings).toBe(false);

      const restore = await lb.restore(run2.id, {
        targetPath: restored,
        allowRetarget: true,
      });
      expect(restore.success).toBe(true);
      expect(restore.targetPath).toBe(restored);

      compareManifests(before, await treeManifest(HOST, restored), `restore ${restored}`);
      for (const [rel, content] of files) {
        expect(await readTextFile(HOST, `${restored}/${rel}`)).toBe(content);
      }
      const owners = await execInService(
        HOST,
        `find ${shQuote(restored)} -mindepth 1 -printf '%U:%G\\n' | LC_ALL=C sort -u`
      );
      expect(owners.stdout.trim()).toBe(`${UID}:${GID}`);
    },
    TEST_TIMEOUT_MS
  );
});
