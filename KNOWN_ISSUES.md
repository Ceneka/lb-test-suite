# Known issues

LazyBackup issues found by this suite. Verified against
`feat/lazybro-tauri-desktop` @ `26bc653` (2026-12-08). Paths are relative to
the LazyBackup repo.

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

### B2. Instance meta-backups cannot be downloaded

- **Severity:** high for disaster recovery. This is the one archive you need
  when the instance is gone.
- **What happens:** `GET /api/history/:id/download` returns
  `400 {"error":"This artifact cannot be downloaded"}`, and the History
  download button is hidden (`src/components/history-download-button.tsx:58`).
  The archive can only be recovered by reading the volume or fetching it from
  S3 or the peer by hand.
- **Cause:** `canDownloadBackup = canRestoreBackup`
  (`src/lib/backup/restore-eligibility.ts:69`), and `lazybackup_instance` is
  not a restorable source type (`:13-16`). Restore must stay manual, but
  download should not depend on restore.
- **Fix:** give download its own gate that also allows `lazybackup_instance`.
- **Test:** `tests/52-instance.test.ts` (skipped download case).

### B3. Duplicate-destination guard does not collapse `.` / `..`

- **Severity:** medium. Two configs can write into the same folder: files get
  mixed and both histories report the same `artifactPath`.
- **What happens:** `/backups/x`, `/backups/./x`, `/backups/x/.` and
  `/backups/a/../x` are all accepted (201) as different destinations.
- **Cause:** `resolveLocalBackupPath` (`src/lib/backup/destination.ts:22`)
  expands only `~`, relative paths and trailing slashes, and the uniqueness
  key (`:137`) is built from it. At run time `local-paths.ts:15` uses
  `path.resolve`, which does collapse the segments.
- **Fix:** normalize with `path.posix.normalize` / `path.resolve` inside
  `resolveLocalBackupPath`.
- **Test:** `tests/16-api-guards.test.ts:287`.

### B4. The `read_only` exception for `…/test` names the wrong method

- **Severity:** low. Docs and code disagree; nothing is exposed.
- **What happens:** `src/lib/auth/permissions.ts:142-144` and `AGENTS.md`
  describe `POST /api/servers/:id/test` and `POST /api/s3-profiles/:id/test`
  as the allowed writes for `read_only` tokens. Those routes only export
  `GET` (`src/app/api/servers/[id]/test/route.ts:7`, same for S3 and Git), so
  a POST passes the gate and then gets Next's empty 405. The GET already works
  for `read_only`.
- **Fix:** drop the exceptions and fix `AGENTS.md`. Alternatively, make the
  routes POST and keep the exceptions.
- **Test:** `tests/71-api-tokens.test.ts` asserts the current GET/405
  behaviour.

## Needs attention

### A1. Restoring an old run can return another run's data

- **Scope:** archive-type backups (database dump, Docker volume, git mirror,
  encrypted path) **without versioning** to a local or SSH destination.
- **What happens:** the artifact name is fixed per config (`<db>.sql.gz`,
  `<volume>.tar.gz`, …), so every run overwrites the previous file. Restoring
  last week's history entry silently restores today's content. Bro Space marks
  superseded runs (`artifactRemoved`, "replaced by a newer run"); local and
  SSH destinations do not.
- **Options:** mark older runs as superseded, as the peer path does, or put a
  timestamp in the artifact name.

### A2. Age-based file retention never keeps more than one dump or volume

- **What happens:** `cleanupOldFiles` only looks at top-level
  `.tar.gz` / `.sql.gz` / `.sqlite.gz` files. Because of A1, an unversioned
  dump or volume config only ever has one such file, so "keep 30 days"
  effectively means "keep the last run". A bad dump replaces the last good
  one. Only instance archives, which carry a timestamp, get real age-based
  retention.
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

### A5. Instance passphrase is validated differently depending on the destination

- **What happens:** a peer destination without a passphrase is rejected at
  save time (400). A server or S3 destination without one saves fine, and
  every run then fails with `Instance meta-backup to a non-local destination
  requires a passphrase wrap`.
- **Fix:** apply the same check in the save-time validation for all non-local
  destinations.

### A6. Postgres restore cannot go over existing tables, and dump/server versions must match

- **No clean restore:** the dump is piped to `psql` without
  `--clean --if-exists`, so restoring over a database that still has the
  tables fails and rolls back. MariaDB/MySQL dumps include `DROP TABLE` and
  work. Users have to drop or recreate the database first, and nothing in the
  UI says so.
- **Client newer than server:** a dump made with `pg_dump` 17 or newer starts
  with `SET transaction_timeout = 0;`, which a Postgres 16 server rejects when
  restoring. The runner image ships `pg_dump` 18. Dumping from a 16 server and
  restoring to it fails whenever the client is 17 or newer.
- **Options:** dump with `--clean --if-exists`, and filter or skip unknown
  `SET` lines on restore (or warn about the version mismatch).
- **Test:** `tests/42-db-postgres.test.ts` runs a Postgres 17 inside dind to
  get around the version mismatch.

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
  (B2 makes getting that archive harder), or download the object and decrypt
  it with `age` outside LazyBackup.
- **Options:** "import artifact" or "browse destination" to rebuild history
  from S3, Bro or a path.
- **Test:** `tests/53-dr-s3-vault.test.ts` checks the manual route works
  end to end.

### A10. Webhook URLs cannot use a hostname on a private network

- **What happens:** with `ALLOW_LAN_WEBHOOKS=true`, `http://<hostname>:port`
  is still refused. The URL guard does not resolve names before applying the
  private-network exception, so only literal private IPs or HTTPS work
  (`src/lib/net/url-guard.ts:217-225,384-433`). Docker or LAN users expect
  `http://ntfy:80` to work.
- **Test:** the suite points webhooks at the receiver's container IP.
