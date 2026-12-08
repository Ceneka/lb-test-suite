/**
 * P2-06 — peer owner controls on "their backups here".
 *
 * The owner can pause new uploads (`accept_backups=false` → 403) and cap what
 * the friend may store (`store_limit_bytes`, effective min(quota, cap)).
 * These are LazyBro owner controls, enforced on the friend's store API, which
 * is what LazyBro and any direct uploader use. A full-LB mailbox pull is
 * driven by the friend's sync worker and uses the agreed pairing quota; the
 * boundary is documented by the last test.
 *
 * The store API is exercised with the inbound token from a recovery kit, i.e.
 * exactly the Bearer a full-LB friend presents.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { LB_PASSWORD, SERVICES } from '../src/lib/env';
import { createDataset } from '../src/lib/fixtures';
import { LbClient } from '../src/lib/lb';
import {
  ensureAgeVault,
  ensureBroPairing,
  parsePeerArtifactPath,
  peerBackupInput,
  peerStoredFiles,
  recoveryKitToken,
  refreshPair,
  uniqueSuffix,
  waitForDelivery,
  type BroPair,
  type RecoveryKitPayload,
} from '../src/lib/bro';

type StoreList = {
  peerId: string;
  quotaBytes: number;
  usedBytes: number;
  storeLimitBytes: number;
  acceptBackups: boolean;
  objects: Array<{ key: string; size: number }>;
};

type PeerActionResponse = {
  peer: {
    acceptBackups: boolean;
    storeLimitBytes: number;
    storeLimitCustomBytes: number | null;
  };
};

let lb: LbClient;
let peer: LbClient;
let pair: BroPair;
let token: string;

beforeAll(async () => {
  lb = await LbClient.create('lb');
  peer = await LbClient.create('lb-peer');
  await lb.bootstrap();
  await peer.bootstrap();
  await ensureAgeVault(lb);
  pair = await ensureBroPairing(lb, peer);

  // The kit carries the token this instance issued to lb; using it to call the
  // store API is the same authentication a full-LB uploader uses.
  const kit = await peer.post<{ status: string; kit?: RecoveryKitPayload }>('/api/peers', {
    action: 'recoveryKit',
    peerId: pair.peerSide.id,
    currentPassword: LB_PASSWORD,
  });
  expect(kit.data.status).toBe('ready');
  if (!kit.data.kit) throw new Error(`recoveryKit returned no kit: ${kit.text}`);
  token = recoveryKitToken(kit.data.kit);
});

const TEST_TIMEOUT_MS = 300_000;
const RUN_TIMEOUT_MS = 240_000;

// Safety net: every test resets these in its own finally, but a hard crash must
// not leave the shared friend paused or capped for sibling scenarios.
afterAll(async () => {
  if (!pair) return;
  await peer
    .post('/api/peers', {
      action: 'setAcceptBackups',
      peerId: pair.peerSide.id,
      enabled: true,
    })
    .catch(() => undefined);
  await peer
    .post('/api/peers', {
      action: 'setStoreLimit',
      peerId: pair.peerSide.id,
      storeLimitGb: null,
    })
    .catch(() => undefined);
});

function bytes(size: number, fill: number): Uint8Array {
  return new Uint8Array(size).fill(fill);
}

async function storeList(store: LbClient, prefix: string): Promise<StoreList> {
  return (
    await store.get<StoreList>(
      `/api/peers/store?prefix=${encodeURIComponent(prefix)}&limit=50`,
      { headers: { Authorization: `Bearer ${token}` } }
    )
  ).data;
}

async function put(
  store: LbClient,
  key: string,
  body: Uint8Array
): Promise<{ status: number; text: string; data: unknown }> {
  const res = await store.request(
    'PUT',
    `/api/peers/store?key=${encodeURIComponent(key)}`,
    {
      body,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/octet-stream',
      },
      allowError: true,
    }
  );
  return { status: res.status, text: res.text, data: res.data };
}

async function del(store: LbClient, key: string): Promise<number> {
  const res = await store.request('DELETE', `/api/peers/store?key=${encodeURIComponent(key)}`, {
    headers: { Authorization: `Bearer ${token}` },
    allowError: true,
  });
  return res.status;
}

describe('63 bro owner controls', () => {
  test(
    'accept_backups and store_limit_bytes are enforced on the store API and reset cleanly',
    async () => {
      const id = uniqueSuffix();
      const prefix = `bro-owner-${id}`;
      const smallKey = `${prefix}/paused.bin`;
      const tinyKey = `${prefix}/tiny.bin`;
      const bigKey = `${prefix}/big.bin`;
      const store = new LbClient(peer.baseUrl);

      const list1 = await storeList(store, prefix);
      expect(list1.acceptBackups).toBe(true);
      expect(list1.storeLimitBytes).toBe(list1.quotaBytes);

      try {
        // Pause: new uploads are refused, listing still works.
        const paused = await peer.post<PeerActionResponse>('/api/peers', {
          action: 'setAcceptBackups',
          peerId: pair.peerSide.id,
          enabled: false,
        });
        expect(paused.data.peer.acceptBackups).toBe(false);
        expect((await storeList(store, prefix)).acceptBackups).toBe(false);

        const refused = await put(store, smallKey, bytes(1024, 0x61));
        expect(refused.status).toBe(403);
        expect(refused.text).toContain('paused backups');

        // Resume: the same upload is accepted.
        const resumed = await peer.post<PeerActionResponse>('/api/peers', {
          action: 'setAcceptBackups',
          peerId: pair.peerSide.id,
          enabled: true,
        });
        expect(resumed.data.peer.acceptBackups).toBe(true);

        const accepted = await put(store, smallKey, bytes(1024, 0x62));
        expect(accepted.status).toBe(200);
        const listed = await storeList(store, prefix);
        expect(listed.objects.map((object) => object.key)).toContain(smallKey);
        expect(listed.usedBytes).toBeGreaterThan(0);

        // Owner cap: effective limit = min(agreed quota, cap).
        const capped = await peer.post<PeerActionResponse>('/api/peers', {
          action: 'setStoreLimit',
          peerId: pair.peerSide.id,
          storeLimitGb: 0.001,
        });
        expect(capped.data.peer.storeLimitCustomBytes).toBeGreaterThan(0);
        const listCapped = await storeList(store, prefix);
        expect(listCapped.storeLimitBytes).toBe(capped.data.peer.storeLimitBytes);
        expect(listCapped.storeLimitBytes).toBeGreaterThan(0);
        expect(listCapped.storeLimitBytes).toBeLessThan(2 * 1024 * 1024);

        // Larger than the effective cap: rejected from the declared size,
        // before any byte is read.
        const overCap = await put(store, bigKey, bytes(2 * 1024 * 1024, 0x63));
        expect(overCap.status).toBe(413);
        expect(overCap.text.toLowerCase()).toContain('quota');

        // A small object either fits the remaining room or is refused by the
        // total-usage quota (the namespace is shared with sibling scenarios);
        // it must never be stored above the cap.
        const small = await put(store, tinyKey, bytes(4 * 1024, 0x64));
        expect([200, 400]).toContain(small.status);
        if (small.status === 400) {
          expect(small.text).toContain('Peer quota exceeded');
          expect(small.text).toContain(String(listCapped.storeLimitBytes));
        }

        // Deletes still work while a cap is active (and while paused).
        expect(await del(store, smallKey)).toBe(200);
        expect(await del(store, tinyKey)).toBe(200);
        expect(await del(store, bigKey)).toBe(200);

        const cleaned = await storeList(store, prefix);
        expect(cleaned.objects).toEqual([]);
      } finally {
        // Restore owner defaults for every other scenario.
        await peer.post('/api/peers', {
          action: 'setAcceptBackups',
          peerId: pair.peerSide.id,
          enabled: true,
        });
        const reset = await peer.post<PeerActionResponse>('/api/peers', {
          action: 'setStoreLimit',
          peerId: pair.peerSide.id,
          storeLimitGb: null,
        });
        expect(reset.data.peer.storeLimitCustomBytes).toBeNull();
        const after = await refreshPair(lb, peer);
        expect(after.peerSide.acceptBackups).toBe(true);
        expect(after.peerSide.storeLimitCustomBytes).toBeNull();
      }
    },
    TEST_TIMEOUT_MS
  );

  test('purging stored backups refuses an API token even with a session cookie', async () => {
    const id = uniqueSuffix();
    const created = await peer.post<{ id: string; token: string }>('/api/api-tokens', {
      name: `lbt-bro-purge-guard-${id}`,
      currentPassword: LB_PASSWORD,
    });
    expect(created.status).toBe(201);
    try {
      const res = await peer.post(
        '/api/peers',
        { action: 'purgeStoredBackups', peerId: pair.peerSide.id },
        { headers: { Authorization: `Bearer ${created.data.token}` }, allowError: true }
      );
      expect(res.status).toBe(403);
      expect(res.text).toContain('browser session');
    } finally {
      await peer.del(`/api/api-tokens/${created.data.id}`);
    }
  }, TEST_TIMEOUT_MS);

  test(
    'full-LB mailbox pulls use the agreed quota, not the LazyBro-only controls',
    async () => {
      // `accept_backups` / `store_limit_bytes` are LazyBro owner controls
      // (AGENTS.md:80; the "Their backups here" card only renders for
      // kind=lazybro). The store API enforces them (test above). A full-LB
      // mailbox pull is driven by the friend's sync worker, which stores with
      // the agreed pairing quota (src/lib/peer/sync-worker.ts:215-220) and does
      // not check these switches; this test documents that boundary.
      const id = uniqueSuffix();
      const source = `/data/bro-mailbox-controls-${id}`;
      const prefix = `bro-mailbox-controls-${id}`;
      await createDataset(SERVICES.lb, source);
      const config = await lb.createBackup(
        peerBackupInput({
          name: `bro-mailbox-controls-${id}`,
          sourcePath: source,
          destinationPath: prefix,
          destinationPeerId: pair.lbSide.id,
        })
      );

      await peer.post('/api/peers', {
        action: 'setAcceptBackups',
        peerId: pair.peerSide.id,
        enabled: false,
      });
      await peer.post('/api/peers', {
        action: 'setStoreLimit',
        peerId: pair.peerSide.id,
        storeLimitGb: 0.001,
      });
      try {
        const run = await lb.runBackupToCompletion(config.id, {
          timeoutMs: RUN_TIMEOUT_MS,
          intervalMs: 100,
        });
        const delivered = await waitForDelivery({
          client: lb,
          peerClient: peer,
          friendPeerId: pair.peerSide.id,
          historyId: run.id,
        });
        expect(delivered.deliveryState).toBe('stored');
        const artifact = parsePeerArtifactPath(delivered.artifactPath);
        if (!artifact) throw new Error('mailbox run has no peer artifact');
        expect(await peerStoredFiles(SERVICES.lbPeer, artifact.objectKey)).toHaveLength(1);
      } finally {
        await peer.post('/api/peers', {
          action: 'setAcceptBackups',
          peerId: pair.peerSide.id,
          enabled: true,
        });
        await peer.post('/api/peers', {
          action: 'setStoreLimit',
          peerId: pair.peerSide.id,
          storeLimitGb: null,
        });
      }
    },
    TEST_TIMEOUT_MS
  );

});
