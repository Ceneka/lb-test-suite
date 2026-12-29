# Known issues

LazyBackup issues found by this suite. Originally verified against
`feat/lazybro-tauri-desktop` @ `26bc653` (2026-12-08); the fixed items below
were re-verified against `feat/0.8-reliability` @ `986d1c4` (2026-12-13).
Paths are relative to the LazyBackup repo.

- **Bugs** have a skipped test (`test.skip` + `// LB-BUG:`) that asserts the
  correct behaviour while the bug is open. Re-enable it when the fix lands.
  Fixed bugs stay listed with a `— FIXED` heading for the record.
- **Needs attention** items work as coded, but the behaviour is surprising or
  risky enough to need a decision. Tests assert today's behaviour, so a
  change in LazyBackup means updating them.

## Bugs

### B1. Native database dumps from this host hang forever — FIXED

- **Status:** fixed in `b745d98` (v0.8). `pipeDumpToGzip` now creates the
  write-stream `finished()` promise before awaiting the dump/gzip children, so
  a `'finish'` that already fired is not missed. The local Postgres and MariaDB
  cases in `tests/42-db-postgres.test.ts` / `tests/43-db-mariadb.test.ts` are
  re-enabled and pass (verified against `dd992e5`, 2026-12-12).
- **Severity:** high. A scheduled backup silently never finishes.
- **Scope:** `sourceKind=local` + `sourceType=database` + `dbClient=native`
  for Postgres, MySQL and MariaDB. SQLite, server sources and `docker exec`
  are not affected, because they gzip in the shell.
- **What happened:** the run stayed `running` forever with no error and no
  artifact. The `.sql.gz` was left in `/tmp/lazybackup-db-*` and never reached
  the destination.
- **Cause:** `src/lib/database/index.ts:836-841` (`pipeDumpToGzip`) awaited both
  children first and only then attached `out.on('finish')`. When the write
  stream had already finished by then, the promise never resolved.
- **Fix:** create the `finish` promise before `Promise.all`, or use
  `stream/promises` (`pipeline` / `finished`).
- **Minimal repro:** with Bun 1.4.4 this hangs within a few iterations.
  ```ts
  const dump = spawn('sh', ['-c', 'printf "hello\\n"'], { stdio: ['ignore', 'pipe', 'pipe'] })
  const gzip = spawn('gzip', ['-c'], { stdio: ['pipe', 'pipe', 'pipe'] })
  const out = createWriteStream(`/tmp/out-${i}.gz`)
  dump.stdout!.pipe(gzip.stdin!); gzip.stdout!.pipe(out)
  await Promise.all([wait(dump), wait(gzip)])
  await new Promise<void>((res, rej) => { out.on('finish', res); out.on('error', rej); out.end() })
  ```
- **Tests:** the "local source" cases in `tests/42-db-postgres.test.ts` and
  `tests/43-db-mariadb.test.ts`.

### B2. Instance meta-backups cannot be downloaded — FIXED

- **Status:** fixed in v0.8 (`feat/0.8-reliability` @ `986d1c4`).
  `canDownloadBackup` (`src/lib/backup/restore-eligibility.ts`) now has its own
  source-type gate that includes `lazybackup_instance`; restore stays manual,
  download does not depend on it. Verified by the re-enabled download case in
  `tests/52-instance.test.ts` (bytes start with `age-encryption.org/v1` and the
  filename is `*.tar.gz.age`).
- **Severity:** high for disaster recovery. This is the one archive you need
  when the instance is gone.
- **What happened:** `GET /api/history/:id/download` returned
  `400 {"error":"This artifact cannot be downloaded"}`, and the History
  download button was hidden. The archive could only be recovered by reading
  the volume or fetching it from S3 or the peer by hand.
- **Cause:** `canDownloadBackup = canRestoreBackup`
  (`src/lib/backup/restore-eligibility.ts:69`), and `lazybackup_instance` is
  not a restorable source type (`:13-16`).
- **Fix:** give download its own gate that also allows `lazybackup_instance`.
- **Test:** `tests/52-instance.test.ts` (download case, no longer skipped).

### B3. Duplicate-destination guard does not collapse `.` / `..` — FIXED

- **Status:** fixed in v0.8 (`feat/0.8-reliability` @ `986d1c4`). The
  uniqueness key is now built from `destinationCompareKey` /
  `collapsePathForCompare` (`src/lib/backup/destination.ts`), which collapses
  empty, `.` and `..` segments for local, remote and S3/peer destinations.
  Verified by the re-enabled test in `tests/16-api-guards.test.ts`:
  `/backups/x`, `/backups/./x`, `/backups/x/.` and `/backups/a/../x` all answer
  409.
- **Severity:** medium. Two configs could write into the same folder: files get
  mixed and both histories report the same `artifactPath`.
- **What happened:** `/backups/x`, `/backups/./x`, `/backups/x/.` and
  `/backups/a/../x` were all accepted (201) as different destinations.
- **Cause:** `resolveLocalBackupPath` (`src/lib/backup/destination.ts:22`)
  expanded only `~`, relative paths and trailing slashes, and the uniqueness
  key (`:137`) was built from it. At run time `local-paths.ts:15` used
  `path.resolve`, which does collapse the segments.
- **Fix:** normalize with `path.posix.normalize` / `path.resolve` inside
  `resolveLocalBackupPath`.
- **Test:** `tests/16-api-guards.test.ts` (dot-segment case, no longer skipped).

### B4. The `read_only` exception for `…/test` names the wrong method

- **Severity:** low. Docs and code disagree; nothing is exposed.
- **What happens:** `src/lib/auth/permissions.ts` and `AGENTS.md` describe
  `POST /api/servers/:id/test` and `POST /api/s3-profiles/:id/test` as the
  allowed writes for `read_only` tokens. Since v0.8 the server route really
  exports `POST` (it answers 200), but the S3 and Git routes still export only
  `GET` (`src/app/api/s3-profiles/[id]/test/route.ts`), so a POST passes the
  gate and then gets Next's empty 405. The GET works for `read_only` either
  way.
- **Fix:** make the S3/Git routes POST too (like the server route), or drop the
  exceptions and fix `AGENTS.md`.
- **Test:** `tests/71-api-tokens.test.ts` asserts the current GET/405
  behaviour (server POST 200, S3 POST 405).

### B5. After-run verification could fail as "backup kept running" — FIXED

- **Cause:** history times have one-second precision, so a run that started and
  ended in the same second as the check counted as active in all three retries,
  and real remaining damage ended as `failed` instead of `problems`.
- **Fix:** retries start in the next second (`waitForBackupIdle` in
  `src/lib/backup/verify-runs.ts`).
- **Test:** `tests/112-dedup-verify-local.test.ts` (second case).

### B6. MySQL 8 default `caching_sha2_password` users fail in the test image's MariaDB client — FIXED

- **Status:** fixed in `env/images/lb/Dockerfile` by adding `mariadb-connector-c`, which carries the plugin. The case in `tests/145-mysql8.test.ts` is enabled and passes. LazyBackup's docs name the package.

- **Severity:** medium for the test environment and custom images; the product
  itself only shells out to the client binaries. The official LazyBackup image
  deliberately ships no DB clients (`docs/install.md`), and the suite's derived
  image (`env/images/lb/Dockerfile`) adds Alpine's `mariadb-client` (11.8),
  whose `mysql`/`mysqldump` symlinks fail to load MySQL 8's default auth plugin.
- **What happened:** connecting to the MySQL 8.0.46 compose service with a
  default-auth user failed with: `ERROR 1045 (28000): Plugin
  caching_sha2_password could not be loaded: Error loading shared library
  /usr/lib/mariadb/plugin/caching_sha2_password.so: No such file or directory`
  (`src/lib/database/index.ts:134-143` calls `mysqldump`/`mysql`). A user
  created with `IDENTIFIED WITH mysql_native_password` works and is used by the
  rest of `tests/145-mysql8.test.ts`.
- **Scope:** `dbEngine=mysql` with `dbClient=native` using a MySQL 8 server
  whose user uses the default auth plugin, when the LazyBackup host has only
  Alpine's MariaDB client. A custom image with Oracle's `mysql-client` (or an
  SSH source host with a compatible client) is unaffected.
- **Fix:** in the test fixture image (`env/images/lb/Dockerfile`) install a
  MySQL client that ships `caching_sha2_password` (Oracle `mysql-client` or the
  MariaDB plugin package), or keep creating MySQL 8 test users with
  `mysql_native_password` (what the main 145 test does); optionally document
  the client requirement for MySQL 8 default-auth users.
- **Test:** the `MySQL 8 default caching_sha2_password user can be
  dumped` case in `tests/145-mysql8.test.ts` asserts the expected behaviour.

### B7. A SIGKILLed streamed path restore leaves an orphan sibling temp dir — FIXED

- **Status:** fixed in LazyBackup #119 for targets on this host: startup removes the temp dir of each interrupted restore. A target on another server can still keep it.

- **Severity:** medium (disk clutter / confusing leftovers next to the restore
  target). The restore itself is safe: a retry creates a new temp dir and
  commits normally, and the failed row is recorded with the interrupted
  message.
- **What happens:** when a SIGKILL (`docker kill`) interrupts a restore that
  streams a deduplicated path archive to a missing target, the extraction dir
  `.<target>.lazybackup-restore-XXXXXX` created next to the target survives
  forever. Startup and the maintenance pass only sweep `os.tmpdir()` entries
  named `lazybackup-*` (older than 1 h) and `.partial` files under
  `BACKUP_STORAGE_PATH`; the target's parent directory is never touched.
- **Cause:** `src/lib/backup/path-stream-restore.ts:860` creates the sibling dir
  with `fs.mkdtemp(path.join(parent, siblingTempName(target)))` and cleans it
  only in the in-process `finally` (`:881` / `:1047`), which never runs on
  SIGKILL. `markInterruptedRestoreRuns` (`src/lib/backup/restore-runs.ts:488`)
  only marks the row failed and fires `restore.failed`; `sweepStaleAppTemps`
  (`src/lib/maintenance/temp-sweep.ts:163`) never looks at restore targets.
- **Suggested fix:** at startup (in or next to `markInterruptedRestoreRuns`,
  where the interrupted rows and their `target_summary` are at hand) and in
  the daily maintenance pass, remove stale `.<basename>.lazybackup-restore-*`
  directories next to each interrupted path restore's target parent, skipping
  symlinks and only entries older than the 1 h sweep grace (or any at startup,
  when no restore can be running in this process yet).
- **Test:** `tests/134-sigkill-cuts.test.ts` asserts the temp dir is gone after the restart.

### B9. Native local database dumps log the whole SQL dump and raw gzip bytes — FIXED

- **Status:** fixed in LazyBackup #119; startup also removes what older versions left in run logs (`tests/130-upgrade.test.ts`).

- **Severity:** high for large databases / log readability. The backup itself
  succeeds and restores correctly, but the run log contains the complete SQL
  dump text followed by the binary gzip stream. SQLite/API text handling stops
  at the first NUL byte in the gzip data, so anything appended after it
  (e.g. the `Retention skipped: a restore test is reading this backup; …` line
  on a backup that finishes during its restore test) is invisible through the
  API/UI, and the process buffers the entire dump and archive in memory
  instead of streaming.
- **What happened:** a 3000-row PostgreSQL native dump on the LazyBackup host
  (`sourceKind=local`, `dbClient=native`) produced a logOutput with the full
  `CREATE TABLE`/`COPY` dump text and gzip bytes at the end. `SELECT
  instr(log_output, 'Retention skipped')` was 382841, while the API returned
  length 293078 ending at the first NUL; the restore test's retention-skip
  line was unreachable. A run with a small local database dump shows the same
  raw gzip magic (`\x1f\x8b`) at the end of its log.
- **Cause:** `src/lib/database/index.ts:1291-1307` pipes `dump.stdout` into
  `gzip.stdin` and `gzip.stdout` into the inspector/file, but then calls
  `collectStd(dump)` and `collectStd(gzip)` (`:1300-1301`). `collectStd`
  (`:1235-1251`) attaches `data` listeners to both children's stdout,
  buffering their entire binary/text streams and concatenating them into
  `stdout` (`:1307`), which `executeBackup` appends under `--- dump stdout ---`.
- **Suggested fix:** never collect the stdout of processes whose stdout is
  the data being piped (`pipeDumpToGzip`); collect only stderr (or make
  `collectStd` take `{ collectStdout: false }`). `dump`/`gzip` errors already
  arrive on stderr and via exit codes, so `stdout` can stay empty for this
  path. (SQLite/remote streaming paths with a shell redirect are unaffected.)
- **Test:** `tests/136-retention-restore-test.test.ts` (a second test
  checks no dump SQL/raw bytes in a local native log; the main retention test
  uses the server-source streaming path to verify the skip line).

### B10. Two S3 profiles (or servers) for the same storage are treated as different destinations — FIXED

- **Status:** fixed after v0.11.0, found on v0.11.0 (2026-12-29). `tests/160-destination-overlap.test.ts` (a).
- **Severity:** high. A successful backup disappears without a warning.
- **What happens:** the duplicate-destination guard compares the profile id, not
  endpoint + bucket (`src/lib/backup/destination.ts:217-219`). Two backups can
  share one versioned prefix, and the retention of one deletes the versions of
  the other (`src/lib/backup/retention-apply.ts:108`). The deleted run still
  reads as a success. Two server entries for one host use the same rule (read
  in the code, not tested).

### B11. A mirror with deletes wipes another backup stored inside its destination — FIXED

- **Status:** fixed after v0.11.0, found on v0.11.0. `tests/160-destination-overlap.test.ts` (b).
- **Severity:** high. Same silent loss as B10.
- **What happens:** nested destinations only get a warning in the form.
  `deleteExtraneous` protects this backup's own runs
  (`src/lib/backup/mirror-protection.ts:105`), so it deletes `<x>/db` when
  another backup lives there.

### B12. A source with only skipped symlinks passes the empty-source guard — FIXED

- **Status:** fixed after v0.11.0, found on v0.11.0. `tests/160-destination-overlap.test.ts` (c).
- **Severity:** high with `deleteExtraneous`: the mirror ends up empty and the
  run is a success.
- **What happens:** the guard counts any symlink as content
  (`src/lib/backup/empty-source-guard.ts:84`), but rsync `--safe-links` skips
  links that point outside the source.

### B13. Moving the timezone west makes retention delete the newest versions — FIXED

- **Status:** fixed after v0.11.0, found on v0.11.0. `tests/160-destination-overlap.test.ts` (d).
- **Severity:** medium. Needs a timezone change; lasts as many hours as the shift.
- **What happens:** versions are ordered by folder name, in local time
  (`src/lib/backup/version-dirs.ts:181-186`). New folders sort before older
  ones, and only the one just written is protected.

### B14. A new recovery key does not open unchanged backups for up to 7 days — FIXED

- **Status:** fixed after v0.11.0, found on v0.11.0. `tests/161-key-and-skip.test.ts` (a).
- **Severity:** high for disaster recovery.
- **What happens:** the unchanged-upload skip compares content, not recipients
  (`src/lib/backup/unchanged-skip.ts:106-146`). After adding a recovery
  recipient, the next run succeeds but reuses the old object, which the new key
  cannot decrypt.

### B15. Docker volume restore changes owners with a uid or gid above 16777215 — FIXED

- **Status:** fixed after v0.11.0, found on v0.11.0. `tests/162-restore-shapes.test.ts` (b).
- **Severity:** medium. Common ids in OpenShift and Active Directory setups.
- **What happens:** the archive is right, but BusyBox tar keeps only the low 24
  bits when extracting (`src/lib/docker/volumes.ts:228`): 1000660000 comes back
  as 10804256.

### B16. Restoring a Git mirror over another one mixes their refs — FIXED

- **Status:** fixed after v0.11.0, found on v0.11.0. `tests/162-restore-shapes.test.ts` (e).
- **Severity:** medium. The restore succeeds but branches point at the other run.
- **What happens:** the archive is extracted over the existing `mirror.git`
  (`src/lib/backup/index.ts:7088-7095`), and leftover loose refs win over the
  restored `packed-refs`.

## Needs attention

### A13. A tick due for verify and restore test on the same config starts only the verify (hourly delay)

- **Status:** by design. Both jobs would read the same backup, so the restore test waits for the next hourly tick; it is not lost.
- **Severity:** medium. The scheduled restore test is not lost, but it is
  silently skipped until the next verify-scheduler tick (one hour later);
  nothing in the UI/Status says why. A config configured for both weekly
  verify and a restore-test interval can therefore drift out of its restore
  test interval by hours.
- **What happened:** on a config with `dedupVerifyIntervalDays: 1`,
  `dedupDeepVerifyIntervalDays: 1` and `restoreTestIntervalDays: 1` (plus a
  successful run), the first scheduler tick created the deep verify row
  (`kind=verify, status=ok, triggered_by=schedule`) but no `restore_test` row
  at all in 17 minutes. A second config of the same tick only covered restore
  tests when it was a different config id.
- **Cause:** `runVerifySchedulerTick` (`src/lib/maintenance/verify-scheduler.ts:448-478`)
  starts verify jobs first, then calls `startRestoreTestJob` for the restore
  plan. Both jobs for one config share the single per-config slot in the
  verify-job registry (`reserveEntry`, `src/lib/backup/verify-runs.ts:240-249`),
  so the restore test throws `VerifyAlreadyRunningError`; the scheduler's
  dependency wrapper (`verify-scheduler.ts:342-345`) maps every
  `VerifyJobError` to `'skipped'`, dropping it silently until the hourly tick.
- **Suggested fix:** do not silently skip when the conflict is with the verify
  job started by this same tick: keep the started verify handle's `done`
  promise and start the restore test after it settles (or return a `busy`
  result and schedule a short retry rather than waiting for the next hourly
  tick). If read-only verify and restore tests are safe to overlap, the
  registry could allow that pair explicitly.
- **Test:** `tests/135-scheduled-checks.test.ts` (opt-in, ~15 min) covers both
  scheduled jobs on separate configs; the same-config collision was observed
  while developing it and is recorded here.

### A1. Restoring an old run can return another run's data — FIXED

- **Status:** fixed in v0.8 (`feat/0.8-reliability` @ `986d1c4`).
  `markSupersededArtifacts` (`src/lib/backup/artifact-retention.ts`) runs after
  a success row is written and flags older rows of the same config with the
  same `artifactPath` as `artifactRemoved` with reason
  `Replaced by a newer run`; restore and download refuse them instead of
  serving the newest bytes. Unchanged-skip runs are exempt (the object was
  reused). Verified by `tests/87-superseded-artifacts.test.ts`: two runs of a
  non-versioned Docker-volume config, first row `artifactRemoved`, its
  restore/download answer 400 with the reason, the newest run restores
  byte-identically.
- **Scope:** archive-type backups (database dump, Docker volume, git mirror,
  encrypted path) **without versioning** to a local or SSH destination.
- **What happened:** the artifact name is fixed per config (`<db>.sql.gz`,
  `<volume>.tar.gz`, …), so every run overwrote the previous file. Restoring
  last week's history entry silently restored today's content. Bro Space
  marked superseded runs; local and SSH destinations did not.
- **Fix:** mark older runs as superseded, as the peer path does.

### A2. Age-based file retention never keeps more than one dump or volume

- **What happens:** `cleanupOldFiles` only looks at top-level
  `.tar.gz` / `.sql.gz` / `.sqlite.gz` files. A non-versioned dump or volume
  config overwrites its fixed artifact name on every run, so "keep 30 days"
  effectively means "keep the last run". A bad dump replaces the last good
  one. Only instance archives, which carry a timestamp, get real age-based
  retention. (A1 is fixed — old rows are no longer restorable — but there is
  still no earlier file to keep.)
- **Test:** `tests/13-file-retention.test.ts` uses instance archives for this
  reason.

### A3. Unencrypted path backups to S3 lose modes, symlinks and empty dirs

- **What happens:** objects are uploaded one by one
  (`src/lib/s3/index.ts`, `uploadDirectory` / `listLocalFilesForS3Upload`).
  - **Permissions:** every file comes back as `0600` on restore
    (`downloadFile`).
  - **Symlinks:** not uploaded at all. The log only warns.
  - **Empty directories:** disappear.
- **Example:** restoring a web root or a directory of scripts this way leaves
  it broken.
- **Encrypted backups are not affected:** they upload a single
  `.tar.gz.age`, and the restore matches exactly.
- **Options:** store POSIX metadata (object metadata or a manifest), or offer
  "archive mode" for unencrypted S3 too. At minimum, document the limitation
  in the UI.
- **Test:** `tests/30-path-s3.test.ts` asserts the current behaviour.

### A4. Logout does not invalidate the session server-side

- **What happens:** `POST /api/auth/logout` only clears the cookie
  (`src/app/api/auth/logout/route.ts`). A copied `lb_session` value stays
  valid until it expires (30 days, sliding) or the password changes, which
  bumps `sessionEpoch`.
- **Options:** keep a per-session id or revocation list, or offer "log out
  everywhere" that bumps `sessionEpoch`.
- **Test:** `tests/70-auth-session.test.ts`.

### A5. Instance passphrase is validated differently depending on the destination — FIXED

- **Status:** fixed in v0.8 (`feat/0.8-reliability` @ `986d1c4`). The create
  and update schema (`src/lib/backup/schema.ts`) calls
  `instanceBackupNeedsPassphrase`, the same predicate the runner uses, and
  rejects with the shared
  `Instance backups require an archive passphrase unless the destination is
  local and under BACKUP_STORAGE_PATH` message. Verified by
  `tests/52-instance.test.ts` (S3 and SSH destinations: 400 without
  a passphrase, 201 with one; a local destination under `/backups` still needs
  none) and by the updated server case in `tests/52-instance.test.ts`.
- **What happened:** a peer destination without a passphrase was rejected at
  save time (400). A server or S3 destination without one saved fine, and
  every run then failed with `Instance meta-backup to a non-local destination
  requires a passphrase wrap`.
- **Fix:** apply the same check in the save-time validation for all non-local
  destinations.

### A6. Postgres restore cannot go over existing tables, and dump/server versions must match — FIXED

- **Status:** fixed in v0.8 (`feat/0.8-reliability` @ `986d1c4`). `pg_dump`
  now runs with `--clean --if-exists`, and the restore filters the
  `SET transaction_timeout = …;` line that Postgres 16 rejects. Verified by
  `tests/42-db-postgres.test.ts` (dump head contains `DROP TABLE IF EXISTS`,
  restoring over mutated rows succeeds and yields the dumped checksum) and
  `tests/89-postgres-inplace.test.ts` (dump from a Postgres 16 server with the
  runner's `pg_dump` 18, in-place restore over a non-empty database).
- **No clean restore (was):** the dump was piped to `psql` without
  `--clean --if-exists`, so restoring over a database that still had the
  tables failed and rolled back. MariaDB/MySQL dumps included `DROP TABLE`.
- **Client newer than server (was):** a dump made with `pg_dump` 17 or newer
  starts with `SET transaction_timeout = 0;`, which a Postgres 16 server
  rejected when restoring. The runner image ships `pg_dump` 18.

### A7. S3 connection errors have no context

- **What happens:** with the endpoint down, the run's `errorMessage` is the raw
  SDK error (`getaddrinfo ENOTFOUND`), with no endpoint, bucket or prefix.
  `formatS3ConnectionError` (`src/lib/s3/normalize.ts:40-46`) adds nothing for
  DNS or connection errors.
- **Fix:** wrap the error as `S3 <endpoint>/<bucket>: …`.

### A8. Bro owner controls do not apply to LazyBackup↔LazyBackup mailbox pulls

- **What happens:** `accept_backups=false` and `store_limit_bytes` are enforced
  on `/api/peers/store` (`src/app/api/peers/store/route.ts:119,134`). The
  mailbox sync worker stores pulled artifacts with only the agreed quota
  (`src/lib/peer/sync-worker.ts:215`). This looks intentional, since these are
  LazyBro controls and the UI only shows them for LazyBro peers. However, a
  host owner who pauses a full LazyBackup friend keeps receiving its backups.
- **Decision needed:** either document this as LazyBro-only, or honour the
  switches in the worker.
- **Test:** `tests/63-bro-owner-controls.test.ts` asserts the current
  behaviour.

### A9. No API path to restore from S3 on a fresh instance

- **What happens:** a new instance with the exported vault and the same S3
  profile cannot restore an artifact it did not create, because restore needs
  the original `backup_history` row and its `configSnapshot`. Today's
  disaster-recovery path is: restore the instance meta-backup's SQLite by hand
  (B2 is fixed: the archive is downloadable from History, but it is still not
  restorable through the API), or download the object and decrypt it with
  `age` outside LazyBackup.
- **Options:** "import artifact" or "browse destination" to rebuild history
  from S3, Bro or a path.
- **Test:** `tests/53-dr-s3-vault.test.ts` checks the manual route works
  end to end.

### A10. Webhook URLs cannot use a hostname on a private network — FIXED

- **Status:** fixed in v0.8 (`feat/0.8-reliability` @ `986d1c4`).
  `webhookUrlPolicy` sets `deferHttpNameCheckToResolve` when
  `ALLOW_LAN_WEBHOOKS=true`: a plain-http hostname is accepted at save time and
  the resolved address is checked at delivery. Verified by the
  `http://webhook:8080/…` case in `tests/72-webhooks.test.ts`: the setting is
  stored and a failing run's webhook is delivered to the compose DNS name.
- **What happened:** with `ALLOW_LAN_WEBHOOKS=true`, `http://<hostname>:port`
  was still refused. The URL guard did not resolve names before applying the
  private-network exception, so only literal private IPs or HTTPS worked
  (`src/lib/net/url-guard.ts:217-225,384-433`). Docker or LAN users expect
  `http://ntfy:80` to work.

### A11. Manual instance recovery docs omit SQLite `-wal`/`-shm` sidecars — FIXED

- **Status:** fixed in LazyBackup's `docs/install.md` (Restore an instance by hand).

- **What happens:** `docs/usage.md` step 8 / `docs/features.md` say to download
  the passphrase-wrapped archive and replace the database/import keys. Following
  that literally — stop LazyBackup, copy the unpacked `data.db` over the old
  one, start again — leaves the old `data.db-wal`/`data.db-shm` next to the new
  database. SQLite then opens with the stale WAL and the restored password,
  configs and history are not visible (`authEnabled` was `false` after boot in
  `tests/142-manual-recovery.test.ts`). Removing `data.db-wal` and
  `data.db-shm` before starting makes the restored instance boot correctly and
  restore the dedup+encrypted S3 backup.
- **Fix:** add `rm -f data.db-wal data.db-shm` (or "stop LazyBackup cleanly /
  remove the WAL and SHM files") to the manual recovery instructions, and note
  that `age-vault.json`/`ssh-keys.json` are informational because `data.db`
  already contains `age_keys` and `ssh_keys`.
- **Test:** `tests/142-manual-recovery.test.ts` (sidecars removed; works).

### A12. MySQL 8 dump/restore privileges beyond `EVENT` — FIXED

- **Status:** documented in LazyBackup's `docs/features.md`.

- **What happens:** with a non-root MySQL 8 user that has `ALL` on the
  database, `mysqldump` (MariaDB client) still needs `PROCESS` (tablespaces)
  and `SHOW_ROUTINE` (stored functions/procedures); restoring triggers and
  routines with binary logging enabled fails with `ERROR 1419 ... You do not
  have the SUPER privilege and binary logging is enabled` unless the user has
  `SUPER` or the server sets `log_bin_trust_function_creators=1`. The docs only
  mention the `EVENT` privilege for `SHOW EVENTS`.
- **Fix:** document the required privileges (`EVENT` for events, `PROCESS`,
  `SHOW_ROUTINE`, and `SUPER`/`log_bin_trust_function_creators=1` for restoring
  routines/triggers on MySQL 8 with binary logging).
- **Test:** `tests/145-mysql8.test.ts` grants those privileges to its test user.

