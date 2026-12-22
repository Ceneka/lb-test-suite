/**
 * 124 — selective restore for a Docker volume and a Bro Space deduplicated
 * backup.
 *
 * B5. Selective restore into an existing Docker volume whose root has a
 *     non-standard owner/mode (999:999 0700): root, neighbours and existing
 *     parents keep their metadata, the restored file keeps its permissions,
 *     unselected backup files are absent.
 * B6. Bro Space dedup: listing a delivered run first answers 202 `waiting`
 *     (recall), then becomes ready once the friend sends the pack; a selective
 *     restore queues a 202 `waiting` recall and succeeds on retry once the
 *     pack arrives. Contents and metadata match.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { compareManifests } from '../src/lib/assert';
import {
  ensureAgeVault,
  ensureBroPairing,
  peerBackupInput,
  syncNow,
  uniqueSuffix as broUniqueSuffix,
  waitForDelivery,
  type BroPair,
} from '../src/lib/bro';
import {
  TEST_TIMEOUT_MS,
  dind,
  dockerVolumeCreate,
  dockerVolumeManifest,
  dockerVolumeRemove,
} from '../src/lib/docker-db';
import { SERVICES, execInService, shQuote } from '../src/lib/env';
import { LbClient } from '../src/lib/lb';
import { RUN_TIMEOUT_MS, uniqueSuffix } from '../src/lib/local-semantics';
import {
  SELECTIVE_CONTENT,
  SELECTIVE_SELECTION,
  assertSelectiveTarget,
  assertSelectionTarGz,
  createSelectiveSource,
  downloadFilesReady,
  prepareTargetFixture,
  sleep,
  waitForFilesReady,
  waitForFilesWaiting,
} from '../src/lib/selective';

let lb: LbClient;
let peer: LbClient;
let pair: BroPair;
const configIds: string[] = [];
const cleanupDirs: Array<{ service: string; path: string }> = [];
const volumes: string[] = [];

function sha256Text(value: string): string {
  return new Bun.CryptoHasher('sha256').update(value).digest('hex');
}

async function inspectVolume(volume: string): Promise<Map<string, string[]>> {
  const script = `
set -eu
line() { key="$1"; shift; printf '%s\\t%s\\n' "$key" "$*"; }
line ROOT "$(stat -c '%a %u %g %Y' /v)"
line PRE "$(stat -c '%a %u %g %Y' /v/preexisting.txt)" "$(sha256sum /v/preexisting.txt | cut -d' ' -f1)"
line OTHER "$(stat -c '%a %u %g %Y' /v/other.txt)" "$(sha256sum /v/other.txt | cut -d' ' -f1)"
line SUB "$(stat -c '%a %u %g %Y' /v/sub)"
line KEEPOLD "$(stat -c '%a %u %g %Y' /v/sub/keep-old.txt)" "$(sha256sum /v/sub/keep-old.txt | cut -d' ' -f1)"
line NOTES "$(stat -c '%a %u %g %Y' /v/notes.txt)" "$(sha256sum /v/notes.txt | cut -d' ' -f1)"
line NESTED "$(stat -c '%a %u %g %Y' /v/sub/nested)"
line DEEP "$(stat -c '%a %u %g %Y' /v/sub/nested/deep.txt)" "$(sha256sum /v/sub/nested/deep.txt | cut -d' ' -f1)"
line EXTRA "$(stat -c '%a %u %g %Y' /v/sub/nested/extra.txt)" "$(sha256sum /v/sub/nested/extra.txt | cut -d' ' -f1)"
for p in secret.txt tool.sh sub/keep.txt; do
  if [ -e "/v/$p" ]; then line "EXISTS:$p" yes; else line "EXISTS:$p" no; fi
done
`;
  const res = await dind(
    `docker run --rm -v ${shQuote(`${volume}:/v`)} alpine sh -c ${shQuote(script)}`
  );
  const map = new Map<string, string[]>();
  for (const line of res.stdout.split('\n')) {
    if (!line.trim()) continue;
    const [key, ...rest] = line.split('\t');
    if (!key) continue;
    map.set(key, rest.join('\t').split(' ').filter(Boolean));
  }
  return map;
}

async function seedSourceVolume(volume: string): Promise<void> {
  const b64 = (text: string) => Buffer.from(text, 'utf8').toString('base64');
  const write = (rel: string, content: string, mode: string, owner?: string) =>
    `printf '%s' ${shQuote(b64(content))} | base64 -d > /v/${rel}; chmod ${mode} /v/${rel};${owner ? ` chown ${owner} /v/${rel};` : ''}`;
  const script = `
set -eu
mkdir -p /v/sub/nested
chmod 755 /v/sub
chmod 750 /v/sub/nested
${write('notes.txt', SELECTIVE_CONTENT.notes, '640', '1234:5678')}
${write('secret.txt', SELECTIVE_CONTENT.secret, '600')}
${write('other.txt', SELECTIVE_CONTENT.other, '644')}
${write('tool.sh', SELECTIVE_CONTENT.tool, '755')}
${write('sub/keep.txt', SELECTIVE_CONTENT.keep, '640')}
${write('sub/nested/deep.txt', SELECTIVE_CONTENT.deep, '644')}
${write('sub/nested/extra.txt', SELECTIVE_CONTENT.extra, '600')}
`;
  await dind(
    `docker run --rm -v ${shQuote(`${volume}:/v`)} alpine sh -c ${shQuote(script)}`
  );
}

async function seedTargetVolume(volume: string): Promise<void> {
  const b64 = (text: string) => Buffer.from(text, 'utf8').toString('base64');
  const write = (target: string, content: string, mode: string, owner: string | null, mtime: number) =>
    `printf '%s' ${shQuote(b64(content))} | base64 -d > ${target}; chmod ${mode} ${target};${owner ? ` chown ${owner} ${target};` : ''} touch -d @${mtime} ${target}`;
  const script = `
set -eu
mkdir -p /v/sub
${write('/v/preexisting.txt', 'preexisting target file\n', '604', '4321:8765', 1600000303)}
${write('/v/other.txt', 'target volume other\n', '600', null, 1600000304)}
${write('/v/sub/keep-old.txt', 'neighbor in volume sub\n', '640', null, 1600000306)}
chown 2222:3333 /v/sub
chmod 701 /v/sub
touch -d @1600000305 /v/sub
chown 999:999 /v
chmod 700 /v
touch -d @1600000301 /v
`;
  await dind(
    `docker run --rm -v ${shQuote(`${volume}:/v`)} alpine sh -c ${shQuote(script)}`
  );
}

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  peer = await LbClient.create('lb-peer');
  await peer.bootstrap();
  await ensureAgeVault(lb);
  pair = await ensureBroPairing(lb, peer);
}, 180_000);

afterAll(async () => {
  for (const configId of configIds) {
    await lb.del(`/api/backups/${configId}`, { allowError: true }).catch(() => undefined);
  }
  for (const volume of volumes) {
    await dockerVolumeRemove(volume).catch(() => undefined);
  }
  for (const dir of cleanupDirs) {
    await execInService(dir.service, `rm -rf ${shQuote(dir.path)}`, {
      allowFailure: true,
    }).catch(() => undefined);
  }
}, TEST_TIMEOUT_MS);

describe('124 selective restore volume + Bro dedup', () => {
  test(
    'B5: selective volume restore keeps existing root/parent/neighbour metadata and file permissions',
    async () => {
      const id = uniqueSuffix();
      const volume = `lbt-sel-src-${id}`;
      const targetVolume = `lbt-sel-tgt-${id}`;
      const destination = `/backups/sel-vol-${id}`;
      volumes.push(volume, targetVolume);
      cleanupDirs.push({ service: SERVICES.lb, path: destination });

      await dockerVolumeCreate(volume);
      await seedSourceVolume(volume);
      const sourceManifest = await dockerVolumeManifest(volume);

      await dockerVolumeCreate(targetVolume);
      await seedTargetVolume(targetVolume);

      const config = await lb.createBackup({
        name: `sel-vol-${id}`,
        sourceKind: 'local',
        sourceType: 'docker_volume',
        sourcePath: volume,
        destinationKind: 'local',
        destinationPath: destination,
        schedule: '0 3 * * *',
        enabled: false,
        enableEncryption: false,
        enableDedup: false,
        deleteExtraneous: false,
        enableVersioning: false,
        enableFileRetention: false,
      });
      configIds.push(config.id);
      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');
      expect(run.artifactPath).toBe(`${destination}/${volume}.tar.gz`);

      // Browsing the volume archive works too.
      const listing = await waitForFilesReady(lb, run.id, { path: '' });
      const names = listing.entries.map((entry) => entry.path);
      expect(names).toContain('notes.txt');
      expect(names).toContain('sub');
      const search = await waitForFilesReady(lb, run.id, { search: 'deep' });
      expect(search.entries.map((entry) => entry.path)).toContain('sub/nested/deep.txt');

      const restored = await lb.restore(run.id, {
        volumeName: targetVolume,
        allowRetarget: true,
        includePaths: [...SELECTIVE_SELECTION],
      });
      expect(restored.success).toBe(true);
      expect(restored.volumeName).toBe(targetVolume);
      expect(restored.log ?? '').toContain('Selective restore: 2 requested path(s)');
      expect(restored.log ?? '').toContain('Restore completed successfully.');

      const info = await inspectVolume(targetVolume);
      const statOf = (key: string) => {
        const fields = info.get(key) ?? [];
        return {
          mode: fields[0],
          uid: fields[1],
          gid: fields[2],
          mtime: fields[3],
          sha: fields[4],
        };
      };
      const expectMeta = (
        key: string,
        mode: string,
        uid: string,
        gid: string,
        mtime?: string
      ) => {
        const got = statOf(key);
        expect(
          `${got.mode} ${got.uid} ${got.gid}${mtime ? ` ${got.mtime}` : ''}`,
          `volume ${key} metadata`
        ).toBe(`${mode} ${uid} ${gid}${mtime ? ` ${mtime}` : ''}`);
      };
      expectMeta('ROOT', '700', '999', '999', '1600000301');
      expectMeta('SUB', '701', '2222', '3333', '1600000305');
      expectMeta('PRE', '604', '4321', '8765', '1600000303');
      expectMeta('OTHER', '600', '0', '0', '1600000304');
      expectMeta('KEEPOLD', '640', '0', '0', '1600000306');
      expectMeta('NOTES', '640', '1234', '5678');
      expectMeta('DEEP', '644', '0', '0');
      expectMeta('EXTRA', '600', '0', '0');
      expect(statOf('NESTED').mode).toBe('750');

      expect(statOf('PRE').sha).toBe(sha256Text('preexisting target file\n'));
      expect(statOf('OTHER').sha).toBe(sha256Text('target volume other\n'));
      expect(statOf('KEEPOLD').sha).toBe(sha256Text('neighbor in volume sub\n'));
      expect(statOf('NOTES').sha).toBe(sha256Text(SELECTIVE_CONTENT.notes));
      expect(statOf('DEEP').sha).toBe(sha256Text(SELECTIVE_CONTENT.deep));
      expect(statOf('EXTRA').sha).toBe(sha256Text(SELECTIVE_CONTENT.extra));
      expect(info.get('EXISTS:secret.txt')?.[0]).toBe('no');
      expect(info.get('EXISTS:tool.sh')?.[0]).toBe('no');
      expect(info.get('EXISTS:sub/keep.txt')?.[0]).toBe('no');

      // Source volume untouched.
      compareManifests(
        sourceManifest,
        await dockerVolumeManifest(volume),
        `source volume ${volume} after selective restore`
      );
    },
    TEST_TIMEOUT_MS
  );

  test(
    'B6: Bro Space dedup listing and selective restore answer 202 waiting, then succeed after the recall',
    async () => {
      const id = broUniqueSuffix();
      const listSource = `/data/sel-bro-list-${id}`;
      const restoreSource = `/data/sel-bro-restore-${id}`;
      const listTarget = `/data/sel-bro-list-target-${id}`;
      const restoreTarget = `/data/sel-bro-restore-target-${id}`;
      cleanupDirs.push(
        { service: SERVICES.lb, path: listSource },
        { service: SERVICES.lb, path: restoreSource },
        { service: SERVICES.lb, path: listTarget },
        { service: SERVICES.lb, path: restoreTarget }
      );
      await createSelectiveSource(SERVICES.lb, listSource);
      await createSelectiveSource(SERVICES.lb, restoreSource);

      const pump = async () => {
        await syncNow(peer, pair.peerSide.id).catch(() => undefined);
      };

      // --- Run 1: list/search/download with recall --------------------------
      const config1 = await lb.createBackup({
        ...peerBackupInput({
          name: `sel-bro-list-${id}`,
          sourcePath: listSource,
          destinationPath: `sel-bro-list-${id}`,
          destinationPeerId: pair.lbSide.id,
          versioning: true,
          versionsToKeep: 2,
        }),
        enableDedup: true,
      });
      configIds.push(config1.id);
      const run1 = await lb.runBackupToCompletion(config1.id, {
        timeoutMs: RUN_TIMEOUT_MS,
        intervalMs: 100,
      });
      expect(run1.status).toBe('success');
      expect(String(run1.artifactPath)).toEndWith('.chunks.json');
      const delivered1 = await waitForDelivery({
        client: lb,
        peerClient: peer,
        friendPeerId: pair.peerSide.id,
        historyId: run1.id,
      });
      expect(delivered1.mailboxPending).toBe(false);
      expect(delivered1.deliveryState).toBe('stored');

      const waiting = await waitForFilesWaiting(lb, run1.id, { timeoutMs: 60_000 });
      expect(waiting.recallId.length).toBeGreaterThan(0);
      expect(waiting.message.toLowerCase()).toContain('waiting for');

      const listing = await waitForFilesReady(
        lb,
        run1.id,
        { path: '' },
        { pump, timeoutMs: 120_000, intervalMs: 500 }
      );
      const names = listing.entries.map((entry) => entry.path);
      expect(names).toContain('notes.txt');
      expect(names).toContain('sub');
      const search = await waitForFilesReady(
        lb,
        run1.id,
        { search: 'deep' },
        { pump, timeoutMs: 120_000, intervalMs: 500 }
      );
      expect(search.entries.map((entry) => entry.path)).toContain('sub/nested/deep.txt');

      const single = await downloadFilesReady(lb, run1.id, ['notes.txt'], {
        pump,
        timeoutMs: 120_000,
        intervalMs: 500,
      });
      expect(new TextDecoder().decode(single.bytes)).toBe(SELECTIVE_CONTENT.notes);
      const selection = await downloadFilesReady(
        lb,
        run1.id,
        ['notes.txt', 'sub/nested'],
        { pump, timeoutMs: 120_000, intervalMs: 500 }
      );
      await assertSelectionTarGz(selection.bytes, { s3Tree: false });

      // --- Run 2: selective restore queues a 202 waiting recall -------------
      const config2 = await lb.createBackup({
        ...peerBackupInput({
          name: `sel-bro-restore-${id}`,
          sourcePath: restoreSource,
          destinationPath: `sel-bro-restore-${id}`,
          destinationPeerId: pair.lbSide.id,
          versioning: true,
          versionsToKeep: 2,
        }),
        enableDedup: true,
      });
      configIds.push(config2.id);
      const run2 = await lb.runBackupToCompletion(config2.id, {
        timeoutMs: RUN_TIMEOUT_MS,
        intervalMs: 100,
      });
      expect(run2.status).toBe('success');
      const delivered2 = await waitForDelivery({
        client: lb,
        peerClient: peer,
        friendPeerId: pair.peerSide.id,
        historyId: run2.id,
      });
      expect(delivered2.mailboxPending).toBe(false);
      expect(delivered2.deliveryState).toBe('stored');

      const meta = await prepareTargetFixture(SERVICES.lb, restoreTarget);
      const body = {
        confirm: true,
        allowRetarget: true,
        targetPath: meta.root,
        includePaths: [...SELECTIVE_SELECTION],
      };
      const path = `/api/history/${run2.id}/restore?wait=1`;
      const first = await lb.post<{
        status?: string;
        recallId?: string;
        message?: string;
        success?: boolean;
        log?: string;
      }>(path, body, { allowError: true });
      expect(first.status).toBe(202);
      expect(first.data.status).toBe('waiting');
      expect(String(first.data.recallId ?? '').length).toBeGreaterThan(0);
      expect(String(first.data.message ?? '').toLowerCase()).toContain('waiting for');

      const deadline = Date.now() + 120_000;
      let restored: { success?: boolean; log?: string } | null = null;
      let lastText = first.text;
      while (Date.now() < deadline) {
        await pump();
        await sleep(500);
        const retry = await lb.post<{
          status?: string;
          success?: boolean;
          log?: string;
          error?: string;
        }>(path, body, { allowError: true });
        lastText = retry.text;
        if (retry.status === 200 && retry.data.success === true) {
          restored = retry.data;
          break;
        }
        if (retry.status !== 202) {
          throw new Error(
            `selective peer restore retry failed with HTTP ${retry.status}: ${retry.text.slice(0, 800)}`
          );
        }
      }
      if (!restored) {
        throw new Error(
          `selective peer restore did not complete after the recall: ${lastText.slice(0, 800)}`
        );
      }
      expect(restored.log ?? '').toContain('Selective restore: 2 path(s)');
      expect(restored.log ?? '').toContain('Restore completed successfully.');
      await assertSelectiveTarget(SERVICES.lb, meta, { s3Tree: false });
    },
    TEST_TIMEOUT_MS
  );
});
