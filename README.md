# lb-test-suite

End-to-end tests for [LazyBackup](../lazybackup). The suite builds LazyBackup
from source, starts a real Docker environment (two LazyBackup instances, SSH
servers, a nested Docker daemon, MinIO, PostgreSQL and MariaDB), and verifies
backup + restore with real transfers and byte-level tree manifests.

```
LazyBackup source ──fetch──▶ .work/lazybackup ──docker build──▶ lbt-lazybackup:dev
                                                                    │
                       env/compose.yml ─────────────────────────────┤
                       lb, lb-peer  (published on 127.0.0.1:ephemeral)
                       ssh-a, ssh-b, ssh-docker, dind
                       minio + minio-init, postgres, mariadb
                                                                    │
                       bun test ──HTTP (/api/*)─────────────────────▶┘
```

## Requirements

- Linux with Docker 27+ and Docker Compose v2
- Bun 1.4.x
- ~5 GB free disk (the LazyBackup builder layers plus service images)
- `ssh-keygen`, `rsync`, `curl`

## Quick start

```bash
cd lb-test-suite
bin/lbt fetch          # snapshot the working tree into .work/lazybackup
bin/lbt build          # build lbt-lazybackup:dev from that snapshot
bin/lbt up             # generate keys, start compose, wait until healthy
bin/lbt test           # bun test (all scenarios)
bin/lbt down           # stop containers and remove this project's volumes
```

One shot (always tears the environment down, even on failure):

```bash
bin/lbt all
```

Live debugging: `bin/lbt logs lb`, `bin/lbt logs` (all), `bin/lbt ps`.
Keep the environment after `all` fails with `LBT_KEEP=1 bin/lbt all`.

## Commands

| Command | What it does |
|---|---|
| `bin/lbt fetch` | Snapshot `LB_SOURCE` into `.work/lazybackup`; writes `.work/lazybackup.rev` (sha + dirty flag) |
| `bin/lbt build` | `docker build --target runner` + adds the Docker CLI; tag `lbt-lazybackup:dev` |
| `bin/lbt up` | Generate `env/keys/id_ed25519` if missing, `compose up -d`, wait for every healthcheck and for the MinIO bucket init |
| `bin/lbt down` | `compose down -v --remove-orphans` (named volumes included) |
| `bin/lbt test [args]` | `bun test [args]` |
| `bin/lbt all [args]` | fetch → build → up → test → down (trap ensures down) |
| `bin/lbt logs [svc...]` | `compose logs -f --tail=200` |
| `bin/lbt ps` | `compose ps` |

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `LB_SOURCE` | `/home/cnk/L/lazybackup` | Local git checkout **or** a git URL |
| `LB_REF` | *(empty)* | Branch/tag/sha for URL sources (ignored for local paths) |
| `LBT_IMAGE` | *(empty)* | Skip the build and use this image (e.g. `ghcr.io/ceneka/lazybackup:latest`) |
| `LBT_PROJECT` | `lbt` | Compose project name; gives each environment its own containers, network and volumes |
| `LBT_PASSWORD` | `lbt-test-password-123` | App password the tests set/log in with |
| `LBT_KEEP` | `0` | `1` keeps the environment after `bin/lbt all` |

Local sources are snapshotted **including uncommitted and untracked
(non-ignored) files**:

```bash
git -C "$LB_SOURCE" ls-files -co --exclude-standard -z
# fed to rsync --from0 --files-from=...
```

`.work/lazybackup.rev` records the commit and `dirty=true|false`, so a failing
run can be tied to an exact tree.

### Parallel environments

```bash
LBT_PROJECT=lbt-a bin/lbt up
LBT_PROJECT=lbt-b bin/lbt up
LBT_PROJECT=lbt-a bin/lbt test
LBT_PROJECT=lbt-b bin/lbt test
LBT_PROJECT=lbt-a bin/lbt down
LBT_PROJECT=lbt-b bin/lbt down
```

Everything is namespaced by the compose project. Only `lb`/`lb-peer` publish
ports, each bound to `127.0.0.1` on an ephemeral host port; tests discover them
with `docker compose port`.

## Services and fixtures

| Service | Purpose |
|---|---|
| `lb` | Main LazyBackup instance. Volumes: `lb-data` → `/app/data`, `lb-backups` → `/backups`, `lb-src` → `/data`, `docker-tmp` → `/tmp` |
| `lb-peer` | Second instance for Bro Space scenarios; own data/backups/source volumes and the shared `docker-tmp` |
| `ssh-a`, `ssh-b` | Alpine sshd endpoints. Root login by the generated key; user `lbt` / password `lbtpass` for password-only tests. rsync, scp, git, sqlite, psql, mariadb clients |
| `ssh-docker` | Same image, with `DOCKER_HOST=tcp://dind:2375` for remote `docker_volume` / `docker exec` database scenarios. Shares `docker-tmp` with `dind` |
| `dind` | `docker:27-dind`, privileged, no TLS, joined to the internal LAN + a dind-only egress network. Its `/tmp` is the shared `docker-tmp` volume |
| `minio` + `minio-init` | S3-compatible store; buckets `lbt-src`, `lbt-dst` created on startup |
| `postgres` / `mariadb` | Seeded `lbtdb` with a `widgets` table and three rows |

Endpoints/credentials are exposed from `src/lib/env.ts` (`SERVICES`, `SSH`,
`MINIO`, `POSTGRES`, `MARIADB`, `LB_PASSWORD`), all addressed by compose
hostname **from LazyBackup's point of view**. Tests use `127.0.0.1:<published>`
to reach the API.

### Why a derived image?

The repo's `runner` target does not include the Docker CLI or database dump
clients, but LazyBackup shells out to `docker` for local Docker-volume and
docker-exec DB work (`src/lib/docker/volumes.ts`) and to `pg_dump`/`mysqldump`
for native local database dumps. `scripts/build.sh` therefore:

1. builds the exact `runner` image (`lbt-lazybackup:dev-base`),
2. adds `docker-cli`, `postgresql-client`, `mariadb-client` and `openssl` in
   `env/images/lb/Dockerfile`, tagging the result `lbt-lazybackup:dev`.

`DOCKER_HOST=tcp://dind:2375` points the CLI at the in-network daemon; the
host's `/var/run/docker.sock` is never mounted. Because the daemon resolves
`docker run -v <path>` in its own mount namespace, `lb`, `lb-peer`,
`ssh-docker` and `dind` all mount the same named volume `docker-tmp` at
`/tmp`; temporary pack/restore paths created by LazyBackup are then visible to
the daemon.

When `LBT_IMAGE` is set, the suite uses it as-is (no CLI/client overlay), so
Docker-volume and native database scenarios may be unavailable — the core path
scenarios do not need them.

### MinIO image note

MinIO removed its community Docker Hub/Quay images in 2025. The compose file
pinpoints `bitnamilegacy/minio` and `bitnamilegacy/minio-client`, the archived
Bitnami mirror of the same server/client. Buckets are created by `minio-init`
with `mc`; there is no functional difference for LazyBackup.

## API client (`src/lib/lb.ts`)

`LbClient` is the reusable interface for scenarios:

- **Cookie jar**: stores `lb_session` from `Set-Cookie` (Bun fetch does not).
- **CSRF**: sends `Origin: <baseUrl>` on every request. LazyBackup's middleware
  rejects cookie-session mutations whose `Origin` does not match `Host`.
- **JSON guard**: sets `Content-Type: application/json` whenever a body is
  present; otherwise the middleware answers `415`.
- **Auth**: `bootstrap(password)` calls `GET /api/auth/status`, then
  `POST /api/auth/setup` on a fresh instance or `POST /api/auth/login`
  otherwise. It handles a first-run race by falling back to login.
- **Runs**: `runBackup(configId)` returns the `historyId`;
  `waitForRun(historyId)` polls `GET /api/history/:id` until
  `success|failed` (240 s default) and throws with the run's `logOutput` and
  the `lb` container log tail.
- **Restore/download**: `restore(historyId, {targetPath,...})` posts
  `confirm: true` + `allowRetarget: true`; `download(historyId)` streams the
  artifact (a directory tree arrives as `.tar.gz`).
- **Resources**: `createSshKey`, `createServer`, `testServer`,
  `createS3Profile`, `testS3Profile`, `createBackup`.

All API payloads were checked against `src/app/api/**` and the Zod schemas in
`src/lib/**`; no guessed fields.

## Fixtures and manifests (`src/lib/fixtures.ts`)

`createDataset(service, root)` writes a tree **inside** a container with:

- nested directories, empty directory, empty file
- spaces, accents, unicode/CJK filenames
- 0600 file, 0755 script, 0750 directory
- a ~5 MiB binary and a 64 KiB binary (deterministic AES-CTR when `openssl`
  exists, `/dev/urandom` otherwise)
- relative symlinks

`manifest(service, root)` returns every entry with path, type, octal mode,
size, sha256 and symlink target. `compareManifests(expected, actual)` in
`src/lib/assert.ts` reports **all** differences (missing/unexpected files,
type, mode, size, hash, link target), so a broken restore is diagnosable from
the failure message.

## Scenarios

| File | Covers |
|---|---|
| `tests/00-smoke.test.ts` | `/api/health`, first-run password setup, real login round-trip, 401 without cookie, SSH key + `root` key auth Test connection, `lbt` password-only Test connection, MinIO S3 Test |
| `tests/10-path-local.test.ts` | Local→local path backup/restore manifest equality; versioned runs (v1, mutate, v2, restore **v1** after v2 and prove it is still v1, then restore v2); restore refuses without `confirm:true` |

## Adding a scenario

1. Create `tests/NN-name.test.ts`.
2. Bootstrap once:

   ```ts
   import { beforeAll, expect, test } from 'bun:test';
   import { SERVICES, SSH, testSshPrivateKey } from '../src/lib/env';
   import { LbClient } from '../src/lib/lb';

   let lb: LbClient;
   beforeAll(async () => {
     lb = await LbClient.create('lb');
     await lb.bootstrap();
   });
   ```

3. Seed data inside a container (`createDataset`, `writeTextFile`,
   `execInService`) and capture `manifest()` **before** the backup.
4. Create resources with `createSshKey`/`createServer`/`createS3Profile` and
   assert `testServer(...).success`.
5. `runBackupToCompletion(configId)` then `restore(entry.id, { targetPath })`.
6. Compare manifests. Give the test a generous timeout:

   ```ts
   test('my scenario', async () => { /* … */ }, 300_000);
   ```

Use unique names/paths per run (`Date.now()` + random suffix): the environment
(and SQLite DB) may be reused between `bin/lbt test` invocations. `bin/lbt down`
removes volumes, so a fresh environment starts from zero.

Ideas that the base is wired for but no scenario uses yet: server→local,
local→server, server→server, S3 source/destination, Docker volume (local and
on `ssh-docker`), database dumps/restores (postgres/mariadb/sqlite), age
encryption, Bro Space pairing between `lb` and `lb-peer`, Git mirror backups.

## Notes and limitations

- The suite never touches the host Docker daemon except to run compose and the
  `dind` service. No host socket is mounted into any container.
- `lbt down` removes **all volumes of the selected compose project**, including
  the LazyBackup SQLite DB. A later `up` is a pristine instance.
- Tests share one `lb` instance. Use unique resource names; `bootstrap()` is
  idempotent and safe under parallel test files.
- `manifest()` uses newline-delimited, tab-separated fields. Fixture names
  avoid tabs/newlines; keep that rule for custom datasets.
- Run `bunx tsc --noEmit` after editing the helpers; tests are plain Bun
  TypeScript and are not bundled.
