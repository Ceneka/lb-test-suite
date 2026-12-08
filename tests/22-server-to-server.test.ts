/**
 * P0-05 — Path server→server (ssh-a → ssh-b), both transfer modes.
 *
 * 1. Direct ("ephemeral") mode: the suite's ssh-a can reach ssh-b:22, so
 *    LazyBackup installs a throw-away key on ssh-b's authorized_keys, rsyncs
 *    source→destination, then removes it. The log must report
 *    `Transfer mode: ephemeral (direct source→dest)` and no ephemeral marker
 *    may survive in ssh-b's authorized_keys.
 * 2. Relay mode: the source must not reach the destination. Instead of
 *    touching compose, ssh-a's /etc/hosts maps ssh-b to an unroutable
 *    TEST-NET address for the duration of the run (restored in a finally and
 *    sanitized in beforeAll). The log must report `Transfer mode: relay` and
 *    the destination must still be byte-identical.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { compareManifests } from '../src/lib/assert';
import { execInService, SERVICES } from '../src/lib/env';
import { createDataset, manifest } from '../src/lib/fixtures';
import { LbClient } from '../src/lib/lb';
import type { HistoryEntry } from '../src/lib/lb';
import {
  artifactPathOf,
  createRootServer,
  pathBackupInput,
  RUN_TIMEOUT_MS,
  TEST_TIMEOUT_MS,
  uniqueSuffix,
  type RootServer,
} from '../src/lib/server-paths';

let lb: LbClient;
let sourceServer: RootServer;
let destServer: RootServer;
const suffix = uniqueSuffix();

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  sourceServer = await createRootServer(lb, SERVICES.sshA, `s2s-src-${suffix}`);
  destServer = await createRootServer(lb, SERVICES.sshB, `s2s-dst-${suffix}`);

  // A previous interrupted run must never leave the source blocked.
  await restoreSshAHosts();

  const reachable = await execInService(
    SERVICES.sshA,
    'nc -z -w 3 ssh-b 22',
    { allowFailure: true }
  );
  if (reachable.code !== 0) {
    throw new Error(
      `ssh-a cannot reach ssh-b:22 at the start of the direct-mode test; ` +
        `the ephemeral path would silently fall back to relay.\n${reachable.output}`
    );
  }
});

afterAll(async () => {
  await restoreSshAHosts();
});

/**
 * Rewrite /etc/hosts in place (`> file`, never `sed -i`: the file is a Docker
 * bind mount, so rename-based edits fail with EBUSY).
 */
async function rewriteSshAHosts(script: string): Promise<void> {
  await execInService(SERVICES.sshA, script);
}

async function restoreSshAHosts(): Promise<void> {
  await rewriteSshAHosts(
    `sed "/ssh-b/d" /etc/hosts > /tmp/lbt-hosts.tmp && cat /tmp/lbt-hosts.tmp > /etc/hosts; rm -f /tmp/lbt-hosts.tmp`
  );
}

async function blockSshAFromSshB(): Promise<void> {
  await rewriteSshAHosts(
    `sed "/ssh-b/d" /etc/hosts > /tmp/lbt-hosts.tmp && cat /tmp/lbt-hosts.tmp > /etc/hosts && printf '\\n203.0.113.1 ssh-b\\n' >> /etc/hosts; rm -f /tmp/lbt-hosts.tmp`
  );
  const probe = await execInService(SERVICES.sshA, 'nc -z -w 3 ssh-b 22', {
    allowFailure: true,
  });
  if (probe.code === 0) {
    throw new Error(
      `Blocking ssh-b via /etc/hosts did not work: ssh-a still reaches ssh-b:22.\n${probe.output}`
    );
  }
}

/** Number of `lazybackup-ephemeral:` lines left in root's authorized_keys. */
async function ephemeralMarkerLines(service: string): Promise<number> {
  const result = await execInService(
    service,
    `grep -c 'lazybackup-ephemeral:' /root/.ssh/authorized_keys 2>/dev/null || true`
  );
  return Number(result.stdout.trim() || '0');
}

/** Ephemeral key / known_hosts temp files the direct transfer leaves on the source. */
async function ephemeralTempFiles(service: string): Promise<string[]> {
  const result = await execInService(
    service,
    `ls -1 /tmp/lazybackup-eph-* /tmp/lazybackup-known-hosts-* 2>/dev/null || true`
  );
  return result.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

function failed(message: string, run: HistoryEntry): Error {
  return new Error(
    `${message}\n--- LazyBackup logOutput ---\n${run.logOutput ?? '(empty)'}`
  );
}

describe('22 path server to server', () => {
  test(
    'direct ephemeral transfer lands the tree and cleans the throw-away key',
    async () => {
      const id = uniqueSuffix();
      const sourcePath = `/data/s2s-src-${id}`;
      const destinationPath = `/data/s2s-direct-${id}`;

      await createDataset(SERVICES.sshA, sourcePath);
      const before = await manifest(SERVICES.sshA, sourcePath);

      const ephemeralBefore = await ephemeralTempFiles(SERVICES.sshA);

      const config = await lb.createBackup(
        pathBackupInput({
          name: `s2s-direct-${id}`,
          sourceKind: 'server',
          serverId: sourceServer.serverId,
          sourcePath,
          destinationKind: 'server',
          destinationServerId: destServer.serverId,
          destinationPath,
        })
      );

      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      if (run.status !== 'success') throw failed(`run ${run.id} failed`, run);

      const log = run.logOutput ?? '';
      expect(log).toContain('Transfer mode: ephemeral (direct source→dest)');
      expect(log).not.toContain('Transfer mode: relay');
      expect(log).toContain('Number of files:');

      expect(artifactPathOf(run)).toBe(destinationPath);
      const landed = await manifest(SERVICES.sshB, destinationPath);
      compareManifests(before, landed, `direct s2s destination ${destinationPath} vs source`);

      // The ephemeral key installed on ssh-b must be gone when the run ends.
      expect(
        await ephemeralMarkerLines(SERVICES.sshB),
        `authorized_keys on ssh-b still contains a lazybackup-ephemeral marker`
      ).toBe(0);

      // The source's /tmp key/known_hosts copies must be gone, and this run
      // must not have added any (pre-existing files from a crashed run are
      // ignored by comparing before/after).
      const ephemeralAfter = await ephemeralTempFiles(SERVICES.sshA);
      const leftovers = ephemeralAfter.filter((file) => !ephemeralBefore.includes(file));
      expect(leftovers, `ephemeral temp files left on ssh-a: ${leftovers.join(', ')}`).toEqual([]);
    },
    TEST_TIMEOUT_MS
  );

  test(
    'relay transfer lands the tree when the source cannot reach the destination',
    async () => {
      const id = uniqueSuffix();
      const sourcePath = `/data/s2s-relay-src-${id}`;
      const destinationPath = `/data/s2s-relay-${id}`;

      await createDataset(SERVICES.sshA, sourcePath);
      const before = await manifest(SERVICES.sshA, sourcePath);

      const config = await lb.createBackup(
        pathBackupInput({
          name: `s2s-relay-${id}`,
          sourceKind: 'server',
          serverId: sourceServer.serverId,
          sourcePath,
          destinationKind: 'server',
          destinationServerId: destServer.serverId,
          destinationPath,
        })
      );

      let run: HistoryEntry | null = null;
      try {
        await blockSshAFromSshB();
        run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      } finally {
        await restoreSshAHosts();
      }

      if (!run) throw new Error(`run for config ${config.id} never completed`);
      if (run.status !== 'success') throw failed(`run ${run.id} failed`, run);

      const log = run.logOutput ?? '';
      expect(log).toContain('Transfer mode: relay (via LazyBackup host)');
      expect(log).not.toContain('Transfer mode: ephemeral');

      expect(artifactPathOf(run)).toBe(destinationPath);
      const landed = await manifest(SERVICES.sshB, destinationPath);
      compareManifests(before, landed, `relay s2s destination ${destinationPath} vs source`);

      // Relay also installs then removes an ephemeral key (it is created before
      // the reachability probe), so cleanliness must hold here as well.
      expect(
        await ephemeralMarkerLines(SERVICES.sshB),
        `authorized_keys on ssh-b still contains a lazybackup-ephemeral marker`
      ).toBe(0);

      // And the source is reachable again once the block is lifted.
      const reachable = await execInService(SERVICES.sshA, 'nc -z -w 3 ssh-b 22', {
        allowFailure: true,
      });
      expect(reachable.code).toBe(0);
    },
    TEST_TIMEOUT_MS
  );
});
