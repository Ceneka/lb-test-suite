# lb-test-suite

[![E2E](https://github.com/Ceneka/lb-test-suite/actions/workflows/e2e.yml/badge.svg?event=schedule)](https://github.com/Ceneka/lb-test-suite/actions/workflows/e2e.yml)

End-to-end tests for [LazyBackup](https://github.com/Ceneka/lazybackup). They
run every night against its `main` branch and on
[every release](https://github.com/Ceneka/lazybackup/actions/workflows/e2e.yml). The suite builds LazyBackup
from source (and its real LazyBro agent from `bro/`), starts a real Docker
environment (two LazyBackup instances, a LazyBro client, headless Chromium,
SSH servers, a nested Docker daemon, MinIO, PostgreSQL and MariaDB), and
verifies backup + restore (and key dedup UI flows in a real browser) with real
transfers and byte-level tree manifests.

```
LazyBackup source ──fetch──▶ .work/lazybackup ──docker build──▶ lbt-lazybackup:dev
                                                                 lbt-lazybro:dev
                                                                 lbt-playwright:dev
                       env/compose.yml ─────────────────────────────┤
                       lb, lb-peer, lb-dr, lb-passkey, lb-ui
                         (published on 127.0.0.1:ephemeral)
                       lazybro, lazybro-dr (127.0.0.1 only, in-container API)
                       playwright (published on 127.0.0.1:ephemeral)
                       ssh-a, ssh-b, ssh-norsync, ssh-docker, dind
                       minio + minio-init, postgres, mariadb, mysql8
                                                                    │
                       bun test ──HTTP (/api/*) + WebSocket ────────▶┘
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
| `bin/lbt shard I/N [args]` | run one of N balanced groups of scenario files |
| `bin/lbt all [args]` | fetch → build → up → test → down (trap ensures down) |
| `bin/lbt logs [svc...]` | `compose logs -f --tail=200` |
| `bin/lbt ps` | `compose ps` |

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `LB_SOURCE` | `../lazybackup` | Local git checkout **or** a git URL |
| `LB_REF` | *(empty)* | Branch/tag/sha for URL sources (ignored for local paths) |
| `LBT_IMAGE` | *(empty)* | Skip the LazyBackup build and use this image as-is (it must already contain the docker CLI and DB clients) |
| `LBT_BASE_IMAGE` | *(empty)* | Skip the LazyBackup source build and layer the test tools onto a published image (e.g. `ghcr.io/ceneka/lazybackup:latest`) |
| `LBT_LAZYBRO_IMAGE` | *(empty)* | Skip the LazyBro build and use this image as-is (compose default is `lbt-lazybro:dev`) |
| `LBT_PLAYWRIGHT_IMAGE` | *(empty)* | Skip the Playwright runner build and use this image as-is (compose default is `lbt-playwright:dev`) |
| `LBT_PROJECT` | `lbt` | Compose project name; gives each environment its own containers, network and volumes |
| `LBT_PASSWORD` | `lbt-test-password-123` | App password the tests set/log in with |
| `LBT_SHARDS` | `1` | `bin/lbt all` splits the scenarios over this many environments at once (plan ~4 GB of RAM and 2 CPUs for each) |
| `LBT_KEEP` | `0` | `1` keeps the environment after `bin/lbt all` |
| `LBT_UPGRADE_FROM_IMAGE` | `ghcr.io/ceneka/lazybackup:v0.10.0` | Baseline image for scenario 130 (pulled only when absent) |
| `LBT_SCHEDULED_CHECKS` | unset | Set `1` to run what waits for real timers: scenario 135 (~15 min, the scheduler's first tick) and the alert resend in 152 (~5 min) |

Local sources are snapshotted **including uncommitted and untracked
(non-ignored) files**:

```bash
git -C "$LB_SOURCE" ls-files -co --exclude-standard -z
# fed to rsync --from0 --files-from=...
```

`.work/lazybackup.rev` records the commit and `dirty=true|false`, so a failing
run can be tied to an exact tree.

### Shards

`LBT_SHARDS=2 bin/lbt all` builds once and runs two groups of files at the same
time, each in its own environment (`lbt-1`, `lbt-2`; logs and JUnit reports in
`.work/shards/`). `scripts/shard.ts` balances the groups with the seconds per
file in `tests/timings.json`. A new file needs no entry; refresh the numbers
after a big change with
`bun scripts/shard.ts --record <junit reports>`.

### Parallel environments

```bash
LBT_PROJECT=lbt-a bin/lbt up
LBT_PROJECT=lbt-b bin/lbt up
LBT_PROJECT=lbt-a bin/lbt test
LBT_PROJECT=lbt-b bin/lbt test
LBT_PROJECT=lbt-a bin/lbt down
LBT_PROJECT=lbt-b bin/lbt down
```

Everything is namespaced by the compose project. Only `lb`, `lb-peer`, `lb-dr`,
`lb-passkey`, `lb-ui` and `playwright` publish ports, each bound to `127.0.0.1`
on an ephemeral host port; tests discover them with `docker compose port`.
`lazybro` and `lazybro-dr` bind `127.0.0.1` inside their own containers and
never publish a host port, so their local API is called through
`docker compose exec`.

## Services and fixtures

| Service | Purpose |
|---|---|
| `lb` | Main LazyBackup instance. Volumes: `lb-data` → `/app/data`, `lb-backups` → `/backups`, `lb-src` → `/data`, `docker-tmp` → `/tmp` |
| `lb-peer` | Second instance for Bro Space scenarios; own data/backups/source volumes and the shared `docker-tmp` |
| `lb-dr` | Dedicated instance for the recovery-kit DR drill, with fixed compose hostname `http://lb-dr:3000` so the rebuilt container answers on the address its friend stored; own `dr-data`/`dr-backups`/`dr-src` volumes, recreated mid-test (140) and for manual recovery (142) |
| `lb-passkey` | Dedicated instance for passkey tests with `AUTH_PUBLIC_URL=http://localhost:3000`; the browser reaches it through a localhost proxy started inside the Playwright container (143) |
| `lb-ui` | Dedicated pristine instance for the first-run UI flow scenario (147); own `ui-data`/`ui-backups`/`ui-src` volumes |
| `lb-status`, `lb-nosocket` | Started on demand by one scenario each: a clean instance so Status checks can be asserted exactly (186), and the same image without any Docker daemon so the "mount the socket" error is real (187) |
| `lb-lan`, `lb-reset` | Started on demand by one scenario each (193/194): an instance without `ALLOW_PRIVATE_S3_ENDPOINTS` for the per-profile LAN S3 checkbox, and a dedicated instance for the lost-password reset script |
| `smtp` | Tiny SMTP sink (`env/smtp-sink.js`, same Bun image) accepting AUTH without checking it and appending received messages to `/tmp/smtp/messages.jsonl`; HTTP `/health` on 8081 for the compose healthcheck (192) |
| `lazybro-dr` | Second real LazyBro client paired only with `lb-dr` for the recovery-kit drill; own `lazybro-dr-data`/`lazybro-dr-share` volumes |
| `lazybro` | Real LazyBro client from the fetched LazyBackup checkout's `bro/` folder (image `lbt-lazybro:dev`). Runs headless (`LAZYBRO_UPDATE_CHECK=0`, `LAZYBRO_AUTOSTART=1`), binds `127.0.0.1:3789` inside the container, stores its config in `lazybro-data` → `/data` and friend objects in `lazybro-share` → `/share`. Tests drive it via `src/lib/lazybro.ts` (`docker compose exec` + its local API) and stop/start it to hold mailbox runs in `waiting` deterministically |
| `playwright` | Headless Chromium remote server: official `mcr.microsoft.com/playwright:v1.66.0-noble` image plus `playwright@1.66.0` (image `lbt-playwright:dev`), running `playwright run-server --port 3001 --host 0.0.0.0`. The `playwright-core` devDependency is pinned to the same `1.66.0`; tests connect over `ws://127.0.0.1:<published>/` and the browser opens `http://lb:3000` on the compose network (`src/lib/browser.ts`) |
| `ssh-a`, `ssh-b` | Alpine sshd endpoints. Root login by the generated key; user `lbt` / password `lbtpass` for password-only tests. rsync, scp, git, sqlite, python3, psql, mariadb clients, plus `acl` (`setfacl`/`getfacl`) and `attr` (`setfattr`/`getfattr`) for the metadata-fidelity scenarios. `ssh-a` ships GNU findutils (`lbt-sshd-gnu:dev`) for the incremental dedup path source; `ssh-b` keeps BusyBox find for the fallback |
| `ssh-norsync` | Same image with rsync removed at startup (`LBT_NO_RSYNC=1`), so LazyBackup uses its SCP fallback. Root and `lbt` both log in by the generated key |
| `ssh-docker` | Same image, with `DOCKER_HOST=tcp://dind:2375` for remote `docker_volume` / `docker exec` database scenarios. Shares `docker-tmp` with `dind` |
| `dind` | `docker:27-dind`, privileged, no TLS, joined to the internal LAN + a dind-only egress network. Its `/tmp` is the shared `docker-tmp` volume |
| `minio` + `minio-init` | S3-compatible store; buckets `lbt-src`, `lbt-dst` created on startup |
| `postgres` / `mariadb` | Seeded `lbtdb` with a `widgets` table and three rows |
| `mysql8` | Real MySQL 8.0 server (`root`/`rootpass`, `lbt`/`lbtpass`, `lbtdb`) for native MySQL dumps/restores and restore tests (145) |

Endpoints/credentials are exposed from `src/lib/env.ts` (`SERVICES`, `SSH`,
`MINIO`, `POSTGRES`, `MARIADB`, `MYSQL8`, `LB_PASSWORD`), all addressed by compose
hostname **from LazyBackup's point of view**. Tests use `127.0.0.1:<published>`
to reach the API.

Both LazyBackup services run with `DISABLE_UPDATE_CHECK=true`, so the suite
never contacts GitHub; `/api/version`, Status and `/api/metrics` expose the
deterministic opt-out state (`tests/93-update-check.test.ts`).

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
scenarios do not need them. It only skips the LazyBackup image; `build.sh`
still builds `lbt-lazybro:dev` from `.work/lazybackup/bro` and
`lbt-playwright:dev` unless `LBT_LAZYBRO_IMAGE` / `LBT_PLAYWRIGHT_IMAGE` are
set.

### LazyBro and Playwright images

- `env/images/lazybro/Dockerfile` builds the real LazyBro client from
  `.work/lazybackup/bro` on `oven/bun:1.4.5-alpine` (the Bun pinned in
  LazyBackup's Dockerfile/CI; bump both together). `scripts/build.sh` fails
  clearly if the snapshot is missing; `LBT_LAZYBRO_IMAGE` skips the build and
  uses an existing image as-is.
- The official Playwright image ships the browsers but not the `playwright`
  npm package, and the compose network is internal (no egress), so
  `npx -y playwright@<version>` cannot fetch it at runtime.
  `env/images/playwright/Dockerfile` starts from the pinned official tag
  `mcr.microsoft.com/playwright:v1.66.0-noble`, installs
  `playwright@1.66.0` during the build, and the compose service runs
  `playwright run-server --port 3001 --host 0.0.0.0`. Keep the image tag, the
  package version in that Dockerfile and `playwright-core` in `package.json`
  pinned to the same version.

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

Every scenario drives LazyBackup only through its HTTP API, then checks the
**content** that came back: full manifests (path, type, mode, size, sha256,
symlink target), database checksums over ordered queries, git refs + `git fsck`,
age headers and out-of-band decryption. Skipped by default: the tests that wait for
real timers (`LBT_SCHEDULED_CHECKS=1`) and those of open LazyBackup bugs. UI failures
save a screenshot under `.work/artifacts/`.

| Files | Group | Covers |
|---|---|---|
| `00`, `10` | core | setup and login, local→local path, restore needs `confirm` |
| `11`–`17` | local semantics | version retention, `--link-dest` hard links, age-based file retention, restore of old versions / onto the original path, API guards (409/400, forbidden restore targets, destination aliases), pre-backup commands (ok + abort) |
| `20`–`26` | server paths | server→local, local→server (+ restore pulled from the SSH destination), server→server direct (ephemeral key cleaned up) and relay, excludes, `deleteExtraneous`, restore retarget to another host, password-only servers |
| `30`–`36` | S3 | local↔S3, server↔S3, S3→S3, encrypted archive to S3, unchanged-upload skip, versioning + retention on S3, S3 outage and recovery |
| `40`–`45` | Docker + databases | volumes on a server and on this host (new volume + in place), missing volume must fail without being created, Postgres / MariaDB / MySQL native dumps, `docker exec` dumps + db-hints, SQLite, `database/test` |
| `50`–`54` | git / crypto / instance | git mirror refs, encryption + key rotation + recovery recipient (decrypted outside LB), instance meta-backup unpacked by hand, disaster recovery from S3 with an exported vault; `54`: the same Git mirror with `enableDedup` (mirror listing streamed as `tar-member-fastcdc-v1` members, incremental second run, both runs restore with every ref + `git fsck`) |
| `60`–`64` | Bro Space | pairing, mailbox staging → ACK, ciphertext on the friend, recall restore (202 → 200), supersede/versioning + remote pruning, unchanged skip, owner controls, instance archive to a peer, recovery kit |
| `70`–`74` | auth / notify | session, CSRF, 415, logout; API tokens (`read_only`, `remote_exec`, `authorize_keys`); failure webhook + success ping (receiver service `webhook`); authorize-key with a real SSH login; MCP `tools/list` per permission |
| `80`–`90` | v0.8 features | archive integrity checks (streaming self-test, S3 checksum + size, remote sha256), Prometheus `/api/metrics` with a `read_only` token, per-backup bandwidth limit, smart (GFS) version retention, linked copies (trigger, restore), cancel + run time limit, restore records, superseded artifacts, Postgres in-place restore, ops surface (status queue/disk, maintenance pass) |
| `91`–`93` | v0.8 lifecycle / preview / update | post-backup and on-failure commands (documented `LB_*` environment, failing hook keeps the run successful, cancel skips on-failure), retention preview (count/GFS/off overrides, invalid 400, read-only GET, S3 listing, a run matching the predicted deletion set), update-check surface with `DISABLE_UPDATE_CHECK` (version/status/metrics, session-only) |
| `94`–`96` | deduplicated storage | local path versioned (`enableDedup`) with `.lazybackup-chunks/{packs,index}`, chunk reuse across runs, both versions restore and download is a valid `.tar.gz`; deduplicated PostgreSQL dump with shared chunks and older-version restore; version retention (keep 2) + chunk GC (files backdated past the 1 h grace) pruning manifests/dead packs while kept versions restore; encrypted SSH and S3 destinations (age packs/indexes, out-of-band decrypted S3 download); Bro Space mailbox delivery progress, ciphertext on the peer, 3 incremental objects on a second run, whole-pack recall restore (202 `X of Y packs` → 200) |
| `98` | LazyBro client | real LazyBro from `bro/` paired to lb; plain versioned mailbox backup stays `waiting` while LazyBro is stopped → sync → `stored`, age ciphertext on LazyBro, recall restore (202 → 200) byte for byte; dedup to LazyBro: waiting progress, 3 incremental objects on a small change, version retention (keep 2) prunes the oldest manifest on LazyBro after sync while kept runs' packs stay, both kept versions restore after whole-pack recalls (202 `X of Y packs` → 200) |
| `99` | dedup UI (real browser) | headless Chromium via the Playwright service: `/backups/new` dedup checkbox + hint, local/SSH mirror hint, checking dedup hides and forces off `#deleteExtraneous`, instance source disables dedup with the "Not available…" text; edit form saves dedup on a path backup (`enableDedup: true`, `deleteExtraneous: false`); backup detail shows `Storage: Deduplicated (chunks)`; history detail of a waiting dedup Bro run shows `N of M files delivered` (M ≥ 3) then `Stored on <friend>'s LazyBro.` after LazyBro syncs and the page reloads |
| `102`–`111` | deduplicated streaming | incremental path dedup from local/GNU and BusyBox-find servers (full-tar stream fallback, `Full source tar:` line, byte-exact restore); incremental S3 prefix source (no temp dirs, catalog reuse, S3 restore); deduplicated path/Git/single-file restores onto SSH hosts (stream: tar over SSH, sibling temp dir + rename, merge in place, host without rsync); S3/SSH pack-index cache (`Index cache:` lines, cached restore planning, cache removed with the config); dedup-aware disk preflight (fake 1 PiB history) and its abort rule (`Not enough disk space to start this run:` before pre-backup commands for a staged S3 archive, a local archive destination and an archive linked copy; the same config with dedup streams and runs); BusyBox-tar full-tar fallback with a hard link and a non-UTF-8 name, single-file source; deduplicated Docker volume (local + `ssh-docker`), SQLite (local + `ssh-a`), MariaDB/MySQL and PostgreSQL restores byte/row-exact; downloads of deduplicated volume/SQLite/encrypted (`.age`, decrypted out of band) backups matching manifest `contentSha256`/`rawSize`; linked copies of a dedup parent (dedup copy streamed, plain copy staged) restoring byte-exact; chunk GC manifest cache on versioned S3/SSH destinations (`manifests read: 1 downloaded …, N from cache`, retention prunes the deleted version's entry, a corrupted entry is re-read, byte-exact restore). Every landing/restore/download/copy asserts the exact `Deduplicated …: streaming|staging …` line for the running image (`src/lib/dedup-modes.ts`: `auto` vs `DEDUP_ARCHIVE_STAGING=stream`) |
| `112`–`116` | dedup verify / repair | local, age-encrypted S3 and SSH destinations: quick check blind to a same-size pack byte flip, deep check detects corrupt/deleted packs and truncated `.idx.age` (`problems`, affected `artifactDamage` rows only), one `backup.verify_failed` webhook, damaged restore fails cleanly without a target, repair retires packs/indexes and salvages chunks, a new backup re-uploads, healed runs restore byte-for-byte, a run whose data is gone stays `Damaged`; `read_only` quick verify 200/deep+repair 403; real-browser Verify dialog problems + Repair confirmation + History `Damaged` badge/alert |
| `117`–`121` | Bro Space verify / repair | deduplicated backups on a friend's disk: LB↔LB mailbox deep/quick checks stay `waiting` until the friend syncs, a same-size pack byte flip on `lb-peer` (`peer-pack-corrupt`, only affected runs marked) and deleted pack+index (quick check, re-uploaded index from the catalog, forgotten pack) are repaired and healed by a new backup with markers cleared and a byte-exact restore; direct transport (synchronous check without waiting, direct pack/index delete, direct restore); real LazyBro (deep stays `waiting` while stopped, cancel a waiting check drops pending work, corruption on its disk detected/repaired/healed, whole-pack recall restore); a `waiting` verification and its pending checks survive an `lb` container restart and finish OK when `lb-peer` syncs |
| `122`–`129` | fidelity / selective restore / restore tests | `122`: MariaDB scheduled `EVENT` dumped+restored and one `GRANT EVENT` warning for a user without EVENT; `restore.failed` webhook once with `restoreId`/`restoreTarget` while a pre-job 400 stays silent. `123`: browse/list/search/download/selective restore for local tree, SSH tree, S3 tree (0644/0755), local dedup, S3 dedup+encrypted and encrypted archive (bytes/modes/owners, untouched neighbours, root/parent mode+mtime). `124`: selective Docker volume restore keeps an existing 999:999 0700 root, parents/neighbours and file permissions; Bro Space dedup listing/download/restore answer 202 `waiting` and succeed after the recall. `125`: traversal/absolute/symlink-escape rejection in local+SSH trees without leaking outside files; `read_only` 403 on listing/download. `126`: real-browser Browse files → folder → search → select → restore. `127`: restore tests `ok` for PostgreSQL, MariaDB, SQLite, Docker volume, path tree, dedup path and Git with sources intact, temp/container cleanup and the Prometheus success metric. `128`: corrupt artifact → `failed` + one `backup.restore_test_failed` per streak (ok resets, later failure alerts again); failed/cancelled DB restore tests clean up containers and temp entries, cancel stays silent. `129`: no Docker → `unavailable` without a webhook |
| `130`–`136` | reliability (upgrade, scheduler, kills) | Private instances (`lb-rel-*` compose services behind the `reliability` profile, own data/backups/source volumes; `bin/lbt down` activates the profile to remove them). `130`: upgrade from the published image (`LBT_UPGRADE_FROM_IMAGE`, default `ghcr.io/ceneka/lazybackup:v0.9.1`) to the image under test on the same volume — password/session/token, field-by-field config GET comparison with defaults for new fields, pre-migration snapshot contract (version change, and a forced `schemaAppVersion` rollback), old/new restores (path, dedup, encrypted S3 dedup, PostgreSQL checksum, Git refs), dedup catalog v2 reset once then incremental, file browse of an old run, deep verify and restore tests `ok`, no snapshot on plain restart, database contents v0.9.1 left in a run log removed. `131`: real cron — `* * * * *` fires once per minute with deterministic jitter, destination edit and disable apply on the next tick, a daily HH:MM schedule in `Asia/Kolkata` fires at that local wall-clock minute. `132`: failed scheduled run stays `failed`/`retryState=scheduled` with ~5 min `retryAt` and no webhook, survives a restart (accelerated `retry_at` in stopped SQLite), succeeds after destination repair → `recovered`; second config exhausts its retry → one failure webhook (`retryAttempts=1`). `133`: startup catch-up enabled runs the missed minute once after ~30 s; disabled does not run it (two instances in parallel). `134`: SIGKILL (`docker kill`) mid deduplicated S3 backup (bandwidth-limited), mid non-dedup local SQLite backup (`.partial`), and mid streamed deduplicated restore (restore row failed, `restore.failed` once, next runs/restores, deep verify, stale temp/partial sweep, no stale lock; the interrupted restore's temp dir is gone after the restart). `135`: opt-in scheduler tick after ~15 min runs a deep verify and a restore test with `triggeredBy=schedule` on two configs (run with `LBT_SCHEDULED_CHECKS=1`; A13 records the same-config wait). `136`: a backup finishing while its own restore test runs skips retention (log line, both versions kept) and the next backup applies it (older versions pruned/flagged) |
| `140`–`147` | DR / passkeys / ACL / MySQL 8 / UI / selective metadata | `140`: full recovery-kit DR drill on dedicated `lb-dr` + real `lazybro-dr` (encrypted path backup + passphrase-wrapped instance backup delivered to LazyBro; destroy `lb-dr` with its data volume; `/api/recovery` rejects invalid kit, imports the real kit, waits for inventory, fetches the archive, rejects a wrong passphrase without changes, stages the right one, restart applies it; old password, configs, age/SSH keys, history and friend are back; the pre-disaster encrypted backup restores byte-for-byte; non-fresh instances refuse the kit). `142`: manual DR from a History-downloaded instance archive (age CLI + tar unpack, replace a fresh instance's database, real app boots and restores an encrypted dedup S3 backup; also documents the SQLite `-wal`/`-shm` docs gap A11). `143`: Chromium virtual-authenticator passkeys on `lb-passkey` through a secure `http://localhost:3000` proxy (`AUTH_PUBLIC_URL` rpID/origin): register, logout + passkey login, passkey-only lock (password removed), passkey step-up to mint an API token, refusal to delete the last passkey without a password, delete after restoring one, anonymous API 401. `144`: real POSIX ACLs + xattrs survive `preserveMetadata` server→local→server and server→server direct (hard links, owners, sparse files and the Validate probe checked too), and a selective restore keeps them. `145`: MySQL 8.0 native dump/restore with EVENT, routine, trigger and view; in-place restore and restore to another database; restore test `ok` (temporary `mysql:8.0` container, 2 tables/20 rows); corrupt dump → failed restore; MySQL 8 default `caching_sha2_password` user (B6). `146`: password-only server transfer refusal, `convert-to-key` clears the stored password, real SSH login with the new vault key and a working backup; wrong stored password fails cleanly keeping credentials and authorized_keys. `147`: real-browser first-run password setup, server form (+ Test connection), backup form, Run now with live log, History row, restore confirmation dialog, Restore test dialog showing passed, Settings save; no console/page errors or 5xx; mobile-width pass over all navbar pages with no horizontal overflow. |
| `150`–`155` | data safety | Faults that used to lose data; every file asserts restored bytes. `150`: an emptied source (local, SSH, SSH without rsync, S3, Docker volume, linked-copy parent) fails, alerts once and leaves versions and mirrors alone; `allowEmptySource` by REST and MCP. `151`: folder copies: odd paths in every direction, servers without rsync (excludes, planted symlinks), restores that repair same-size/same-mtime damage, destination inside the source, single-file sources, files deleted during a mirror run, symlinked source and self-named exclude with encryption. `152` (own instance `lb-rel-safety`): SIGKILL during a scheduled and a manual run, failed runs and version slots, versioned → dedup → mirror on one destination, an S3 key that may not delete, file retention, lost chunk packs, root-only `lost+found`, an alert delivered once after an outage (waits for the 5-minute alert check). `153`: Bro Space: friend offline during retention, own folder emptied, re-pairing. `154`: databases: missing SQLite source, cancelled PostgreSQL restores, deduplicated MariaDB with events/triggers/routines, MySQL with GTIDs, partitioned PostgreSQL, SQLite owner/mode over SSH. `155`: S3 folder deletions, unchanged upload whose object is gone, damaged Git mirror cache, backslash names/read-only folders/absolute symlinks, instance restored by hand (paused schedules, `acceptChangedArtifact`; reuses `lb-rel-safety`). Shared helpers in `src/lib/data-safety.ts` |
| `160`–`162` | edge cases | `160`: backups whose destinations overlap (same bucket through two profiles, one inside another), a source with only skipped symlinks, a timezone change under version retention. `161`: recovery key added or active key rotated between runs, older runs after an unchanged-upload skip or a replaced S3 tree. `162`: restores that meet an unexpected target (PostgreSQL with newer objects, a symlink where a folder was, another Git mirror), large uids, volume excludes, a deleted remote branch, an encrypted deduplicated linked copy after losing its parent |
| `170`–`172` | backup list, chosen folders, warnings | `170`: a folder backup that stores only the chosen folders (plain, deduplicated, encrypted), next to a folder its SSH user cannot read; a missing one fails before the destination changes. `171`: the Backups page in a real browser: grouping, rows, remembered choice, Browse files on the backup page, link from a replaced run. `172`: bars of the last runs in cards and rows, and successful runs with warnings. Set `LBT_UI_SHOTS_DIR` to save the screenshots of `171` |
| `188`–`195` | A tier (bulk, recovery, stored runs, DB restore, alerts, reset/compose, source switch/first-run, stop containers) | `188`: bulk Docker volume backups on ssh-docker/dind and PostgreSQL/MariaDB databases found through `database/list`, each run and restored byte/checksum-exact; one invalid item creates nothing; browser selects several local volumes with the `Backed up by` badge and saves. `189`: dedicated `lb-dr` rebuilds from an instance archive on S3, over SSH and via a >20 MB browser upload; wrong passphrase stages nothing; old password, keys, configs, history and encrypted backup work; schedules paused. `190`: after deleting history rows, scan/import for dedup, encrypted archive and plain tree on local, SSH and S3 (`stored-runs`), restore byte-exact, second scan/import adds nothing; next run + keep-2 retention + chunk GC keep imported versions restorable. `191`: PostgreSQL/MariaDB restore to throwaway dind containers with new user/password and missing database created via `databaseTarget`/`createDatabase`; checksums match, missing role error text, corrupt dump creates nothing, password never exposed (targets are throwaway dind containers via docker client mode). `192`: webhook + new `smtp` sink channels, `serverName`/`url`/`instanceName`, broken/slow channel not blocking, `backup.warning` (main opt-in), per-backup ping retried after 500, real test-button reasons, SMTP password absent from API/logs/export. `193`: `bun reset-password.js` in a running dedicated instance refuses without yes, resets and invalidates the old session; `docker compose config` resolves loopback bind + `./lazybackup-ssh` and `BIND_ADDRESS`. `194`: source switch clears commands/excludes/allowEmptySource (unrelated PUT keeps them), S3 LAN checkbox on `lb-lan` without `ALLOW_PRIVATE_S3_ENDPOINTS` (loopback refused, UI too), failed run page opens Run log and Run again succeeds. `195`: A2 stop containers with dind throwaway apps/volumes: SSH volume stop/start + restore, failing destination/cancel/timeout leave it running, shared holds, `docker kill` of `lb` + restart recovery, AutoRemove refusal, SSH host brief/outage at end (`backup.containers_not_started` webhook) |

Group helpers live in `src/lib/<group>.ts` (dedup helpers in `src/lib/dedup.ts`; recovery service lifecycle/API helpers in `src/lib/recovery.ts`).

### Known LazyBackup bugs (skipped tests)

Full list with causes, fixes and behaviours that need a decision:
[KNOWN_ISSUES.md](./KNOWN_ISSUES.md).

Tests marked `test.skip` with a `// LB-BUG:` comment assert the correct
behaviour and should be re-enabled once the bug is fixed. B2 (instance
download), B3 (dot-segment destinations), A1 (superseded artifacts), A5
(instance passphrase at save), A6 (Postgres in-place restore) and A10 (LAN
webhook hostnames) are fixed in `feat/0.8-reliability` and their tests are
enabled again. B10–B16 (`160`–`162`) were found and fixed after v0.11.0, so those
seven scenarios fail against v0.11.0 and older.

| Test | Bug |
|---|---|
| — | B4 (`read_only` `…/test` exception names POST while the route is GET) is asserted as today's behaviour, not skipped |

## GitHub Actions

`.github/workflows/e2e.yml` builds the images once and runs six shards, each on
its own runner with a complete environment. The `result` job writes the totals
on the run page. Each shard uploads its JUnit report, compose logs, screenshots
of UI failures and the tested revision.

A seventh shard, `scheduled`, runs the scenarios that wait for real timers. It
is on for the nightly run and for releases, and optional for manual runs
(`scheduled_checks`).

Triggers: nightly against LazyBackup `main`, manual dispatch (repo, ref,
published image, scenario filter), `repository_dispatch` (`lazybackup-e2e`) and
`workflow_call`, which is how LazyBackup runs it on every release:

```yaml
jobs:
  e2e:
    uses: Ceneka/lb-test-suite/.github/workflows/e2e.yml@main
    with:
      lazybackup_ref: ${{ github.sha }}
      scheduled_checks: true
```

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

## License

[MIT](./LICENSE)
