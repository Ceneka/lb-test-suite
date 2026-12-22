/**
 * 110 — Linked copies (3-2-1) of a deduplicated parent.
 *
 * A Docker volume parent with `enableDedup` lands a `*.chunks.json` manifest.
 * After each successful parent run its copies re-land the parent's archive:
 *
 * - a deduplicated copy streams the parent's materialized archive straight
 *   into its own chunk store (`resolveRestoreArtifactInput({autoMode:
 *   'stream'})`: one `Deduplicated linked copy: streaming …` line, streams in
 *   `auto` as well as on a forced-stream image) and lands its own manifest;
 * - a non-deduplicated copy materializes (stages) the parent archive and lands
 *   a plain `.tar.gz` (no `Deduplicated linked copy` line).
 *
 * Both copy runs restore into new volumes byte-exact, and the plain copy's
 * archive on disk decompresses to the parent's chunked raw stream (sha256 =
 * parent manifest `contentSha256`).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { compareManifests } from '../src/lib/assert';
import { waitFor } from '../src/lib/auth-notify';
import { CHUNK_STORE_DIR, readChunkManifest } from '../src/lib/dedup';
import { expectDedupReadModeLine } from '../src/lib/dedup-modes';
import {
  RUN_TIMEOUT_MS,
  TEST_TIMEOUT_MS,
  dind,
  dockerVolumeCreate,
  dockerVolumeManifest,
  dockerVolumeRemove,
  seedDockerVolume,
  uniqueSuffix,
} from '../src/lib/docker-db';
import { SERVICES, execInService, shQuote } from '../src/lib/env';
import { pathExists } from '../src/lib/fixtures';
import { LbClient, type HistoryEntry } from '../src/lib/lb';

let lb: LbClient;
const configIds: string[] = [];
const volumes: string[] = [];

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
}, TEST_TIMEOUT_MS);

afterAll(async () => {
  // Copies first: a parent with copies is still deletable, but keep it tidy.
  for (const id of [...configIds].reverse()) {
    await lb.del(`/api/backups/${id}`, { allowError: true }).catch(() => undefined);
  }
  for (const volume of volumes) await dockerVolumeRemove(volume).catch(() => undefined);
}, TEST_TIMEOUT_MS);

async function historyForConfig(configId: string): Promise<HistoryEntry[]> {
  const res = await lb.get<{ history: HistoryEntry[] }>(
    `/api/history?configId=${encodeURIComponent(configId)}&limit=20`
  );
  return res.data.history;
}

/** The finished copy run triggered after `parentRunId` (list omits logs, so re-read). */
async function waitForCopyRun(copyId: string, parentRunId: string, label: string): Promise<HistoryEntry> {
  const row = await waitFor(
    async () => {
      const rows = await historyForConfig(copyId);
      return rows.find((entry) => entry.status === 'success' || entry.status === 'failed') ?? null;
    },
    { timeoutMs: RUN_TIMEOUT_MS, intervalMs: 500, label }
  );
  const detail = await lb.getHistory(row.id);
  if (detail.status !== 'success') {
    throw new Error(`${label} failed:\n${detail.logOutput ?? '(no log)'}`);
  }
  const raw = detail.configSnapshot;
  const snapshot = (typeof raw === 'string' ? JSON.parse(raw) : raw ?? {}) as {
    parentHistoryId?: string;
    enableDedup?: boolean;
  };
  expect(snapshot.parentHistoryId, `${label}: snapshot.parentHistoryId`).toBe(parentRunId);
  return detail;
}

function copyInput(options: {
  name: string;
  parentId: string;
  destinationPath: string;
  enableDedup: boolean;
}): Record<string, unknown> {
  return {
    name: options.name,
    copyOfConfigId: options.parentId,
    destinationKind: 'local',
    destinationPath: options.destinationPath,
    schedule: '0 3 * * *',
    enabled: true,
    enableEncryption: false,
    enableDedup: options.enableDedup,
    enableVersioning: false,
    enableFileRetention: false,
  };
}

describe('110 linked copies of a deduplicated parent', () => {
  test(
    'dedup volume parent → dedup copy (streamed) + plain copy (staged), both restore byte-exact',
    async () => {
      const id = uniqueSuffix();
      const volume = `lbt-dd-lc-${id}`;
      const restoredDedup = `lbt-dd-lc-rd-${id}`;
      const restoredPlain = `lbt-dd-lc-rp-${id}`;
      volumes.push(volume, restoredDedup, restoredPlain);
      await dockerVolumeCreate(volume);
      await seedDockerVolume(volume);
      await dind(
        `docker run --rm -v ${shQuote(`${volume}:/v`)} alpine sh -c ${shQuote(
          'head -c 3145728 /dev/urandom > /v/big-3m.bin'
        )}`
      );
      const before = await dockerVolumeManifest(volume);

      const parentDestination = `/backups/dd-lc-parent-${id}`;
      const dedupCopyDestination = `/backups/dd-lc-dedup-${id}`;
      const plainCopyDestination = `/backups/dd-lc-plain-${id}`;
      const parent = await lb.createBackup<{ enableDedup?: boolean }>({
        name: `dd-lc-parent-${id}`,
        sourceKind: 'local',
        sourceType: 'docker_volume',
        sourcePath: volume,
        destinationKind: 'local',
        destinationPath: parentDestination,
        schedule: '0 3 * * *',
        enabled: false,
        enableEncryption: false,
        enableDedup: true,
        deleteExtraneous: false,
        enableVersioning: false,
        enableFileRetention: false,
      });
      configIds.push(parent.id);
      expect(parent.enableDedup).toBe(true);

      const dedupCopy = await lb.createBackup<{ enableDedup?: boolean; copyOfConfigId?: string }>(
        copyInput({
          name: `dd-lc-dedup-${id}`,
          parentId: parent.id,
          destinationPath: dedupCopyDestination,
          enableDedup: true,
        })
      );
      configIds.push(dedupCopy.id);
      expect(dedupCopy.copyOfConfigId).toBe(parent.id);
      expect(dedupCopy.enableDedup).toBe(true);
      const plainCopy = await lb.createBackup<{ enableDedup?: boolean; copyOfConfigId?: string }>(
        copyInput({
          name: `dd-lc-plain-${id}`,
          parentId: parent.id,
          destinationPath: plainCopyDestination,
          enableDedup: false,
        })
      );
      configIds.push(plainCopy.id);
      expect(plainCopy.enableDedup).toBe(false);

      const parentRun = await lb.runBackupToCompletion(parent.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(parentRun.status).toBe('success');
      const parentArtifact = String(parentRun.artifactPath ?? '');
      expect(parentArtifact).toBe(`${parentDestination}/${volume}.tar.gz.chunks.json`);
      const parentManifest = await readChunkManifest(SERVICES.lb, parentArtifact);

      // --- Deduplicated copy: streamed into its own chunk store.
      const dedupRun = await waitForCopyRun(dedupCopy.id, parentRun.id, 'dedup copy run');
      const dedupLog = dedupRun.logOutput ?? '';
      expect(dedupLog).toContain(`Linked copy of "dd-lc-parent-${id}" (run ${parentRun.id})`);
      await expectDedupReadModeLine(dedupLog, {
        purpose: 'linked copy',
        streamPasses: "single pass into the copy's chunk store",
        autoMode: 'stream',
        label: 'dedup → dedup linked copy',
      });
      expect(dedupLog).toContain('Deduplicated storage:');
      const dedupArtifact = String(dedupRun.artifactPath ?? '');
      expect(dedupArtifact).toBe(`${dedupCopyDestination}/${volume}.tar.gz.chunks.json`);
      const copyManifest = await readChunkManifest(SERVICES.lb, dedupArtifact);
      expect(copyManifest.archive).toBe(`${volume}.tar.gz`);
      // Same unencrypted archive, same chunker → same content hash and chunks.
      expect(copyManifest.contentSha256).toBe(parentManifest.contentSha256);
      expect(copyManifest.rawSize).toBe(parentManifest.rawSize);
      expect(copyManifest.chunks).toEqual(parentManifest.chunks);
      expect(await pathExists(SERVICES.lb, `${dedupCopyDestination}/${CHUNK_STORE_DIR}/packs`)).toBe(
        true
      );

      // --- Plain copy: parent archive materialized and landed as a .tar.gz.
      const plainRun = await waitForCopyRun(plainCopy.id, parentRun.id, 'plain copy run');
      const plainLog = plainRun.logOutput ?? '';
      expect(plainLog).toContain(`Linked copy of "dd-lc-parent-${id}" (run ${parentRun.id})`);
      expect(plainLog).not.toContain('Deduplicated linked copy:');
      expect(plainLog).not.toContain('Deduplicated storage:');
      const plainArtifact = String(plainRun.artifactPath ?? '');
      expect(plainArtifact).toBe(`${plainCopyDestination}/${volume}.tar.gz`);
      await execInService(SERVICES.lb, `gzip -t ${shQuote(plainArtifact)}`);
      const plainRawSha = (
        await execInService(
          SERVICES.lb,
          `gzip -dc ${shQuote(plainArtifact)} | sha256sum | cut -d' ' -f1`
        )
      ).stdout.trim();
      expect(plainRawSha).toBe(String(parentManifest.contentSha256));
      expect(await pathExists(SERVICES.lb, `${plainCopyDestination}/${CHUNK_STORE_DIR}`)).toBe(false);

      // --- Restores of both copy runs land the parent's source bytes.
      const restoreDedup = await lb.restore(dedupRun.id, {
        volumeName: restoredDedup,
        allowRetarget: true,
      });
      expect(restoreDedup.volumeName).toBe(restoredDedup);
      await expectDedupReadModeLine(restoreDedup.log ?? '', {
        purpose: 'restore',
        streamPasses: 'archive check pass, then extract pass',
        label: 'restore of the dedup copy',
      });
      compareManifests(before, await dockerVolumeManifest(restoredDedup), 'dedup copy restore');

      const restorePlain = await lb.restore(plainRun.id, {
        volumeName: restoredPlain,
        allowRetarget: true,
      });
      expect(restorePlain.volumeName).toBe(restoredPlain);
      expect(restorePlain.log ?? '').not.toContain('Deduplicated restore:');
      compareManifests(before, await dockerVolumeManifest(restoredPlain), 'plain copy restore');
    },
    TEST_TIMEOUT_MS
  );
});
