/**
 * 181 — SQLite backup on a server without sqlite3 or python3.
 *
 * A WAL database whose newest rows live only in `-wal` must never be copied
 * raw. On ssh-norsync (temporarily hiding the binaries, restored in afterAll):
 * - without sqlite3 or python3 the run fails with "Install sqlite3 or
 *   python3", stores nothing and schedules no retry;
 * - with python3 (stdlib sqlite3) the run snapshots consistently and the
 *   restored database has every row and passes integrity_check;
 * - without a -wal/-journal, the plain copy succeeds with a warning.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { waitFor } from '../src/lib/auth-notify';
import {
  createTestServer,
  idSuffix,
  removeCreatedResources,
  sqliteQuery,
  sqliteScript,
} from '../src/lib/docker-db';
import { SERVICES, execInService, shQuote } from '../src/lib/env';
import { pathExists } from '../src/lib/fixtures';
import { LbClient, type HistoryEntry } from '../src/lib/lb';
import {
  RUN_TIMEOUT_MS,
  TEST_TIMEOUT_MS,
  waitForRunOutcome,
} from '../src/lib/server-paths';

const LB = SERVICES.lb;
const HOST = SERVICES.sshNoRsync;
const HIDDEN = '.lbt181-hidden';

let lb: LbClient;
let id = '';
let serverId = '';
let sshKeyId = '';
let writerPidFile = '';
let writerScript = '';
let writerLog = '';
let walDb = '';
let mainCopy = '';
let plainDb = '';
let restoredDb = '';

const cleanup = {
  configIds: [] as string[],
  serverIds: [] as string[],
  sshKeyIds: [] as string[],
};
const destinations: string[] = [];
const serviceFiles: string[] = [];

async function setTools(available: { sqlite3: boolean; python3: boolean }): Promise<void> {
  const script = `
set -eu
hide=${shQuote(HIDDEN)}
set_tool() {
  name="$1"; want="$2"
  for dir in /usr/local/sbin /usr/local/bin /usr/sbin /usr/bin /sbin /bin; do
    p="$dir/$name"
    if [ "$want" = 1 ]; then
      if [ -e "$p$hide" ] && [ ! -e "$p" ]; then mv "$p$hide" "$p"; fi
    else
      if [ -e "$p" ]; then mv "$p" "$p$hide"; fi
    fi
  done
}
set_tool sqlite3 ${available.sqlite3 ? 1 : 0}
set_tool python3 ${available.python3 ? 1 : 0}
`;
  await execInService(HOST, script);
}

async function toolAvailable(name: string): Promise<boolean> {
  const res = await execInService(
    HOST,
    `PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" command -v ${name} >/dev/null 2>&1 && echo yes || echo no`
  );
  return res.stdout.trim() === 'yes';
}

function sqliteBackup(name: string, sourcePath: string, destinationPath: string) {
  return {
    name,
    sourceKind: 'server',
    serverId,
    sourceType: 'database',
    dbEngine: 'sqlite',
    dbClient: 'native',
    sourcePath,
    destinationKind: 'local',
    destinationPath,
    schedule: '0 3 * * *',
    enabled: false,
    enableEncryption: false,
    enableDedup: false,
    enableVersioning: false,
    enableFileRetention: false,
  };
}

async function verifyDbWithPython(dbPath: string): Promise<{
  integrity: string;
  count: string;
  ids: string;
  labels: string;
}> {
  const code =
    'import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); ' +
    'print(c.execute("PRAGMA integrity_check").fetchone()[0]); ' +
    'print(c.execute("SELECT count(*) FROM items").fetchone()[0]); ' +
    'print(c.execute("SELECT group_concat(id) FROM (SELECT id FROM items ORDER BY id)").fetchone()[0]); ' +
    'print(c.execute("SELECT group_concat(label, \'|\') FROM (SELECT label FROM items ORDER BY id)").fetchone()[0])';
  const res = await execInService(
    HOST,
    `python3 -c ${shQuote(code)} ${shQuote(dbPath)}`
  );
  const [integrity, count, ids, labels] = res.stdout.trim().split('\n');
  return {
    integrity: integrity ?? '',
    count: count ?? '',
    ids: ids ?? '',
    labels: labels ?? '',
  };
}

async function verifyArtifactOnLb(artifact: string, label: string) {
  const copy = `/tmp/lbt181-${label}-${id}.db`;
  serviceFiles.push(copy);
  await execInService(LB, `rm -f ${shQuote(copy)} && gzip -dc ${shQuote(artifact)} > ${shQuote(copy)}`);
  try {
    return {
      integrity: await sqliteQuery(LB, copy, 'PRAGMA integrity_check;'),
      count: await sqliteQuery(LB, copy, 'SELECT count(*) FROM items;'),
      labels: await sqliteQuery(
        LB,
        copy,
        'SELECT group_concat(label, \'|\') FROM (SELECT label FROM items ORDER BY id);'
      ),
    };
  } finally {
    await execInService(LB, `rm -f ${shQuote(copy)}`, { allowFailure: true }).catch(() => undefined);
  }
}

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  id = idSuffix();

  // Start from a clean tool state even after an interrupted previous run.
  await setTools({ sqlite3: true, python3: true });
  expect(await toolAvailable('sqlite3'), 'sshd image must ship sqlite3').toBe(true);
  expect(
    await toolAvailable('python3'),
    'sshd image must ship python3 for the snapshot-with-python3 case'
  ).toBe(true);

  const server = await createTestServer(lb, {
    name: `sqlite-tools-server-${id}`,
    host: HOST,
  });
  serverId = server.serverId;
  sshKeyId = server.sshKeyId;
  cleanup.serverIds.push(serverId);
  cleanup.sshKeyIds.push(sshKeyId);
  const probe = await lb.testServer(serverId);
  expect(probe.success, probe.message ?? '').toBe(true);

  walDb = `/data/sqlite-tools-wal-${id}.db`;
  mainCopy = `/data/sqlite-tools-maincopy-${id}.db`;
  plainDb = `/data/sqlite-tools-plain-${id}.db`;
  restoredDb = `/data/sqlite-tools-restored-${id}.db`;
  writerScript = `/tmp/sqlite-tools-writer-${id}.py`;
  writerLog = `/tmp/sqlite-tools-writer-${id}.log`;
  writerPidFile = `/tmp/sqlite-tools-writer-${id}.pid`;
  serviceFiles.push(
    walDb,
    `${walDb}-wal`,
    `${walDb}-shm`,
    `${walDb}-journal`,
    mainCopy,
    mainCopy + '-wal',
    mainCopy + '-shm',
    plainDb,
    `${plainDb}-wal`,
    `${plainDb}-shm`,
    restoredDb,
    restoredDb + '-wal',
    restoredDb + '-shm',
    writerScript,
    writerLog,
    writerPidFile
  );

  await execInService(HOST, `rm -f ${serviceFiles.map((p) => shQuote(p)).join(' ')}`);

  // A WAL database whose newest rows are not checkpointed into the main file.
  // A live connection (wal_autocheckpoint=0) keeps them in -wal.
  const pythonScript = `
import sqlite3, sys, time
db = sys.argv[1]
conn = sqlite3.connect(db)
conn.execute("PRAGMA journal_mode=WAL")
conn.execute("PRAGMA wal_autocheckpoint=0")
conn.execute("CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT NOT NULL)")
conn.executemany("INSERT INTO items (id, label) VALUES (?, ?)", [(i, "old-%d" % i) for i in range(1, 11)])
conn.commit()
conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
conn.executemany("INSERT INTO items (id, label) VALUES (?, ?)", [(i, "new-%d" % i) for i in range(11, 21)])
conn.commit()
print("ready", flush=True)
time.sleep(900)
`;
  const encoded = Buffer.from(pythonScript, 'utf8').toString('base64');
  await execInService(
    HOST,
    `printf '%s' ${shQuote(encoded)} | base64 -d > ${shQuote(writerScript)}`
  );
  await execInService(
    HOST,
    `nohup python3 ${shQuote(writerScript)} ${shQuote(walDb)} > ${shQuote(
      writerLog
    )} 2>&1 </dev/null & echo $! > ${shQuote(writerPidFile)}`
  );
  await waitFor(
    async () => {
      const res = await execInService(HOST, `grep -q '^ready$' ${shQuote(writerLog)}`, {
        allowFailure: true,
      });
      return res.code === 0;
    },
    { timeoutMs: 30_000, intervalMs: 200, label: 'WAL writer to become ready' }
  );

  // Prove the newest rows are only in -wal: a copy of the main file alone has
  // the first 10 rows, the live database has 20, and -wal is non-empty.
  await execInService(HOST, `cp ${shQuote(walDb)} ${shQuote(mainCopy)}`);
  expect(await sqliteQuery(HOST, mainCopy, 'SELECT count(*) FROM items;')).toBe('10');
  expect(await sqliteQuery(HOST, walDb, 'SELECT count(*) FROM items;')).toBe('20');
  const walSize = await execInService(HOST, `stat -c '%s' ${shQuote(`${walDb}-wal`)}`);
  expect(Number(walSize.stdout.trim())).toBeGreaterThan(0);

  // A plain database with no WAL/journal sidecar for the cp fallback case.
  await sqliteScript(
    HOST,
    plainDb,
    `CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT NOT NULL);
INSERT INTO items (id, label) VALUES (1, 'plain-1'), (2, 'plain-2'), (3, 'plain-3');`
  );
  const noWal = await execInService(
    HOST,
    `test ! -s ${shQuote(`${plainDb}-wal`)} && test ! -s ${shQuote(`${plainDb}-journal`)}`
  );
  expect(noWal.code).toBe(0);
}, TEST_TIMEOUT_MS);

afterAll(async () => {
  await setTools({ sqlite3: true, python3: true }).catch(() => undefined);
  if (writerPidFile) {
    await execInService(
      HOST,
      `if [ -f ${shQuote(writerPidFile)} ]; then kill -9 "$(cat ${shQuote(
        writerPidFile
      )})" 2>/dev/null || true; fi`,
      { allowFailure: true }
    ).catch(() => undefined);
  }
  for (const dest of destinations) {
    await execInService(LB, `rm -rf ${shQuote(dest)}`, { allowFailure: true }).catch(
      () => undefined
    );
  }
  if (serviceFiles.length > 0) {
    await execInService(HOST, `rm -f ${serviceFiles.map((p) => shQuote(p)).join(' ')}`, {
      allowFailure: true,
    }).catch(() => undefined);
  }
  await removeCreatedResources(lb, cleanup).catch(() => undefined);
}, TEST_TIMEOUT_MS);

describe('181 SQLite without sqlite3 or python3', () => {
  test(
    'WAL database without sqlite3/python3 fails, stores nothing and does not retry; with python3 it snapshots and restores',
    async () => {
      const name = `sqlite-tools-wal-${id}`;
      const destination = `/backups/sqlite-tools-wal-${id}`;
      destinations.push(destination);
      const config = await lb.createBackup(sqliteBackup(name, walDb, destination));
      cleanup.configIds.push(config.id);

      // --- a) neither tool: fail before touching the archive.
      await setTools({ sqlite3: false, python3: false });
      expect(await toolAvailable('sqlite3')).toBe(false);
      expect(await toolAvailable('python3')).toBe(false);

      const failedId = await lb.runBackup(config.id);
      const failed = await waitForRunOutcome(lb, failedId, RUN_TIMEOUT_MS);
      expect(failed.status, failed.logOutput ?? '').toBe('failed');
      expect(failed.errorMessage ?? '').toMatch(/Install sqlite3 or python3/i);
      expect(failed.artifactPath ?? null).toBeNull();
      expect(failed.retryState ?? null).toBeNull();
      expect(failed.retryAttempt ?? null).toBeNull();
      expect(await pathExists(LB, destination)).toBe(true); // prepared, but empty
      const stored = await execInService(
        LB,
        `find ${shQuote(destination)} -type f 2>/dev/null || true`,
        { allowFailure: true }
      );
      expect(stored.stdout.trim(), 'nothing may be stored').toBe('');
      const history = await lb.get<{ history: HistoryEntry[] }>(
        `/api/history?configId=${encodeURIComponent(config.id)}&limit=20`
      );
      await new Promise((resolve) => setTimeout(resolve, 1500));
      const again = await lb.get<{ history: HistoryEntry[] }>(
        `/api/history?configId=${encodeURIComponent(config.id)}&limit=20`
      );
      expect(history.data.history).toHaveLength(1);
      expect(again.data.history).toHaveLength(1);

      // --- b) python3 available (sqlite3 still hidden): consistent snapshot.
      await setTools({ sqlite3: false, python3: true });
      expect(await toolAvailable('sqlite3')).toBe(false);
      expect(await toolAvailable('python3')).toBe(true);

      const ok = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(ok.status).toBe('success');
      const log = ok.logOutput ?? '';
      expect(log).not.toContain('falling back to cp');
      expect(log).not.toContain('sqlite3 and python3 are not installed');
      const artifact = ok.artifactPath;
      expect(typeof artifact).toBe('string');
      expect(artifact).toBe(`${destination}/sqlite-tools-wal-${id}.sqlite.gz`);
      expect(await pathExists(LB, artifact!)).toBe(true);

      const restored = await lb.restore(ok.id, {
        databaseName: restoredDb,
        allowRetarget: true,
      });
      expect(restored.success).toBe(true);
      expect(restored.database).toBe(restoredDb);
      const verified = await verifyDbWithPython(restoredDb);
      expect(verified.integrity).toBe('ok');
      expect(verified.count).toBe('20');
      expect(verified.ids).toBe(
        Array.from({ length: 20 }, (_, index) => index + 1).join(',')
      );
      expect(verified.labels).toContain('old-1');
      expect(verified.labels).toContain('new-20');
      expect(verified.labels).not.toContain('old-11');
    },
    TEST_TIMEOUT_MS
  );

  test(
    'without a WAL/journal the plain copy succeeds with a warning',
    async () => {
      await setTools({ sqlite3: false, python3: false });
      const destination = `/backups/sqlite-tools-plain-${id}`;
      destinations.push(destination);
      const config = await lb.createBackup(
        sqliteBackup(`sqlite-tools-plain-${id}`, plainDb, destination)
      );
      cleanup.configIds.push(config.id);

      const run = await lb.runBackupToCompletion(config.id, { timeoutMs: RUN_TIMEOUT_MS });
      expect(run.status).toBe('success');
      const log = run.logOutput ?? '';
      expect(log).toContain('sqlite3 and python3 are not installed');
      expect(log).toContain('falling back to cp');
      expect(run.hasWarnings).toBe(true);
      expect(typeof run.artifactPath).toBe('string');
      const artifact = `${destination}/sqlite-tools-plain-${id}.sqlite.gz`;
      expect(run.artifactPath).toBe(artifact);
      expect(await pathExists(LB, artifact)).toBe(true);

      const inspected = await verifyArtifactOnLb(artifact, 'plain');
      expect(inspected.integrity).toBe('ok');
      expect(inspected.count).toBe('3');
      expect(inspected.labels).toBe('plain-1|plain-2|plain-3');
    },
    TEST_TIMEOUT_MS
  );
});
