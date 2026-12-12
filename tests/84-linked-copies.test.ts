/**
 * v0.8 — linked copies / 3-2-1 (`lib/backup/linked-copy*.ts`).
 *
 * A copy (`copyOfConfigId`) has no source of its own: after each successful
 * parent run it re-lands the parent's output to a second destination, with its
 * own history row. Restores of a copy run target the *parent's* original
 * source (the snapshot merges parent source + copy destination).
 *
 * Covers:
 * - parent run → copy history row succeeds without being triggered by hand;
 * - the copy destination holds the parent tree (full manifest), and the copy
 *   log names the parent run it came from;
 * - restoring the copy's run lands the parent source bytes;
 * - GET parent shows `copies`, GET copy shows `parent`;
 * - API rules: copy of a copy, same destination and nested destination → 400.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { compareManifests } from '../src/lib/assert';
import { waitFor, uniqueSuffix } from '../src/lib/auth-notify';
import { SERVICES } from '../src/lib/env';
import { createDataset, manifest } from '../src/lib/fixtures';
import { LbClient, type HistoryEntry } from '../src/lib/lb';
import {
  artifactPathOf,
  localPathBackupInput,
  RUN_TIMEOUT_MS,
  TEST_TIMEOUT_MS,
  treeManifest,
} from '../src/lib/local-semantics';

let lb: LbClient;

const configIds: string[] = [];

function copyInput(options: {
  name: string;
  parentId: string;
  destinationPath: string;
  enabled?: boolean;
}): Record<string, unknown> {
  return {
    name: options.name,
    copyOfConfigId: options.parentId,
    destinationKind: 'local',
    destinationPath: options.destinationPath,
    schedule: '0 3 * * *',
    enabled: options.enabled ?? true,
    enableEncryption: false,
    enableVersioning: false,
    enableFileRetention: false,
  };
}

async function historyForConfig(configId: string): Promise<HistoryEntry[]> {
  const res = await lb.get<{ history: HistoryEntry[] }>(
    `/api/history?configId=${encodeURIComponent(configId)}&limit=20`
  );
  return res.data.history;
}

/** Wait until the copy triggered by a parent run has a finished history row. */
async function waitForCopyRun(
  copyId: string,
  label: string,
  timeoutMs = RUN_TIMEOUT_MS
): Promise<HistoryEntry> {
  const row = await waitFor(
    async () => {
      const rows = await historyForConfig(copyId);
      return rows.find((entry) => entry.status === 'success' || entry.status === 'failed') ?? null;
    },
    { timeoutMs, intervalMs: 500, label }
  );
  // The list endpoint omits logOutput (detail-only), so re-read the row.
  return lb.getHistory(row.id);
}

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
});

afterAll(async () => {
  for (const id of configIds) {
    await lb.del(`/api/backups/${id}`, { allowError: true });
  }
});

describe('84 linked copies (3-2-1)', () => {
  test(
    'a parent run fires its copy; the copy holds the tree and restores the parent source',
    async () => {
      const id = uniqueSuffix();
      const source = `/data/lc-src-${id}`;
      const parentDestination = `/backups/lc-parent-${id}`;
      const copyDestination = `/backups/lc-copy-${id}`;
      const restored = `/data/lc-restored-${id}`;

      await createDataset(SERVICES.lb, source);
      const before = await manifest(SERVICES.lb, source);

      const parentName = `lc-parent-${id}`;
      const parent = await lb.createBackup(
        localPathBackupInput({
          name: parentName,
          sourcePath: source,
          destinationPath: parentDestination,
        })
      );
      configIds.push(parent.id);

      const copy = await lb.createBackup(
        copyInput({
          name: `lc-copy-${id}`,
          parentId: parent.id,
          destinationPath: copyDestination,
        })
      );
      configIds.push(copy.id);
      expect(copy.copyOfConfigId).toBe(parent.id);
      // A copy keeps no schedule of its own.
      expect(copy.nextRun ?? null).toBeNull();

      // The API exposes the relationship both ways.
      const parentView = await lb.get<{
        copies: Array<{ id: string; name: string; destinationPath: string }>;
      }>(`/api/backups/${parent.id}`);
      expect(parentView.data.copies.map((entry) => entry.id)).toEqual([copy.id]);
      expect(parentView.data.copies[0]!.destinationPath).toBe(copyDestination);

      const copyView = await lb.get<{ parent: { id: string; name: string } | null }>(
        `/api/backups/${copy.id}`
      );
      expect(copyView.data.parent?.id).toBe(parent.id);

      // Running the parent must chain the copy without any extra API call.
      const parentRun = await lb.runBackupToCompletion(parent.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(parentRun.status).toBe('success');

      const copyRun = await waitForCopyRun(copy.id, `copy run for ${parentName}`);
      expect(
        copyRun.status,
        `copy run failed:\n${copyRun.logOutput ?? '(empty)'}`
      ).toBe('success');
      expect(copyRun.artifactPath).toBe(copyDestination);
      expect(artifactPathOf(copyRun)).toBe(copyDestination);

      const copyLog = copyRun.logOutput ?? '';
      expect(copyLog).toContain(`Linked copy of "${parentName}" (run ${parentRun.id})`);

      // Both destinations describe the same tree, and it is the source tree.
      const parentTree = await treeManifest(SERVICES.lb, parentDestination);
      compareManifests(before, parentTree, `parent destination ${parentDestination}`);
      const copyTree = await treeManifest(SERVICES.lb, copyDestination);
      compareManifests(before, copyTree, `copy destination ${copyDestination}`);

      // The run snapshot merges the parent source with the copy destination.
      const snapshot = JSON.parse(String(copyRun.configSnapshot ?? '{}')) as Record<
        string,
        unknown
      >;
      expect(snapshot.sourcePath).toBe(source);
      expect(snapshot.destinationPath).toBe(copyDestination);
      expect(snapshot.copyOfConfigId).toBe(parent.id);
      expect(snapshot.parentHistoryId).toBe(parentRun.id);

      // Restoring the copy's run restores to the parent's original source tree.
      const restore = await lb.restore(copyRun.id, {
        targetPath: restored,
        allowRetarget: true,
      });
      expect(restore.success).toBe(true);
      expect(restore.targetPath).toBe(restored);
      expect(restore.log ?? '').toContain('Local restore:');
      compareManifests(
        before,
        await manifest(SERVICES.lb, restored),
        `restored from copy run ${copyRun.id}`
      );

      // The copy never shows up as overdue/scheduled on the list endpoint.
      const list = await lb.get<Array<{ id: string; nextRun: string | null; copies: unknown[] }>>(
        '/api/backups'
      );
      const listCopy = list.data.find((entry) => entry.id === copy.id);
      expect(listCopy?.nextRun ?? null).toBeNull();
    },
    TEST_TIMEOUT_MS
  );

  test('invalid copy destinations and copy-of-copy are rejected with 400', async () => {
    const id = uniqueSuffix();
    const source = `/data/lc-rules-src-${id}`;
    const parentDestination = `/backups/lc-rules-parent-${id}`;

    const parent = await lb.createBackup(
      localPathBackupInput({
        name: `lc-rules-parent-${id}`,
        sourcePath: source,
        destinationPath: parentDestination,
      })
    );
    configIds.push(parent.id);

    const copy = await lb.createBackup(
      copyInput({
        name: `lc-rules-copy-${id}`,
        parentId: parent.id,
        destinationPath: `/backups/lc-rules-copy-${id}`,
        enabled: false,
      })
    );
    configIds.push(copy.id);

    // A copy cannot be the parent of another copy (no chains).
    const chained = await lb.post<{ error?: string; details?: Array<{ message?: string }> }>(
      '/api/backups',
      copyInput({
        name: `lc-rules-chain-${id}`,
        parentId: copy.id,
        destinationPath: `/backups/lc-rules-chain-${id}`,
      }),
      { allowError: true }
    );
    expect(chained.status).toBe(400);
    expect(String(chained.data.error ?? '')).toContain('Validation error');
    expect(JSON.stringify(chained.data.details ?? [])).toContain('no chains');

    // The copy may not land on exactly the parent's destination.
    const same = await lb.post<{ details?: Array<{ message?: string }> }>(
      '/api/backups',
      copyInput({
        name: `lc-rules-same-${id}`,
        parentId: parent.id,
        destinationPath: parentDestination,
      }),
      { allowError: true }
    );
    expect(same.status).toBe(400);
    expect(JSON.stringify(same.data.details ?? [])).toContain(
      "Copy destination must differ from the parent's destination"
    );

    // Nor inside it.
    const nested = await lb.post<{ details?: Array<{ message?: string }> }>(
      '/api/backups',
      copyInput({
        name: `lc-rules-nested-${id}`,
        parentId: parent.id,
        destinationPath: `${parentDestination}/nested`,
      }),
      { allowError: true }
    );
    expect(nested.status).toBe(400);
    expect(JSON.stringify(nested.data.details ?? [])).toContain(
      "Copy destination must not be inside the parent's destination"
    );

    // The relationship is immutable: a PUT cannot re-parent the copy.
    const otherParent = await lb.createBackup(
      localPathBackupInput({
        name: `lc-rules-other-${id}`,
        sourcePath: `/data/lc-rules-other-src-${id}`,
        destinationPath: `/backups/lc-rules-other-${id}`,
      })
    );
    configIds.push(otherParent.id);
    const reparent = await lb.put<{ details?: Array<{ message?: string }> }>(
      `/api/backups/${copy.id}`,
      { copyOfConfigId: otherParent.id },
      { allowError: true }
    );
    expect(reparent.status).toBe(400);
    expect(JSON.stringify(reparent.data.details ?? [])).toContain(
      'copyOfConfigId cannot be changed after creation'
    );
  });
});
