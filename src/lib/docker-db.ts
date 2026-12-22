/**
 * Helpers for the "docker-db" test group: Docker volume backups (on a remote
 * SSH endpoint wired to `dind`, and on the LazyBackup host itself) and database
 * dumps/restores (PostgreSQL, MariaDB/MySQL, SQLite, native and `docker exec`).
 *
 * Everything here is deliberately scenario-agnostic; the tests own the
 * assertions. Docker lives in the `dind` service, so volume/container commands
 * are executed through `ssh-docker` (which has `DOCKER_HOST=tcp://dind:2375`).
 */
import { execInService, SERVICES, shQuote, testSshPrivateKey, type CommandResult } from './env';
import { parseManifest, type ManifestEntry } from './fixtures';
import type { LbClient } from './lb';

export const RUN_TIMEOUT_MS = 240_000;
export const TEST_TIMEOUT_MS = 300_000;

export function uniqueSuffix(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/** Suffix usable in DB / file identifiers: lowercase alphanumerics only. */
export function idSuffix(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`.replace(
    /[^a-z0-9]/g,
    ''
  );
}

export async function waitFor(
  check: () => Promise<boolean>,
  timeoutMs: number,
  intervalMs: number,
  label: string
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      if (await check()) return;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for ${label}` +
      (lastError ? ` (last error: ${String(lastError)})` : '')
  );
}

// ---- LazyBackup resources ---------------------------------------------------

/**
 * Create an SSH key + server row for one test file. Callers must remove the
 * configs that use it first, then the server and the key.
 */
export async function createTestServer(
  lb: LbClient,
  options: { name: string; host: string; username?: string }
): Promise<{ serverId: string; sshKeyId: string; serverName: string }> {
  const key = await lb.createSshKey(`${options.name}-key`, await testSshPrivateKey());
  const server = await lb.createServer({
    name: options.name,
    host: options.host,
    username: options.username ?? 'root',
    authType: 'key',
    sshKeyId: key.id,
  });
  return { serverId: server.id, sshKeyId: key.id, serverName: server.name };
}

/** Best-effort cleanup; never fails a test teardown. */
export async function removeBackupConfig(lb: LbClient, configId: string): Promise<void> {
  await lb.del(`/api/backups/${configId}`, { allowError: true }).catch(() => undefined);
}

export async function removeServer(lb: LbClient, serverId: string): Promise<void> {
  await lb.del(`/api/servers/${serverId}`, { allowError: true }).catch(() => undefined);
}

export async function removeSshKey(lb: LbClient, sshKeyId: string): Promise<void> {
  await lb.del(`/api/ssh-keys/${sshKeyId}`, { allowError: true }).catch(() => undefined);
}

export async function removeCreatedResources(
  lb: LbClient,
  resources: { configIds: string[]; serverIds: string[]; sshKeyIds: string[] }
): Promise<void> {
  for (const id of resources.configIds) await removeBackupConfig(lb, id);
  for (const id of resources.serverIds) await removeServer(lb, id);
  for (const id of resources.sshKeyIds) await removeSshKey(lb, id);
}

export type FailedRun = {
  historyId: string;
  entry: Awaited<ReturnType<LbClient['getHistory']>>;
  message: string;
};

/**
 * Run a config and return the failed history entry plus the error message
 * (which embeds the LazyBackup logOutput). Throws when the run succeeds.
 */
export async function runExpectingFailure(
  lb: LbClient,
  configId: string
): Promise<FailedRun> {
  const historyId = await lb.runBackup(configId);
  let message = '';
  try {
    await lb.waitForRun(historyId, { timeoutMs: RUN_TIMEOUT_MS });
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  const entry = await lb.getHistory(historyId);
  if (entry.status !== 'failed') {
    throw new Error(
      `Expected run ${historyId} to fail but its status is ${entry.status}.` +
        (message ? `\n${message}` : '')
    );
  }
  return { historyId, entry, message };
}

// ---- Docker (dind) via ssh-docker -------------------------------------------

/** Run a shell command on `ssh-docker` (docker CLI points at `dind`). */
export async function dind(
  command: string,
  options: { allowFailure?: boolean } = {}
): Promise<CommandResult> {
  return execInService(SERVICES.sshDocker, command, { allowFailure: options.allowFailure });
}

export async function dockerVolumeCreate(name: string): Promise<void> {
  await dind(`docker volume create ${shQuote(name)}`);
}

export async function dockerVolumeRemove(name: string): Promise<void> {
  await dind(`docker volume rm -f ${shQuote(name)}`, { allowFailure: true });
}

export async function dockerVolumeExists(name: string): Promise<boolean> {
  const result = await dind(`docker volume inspect ${shQuote(name)}`, { allowFailure: true });
  return result.code === 0;
}

/** Deterministic-ish tree inside a named volume: modes, unicode, symlinks. */
function volumeFixtureScript(): string {
  return `
set -eu
root=/v
umask 022
mkdir -p "$root/nested/a/b" "$root/empty-dir" "$root/perms-750"
printf 'hello lazybackup\\n' >"$root/notes.txt"
printf 'line two\\n' >>"$root/notes.txt"
printf 'remove me later\\n' >"$root/remove-me.txt"
: >"$root/empty-file"
printf '#!/bin/sh\\necho executable\\n' >"$root/run.sh"
chmod 755 "$root/run.sh"
printf 'top secret\\n' >"$root/secret.txt"
chmod 600 "$root/secret.txt"
chmod 750 "$root/perms-750"
printf 'deep file\\n' >"$root/nested/a/b/deep.txt"
printf 'spaces are fine\\n' >"$root/file with spaces.txt"
printf 'unicode snowman\\n' >"$root/café-☃.txt"
printf 'japanese name\\n' >"$root/日本語.txt"
ln -s nested/a/b/deep.txt "$root/link-to-deep"
ln -s ../notes.txt "$root/nested/link-up"
head -c 262144 /dev/urandom >"$root/big-256k.bin"
`;
}

/** Create the fixture tree at the root of an existing named volume. */
export async function seedDockerVolume(volume: string): Promise<void> {
  await dind(
    `docker run --rm -v ${shQuote(`${volume}:/v`)} alpine sh -c ${shQuote(volumeFixtureScript())}`
  );
}

/** Same manifest format as `fixtures.manifest`, computed inside a container. */
function volumeManifestScript(): string {
  return `
set -eu
root=/v
if [ ! -d "$root" ]; then
  echo "manifest: not a directory: $root" >&2
  exit 2
fi
cd "$root"
find . -mindepth 1 -print | LC_ALL=C sort | while IFS= read -r p; do
  rel="\${p#./}"
  if [ -L "$p" ]; then
    mode="$(stat -c '%a' "$p")"
    link="$(readlink "$p")"
    printf 'symlink\\t%s\\t0\\t\\t%s\\t%s\\n' "$mode" "$link" "$rel"
  elif [ -d "$p" ]; then
    mode="$(stat -c '%a' "$p")"
    printf 'dir\\t%s\\t0\\t\\t\\t%s\\n' "$mode" "$rel"
  elif [ -f "$p" ]; then
    mode="$(stat -c '%a' "$p")"
    size="$(stat -c '%s' "$p")"
    sha="$(sha256sum "$p" | cut -d' ' -f1)"
    printf 'file\\t%s\\t%s\\t%s\\t\\t%s\\n' "$mode" "$size" "$sha" "$rel"
  else
    mode="$(stat -c '%a' "$p")"
    size="$(stat -c '%s' "$p")"
    printf 'other\\t%s\\t%s\\t\\t\\t%s\\n' "$mode" "$size" "$rel"
  fi
done
`;
}

export async function dockerVolumeManifest(volume: string): Promise<ManifestEntry[]> {
  const result = await dind(
    `docker run --rm -v ${shQuote(`${volume}:/v`)} alpine sh -c ${shQuote(volumeManifestScript())}`
  );
  return parseManifest(result.stdout);
}

/** Delete every entry at the volume root, keeping the volume itself. */
export async function clearDockerVolume(volume: string): Promise<void> {
  await dind(
    `docker run --rm -v ${shQuote(`${volume}:/v`)} alpine sh -c ${shQuote(
      'find /v -mindepth 1 -delete'
    )}`
  );
}

export async function removeDockerContainer(name: string): Promise<void> {
  // -v also drops the anonymous PGDATA volume created by `docker run`.
  await dind(`docker rm -f -v ${shQuote(name)}`, { allowFailure: true });
}

/**
 * Start a PostgreSQL container inside dind (used by the native-client and
 * `docker exec` dump scenarios) and wait until the database accepts queries.
 *
 * `port` publishes 5432 on the dind container's network namespace, which is
 * how an SSH endpoint (`ssh-a`) reaches it natively as `dind:<port>`.
 */
export async function startDindPostgres(options: {
  name: string;
  user: string;
  password: string;
  database: string;
  port: number;
  image?: string;
}): Promise<void> {
  await dind(
    [
      'docker run -d',
      '--name',
      shQuote(options.name),
      '-e',
      shQuote(`POSTGRES_USER=${options.user}`),
      '-e',
      shQuote(`POSTGRES_PASSWORD=${options.password}`),
      '-e',
      shQuote(`POSTGRES_DB=${options.database}`),
      '-p',
      shQuote(`${options.port}:5432`),
      options.image ?? 'postgres:17-alpine',
    ].join(' ')
  );
  await waitFor(
    async () => {
      // Use TCP explicitly: during initdb the entrypoint runs a temporary
      // server on a unix socket only, so a socket-based check can pass
      // *before* the real server is up. TCP only answers on the final server.
      const result = await dind(
        `docker exec ${shQuote(options.name)} psql -X -q -tA -h 127.0.0.1 -p 5432 -U ${shQuote(
          options.user
        )} -d ${shQuote(options.database)} -c ${shQuote('SELECT 1')}`,
        { allowFailure: true }
      );
      return result.code === 0 && result.stdout.trim() === '1';
    },
    180_000,
    1_000,
    `PostgreSQL container ${options.name}`
  );
}

/**
 * Feed a SQL script to `psql` inside a dind container (base64 keeps quotes,
 * unicode and newlines intact through the two shell layers).
 */
export async function dindPsql(
  container: string,
  database: string,
  sql: string,
  options: { user?: string; tuples?: boolean } = {}
): Promise<string> {
  const user = options.user ?? 'postgres';
  const encoded = Buffer.from(sql, 'utf8').toString('base64');
  const ttyFlag = options.tuples === true ? '-tA' : '-q';
  const result = await dind(
    `printf '%s' ${shQuote(encoded)} | base64 -d | docker exec -i ${shQuote(container)} ` +
      `psql -X ${ttyFlag} -v ON_ERROR_STOP=1 -U ${shQuote(user)} -d ${shQuote(database)}`
  );
  return result.stdout.trim();
}

// ---- Shared SQL plumbing ----------------------------------------------------

function base64Pipe(sql: string): string {
  const encoded = Buffer.from(sql, 'utf8').toString('base64');
  return `printf '%s' ${shQuote(encoded)} | base64 -d`;
}

/** Seed with varied data: unicode, NULLs, bytea, numeric, 300 rows. */
export function postgresSeedSql(rows = 300): string {
  return `
CREATE TABLE items (
  id integer PRIMARY KEY,
  label text NOT NULL,
  note text,
  amount numeric(12,4) NOT NULL,
  payload bytea,
  created_at timestamptz NOT NULL
);
INSERT INTO items (id, label, note, amount, payload, created_at)
SELECT g,
       'fila ' || g || ' ñandú ☃ 日本語',
       CASE WHEN g % 7 = 0 THEN NULL ELSE 'nota ' || g END,
       (g * 1.25)::numeric(12,4),
       CASE WHEN g % 5 = 0 THEN NULL ELSE decode(md5(g::text), 'hex') END,
       timestamptz '2024-01-01 00:00:00+00' + (g || ' minutes')::interval
FROM generate_series(1, ${rows}) AS g;
`;
}

/** Canonical checksum of the seeded table; NULLs and bytea encoded explicitly. */
export const POSTGRES_CHECKSUM_SQL = `
SELECT md5(string_agg(
  id::text || '|' || label || '|' || coalesce(note, '<null>') || '|' ||
  amount::text || '|' || coalesce(encode(payload, 'hex'), '<null>') || '|' ||
  to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US'),
  E'\\n' ORDER BY id))
FROM items;
`;

// ---- MariaDB (compose service) ----------------------------------------------

const MARIADB_ROOT_ENV = { MYSQL_PWD: 'rootpass' };

function mariadbDbArg(database: string | null): string {
  return database ? ` ${shQuote(database)}` : '';
}

/** Run SQL as root against `mariadb` (streamed over stdin). */
export async function mariadbScript(database: string | null, sql: string): Promise<void> {
  await execInService(
    SERVICES.mariadb,
    `${base64Pipe(sql)} | mariadb -u root --default-character-set=utf8mb4${mariadbDbArg(database)}`,
    { env: MARIADB_ROOT_ENV }
  );
}

export async function mariadbQuery(database: string | null, sql: string): Promise<string> {
  const result = await execInService(
    SERVICES.mariadb,
    `mariadb -u root -N -B --default-character-set=utf8mb4${mariadbDbArg(database)} -e ${shQuote(sql)}`,
    { env: MARIADB_ROOT_ENV }
  );
  return result.stdout.trim();
}

export async function mariadbCreateDatabase(name: string): Promise<void> {
  await mariadbScript(
    null,
    `CREATE DATABASE \`${name}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
GRANT ALL PRIVILEGES ON \`${name}\`.* TO 'lbt'@'%';`
  );
}

export async function mariadbDropDatabase(name: string): Promise<void> {
  await mariadbScript(null, `DROP DATABASE IF EXISTS \`${name}\`;`);
}

export function mariadbSeedSql(rows = 300): string {
  return `
CREATE TABLE items (
  id int PRIMARY KEY,
  label varchar(191) NOT NULL,
  note varchar(191) NULL,
  amount decimal(12,4) NOT NULL,
  payload blob NULL,
  created_at datetime NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
INSERT INTO items (id, label, note, amount, payload, created_at)
WITH RECURSIVE seq (g) AS (
  SELECT 1
  UNION ALL
  SELECT g + 1 FROM seq WHERE g < ${rows}
)
SELECT g,
       CONCAT('fila ', g, ' ñandú ☃ 日本語'),
       IF(g % 7 = 0, NULL, CONCAT('nota ', g)),
       g * 1.25,
       IF(g % 5 = 0, NULL, UNHEX(MD5(g))),
       TIMESTAMP('2024-01-01 00:00:00') + INTERVAL g MINUTE
FROM seq;
`;
}

export const MARIADB_CHECKSUM_SQL = `
SELECT MD5(GROUP_CONCAT(CONCAT_WS('|',
  id,
  label,
  COALESCE(note, '<null>'),
  amount,
  COALESCE(HEX(payload), '<null>'),
  DATE_FORMAT(created_at, '%Y-%m-%dT%H:%i:%s')
) ORDER BY id SEPARATOR '\\n'))
FROM items;
`;

// ---- SQLite (any service with sqlite3) --------------------------------------

/** Run one or more SQL statements against a SQLite file inside a service. */
export async function sqliteScript(
  service: string,
  dbPath: string,
  sql: string
): Promise<void> {
  const dir = dbPath.slice(0, dbPath.lastIndexOf('/')) || '/';
  await execInService(
    service,
    `mkdir -p ${shQuote(dir)} && ${base64Pipe(sql)} | sqlite3 ${shQuote(dbPath)}`
  );
}

export async function sqliteQuery(
  service: string,
  dbPath: string,
  sql: string
): Promise<string> {
  const result = await execInService(service, `sqlite3 ${shQuote(dbPath)} ${shQuote(sql)}`);
  return result.stdout.trim();
}

export function sqliteSeedSql(rows = 50): string {
  return `
CREATE TABLE items (
  id INTEGER PRIMARY KEY,
  label TEXT NOT NULL,
  note TEXT,
  amount REAL NOT NULL,
  payload BLOB,
  created_at TEXT NOT NULL
);
WITH RECURSIVE seq (g) AS (
  SELECT 1
  UNION ALL
  SELECT g + 1 FROM seq WHERE g < ${rows}
)
INSERT INTO items (id, label, note, amount, payload, created_at)
SELECT g,
       'fila ' || g || ' ñandú ☃ 日本語',
       CASE WHEN g % 7 = 0 THEN NULL ELSE 'nota ' || g END,
       g * 1.25,
       CASE WHEN g % 5 = 0 THEN NULL ELSE randomblob(16) END,
       '2024-01-01 00:00:00'
FROM seq;
`;
}

export const SQLITE_CHECKSUM_SQL = `
SELECT group_concat(
  id || '|' || label || '|' || coalesce(note, '<null>') || '|' ||
  printf('%.4f', amount) || '|' || coalesce(hex(payload), '<null>') || '|' || created_at,
  char(10))
FROM (SELECT * FROM items ORDER BY id);
`;

// ---- MySQL 8 (compose service `mysql8`) -------------------------------------

const MYSQL8_ROOT_ENV = { MYSQL_PWD: 'rootpass' };

/** Run SQL as root against the `mysql8` service. */
export async function mysql8Script(database: string | null, sql: string): Promise<void> {
  await execInService(
    SERVICES.mysql8,
    `${base64Pipe(sql)} | mysql -u root --default-character-set=utf8mb4${
      database ? ` ${shQuote(database)}` : ''
    }`,
    { env: MYSQL8_ROOT_ENV }
  );
}

export async function mysql8Query(database: string | null, sql: string): Promise<string> {
  const result = await execInService(
    SERVICES.mysql8,
    `mysql -u root -N -B --default-character-set=utf8mb4${
      database ? ` ${shQuote(database)}` : ''
    } -e ${shQuote(sql)}`,
    { env: MYSQL8_ROOT_ENV }
  );
  return result.stdout.trim();
}

/** Create a database and a MySQL 8 user authenticating with mysql_native_password. */
export async function mysql8CreateDatabase(options: {
  database: string;
  user: string;
  password: string;
}): Promise<void> {
  await mysql8Script(
    null,
    `CREATE DATABASE \`${options.database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER '${options.user}'@'%' IDENTIFIED WITH mysql_native_password BY '${options.password}';
GRANT ALL PRIVILEGES ON \`${options.database}\`.* TO '${options.user}'@'%';
GRANT PROCESS, SHOW_ROUTINE, SUPER ON *.* TO '${options.user}'@'%';
FLUSH PRIVILEGES;`
  );
}

export async function mysql8DropDatabase(database: string, user?: string): Promise<void> {
  await mysql8Script(
    null,
    `DROP DATABASE IF EXISTS \`${database}\`;${user ? `\nDROP USER IF EXISTS '${user}'@'%';` : ''}`
  );
}

export const MYSQL8_CHECKSUM_SQL = MARIADB_CHECKSUM_SQL;
