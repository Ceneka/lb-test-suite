/**
 * 153 — Bro Space never counts on data a friend does not have.
 *
 *   - a LazyBro that disconnected (and so deleted everything) and paired again:
 *     the next deduplicated run uploads what is missing and restores;
 *   - retention while the friend is offline: the newest delivered version is
 *     not removed before a newer one arrived, and still restores;
 *   - LazyBro's own folder is emptied: runs fail, versions stay, and only
 *     `acceptEmpty` stores the empty folder.
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import {
  ensureAgeVault,
  parsePeerArtifactPath,
  peerBackupInput,
  uniqueSuffix,
  type PeerInfo,
} from '../src/lib/bro';
import { expectTree, runOk, sh } from '../src/lib/data-safety';
import { SERVICES } from '../src/lib/env';
import { createDataset, writeTextFile } from '../src/lib/fixtures';
import {
  ensureLazyBroStarted,
  lazyBroOwnGet,
  lazyBroOwnJob,
  lazyBroOwnPost,
  lazyBroStoredKeys,
  pairLazyBro,
  restoreFromLazyBroDedupWithRecall,
  startLazyBro,
  stopLazyBro,
  unpairLazyBro,
  waitForLazyBroDelivery,
  withLazyBroLock,
} from '../src/lib/lazybro';
import { LbClient, type HistoryEntry } from '../src/lib/lb';
import { treeManifest } from '../src/lib/server-paths';

const TIMEOUT = 300_000;
const LB = SERVICES.lb;
const BRO = SERVICES.lazybro;
const id = uniqueSuffix();

let lb: LbClient;
let peer: PeerInfo;

function keyOf(run: HistoryEntry): string {
  const artifact = parsePeerArtifactPath(run.artifactPath);
  if (!artifact) throw new Error(`no peer artifact: ${String(run.artifactPath)}`);
  return artifact.objectKey;
}

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  await ensureAgeVault(lb);
  peer = await withLazyBroLock(async () => {
    await ensureLazyBroStarted();
    return pairLazyBro(lb);
  });
}, TIMEOUT);

describe('153 Bro Space data safety', () => {
  test(
    'deduplicated and plain: with the friend offline, the newest delivered version stays restorable until a newer one arrives',
    async () => {
      await withLazyBroLock(async () => {
        try {
          // Both modes share one offline/online LazyBro cycle.
          const made: Array<{
            label: string;
            source: string;
            configId: string;
            tree: Awaited<ReturnType<typeof treeManifest>>;
            delivered: HistoryEntry;
          }> = [];
          for (const dedup of [true, false]) {
            const label = dedup ? 'dedup' : 'plain';
            const source = `/data/offline-${label}-${id}`;
            await createDataset(LB, source);
            const config = await lb.createBackup({
              ...peerBackupInput({
                name: `offline-${label}-${id}`,
                sourcePath: source,
                destinationPath: `offline-${label}-${id}`,
                destinationPeerId: peer.id,
                versioning: true,
                versionsToKeep: 2,
              }),
              enableDedup: dedup,
            });
            const tree = await treeManifest(LB, source);
            const delivered = await runOk(lb, config.id);
            await waitForLazyBroDelivery({ client: lb, historyId: delivered.id });
            made.push({ label, source, configId: config.id, tree, delivered });
          }

          await stopLazyBro();
          const newest: Array<{
            run: HistoryEntry;
            tree: Awaited<ReturnType<typeof treeManifest>>;
          }> = [];
          for (const entry of made) {
            let last!: HistoryEntry;
            for (let i = 1; i <= 3; i += 1) {
              await sh(LB, `head -c 300000 /dev/urandom > ${entry.source}/new-${i}.bin`);
              last = await runOk(lb, entry.configId);
              expect(last.deliveryState).toBe('waiting');
            }
            newest.push({ run: last, tree: await treeManifest(LB, entry.source) });
            // Ask for the only off-site version while the friend is away.
            const asked = await lb.post<{ status?: string }>(
              `/api/history/${entry.delivered.id}/restore?wait=1`,
              { confirm: true, targetPath: `/data/offline-old-${entry.label}-${id}`, allowRetarget: true },
              { allowError: true }
            );
            expect(asked.status, `${entry.label}: ${asked.text.slice(0, 500)}`).toBe(202);
          }

          await startLazyBro();
          for (const entry of made) {
            const target = `/data/offline-old-${entry.label}-${id}`;
            await restoreFromLazyBroDedupWithRecall({
              client: lb,
              historyId: entry.delivered.id,
              targetPath: target,
            });
            await expectTree(LB, target, entry.tree, `${entry.label}: delivered version`);
          }

          // Everything arrives: now the old version may go, the new ones restore.
          for (const [index, entry] of made.entries()) {
            const { run, tree } = newest[index]!;
            await waitForLazyBroDelivery({ client: lb, historyId: run.id });
            expect(await lazyBroStoredKeys(`offline-${entry.label}-${id}`)).toContain(keyOf(run));
            const target = `/data/offline-new-${entry.label}-${id}`;
            await restoreFromLazyBroDedupWithRecall({
              client: lb,
              historyId: run.id,
              targetPath: target,
            });
            await expectTree(LB, target, tree, `${entry.label}: newest version`);
          }
        } finally {
          await ensureLazyBroStarted().catch(() => undefined);
        }
      });
    },
    TIMEOUT
  );

  test(
    "LazyBro's own folder: an empty source fails, keeps every version, and acceptEmpty is the way out",
    async () => {
      await withLazyBroLock(async () => {
        const source = `/srv/own-${id}`;
        await sh(BRO, `mkdir -p ${source}/sub; echo v1 > ${source}/a.txt; echo deep > "${source}/sub/b c.txt"; head -c 200000 /dev/urandom > ${source}/blob`);
        const tree1 = await treeManifest(BRO, source);
        // The first backup asks for proof that the key was saved.
        const revealed = await lazyBroOwnPost<{ secretKey: string }>('/api/own/key/reveal', { confirm: true });
        await lazyBroOwnPost('/api/own/key/verify-secret', { secretKey: revealed.secretKey });
        const folder = await lazyBroOwnPost<{ id: string }>('/api/own/folders', { path: source, keep: 3 });
        type Version = { id: string; status: string };
        const versions = async () =>
          (await lazyBroOwnGet<Version[]>(`/api/own/folders/${folder.id}/versions?refresh=1`)).filter(
            (version) => version.status === 'complete'
          );
        const backup = (body: unknown = {}) =>
          lazyBroOwnJob(`/api/own/folders/${folder.id}/backup`, body);

        const first = await backup();
        expect(first.state, first.error ?? '').toBe('done');
        const v1 = (await versions())[0]!;
        await sh(BRO, `echo v2 > ${source}/a.txt`);
        const tree2 = await treeManifest(BRO, source);
        expect((await backup()).state).toBe('done');
        const before = (await versions()).map((version) => version.id).sort();
        expect(before).toHaveLength(2);
        const v2 = before.find((version) => version !== v1.id)!;

        await sh(BRO, `find ${source} -mindepth 1 -delete`);
        for (let i = 0; i < 3; i += 1) {
          const job = await backup();
          expect(job.state).toBe('failed');
          expect(job.code).toBe('source_empty');
        }
        expect((await versions()).map((version) => version.id).sort()).toEqual(before);
        const state = await lazyBroOwnGet<{ folders: Array<{ id: string; lastErrorCode: string | null }> }>(
          '/api/own/state'
        );
        expect(state.folders.find((entry) => entry.id === folder.id)?.lastErrorCode).toBe('source_empty');

        const accepted = await backup({ acceptEmpty: true });
        expect(accepted.state, accepted.error ?? '').toBe('done');
        expect(await versions()).toHaveLength(3);
        for (const [version, tree] of [[v1.id, tree1], [v2, tree2]] as const) {
          const target = `/srv/own-restored-${version}`;
          const job = await lazyBroOwnJob(`/api/own/versions/${version}/restore`, { targetDir: target });
          expect(job.state, job.error ?? '').toBe('done');
          await expectTree(BRO, target, tree, `own version ${version}`);
        }
      });
    },
    TIMEOUT
  );

  // Last: disconnecting deletes everything LazyBro stores for `lb`.
  test(
    're-pairing: the next deduplicated run does not build on packs the friend deleted',
    async () => {
      await withLazyBroLock(async () => {
        const source = `/data/repair-pair-${id}`;
        const prefix = `repair-pair-${id}`;
        await createDataset(LB, source);
        const config = await lb.createBackup({
          ...peerBackupInput({
            name: prefix,
            sourcePath: source,
            destinationPath: prefix,
            destinationPeerId: peer.id,
            versioning: true,
            versionsToKeep: 5,
          }),
          enableDedup: true,
        });
        const run1 = await runOk(lb, config.id);
        await waitForLazyBroDelivery({ client: lb, historyId: run1.id });

        await unpairLazyBro();
        expect(await lazyBroStoredKeys(prefix)).toEqual([]);
        const again = await pairLazyBro(lb);
        expect(again.id, 'the same friend comes back as the same peer').toBe(peer.id);

        await writeTextFile(LB, `${source}/small-change.txt`, 'after pairing again\n');
        const tree = await treeManifest(LB, source);
        const run2 = await runOk(lb, config.id);
        await waitForLazyBroDelivery({ client: lb, historyId: run2.id });
        const target = `/data/repair-pair-restored-${id}`;
        await restoreFromLazyBroDedupWithRecall({ client: lb, historyId: run2.id, targetPath: target });
        await expectTree(LB, target, tree, 'restore after pairing again');

        // The deleted version is not offered any more.
        expect((await lb.getHistory(run1.id)).artifactRemoved).toBe(true);
      });
    },
    TIMEOUT
  );
});
