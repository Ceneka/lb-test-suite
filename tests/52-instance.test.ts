/**
 * P1-09 — LazyBackup instance meta-backup.
 *
 * A `sourceType=lazybackup_instance` run packs the live SQLite DB, the age
 * vault and the SSH key rows, then wraps the tarball with an age passphrase.
 * The test pulls the artifact, decrypts it *outside* LazyBackup with the
 * standard age CLI, and verifies:
 * - `manifest.json` marks the format and included files;
 * - `data.db` is a real SQLite database containing the backup config created
 *   by this test (and the vault key rows);
 * - `age-vault.json` exports private identities;
 * - `ssh-keys.json` contains the SSH key row created by this test.
 *
 * It also proves the non-local guards: a Bro peer destination without a
 * passphrase is rejected at create time (400), and since v0.8 the same
 * save-time rule covers server and S3 destinations (A5). Instance archives
 * are downloadable from History even though they are not restorable through
 * the pipeline (B2 fixed).
 */
import { Database } from 'bun:sqlite';
import { beforeAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import { LB_PASSWORD, SERVICES, copyFromService } from '../src/lib/env';
import { pathExists } from '../src/lib/fixtures';
import {
  ageDecryptFile,
  createFixtureSshKey,
  ensureActiveAgeKey,
  extractTarGz,
  uniqueId,
  withTempDir,
} from '../src/lib/git-crypto';
import { LbClient } from '../src/lib/lb';
import type { HistoryEntry } from '../src/lib/lb';

let lb: LbClient;

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
});

const RUN_TIMEOUT_MS = 240_000;
const TEST_TIMEOUT_MS = 300_000;

function instanceBackupInput(options: {
  name: string;
  destinationPath: string;
  passphrase?: string | null;
  destinationKind?: 'local' | 'server' | 'peer';
  destinationServerId?: string | null;
  destinationPeerId?: string | null;
}) {
  return {
    name: options.name,
    sourceKind: 'local',
    sourceType: 'lazybackup_instance',
    sourcePath: '',
    destinationKind: options.destinationKind ?? 'local',
    destinationPath: options.destinationPath,
    destinationServerId: options.destinationServerId ?? null,
    destinationPeerId: options.destinationPeerId ?? null,
    instanceBackupPassphrase: options.passphrase ?? null,
    schedule: '0 3 * * *',
    enabled: false,
    enableEncryption: false,
    deleteExtraneous: false,
    enableVersioning: false,
    enableFileRetention: false,
  };
}

function artifactPathOf(run: HistoryEntry): string {
  const artifactPath = run.artifactPath;
  if (typeof artifactPath !== 'string' || !artifactPath) {
    throw new Error(
      `Run ${run.id} finished with ${run.status} but has no artifactPath.\n${run.logOutput ?? ''}`
    );
  }
  return artifactPath;
}

describe('52 instance meta-backup', () => {
  test(
    'passphrase-wrapped archive is a complete, decryptable instance export',
    async () => {
      const id = uniqueId('inst');
      // A key in the vault and an SSH key row make the exported files non-empty
      // and identifiable.
      const active = await ensureActiveAgeKey(lb, LB_PASSWORD);
      const sshKeyId = await createFixtureSshKey(lb, `g5-inst-key-${id}`);
      const passphrase = `lbt-inst-passphrase-${id}`;

      const config = await lb.createBackup(
        instanceBackupInput({
          name: `g5-instance-${id}`,
          destinationPath: `/backups/instance-${id}`,
          passphrase,
        })
      );
      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');
      const artifactPath = artifactPathOf(run);
      expect(artifactPath.endsWith('.tar.gz.age')).toBe(true);
      expect(path.basename(artifactPath)).toMatch(/^lazybackup-instance-.*\.tar\.gz\.age$/);
      expect(await pathExists(SERVICES.lb, artifactPath)).toBe(true);
      expect(run.logOutput ?? '').toContain('Wrap: age passphrase');
      // Bun is available in the test image, so the snapshot should be a real
      // VACUUM INTO copy rather than the WAL-copy fallback.
      expect(run.logOutput ?? '').not.toContain('Snapshot: WAL copy');

      await withTempDir('lbt-instance', async (dir) => {
        // History download now serves instance archives too (see the last
        // test); this copy from the backup volume verifies the landed file
        // independently of the API.
        const downloaded = path.join(dir, 'instance.tar.gz.age');
        await copyFromService(SERVICES.lb, artifactPath, downloaded);
        const bytes = new Uint8Array(await fs.readFile(downloaded));
        expect(new TextDecoder().decode(bytes.slice(0, 21))).toBe('age-encryption.org/v1');

        // Decrypt the passphrase wrap with the standard age CLI (a pty is
        // needed to answer the passphrase prompt; see ageDecryptFile).
        const tarball = path.join(dir, 'instance.tar.gz');
        await ageDecryptFile({ inputPath: downloaded, outputPath: tarball, passphrase });

        const bundle = path.join(dir, 'bundle');
        await extractTarGz(tarball, bundle);

        for (const entry of ['data.db', 'age-vault.json', 'ssh-keys.json', 'manifest.json']) {
          expect(await fs.access(path.join(bundle, entry)).then(() => true).catch(() => false), `archive must contain ${entry}`).toBe(true);
        }

        const manifest = JSON.parse(
          await fs.readFile(path.join(bundle, 'manifest.json'), 'utf8')
        ) as { format: string; includes: string[]; createdAt: string };
        expect(manifest.format).toBe('lazybackup-instance-v1');
        expect(manifest.includes).toEqual(
          expect.arrayContaining(['data.db', 'age-vault.json', 'ssh-keys.json'])
        );
        expect(typeof manifest.createdAt).toBe('string');

        const vault = JSON.parse(
          await fs.readFile(path.join(bundle, 'age-vault.json'), 'utf8')
        ) as {
          keys: Array<{ id: string; identity: string; recipient: string; status: string }>;
          recoveryRecipients: unknown[];
        };
        expect(Array.isArray(vault.keys)).toBe(true);
        const exportedKey = vault.keys.find((key) => key.id === active.id);
        expect(exportedKey, `vault export must contain key ${active.id}`).toBeDefined();
        expect(exportedKey!.identity.startsWith('AGE-SECRET-KEY-')).toBe(true);
        expect(exportedKey!.recipient).toBe(active.recipient);
        expect(Array.isArray(vault.recoveryRecipients)).toBe(true);

        const sshRows = JSON.parse(
          await fs.readFile(path.join(bundle, 'ssh-keys.json'), 'utf8')
        ) as Array<{ id: string; name: string; privateKeyContent: string | null }>;
        const exportedSshKey = sshRows.find((row) => row.id === sshKeyId);
        expect(exportedSshKey, `ssh-keys.json must contain ${sshKeyId}`).toBeDefined();
        expect(exportedSshKey!.privateKeyContent ?? '').toContain('BEGIN OPENSSH PRIVATE KEY');

        const sqlite = new Database(path.join(bundle, 'data.db'));
        try {
          const row = sqlite
            .query(
              'SELECT id, name, source_type, destination_kind FROM backup_configs WHERE id = ?'
            )
            .get(config.id) as
            | {
                id: string;
                name: string;
                source_type: string;
                destination_kind: string;
              }
            | null;
          expect(row, 'data.db must contain the backup config created by this test').not.toBeNull();
          expect(row!.name).toBe(`g5-instance-${id}`);
          expect(row!.source_type).toBe('lazybackup_instance');
          expect(row!.destination_kind).toBe('local');

          const keyRow = sqlite
            .query('SELECT recipient, status FROM age_keys WHERE id = ?')
            .get(active.id) as { recipient: string; status: string } | null;
          expect(keyRow, 'data.db must contain the age key row').not.toBeNull();
          expect(keyRow!.recipient).toBe(active.recipient);
        } finally {
          sqlite.close();
        }
      });

      // Instance archives are not restorable through the history restore API.
      const refused = await lb.post(
        `/api/history/${run.id}/restore?wait=1`,
        { confirm: true },
        { allowError: true }
      );
      expect(refused.status).toBe(400);
      expect(JSON.stringify(refused.data)).toContain('Restore is only supported');
    },
    TEST_TIMEOUT_MS
  );

  test(
    'non-local destinations cannot produce an unwrapped instance archive',
    async () => {
      const id = uniqueId('instguard');

      // Bro destinations reject a missing passphrase in the request schema.
      const peerRejected = await lb.post(
        '/api/backups',
        instanceBackupInput({
          name: `g5-instance-peer-${id}`,
          destinationPath: 'lbt-g5/instance',
          destinationKind: 'peer',
          destinationPeerId: `does-not-exist-${id}`,
        }),
        { allowError: true }
      );
      expect(peerRejected.status).toBe(400);
      expect(JSON.stringify(peerRejected.data).toLowerCase()).toContain('passphrase');

      // Server destinations are validated at save time too (A5): the same
      // passphrase rule the run enforces rejects the request with a 400.
      const sshKeyId = await createFixtureSshKey(lb, `g5-instguard-key-${id}`);
      const server = await lb.createServer({
        name: `g5-instguard-server-${id}`,
        host: 'ssh-a',
        port: 22,
        username: 'root',
        authType: 'key',
        sshKeyId,
      });
      const test = await lb.testServer(server.id);
      expect(test.success).toBe(true);

      const create = await lb.post(
        '/api/backups',
        instanceBackupInput({
          name: `g5-instance-nopass-${id}`,
          destinationPath: `/data/instance-nopass-${id}`,
          destinationKind: 'server',
          destinationServerId: server.id,
        }),
        { allowError: true }
      );
      expect(create.status).toBe(400);
      expect(JSON.stringify(create.data).toLowerCase()).toContain('passphrase');
      expect(JSON.stringify(create.data)).toContain(
        'Instance backups require an archive passphrase'
      );
    },
    TEST_TIMEOUT_MS
  );

  test(
    'instance meta-backup artifacts can be downloaded from History (B2 fixed)',
    async () => {
      const id = uniqueId('instdl');
      const config = await lb.createBackup(
        instanceBackupInput({
          name: `g5-instance-download-${id}`,
          destinationPath: `/backups/instance-dl-${id}`,
          passphrase: `lbt-inst-dl-passphrase-${id}`,
        })
      );
      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      const download = await lb.download(run.id);
      expect(download.bytes.byteLength).toBeGreaterThan(0);
      expect(download.filename ?? '').toMatch(/\.tar\.gz\.age$/);
      // The bytes are the passphrase-wrapped archive, not an error page.
      expect(new TextDecoder().decode(download.bytes.slice(0, 21))).toBe(
        'age-encryption.org/v1'
      );
    },
    TEST_TIMEOUT_MS
  );
});
