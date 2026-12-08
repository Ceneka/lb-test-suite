# Requisitos de runtime y catálogo de escenarios E2E — LazyBackup

Investigación sobre `/home/cnk/L/lazybackup` (solo lectura) para la suite de
`/home/cnk/L/lb-test-suite`. Todas las citas `archivo:línea` son relativas a
`/home/cnk/L/lazybackup`, **salvo** las que empiezan con `env/`, que son de
`/home/cnk/L/lb-test-suite/env`. Cuando el código no alcanza para afirmar algo,
está marcado **DUDA**.

---

## 0. Resumen ejecutivo (lo que impacta el compose actual)

1. **La imagen runner no trae Docker CLI, `pg_dump` ni `mysqldump`.** El
   `Dockerfile` sólo instala `openssh-client`, `rsync`, `curl`, `git` y `sqlite`
   en el stage runner (`Dockerfile:89`; `README.md:33-40`). `env/images/lb/Dockerfile`
   ya agrega `docker-cli`; está bien, pero lee el punto 2.
2. **Con `DOCKER_HOST=tcp://dind:2375`, el pack de volúmenes escribe el tar en un
   directorio temporal que debe existir en el daemon, no en el contenedor que
   corre el CLI.** `packDockerVolumeLocal` hace `mkdtemp` en el host del CLI y
   luego `docker run -v <eseDir>:/to alpine tar czf …` (`src/lib/docker/volumes.ts:431-453`,
   `:62-77`). El daemon resuelve `-v` en **su** filesystem (dind): si el path no
   existe ahí, Docker crea un directorio vacío y el tar queda dentro de dind,
   mientras LB lee el path de su propio contenedor → falla con `ENOENT` al
   enganchar el artifact. Lo mismo aplica a `packDockerVolume` remoto (ssh-docker
   usa `/tmp/lazybackup-docker-*` hardcodeado, `:216-231`) y al restore
   (`:455-481`, `:109-135`).
   **Fix concreto:** montar el *mismo* named volume en `/tmp` en `lb`,
   `ssh-docker` y `dind` (o `TMPDIR=/shared` en lb + `- shared:/shared` en lb y
   dind, y `- shared:/tmp` en ssh-docker y dind). Sin eso, los escenarios de
   volúmenes Docker no son verificables de punta a punta.
   La creación del volumen y los datos viven en dind (`docker volume inspect`
   corre contra dind, `:160-176`), así que los fixtures de volumen se crean con
   `docker -H tcp://dind:2375 volume create …`.
3. **Webhook/success ping a `http://<servicio>:port` se rechaza.** La política de
   webhooks permite `http://` sólo si el host *parece* loopback/privado y no
   difiere la comprobación de nombres a DNS (`src/lib/net/url-guard.ts:217-225`,
   `:384-433`). `webhook`, `hook`, `receiver` (nombres de compose) son clase
   `public` → `"must use HTTPS (http is only allowed for localhost/LAN)"`.
   **Fix:** dar al receptor IP fija (`ipv4_address`) y usar
   `http://172.x.y.z:PORT/...`, o servir HTTPS.
4. **`ALLOW_PRIVATE_S3_ENDPOINTS=true` y `ALLOW_PRIVATE_PEER_URLS=true` son
   obligatorios** para MinIO (`http://minio:9000` → resuelve 172.x) y para
   `lb-peer` (`src/lib/s3/endpoint.ts:17-20,161-179`;
   `src/lib/net/url-guard.ts:190-193`). Ya están en `env/compose.yml:15-18`.
5. **`endpoint` de S3 debe incluir esquema**: el schema usa `z.string().url()`
   (`src/lib/s3/schema.ts:6`); `minio:9000` se rechaza en el save.
6. Un backup de instancia a destino **no-local** exige passphrase
   (`src/lib/backup/index.ts:1130-1140`); en Bro, siempre
   (`src/lib/backup/schema.ts:225-231`).
7. **Los tokens API requieren sesión *locked* + step-up**; en una instancia sin
   password no se pueden crear (`src/lib/auth/index.ts:145-150`;
   `src/app/api/api-tokens/route.ts:48-72`). Los tests de `read_only` deben
   setear password (≥12 chars, `src/lib/auth/constants.ts:32`) y loguearse.
8. Restore exige `confirm:true` (`src/lib/backup/history-schema.ts:4-12`) y, si
   se manda, `targetPath` ya normalizado (`src/app/api/history/[id]/restore/route.ts:133-138`).
9. **No se puede restaurar “desde S3” en una instancia nueva sin la BD**: el
   restore se maneja por `history` y el snapshot del run; no hay navegador de S3.
   El camino de DR es el instance meta-backup (reemplazo manual de `data.db`) o
   el recovery kit de Bro (`src/app/api/recovery/route.ts:15-20,66-84`).
10. `DELETE /api/history/:id` sobre un artifact de peer encola un delete del
    mailbox (se libera en el próximo sync del amigo,
    `src/app/api/history/[id]/route.ts:68-80`).

---

## 1. Binarios por feature

### 1.1 Qué trae la imagen runner (lado LazyBackup)

Stage `runner` (`Dockerfile:78-103`): base `oven/bun:1.4.4-alpine`,
`apk add --no-cache openssh-client rsync curl git sqlite` (`:89`), más busybox
(`tar`, `gzip`, `sh`, `find`, `stat`, `mktemp`, `rm`, `ls`, `sed`, `mkdir`) y
Bun como runtime (`CMD ["bun","server.js"]`, `:103`).

| Feature | Binario(s) que usa LB | ¿En runner? | Cita |
|---|---|---|---|
| Path local / pull / push | `rsync` (preferido), `scp` (fallback), `ssh` | sí | `src/lib/ssh/rsync.ts:167-175,200-208`; `src/lib/ssh/index.ts:149-158,164-173` |
| Path remoto: `mkdir`, `ls`, `rm`, `find`, `stat`, `mktemp` | shell del server | n/a | `src/lib/ssh/ephemeral.ts:238-245,284-288`; `src/lib/backup/remote-version-dirs.ts:38-49,61-82` |
| Docker volumen (local) | `docker` CLI + daemon | **no** (imagen oficial) | `src/lib/docker/volumes.ts:328-364`; `README.md:36-40` |
| DB dump/restore local | `pg_dump`/`psql` o `mysqldump`/`mysql` (native), o `docker exec` | **no** | `src/lib/database/index.ts:111-121,139-167,358-391`; `README.md:36-40` |
| DB dump/restore local con `docker` | `docker` CLI | **no** | `src/lib/database/index.ts:371-388` |
| SQLite local | `sqlite3` (si está) → si no, Bun `VACUUM INTO` (`process.execPath`/`bun`, o `BUN_BINARY`/PATH) → si no, `cp` | `sqlite3` sí, `bun` sí | `src/lib/database/index.ts:516-529,586-614,634-713` |
| SFTP (subir clave/keys) | `node-ssh.putFile` → ssh2 | sí (no binario) | `src/lib/database/index.ts:862-892`; `src/lib/ssh/ephemeral.ts:180-183`; `src/lib/ssh/index.ts:1-8` |
| Claves SSH efímeras (S2S) | `ssh-keygen` | sí (openssh-client) | `src/lib/ssh/ephemeral.ts:59-95` |
| Git mirror | `git`, `tar`, `ssh` | sí | `src/lib/git/mirror.ts:221-263`; `src/lib/git/ssh-env.ts:57-69` |
| Instance meta-backup | `tar`, Bun (snapshot SQLite) | sí | `src/lib/backup/instance-export.ts:78-168` |
| S3 | JS SDK (sin binarios) | n/a | `src/lib/s3/index.ts:45-66` |
| Bro Space | HTTP (JS) | n/a | `src/lib/peer/sync-worker.ts` |
| Hashing de artifacts | JS (`crypto`) | n/a | `src/lib/peer/digest.ts`; no hay `sha256sum` en ningún comando remoto (grep sin resultados) |
| Age | JS (`age-encryption`) | n/a | `src/lib/crypto/age.ts:1-12`; no hay CLI `age` en la imagen |

### 1.2 Qué necesita el servidor remoto por feature

| Feature | Requisitos en el server | Comandos/notas | Cita |
|---|---|---|---|
| Path pull/push | `rsync` (preferido) o `scp` en LB; destino escribible; `mkdir -p`, `ls`, `rm` | Si no hay `rsync` remoto, LB usa `scp -r` local (sin `--delete`) | `src/lib/ssh/index.ts:149-158,236-291`; `src/lib/backup/index.ts:704-710` |
| Path S2S directo | `rsync` + `ssh` en el **source**; `nc` o `bash` (+`/dev/tcp`) para el probe | Si el probe falla → relay (pull+push) | `src/lib/ssh/ephemeral.ts:124-153,158-233`; `src/lib/backup/index.ts:741-840` |
| Volumen Docker | `docker` CLI + daemon utilizable; imagen `alpine` en el daemon; `mktemp -d /tmp/lazybackup-docker-XXXXXX` | `docker info`, `docker volume inspect`, `docker run --mount type=volume,…,volume-nocopy`, tar dentro de alpine | `src/lib/docker/volumes.ts:17,50-78,137-145,160-176,216-231` |
| Volumen restore | idem + `docker volume create` | chequeo anti-traversal de miembros antes de extraer | `src/lib/docker/volumes.ts:80-135,257-279` |
| DB dump (server, native) | `pg_dump` + `psql`, o `mysqldump`/`mysql`, o `mariadb-dump`/`mariadb`; `gzip`; `mktemp`; **SFTP**; `sed` (restore MySQL) | Dump corre **en el server** y conecta a `db_host` desde ahí | `src/lib/database/index.ts:139-197,343-391,862-892`; restore `:393-443` |
| DB dump (server, docker) | `docker` CLI + contenedor de la DB en el daemon | `docker exec -e PGPASSWORD/MYSQL_PWD <container> …` | `src/lib/database/index.ts:293-314,371-388` |
| SQLite (server) | `sqlite3` (opcional: si falta, `cp` con warning), `gzip` | archivo temporal `.sqlite.gz` | `src/lib/database/index.ts:516-529,1026-1045` |
| Retención remota | `find`, `stat -c`, `ls`, `rm -rf` | busybox `find` no soporta `-printf` (por eso `stat`) | `src/lib/ssh/ephemeral.ts:284-288,328-366` |
| Git | El remoto es el server git (no requiere nada de LB); SSH con clave del vault | `ls-remote` 20 s, `clone` 15 min | `src/lib/git/mirror.ts:11-16,143-146` |
| Instance / S3 / Bro | Nada remoto | — | — |

> **S2S directo en el compose actual:** `env/images/sshd/Dockerfile:7-20` instala
> `nmap-ncat` y `bash`, así que el probe de `ephemeral.ts:124-153` funciona y el
> modo directo se puede verificar. El log del run dice
> `Transfer mode: ephemeral (direct source→dest)` (`src/lib/backup/index.ts:781-782`);
> el relay dice `mode: 'relay'` (`:826`).

### 1.3 Matriz de direcciones realmente soportada (por ramas del executor)

Ramas planas de path en `src/lib/backup/index.ts`:

| From → To | local | server | s3 | peer |
|---|---|---|---|---|
| local (path) | `:1867` | `:1878` | `:1951` | vía archivo cifrado (`:1794`) |
| server (path) | `:1901` | `:1922` | `:1968` | vía archivo cifrado (`:1794`) |
| s3 (path) | `:2010` | `:2024` | `:2067` | vía archivo cifrado (`:1794`) |
| git (solo source) | `:1794` (archivo) | idem | idem | idem |
| docker_volume / database / instance | `landLocalFileArtifact` (`src/lib/backup/land-file.ts:126-270`) | idem | idem | idem |

Notas:
- `destinationKind=peer` **fuerza** `enableEncryption=true` en el schema
  (`src/lib/backup/schema.ts:343-353`), excepto `sourceType=lazybackup_instance`
  (passphrase wrap). Por eso un path a peer siempre cae en la rama de archivo
  cifrado, nunca en rsync directo.
- `sourceType=git_repo` exige `sourceKind=git` y `sourceType=lazybackup_instance`
  exige `sourceKind=local` (`schema.ts:137-160,209-216,343-376`).
- `sourceKind=s3` sólo admite `sourceType=path` (`schema.ts:120-135`).
- Con `enableEncryption`, un path backup se empaqueta con `tar -czf` y luego se
  cifra (`src/lib/backup/encrypt-artifact.ts:51-111`), perdiendo `--link-dest`.

---

## 2. Docker local: cómo habla LB con el daemon

- **Sólo CLI.** No hay cliente HTTP de Docker en el código: todo pasa por
  `execFile('sh', ['-c', 'docker …'])` (`src/lib/docker/volumes.ts:303-321`) o
  `ssh.execCommand('… docker …')` (`:137-145,178-192`).
- **Socket por defecto:** el CLI usa `/var/run/docker.sock` si existe. La imagen
  oficial **no** lo monta ni trae CLI; el compose documenta el socket opcional
  (`docker-compose.yml:51-54`) y el README explica que sin CLI no sirve
  (`README.md:100-105`).
- **`DOCKER_HOST`:** el código de LB **no lee `DOCKER_HOST`** (grep sin
  resultados). Lo interpreta el CLI de Docker, que es lo que LB invoca. Por eso
  `DOCKER_HOST=tcp://dind:2375` + `docker-cli` (lo que ya hace
  `env/compose.yml:19-22` y `env/images/lb/Dockerfile:1-8`) es suficiente para
  *hablar* con dind. Lo que **no** resuelve es el filesystem compartido (§0.2).
- **Errores distinguibles:** `docker_cli_missing` vs `docker_unreachable`
  (`src/lib/docker/volumes.ts:328-364`). Mensajes exactos para asserts:
  - `The Docker CLI is not installed in this environment…` (`:347-348`)
  - `Docker is not reachable on this host…` (`:359-361`)
  - `Docker is not available on the remote host…` (`:137-144`)
  - `Docker volume "X" was not found on …` (`:149-153`)
- **Volumen inexistente:** se inspecciona antes de empacar; `docker run` nunca
  debe crear el volumen vacío (`:58-61,160-176`).
- **Imagen helper:** constante `alpine` (`:17`), sin tag y sin env para
  cambiarla. El daemon necesita poder resolver/pull `alpine` (el `dind` del
  compose ya está en la red `egress`, `env/compose.yml:118-120,199-204`).
- **Imports útiles para el suite:** `GET /api/docker/volumes`,
  `GET /api/docker/containers`, `GET /api/docker/containers/[name]/db-hints`
  (`AGENTS.md` tabla API; implementación en `src/app/api/docker/…`, cliente en
  `src/lib/docker/containers.ts`).
- **Wiring dind recomendado (concreto):**
  1. `dind` privilegiado, sin TLS, `--host=tcp://0.0.0.0:2375` (ya está).
  2. `lb` y `ssh-docker` con `DOCKER_HOST=tcp://dind:2375` (ya está).
  3. `lb`, `ssh-docker` y `dind` con el **mismo** volumen montado en `/tmp`
     (o `TMPDIR` compartido en lb y `/tmp` compartido en ssh-docker/dind).
  4. Volúmenes y datos de prueba se crean en dind; `alpine` pre-pulleada.

---

## 3. Guards que pueden bloquear el entorno de test

### 3.1 Variables de entorno exactas

| Variable | Default | Efecto real | Cita |
|---|---|---|---|
| `ALLOW_ARBITRARY_LOCAL_PATHS` | `false` | Permite destinos locales **de backup** fuera de `BACKUP_STORAGE_PATH`. **No** amplía restores | `src/lib/backup/local-paths.ts:55-57,93-105,142-146` |
| `BACKUP_STORAGE_PATH` | `./backups` | Raíz permitida; en Docker `/backups` y `/app/backups` se tratan como la misma raíz | `local-paths.ts:63-87` |
| `ALLOW_PRIVATE_S3_ENDPOINTS` | `false` | Permite endpoints S3 loopback/RFC1918/link-local. Sin esto, MinIO falla en test/uso | `src/lib/s3/endpoint.ts:17-20,120-144`; `src/lib/s3/index.ts:45-50` |
| `ALLOW_PRIVATE_PEER_URLS` | `false` | Permite pairing/sync con `http://` a RFC1918/loopback. Tailscale CGNAT siempre permitido | `src/lib/net/url-guard.ts:190-215` |
| `ALLOW_LAN_WEBHOOKS` | `true` | Permite webhooks/pings HTTP a loopback/RFC1918. `false` exige HTTPS público | `src/lib/net/url-guard.ts:199-201,217-225` |
| `LAZYBACKUP_KNOWN_HOSTS` | junto a `DATABASE_URL` | Ruta del `known_hosts` TOFU | `src/lib/ssh/known-hosts.ts:98-116` |
| `DATABASE_URL` | `file:./data.db` | DB SQLite; también define el directorio del `known_hosts` y el dir protegido de restore | `known-hosts.ts:102-114`; `local-paths.ts:127-133` |
| `SSH_KEYS_PATH` | `~/.ssh` | Primer candidato para el directorio temporal de claves (`<path>/lazybackup-tmp`) | `src/lib/ssh/temp-dir.ts:10-34` |
| `BUN_BINARY` | — | Override del binario Bun para snapshots SQLite/instance | `src/lib/database/index.ts:586-593` |
| `PEER_LOCK_QUEUE_MAX` | `8` | Cola por peer; al llenarse → 429/`queue is full` | `src/lib/peer/peer-lock.ts:4,26-48` |
| `AUTH_COOKIE_SECURE` | `false` | Cookie `Secure`; sólo con HTTPS | `src/lib/auth/session.ts` (`sessionCookieOptions`), `.env.example:32-34` |
| `AUTH_TRUST_PROXY` | `false` | Usa `X-Forwarded-For`/`-Host`/`-Proto`; cambia la clave de rate limit a por-IP | `src/lib/auth/rate-limit.ts:31-40`; `.env.example:40-42` |
| `AUTH_PUBLIC_URL` | — | Origen para WebAuthn | `.env.example:44-45` |
| `ENABLE_HSTS` | `false` | HSTS | `.env.example:36-38` |
| `HOSTNAME` | — | `server.js` standalone bindea `process.env.HOSTNAME`; el compose lo fija a `0.0.0.0` | `Dockerfile:81-84`; `docker-compose.yml:21-27` |

### 3.2 Rutas locales (backup vs restore)

- **Destino de backup local:** debe resolver dentro de `BACKUP_STORAGE_PATH`
  salvo `ALLOW_ARBITRARY_LOCAL_PATHS=true`; `..` y newlines siempre rechazados
  (`local-paths.ts:93-105`). Mensaje:
  `Local destination must be under BACKUP_STORAGE_PATH (…)` (`:100-102`).
- **Origen local:** cualquier path (sólo se valida newline/NUL)
  (`local-paths.ts:107-110`).
- **Restore local:** `assertRestorableLocalTarget` (`local-paths.ts:142-210`).
  Prohibidos (exactos): `/`, `/dev`, `/proc`, `/sys`, `/boot`, `/run`,
  `/var/lib/docker` (`:117-125`). Además:
  - el **directorio de datos** de LB y los archivos `data.db`, `-wal`, `-shm`,
    `-journal` (`:157-164`);
  - las **raíces de storage** exactas (`/backups`, `/app/backups`, …) y cualquier
    path que **contenga** una raíz (para no sobrescribir backups) (`:166-192`);
  - `$HOME/.ssh` (`:175-176`);
  - el **destino del propio backup** que se restaura (`protectedPaths`) (`:170-173`).
  `ALLOW_ARBITRARY_LOCAL_PATHS` **no** aplica a restore (`:138-140`).
  Mensajes: `Refusing to restore onto …` (`:178-207`).
- **Restore remoto:** cualquier path remoto salvo el chequeo de root anterior;
  normalmente se restaura al `sourcePath` original (default,
  `src/lib/backup/index.ts:3307-3312`, helper en `:2760-2790`).

### 3.3 SSRF de S3 (MinIO)

- En **save**, sólo se validan IPs literales / `localhost` / metadata
  (`src/lib/s3/bucket.ts:52-81` → `assertS3EndpointHostSync`). Un hostname como
  `minio` pasa el save.
- En **test / uso**, se resuelve DNS y se rechaza loopback/RFC1918/link-local/
  metadata salvo `ALLOW_PRIVATE_S3_ENDPOINTS=true`
  (`src/lib/s3/endpoint.ts:161-179,120-144`); el cliente fija las IPs resueltas
  (`src/lib/s3/index.ts:45-66`). Metadata se rechaza **siempre** (`:128-132`).
- Errores esperables: `Refusing private/loopback S3 endpoint … Set ALLOW_PRIVATE_S3_ENDPOINTS=true for LAN MinIO.` (`:139-143`).

### 3.4 URLs de peers (Bro Space)

- `validatePeerUrl` usa `peerUrlPolicy`: `https://` en cualquier lado; `http://`
  sólo para loopback/RFC1918/CGNAT **y con `ALLOW_PRIVATE_PEER_URLS=true`**
  (`src/lib/net/url-guard.ts:203-215`). Los nombres se difieren a DNS
  (`deferHttpNameCheckToResolve: true`, `:213`), así que `http://lb-peer:3000`
  funciona si resuelve a 172.x y la env está puesta
  (`src/lib/net/url-guard-resolve.ts:27-62`).
- Al emparejar, el acceptor resuelve la URL del invite y el inviter resuelve la
  URL del acceptor (`src/lib/peer/pairing.ts:598-604,776-783`).
- No puede emparejarse consigo mismo (`pairing.ts:174-188`).
- Bro no es aceptado como destino si `status !== 'active'`
  (`src/lib/backup/land-file.ts:213-216`).

### 3.5 Webhooks / success pings

- Validación de URL al **guardar** settings: `allowHttp: true` (permite casi
  cualquier http) (`src/app/api/settings/route.ts:64-76`). La validación real
  ocurre al **enviar** (`webhookUrlPolicy`) → `http://` sólo loopback/privado y
  con nombres **no** diferidos (ver §0.3).
- Timeout 5 s, redirects bloqueados, headers prohibidos (`host`, `content-length`,
  …) (`src/lib/notify/failure-webhook.ts:17,184-278`; `url-guard.ts:65-76`).
- Success ping: método default **GET** (`src/lib/notify/presets.ts:245-252`);
  se dispara una sola vez cuando el run está *entregado*; en Bro sólo tras ACK
  (`src/lib/backup/history.ts:174-183`; `src/lib/backup/mailbox-reconcile.ts:47-70`).
- Soft-offline de Bro **no** dispara failure webhook (`AGENTS.md`; `delivery-state.ts:51-64`).

### 3.6 Git

- **No hay guard SSRF** para URLs git: `parseGitUrl` acepta cualquier host
  (`src/lib/git/mirror.ts:27-79`). `git@ssh-a:/data/repo.git`, `ssh://` y
  `https://` públicos funcionan; `https://user:pass@…` se rechaza (`:43-45`).
- URL SSH **exige** `sshKeyId` del vault (`src/lib/git/schema.ts:21-27`).
- Timeouts: `ls-remote` 20 s, `clone` 15 min (`mirror.ts:11-16`), SSH connect
  10 s / 1 intento (`src/lib/git/ssh-env.ts:19-20`).

### 3.7 Unicidad de destinos

- Clave por endpoint: local normalizado, `server:<id>:<path>`,
  `s3:<id>:<prefix>`, `peer:<id>:<prefix>`
  (`src/lib/backup/destination.ts:144-165`).
- Choque exacto → **HTTP 409** con
  `Destination path is already used by backup "<name>"`
  (`src/app/api/backups/route.ts:89-107`;
  `src/app/api/backups/[id]/route.ts:141-159`).
- Solapamientos anidados son sólo warning de UI (`destination.ts:254-315`;
  `AGENTS.md` pitfall 2).

### 3.8 Otros guards

- `destinationKind=server` sin `destinationServerId`, `s3` sin perfil, `peer`
  sin peer → 400 Zod (`src/lib/backup/schema.ts:162-190`).
- `enableVersioning` + `enableFileRetention` → 400
  (`schema.ts:309-315`).
- Path source == path dest en el mismo endpoint → 400 (`schema.ts:317-341`).
- Password-only en transferencia de path → 400 al guardar
  (`src/lib/backup/assert-transfer-keys.ts:24-70`;
  `src/app/api/backups/route.ts:159-163`). Para volume/database/instance **no**
  se pre-valida: falla en runtime al necesitar la clave
  (`src/lib/backup/materialize.ts:43-49`; `AGENTS.md` pitfall 1).
- Encoding de logs: los runs largos se truncan a **512 KiB** conservando la cola
  (`src/lib/backup/history.ts:13-33`).

---

## 4. SSH: known_hosts / TOFU y claves temporales

- **Archivo:** `LAZYBACKUP_KNOWN_HOSTS` si está; si no, `ssh_known_hosts` en el
  directorio de `DATABASE_URL` (en el compose: `/app/data/ssh_known_hosts`);
  si `DATABASE_URL` no es `file:`, en `BACKUP_STORAGE_PATH`
  (`src/lib/ssh/known-hosts.ts:98-116`).
- **TOFU:** al primer contacto se fija la host key (`verifyOrPinHostKey`,
  `known-hosts.ts:72-96`; escritura síncrona en `createHostVerifier`, `:132-157`).
- **Cambio de host key:** falla cerrado con
  `SSH host key mismatch for [host]:port (type …). Refusing to connect. Remove the pin …`
  (`:92-95`). node-ssh lanza ese mensaje (`src/lib/ssh/index.ts:198-234`).
- **CLI (rsync/scp/ssh-keygen):** `-F /dev/null`,
  `StrictHostKeyChecking=accept-new`, `UserKnownHostsFile=<archivo de la app>`,
  `GlobalKnownHostsFile=/dev/null`, `HashKnownHosts=no`
  (`known-hosts.ts:171-186`; `src/lib/ssh/rsync.ts:50-67`).
- **S2S directo:** copia el `known_hosts` de la app al source y usa
  `StrictHostKeyChecking=yes` (una key desconocida falla → relay)
  (`known-hosts.ts:188-201`; `src/lib/ssh/ephemeral.ts:176-216`).
- **Claves privadas temporales:** `<SSH_KEYS_PATH>/lazybackup-tmp` (si se puede
  escribir) o `os.tmpdir()/lazybackup-ssh`, modo 0700, archivo `id-<hex>` 0600,
  borrado en `finally` (`src/lib/ssh/temp-dir.ts:10-41`; `src/lib/ssh/index.ts:115-130`).
- **Claves efímeras S2S:** `ssh-keygen -t ed25519` en ese mismo dir, marca
  `lazybackup-ephemeral:<id>` en `authorized_keys` del destino, se remueve en
  `finally` (`src/lib/ssh/ephemeral.ts:30-117`). Requiere `ssh-keygen` (runner lo
  trae vía openssh-client).
- **SFTP obligatorio** en servidores usados para: subir el archivo de password de
  DB (`src/lib/database/index.ts:880-885`) y copiar clave/known_hosts en S2S
  (`src/lib/ssh/ephemeral.ts:180-183`). El sshd del suite ya habilita
  `Subsystem sftp internal-sftp` (`env/images/sshd/entrypoint.sh:53`).

---

## 5. Database dumps: dónde corre, formato y restore

### 5.1 Cómo se conecta

- `connectionFromConfig` arma `{engine, client, host, port, user, password,
  database}`; para sqlite `database` es un **path** (`src/lib/database/index.ts:725-767`).
- `effectiveHost` default `127.0.0.1` (`:123-126`) — el host se resuelve **desde
  donde corre el cliente**, no desde LB.
- **Server + native:** LB hace `ssh.execCommand` en el source; el dump corre allí
  y conecta a `db_host` (`:171-197`, `:1026-1064`). La password viaja en un
  archivo 0600 subido por SFTP a `/tmp/lazybackup-dbpw-XXXXXX/pw` y se usa con
  `PGPASSFILE` (PG) o `--defaults-extra-file` (MySQL/MariaDB)
  (`:84-109,862-892`).
- **Server + docker:** `docker exec -e PGPASSWORD|MYSQL_PWD <container> pg_dump …`
  en el server (`:293-314,371-388`).
- **Local:** `pg_dump`/`mysqldump` vía `spawn` con `PGPASSWORD`/`MYSQL_PWD`
  (`:813-845,1000-1002`), o `docker exec` local (`:995-999`).
- `pg_dump` flags: `-h -p -U -d --no-owner --no-acl` (`:139-152`).
- MySQL/MariaDB flags: `-h -P -u --single-transaction --routines --triggers <db>`
  (`:155-167`). **No** se usa `--databases`, así que el dump no trae
  `CREATE DATABASE`.
- Test de conexión: `psql -tAc 'SELECT 1'` / `mysql -N -e 'SELECT 1'`
  (`:263-291`), expuesto en `POST /api/backups/database/test`
  (`src/lib/backup/schema.ts:439-517`).

### 5.2 Formato

- Archivo: `<db>.sql.gz` (texto SQL gzip) o `<stem>.sqlite.gz`
  (`src/lib/database/index.ts:501-513`).
- El dump se hace con `status=$?` capturado y `gzip`, y **falla si falla el
  dump** aunque gzip escriba un archivo válido (`:343-356`).
- Permisos 0600 (`:1006-1008`).
- Con `enableEncryption`: se cifra el `.sql.gz` → `…sql.gz.age`
  (`src/lib/backup/materialize.ts:70-79`).

### 5.3 Restore (¡no hay drop/create de base!)

Comando real (`:393-443`):

```
PATH=… gzip -t '<archive>' && gzip -dc '<archive>' | [sed strip definers |] <cliente>
```

- **PostgreSQL:** `psql -h … -d … -v ON_ERROR_STOP=1 --single-transaction`
  (`:241-251,442`). **No** hay `DROP DATABASE` ni `DROP SCHEMA`: `pg_dump` no se
  genera con `--clean/--create` (`:139-152`), así que restaurar sobre tablas
  existentes falla y hace rollback. Para tests: vaciar/recrear la DB o restaurar
  a una DB distinta con `databaseName`.
- **MySQL/MariaDB:** `mysql`/`mariadb <db>` (`:253-259`); el dump de
  `mysqldump` incluye `DROP TABLE IF EXISTS` por defecto → sí sobrescribe
  tablas. Antes se **eliminan las cláusulas `DEFINER=`** con `sed` para evitar
  `ERROR 1227` (`:199-231,431-437`).
- **SQLite:** descomprime a `<db>.restore-XXXXXX`, `mv` atómico sobre el archivo
  y borra `-wal/-shm/-journal` viejos (`:692-713`).
- El artifact se materializa antes: local, S3 (download), peer (staging/recall) o
  SSH destino con clave (`src/lib/backup/index.ts:3100-3120`).
- Guard de engine: un run `.sqlite.gz` no se puede restaurar con config PG (y
  viceversa) (`:3063-3085`; `databaseArtifactEngine` `:486-499`).

### 5.4 SQLite en servidor

- Sólo `client=native` (`schema.ts:249-257`).
- En el server: `sqlite3 <db> ".backup <tmp>"`; si no hay `sqlite3`, `cp` + warning
  `SQLite consistent snapshot unavailable…` (`src/lib/database/index.ts:516-529`,
  `:961-963`).
- En LB (source local): si hay `sqlite3` usa el comando anterior; si no, snapshot
  con Bun `VACUUM INTO`, y si tampoco hay Bun → `cp` + warning
  (`:966-1002,629-690`).
- La fuente SQLite remota también necesita clave para bajar el `.sqlite.gz`
  (`materialize.ts:43-49`).

---

## 6. Bro Space: requisitos, sync y ACK

### 6.1 Emparejar dos LB

1. Cada instancia necesita **Instance URL** (`setBaseUrl` →
   `POST /api/peers {action:'setBaseUrl', baseUrl}`) antes de invitar/aceptar
   (`src/app/api/peers/route.ts:182-185`; `src/lib/peer/pairing.ts:512-524,589-594`).
   Se valida con la política de peers (acepta `http://lb-peer:3000` si
   `ALLOW_PRIVATE_PEER_URLS=true` y resuelve privado).
2. A crea invite (`createInvite`, quota 1..100000 GB, TTL default 72 h,
   `pairing.ts:512-557`) → B hace `acceptInvite` → B llama
   `POST <A>/api/peers/pair` con code+secret (`pairing.ts:612-645`).
3. A valida secret (timing-safe), expiración y **quota exacta**
   (`pairing.ts:741-769`), y crea/actualiza la fila `peers`.
4. Transporte nuevo: **mailbox** (`pairing.ts:815`); `direct` existe en el modelo
   pero los pairs nuevos son mailbox.
5. `/api/peers/pair` tiene throttle por cliente: 10 por 10 min
   (`src/lib/net/ip-throttle.ts:5-6`; `src/app/api/peers/pair/route.ts:38-40`).
   La clave es `'instance'` salvo `AUTH_TRUST_PROXY=true`
   (`src/lib/auth/rate-limit.ts:31-40`). Con muchos re-pairs en un test, 429.

### 6.2 Sync worker e intervalos

- **Cada 45 s**, fijo: `DEFAULT_INTERVAL_MS = 45_000`
  (`src/lib/peer/sync-worker.ts:28`), `startPeerSyncWorker()` sin argumento desde
  `src/instrumentation.node.ts:52-55`. **No hay env para cambiarlo** (DUDA si se
  quiere acelerar sin tocar código).
- **Acelerador para tests:** `POST /api/peers {action:'syncNow', peerId}` dispara
  un pass inmediato (limpia backoff) (`src/app/api/peers/route.ts:268-270`;
  `sync-worker.ts:408-434`). Hay que llamarlo en **la instancia que tiene el peer**
  (la que “dialea”).
- Quién pull-ea: el worker de la instancia destino abre
  `GET <origin>/api/peers/agent/work` y descarga lo staged por el origin
  (`sync-worker.ts:139-243`). Por eso el ACK lo produce el **amigo** y el origin
  sólo lo recibe (`src/app/api/peers/agent/ack/route.ts:106-148`).
- **ACK válido** exige `sha256` (y `size` si viene) coincidente
  (`src/lib/peer/mailbox-ack.ts:22-38`); sin recibo, el staging **no** se borra
  (`ack route:130-139`).
- Latencia esperable de un ACK sin `syncNow`: hasta ~45 s + transferencia. Con
  `syncNow` en el peer: segundos.
- **Recall** (restore desde el peer cuando ya no está staged): se pide al amigo;
  el restore devuelve **202** `{status:'waiting', recallId, message}`
  (`src/lib/peer/recall-pending.ts:8-20`; `restore route:271-275`). Espera
  default 15 min, poll 1.5 s (`src/lib/peer/recall.ts:24-26`); el endpoint
  `POST /api/peers/recall` acepta `waitMs` hasta 1 h
  (`src/app/api/peers/recall/route.ts:28-29`). Subida por chunks de 4 MiB
  (`src/lib/peer/recall-chunk.ts:12`).
- Límites: 32 GiB / 20 000 objetos por peer (`upload-limit.ts:7`;
  `storage.ts:79`), cola por peer 8 (`peer-lock.ts:4`), 4 MiB por chunk de recall,
  TTL de recall 24 h (`recall.ts:24`).
- `accept_backups=false` → uploads 403 (GET/DELETE siguen)
  (`AGENTS.md`; `setPeerAcceptBackups` en `src/lib/peer/pairing.ts:1016-1027`).
- Staging local: `<BACKUP_STORAGE_PATH>/peers-staging/<peerId>/<key>`
  (`src/lib/peer/staging.ts:12-22`); lo que el peer guarda para nosotros:
  `<BACKUP_STORAGE_PATH>/peers/<peerId>/<key>` (`src/lib/peer/storage.ts:16-19,55+`).

---

## 7. Scheduler, locks y cachés (qué debe esperar un test)

- **Arranque** (`src/instrumentation.node.ts:26-57`): aplica un restore staged,
  migra, marca runs `running` viejos como `failed`, barre temporales de peer,
  inicializa cron, arranca el sync worker y pre-calienta el storage.
  `instrumentation.ts:1-20` evita todo esto durante `next build`.
- **Scheduler:** cron 5 campos, timezone de settings; `CronJob.from({start:true})`
  (`src/lib/scheduler/index.ts:81-105`). Un job `* * * * *` tarda hasta 60 s en
  disparar; para tests es preferible `POST /api/backups/:id/run`.
- **`POST /api/backups/:id/run` responde de inmediato** y ejecuta en background
  (`src/app/api/backups/[id]/run/route.ts:60-69`): hay que **pollear**
  `GET /api/history?configId=…&limit=1` o `GET /api/history/:id`, o escuchar
  `GET /api/events` (SSE, ping cada 25 s) (`src/app/api/events/route.ts:14-62`).
- **Locks por config:** un segundo run con fila `running` fresca → **409**
  (`src/lib/backup/concurrent-run.ts:66-88`; `run/route.ts:47-57`). Un
  `running` de más de 6 h se considera abandonado
  (`src/lib/backup/stale-running.ts:1-31`).
- **Backup y restore de la misma config se serializan**; restore concurrente →
  409 (`concurrent-run.ts:136-235`).
- **Caché de storage:** TTL 5 min, stale-while-revalidate; se marca `dirty` en
  `backup.finished`, y el siguiente llamador espera un walk fresco
  (`src/lib/backup/storage-stats.ts:214-293`). `/api/dashboard/storage` y
  `/api/backups/:id/storage` pueden devolver un valor previo hasta que termine el
  walk.
- **Unchanged skip:** sólo archives a S3/peer, sin file retention, nunca instance;
  reutiliza el objeto si el hash pre-cifrado coincide y fue subido hace < 7 días
  (`src/lib/backup/unchanged-skip.ts:26,35-41,89-116`). La segunda corrida
  devuelve `uploadSkipped: true` y `transferredSize: 0` (`src/lib/backup/index.ts:2301-2312`).
- **Timeouts útiles:** webhook 5 s (`failure-webhook.ts:17`); requests salientes
  con socket idle 60 s (`src/lib/net/pinned-fetch.ts:105-110`); control peer 30 s
  (`sync-worker.ts:29-30`); git 20 s/15 min (§3.6).

---

## 8. Rate limits

| Acción | Límite | Bloqueo | Clave | Cita |
|---|---|---|---|---|
| Login | 5 fallos / 15 min | 1 s, 2 s, 4 s … máx 60 s | por IP si `AUTH_TRUST_PROXY`, si no `instance` | `src/lib/auth/rate-limit.ts:12-15,99-103`; `src/app/api/auth/login/route.ts:32-34` |
| Setup inicial | 5 fallos / 15 min | idem | idem | `src/app/api/auth/setup/route.ts:44-47` |
| Step-up (password) | 5 fallos / 15 min | idem | sesión+IP | `src/lib/crypto/vault-step-up.ts:136-190` |
| WebAuthn login/step-up/register | 5 / 15 min | idem | IP | `src/app/api/auth/webauthn/*/route.ts` |
| `/api/peers/pair` | 10 / 10 min | 429 sin Retry-After | `pair:<clientKey>` | `src/lib/net/ip-throttle.ts:5-6,36-54`; `pair route:38-40` |

- Los buckets son **en memoria por proceso**: reiniciar el contenedor los limpia.
- Un test de “password incorrecta” 5+ veces seguidas puede dejar el login
  bloqueado 1–60 s; los tests que sólo fallan una vez no se ven afectados.
- La clave `'instance'` (sin `AUTH_TRUST_PROXY`) significa que **todos los
  clientes comparten el bucket** de login: dos tests en paralelo pueden
  interferir. Correr auth tests en serie o reiniciar `lb`.

---

## 9. Catálogo de escenarios E2E

### 9.1 Convenciones y helpers

- **Polling de runs:** `POST /api/backups/:id/run` → `{historyId}`; pollear
  `GET /api/history/:id` hasta `status != 'running'`. Assert sobre `status`,
  `errorMessage`, `logOutput`, `artifactPath`, `uploadSkipped`,
  `deliveryState` (peer) y `deliveryError`.
- **Inventario de contenido (local/volumen):**
  `find DIR -type f -exec sha256sum {} + | sed "s|^|$DIR/|" | sort`
  (evitar `-printf`, busybox no lo soporta; ver §1.2). Para volúmenes:
  `docker -H tcp://dind:2375 run --rm -v <vol>:/v alpine sh -c 'find /v -type f -exec sha256sum {} + | sort'`.
- **S3:** `mc alias set lbt http://minio:9000 lbtadmin lbtadminsecret` +
  `mc ls --recursive --json lbt/<bucket>/<prefix>` / `mc cat`.
- **Postgres:** `docker compose exec -T postgres psql -U lbt -d <db> -tAc "…"`.
- **MariaDB:** `docker compose exec -T mariadb mariadb -ulbt -plbtpass <db> -e "…"`.
- **Peer:** inspeccionar el volumen `peer-backups` del amigo:
  `docker compose run --rm -v <proj>_peer-backups:/b alpine find /b/peers -type f`.
- **Fixtures:** para “mutar y restaurar” conviene un helper que escriba
  contenido determinista (p. ej. `seq 1 100 > f`, `sha256sum f`) y lo compare
  tras el restore.

### 9.2 Tabla resumen

| ID | Escenario | From → To | Servicios |
|---|---|---|---|
| P0-01 | Smoke: health, server, test, validate | — | lb, ssh-a |
| P0-02 | Path local→local | local → local | lb |
| P0-03 | Path server→local (pull rsync) | ssh-a → local | lb, ssh-a |
| P0-04 | Path local→server (push) | local → ssh-b | lb, ssh-b |
| P0-05 | Path server→server (ephemeral + relay) | ssh-a → ssh-b | lb, ssh-a, ssh-b |
| P0-06 | Path local→s3 y s3→local | local ↔ s3 | lb, minio, minio-init |
| P0-07 | Versioning + retención por versiones | local → local | lb |
| P0-08 | Excludes | ssh-a → local | lb, ssh-a |
| P0-09 | Pre-backup que falla aborta + webhook | local → local | lb, webhook |
| P0-10 | Restore path mismo host | local | lb |
| P0-11 | Volumen Docker backup+restore | ssh-docker → local | lb, ssh-docker, dind |
| P0-12 | Volumen inexistente falla | ssh-docker → local | lb, ssh-docker, dind |
| P0-13 | Dump Postgres + restore | ssh-a → local | lb, ssh-a, postgres |
| P0-14 | Dump MariaDB + restore | ssh-a → local | lb, ssh-a, mariadb |
| P0-15 | Bro pair + mailbox + ACK + restore | local → peer | lb, lb-peer |
| P0-16 | Guards de API (409 destino, 400 cron) | — | lb |
| P1-01 | Encryption on + restore | local → local | lb |
| P1-02 | deleteExtraneous | local → ssh-b | lb, ssh-b |
| P1-03 | Versioning + `--link-dest` (hard links) | local → local | lb |
| P1-04 | Retención por edad (mtime backdated) | local → local | lb |
| P1-05 | Restore retarget a otro host | ssh-a → local, restore a ssh-b | lb, ssh-a, ssh-b |
| P1-06 | Restore de versión vieja | local → local (versioning) | lb |
| P1-07 | Restore de volumen a volumen nuevo | ssh-docker | lb, ssh-docker, dind |
| P1-08 | Git mirror + restore | git → local | lb, ssh-a |
| P1-09 | Instance meta-backup + verificación manual | local → local | lb |
| P1-10 | Unchanged-skip en S3 | local → s3 (archivo) | lb, minio |
| P1-11 | Bro recall (restore tras ACK) + 202 | peer → local | lb, lb-peer |
| P1-12 | Peer versioning / supersede sin versioning | local → peer | lb, lb-peer |
| P1-13 | Token read_only | — | lb |
| P1-14 | Success ping (+ no ping en waiting) | local / peer | lb, webhook, lb-peer |
| P1-15 | Password-only: save 400 / runtime fail | — | lb, ssh-a |
| P1-16 | S3 caído | local → s3 | lb, minio |
| P1-17 | SQLite en servidor (con y sin `sqlite3`) | ssh-a → local | lb, ssh-a |
| P1-18 | server→s3 y s3→server | ssh-a ↔ s3 | lb, ssh-a, minio |
| P1-19 | Restore desde destino SSH (pull con clave) | local → ssh-b | lb, ssh-b |
| P2-01 | Volumen Docker “local” (lb→dind) | local → local | lb, dind (+ /tmp compartido) |
| P2-02 | DB con `docker exec` en dind | ssh-docker → local | lb, ssh-docker, dind, postgres |
| P2-03 | s3→s3 | s3 → s3 | lb, minio |
| P2-04 | DR con recovery kit (peer) | peer | lb, lb-peer |
| P2-05 | Vault export/import + restore cifrado en LB nuevo | s3/local | lb ×2, minio |
| P2-06 | Cuotas/owner controls de peer | peer | lb, lb-peer |
| P2-07 | authorize-key | — | lb, ssh-a |
| P2-08 | MCP `read_only` (tools/list) | — | lb |

---

### 9.3 Fichas P0

#### P0-01 — Smoke, conexión y validación
- **Servicios:** lb, ssh-a.
- **Pasos:** `GET /api/health` → `{status:'healthy'}`. Sin password:
  `GET /api/auth/status` (`authEnabled:false`). `POST /api/servers` con
  host `ssh-a`, user `root`, `authType:'key'`, `sshKeyId` (o `systemKeyPath`).
  `POST /api/servers/:id/test` → `rsyncAvailable:true`, `dockerAvailable`
  según server. Crear backup `sourceKind=server`, `sourceType=path`,
  `sourcePath=/data/src`, `destinationKind=local`,
  `destinationPath=/backups/smoke`, `schedule='0 3 * * *'`; `POST
  /api/backups/:id/validate`.
- **Verificación:** `test` con `success:true`; `validate` devuelve checks con
  `status` `pass|warn` y persiste `lastValidation` en `GET /api/backups/:id`.
- **Citas:** rutas API en `AGENTS.md`; probes en `src/lib/ssh/index.ts:240-291`;
  `src/lib/backup/validate.ts:119-160`.

#### P0-02 — Path local→local
- **Config:** source `local:/data/src`, dest `local:/backups/l2l`, sin
  encryption ni versioning.
- **Pasos:** escribir el fixture en el volumen `lb-src` (helper container o
  `/api/servers/:id/exec` si se agrega un server local); `POST run`; pollear.
- **Verificación:** `status=success`; inventario de `/backups/l2l` == fuente;
  `artifactPath=/backups/l2l`; `fileCount`/`totalSize` coherentes con el log
  (rsync `--stats`); log con `Number of files:`.
- **Citas:** `src/lib/backup/index.ts:1867-1877`; `rsync.ts:106-144`.

#### P0-03 — Path server→local (pull)
- **Config:** `server=ssh-a`, `/data/src` → local `/backups/pull`.
- **Pasos:** fixture en `ssh-a`; run.
- **Verificación:** contenido idéntico (hash inventory del volumen `lb-backups`);
  log de rsync; `transferredSize>0`.
- **Citas:** `src/lib/backup/index.ts:1901-1920`.

#### P0-04 — Path local→server (push)
- **Config:** local `/data/src` → `server=ssh-b`, `/data/dst`.
- **Verificación:** hash inventory en `ssh-b:/data/dst` == fuente; log con
  `rsync` (no `scp`); `artifactPath=/data/dst`.
- **Citas:** `index.ts:1878-1900`; `src/lib/ssh/index.ts:307-344`.

#### P0-05 — Path server→server (ephemeral y relay)
- **Config:** `ssh-a:/data/src` → `ssh-b:/data/dst`.
- **Pasos (directo):** `ssh-a` tiene `rsync`+`nc` (imagen del suite los trae) y
  alcanza `ssh-b:22`. Run.
- **Verificación directa:** log del run contiene
  `Transfer mode: ephemeral (direct source→dest)`; `ssh-b` recibe los archivos;
  `~/.ssh/authorized_keys` de `ssh-b` **no** conserva la marca
  `lazybackup-ephemeral:` al terminar.
- **Pasos (relay):** bloquear la ruta a→b (p. ej. usar un puerto de destino
  inalcanzable desde `ssh-a`, o quitar `nc`/`bash` del source) → run.
- **Verificación relay:** log `Transfer mode:` vía relay / `usedMethod`
  `s2s-relay`; el resultado sigue siendo correcto.
- **Citas:** `src/lib/backup/index.ts:741-840` (log en `:781-782,826`);
  `src/lib/ssh/ephemeral.ts:124-233`.

#### P0-06 — Path local→S3 y S3→local
- **Servicios/seed:** minio + `minio-init` (buckets `lbt-src`, `lbt-dst`).
- **Config A:** `local:/data/src` → `s3/minio:/out` (perfil con endpoint
  `http://minio:9000`, `forcePathStyle=true`, creds `lbtadmin/lbtadminsecret`).
  **Config B:** `s3:/lbt-src/prefix` → `local:/backups/s3pull`.
- **Verificación A:** `mc ls --recursive lbt/lbt-dst/out` == inventario local
  (sin subir symlinks fuera del árbol: `uploadDirectory` los omite y lo loguea).
  **Verificación B:** archivos == contenido del prefijo en `lbt-src`.
- **Citas:** `index.ts:1951-1967,2010-2023`; upload/download en `src/lib/s3/index.ts`.

#### P0-07 — Versioning + retención por versiones
- **Config:** local→local `/backups/ver`, `enableVersioning=true`,
  `versionsToKeep=2`, `enableFileRetention=false`.
- **Pasos:** 3 runs con cambios en la fuente entre cada uno.
- **Verificación:** existen exactamente 2 carpetas
  `YYYY-MM-DD_HH-mm-ss` (regex `version-dirs.ts:10-11`); los `history` de la
  versión borrada quedan `artifactRemoved=true` con razón de versión
  (`ARTIFACT_REMOVED_BY_VERSION_RETENTION`, `index.ts:2149-2160`); restaurar una
  versión borrada devuelve 400.
- **Citas:** `index.ts:2149-2160`; `version-dirs.ts:56-73,141-181`;
  `artifact-retention` en `index.ts:108-116`.

#### P0-08 — Excludes
- **Config:** `ssh-a:/data/src` → local, `excludePatterns="*.log\ncache/"`.
- **Verificación:** no hay `.log` ni `cache/` en destino; el resto idéntico; el
  log no lista esos paths.
- **Citas:** `rsync.ts:138-141`; excludes en `tar` para archives
  (`encrypt-artifact.ts:70-84`); volumen: `volumes.ts:43-48`.

#### P0-09 — Pre-backup que falla aborta + webhook
- **Servicios:** lb + receptor webhook (IP fija).
- **Pasos:** settings `failureWebhookUrl=http://172.x.y.z:9000/hook`,
  `failureWebhookMethod=POST`. Config local→local con
  `preBackupCommands="false"` (o `echo boom >&2; exit 7`). Run.
- **Verificación:** `status=failed`; `errorMessage` empieza con
  `Pre-backup command failed (exit …)` (`pre-backup.ts:72-93`); **no** hay
  artifact nuevo; el receptor recibe `{"event":"backup.failed",…}`
  (`failure-webhook.ts:57-72`); el log conserva el comando y su stderr
  (`pre-backup.ts:38-65`).
- **Citas:** `src/lib/backup/index.ts:986-1020`; `pre-backup.ts`.

#### P0-10 — Restore path mismo host
- **Pasos:** backup local `/data/src` → `/backups/r`; mutar `/data/src`
  (borrar/agregar); `POST /api/history/:id/restore {confirm:true}`.
- **Verificación:** `/data/src` vuelve al contenido del run (hash inventory);
  respuesta `{success:true,targetPath,log}`; el log muestra
  `Restore host: local`.
- **Citas:** `src/app/api/history/[id]/restore/route.ts:235-247`;
  `src/lib/backup/index.ts:3240-3360` (rsync sin `--delete`, `:3342`).

#### P0-11 — Volumen Docker backup + restore
- **Servicios:** ssh-docker (CLI+dind) y dind. **Requiere el path temporal
  compartido (§0.2).**
- **Pasos:** en dind: `docker volume create lbt-vol` y escribir datos con
  `docker run --rm -v lbt-vol:/v alpine sh -c 'mkdir -p /v/sub && echo hi > /v/sub/f'`.
  Config `sourceKind=server` (`ssh-docker`), `sourceType=docker_volume`,
  `sourcePath=lbt-vol` → local `/backups/vol`.
- **Verificación:** history `success`; artifact `lbt-vol.tar.gz`; restore con
  `{confirm:true, volumeName:'lbt-vol-restored'}`; inventario del volumen nuevo
  == original.
- **Citas:** `src/lib/docker/volumes.ts:50-78,205-245,257-279`;
  router restore `:215-233`.

#### P0-12 — Volumen inexistente falla
- **Pasos:** config con `sourcePath=no-existe` → run.
- **Verificación:** `status=failed`; mensaje
  `Docker volume "no-existe" was not found on …`; **no** se crea artifact.
- **Citas:** `volumes.ts:147-176,366-383`.

#### P0-13 — Dump Postgres + restore
- **Seed:** `postgres` con `widgets` (3 filas), `env/seed/postgres.sql`.
- **Config:** `sourceKind=server` (`ssh-a`), `sourceType=database`,
  `dbEngine=postgres`, `dbClient=native`, `dbHost=postgres`, `dbPort=5432`,
  `dbUser=lbt`, `dbPassword=lbtpass`, `sourcePath=lbtdb` → local.
- **Verificación dump:** artifact `lbtdb.sql.gz`; `gzip -t` OK; contiene
  `CREATE TABLE`/`COPY widgets` (sin `DROP TABLE`, sin `CREATE DATABASE`).
- **Restore:** para no chocar con tablas existentes, crear `lbtdb_restore`
  (`CREATE DATABASE`) y restaurar con `{confirm:true, databaseName:'lbtdb_restore'}`.
  Verificar `SELECT count(*)/names`.
- **Citas:** `src/lib/database/index.ts:139-152,343-391,393-443`;
  route restore `:188-213`.

#### P0-14 — Dump MariaDB + restore
- **Config:** `dbEngine=mariadb`, `dbClient=native`, `dbHost=mariadb`,
  `dbPort=3306`, `dbUser=lbt`, `dbPassword=lbtpass`, `sourcePath=lbtdb`.
- **Verificación dump:** `lbtdb.sql.gz`; `gzip -dc | head` muestra
  `CREATE TABLE`/`INSERT`.
- **Restore:** `{confirm:true}` sobre `lbtdb` (el dump trae `DROP TABLE`), o
  `databaseName` nuevo. Verificar filas; comprobar que no quedó `DEFINER=`
  (`grep -c DEFINER` en el dump original ≠ 0, y el restore no falla con 1227).
- **Citas:** `database/index.ts:155-167,199-231,431-443`.
- **DUDA:** que `mariadb-client` de Alpine provea `mysqldump`/`mysql` (para
  `dbEngine=mysql`); verificar `command -v mysqldump` en `ssh-a` antes de
  agregar el caso `mysql`.

#### P0-15 — Bro Space: pair, mailbox, ACK y restore
- **Servicios:** lb, lb-peer.
- **Pasos:**
  1. En ambos: `POST /api/peers {action:'setBaseUrl', baseUrl:'http://lb:3000'
     | 'http://lb-peer:3000'}`.
  2. En lb: `createInvite` (quota 1 GB) → code; en lb-peer: `acceptInvite`.
  3. Config en lb: local `/data/peer-src` → `destinationKind=peer`,
     `destinationPeerId`, `destinationPath=/from-lb`, `sourceType=path`
     (la encryption se fuerza). Run.
  4. Esperar ACK: poll `GET /api/history/:id` hasta `deliveryState:'stored'`
     (o llamar `syncNow` en lb-peer).
- **Verificación:** artifact `peer://<peerId>/from-lb/…tar.gz.age`;
  `mailboxPending:true` al inicio y luego `false`; `deliveryState`
  `waiting → stored`; el archivo existe en el volumen `peer-backups` de lb-peer
  bajo `peers/<peerId>/from-lb/`; el success ping (si configurado) se dispara
  **sólo** al ACK.
- **Citas:** `land-file.ts:234-269`; `sync-worker.ts:190-243`;
  `ack route:106-148`; `history.ts:174-183`.

#### P0-16 — Guards de API
- **Verificación:** crear 2 configs con el mismo destino → segundo **409**
  (`api/backups/route.ts:99-107`); `schedule='every minute'` → **400** con
  `Invalid cron expression — use 5 fields` (`schema.ts:14-22,49-52`);
  `enableVersioning`+`enableFileRetention` → 400 (`:309-315`);
  `GET /api/backups/:id` expone `lastValidation` anidado
  (`validate.ts:66-79`).

---

### 9.4 Fichas P1

#### P1-01 — Encryption on/off
- **Config:** local→local `/backups/enc`, `enableEncryption=true`, sin
  versioning. **Pre:** `POST /api/encryption {action:'generate'}` (con password
  seteado, `currentPassword`; sin password no hace falta step-up).
- **Verificación:** artifact `<name>.tar.gz.age` (cabecera `age-encryption.org`);
  restore lo descifra y el contenido coincide; con un vault distinto (o sin
  claves) el restore devuelve 400 `None of the keys in your vault …`
  (`restore-errors.ts:116-122`).
- **Citas:** `encrypt-artifact.ts:51-111`; `index.ts:1794-1860`;
  `src/lib/crypto/age.ts`.

#### P1-02 — deleteExtraneous
- **Config:** local→ssh-b `/data/dst`, `deleteExtraneous=true`, sin encryption
  (el schema lo anula en otros casos, `schema.ts:354-361`).
- **Pasos:** run 1 con `a.txt`, `b.txt`; borrar `b.txt` en la fuente; run 2.
- **Verificación:** `b.txt` desaparece del destino; log de rsync `deleting b.txt`.
- **Citas:** `index.ts:978-985`; `rsync.ts:123-125`.

#### P1-03 — `--link-dest` (hard links)
- **Config:** local→local versionado (2 versiones), sin encryption.
- **Pasos:** run 1; agregar un archivo; run 2.
- **Verificación:** el archivo sin cambios tiene `nlink=2` y mismo inode en
  ambas carpetas (`stat -c '%i %h'`); `/api/dashboard/storage` cuenta el inode
  una vez (`storage-stats.ts:78-87`); con encryption **no** hay hard links
  (archivo único).
- **Citas:** `index.ts:1100-1114`; `version-dirs.ts:92-102`; `rsync.ts:96-104,126-128`.

#### P1-04 — Retención por edad
- **Config:** local→local, `enableFileRetention=true`, `retentionMaxAge=1`,
  `unit=days`, `retentionMinKeep=1`.
- **Pasos:** run 1 (archivo `dump1.tar.gz`); backdatear su mtime con
  `touch -d '3 days ago'` dentro del volumen `lb-backups`; run 2.
- **Verificación:** `dump1` borrado, `dump2` conservado (minKeep=1); history del
  run 1 `artifactRemoved=true`, razón de file retention (`index.ts:2160-2182`).
- **Citas:** `file-retention.ts:21-53`; `index.ts:2160-2182`.

#### P1-05 — Restore retarget a otro host
- **Pasos:** backup `ssh-a:/data/src` → local; `POST /api/history/:id/restore
  {confirm:true, allowRetarget:true, targetServerId:<ssh-b>, targetPath:'/data/restored'}`.
- **Verificación:** archivos en `ssh-b:/data/restored`; log
  `Remote restore: … → <ssh-b>:…`; sin `allowRetarget` → 400
  `Refusing to restore to a different server…` (`restore-target.ts:13-14,85-88`).
  Si el target es password-only → 400
  `needs SSH key authentication (password-only cannot push the artifact)`
  (`restore route:83-89`).
- **Citas:** `restore-target.ts:23-95`; `restore route:173-186`;
  `index.ts:3355-3395`.

#### P1-06 — Restore de versión vieja
- **Config:** versionado, 3 runs con contenido distinto (v1, v2, v3); restaurar
  el history de v1 a un target aparte (`targetPath`), sin tocar la fuente.
- **Verificación:** contenido == v1; nota: con `targetPath` apuntando a un
  subdirectorio dentro de `/backups` funciona (sólo se rechazan raíces exactas y
  ancestros, `local-paths.ts:166-192`).
- **Citas:** `index.ts:3240-3360`; `local-paths.ts:142-210`.

#### P1-07 — Restore de volumen a volumen nuevo
- **Pasos:** el de P0-11 con `volumeName` distinto.
- **Verificación:** `docker volume ls` en dind muestra el nuevo; inventario
  idéntico; el volumen original no cambia.
- **Citas:** `volumes.ts:109-135` (hace `docker volume create`).

#### P1-08 — Git mirror + restore
- **Servicios/seed:** repo bare en `ssh-a` (`/data/repo.git`) con commits.
- **Config:** `sourceKind=git`, `sourceType=git_repo`, `sourceGitRepoId`
  (URL `ssh://root@ssh-a:22/data/repo.git` o `root@ssh-a:/data/repo.git`,
  `sshKeyId`), destino local.
- **Pasos:** run; `POST /api/history/:id/restore {confirm:true,
  targetPath:'/data/git-restore'}`.
- **Verificación:** artifact `*.tar.gz` con `mirror.git/`; el restore extrae
  `mirror.git`; `git --git-dir=…/mirror.git fsck` OK; `git log --all` contiene
  los commits.
- **Citas:** `git/mirror.ts:221-263`; `index.ts:3426-3610` (targetPath requerido
  `:3493-3496`).

#### P1-09 — Instance meta-backup + verificación manual
- **Config:** `sourceType=lazybackup_instance`, destino local
  (`/backups/instance`), `instanceBackupPassphrase` (≥12 chars).
- **Pasos:** run; bajar el artifact (`GET /api/history/:id/download`) o leerlo del
  volumen.
- **Verificación manual:** `age -d -o inst.tar.gz artifact.tar.gz.age` (prompt de
  passphrase; el formato es age estándar, `crypto/age.ts:158-176`), luego
  `tar tzf inst.tar.gz` → `data.db`, `age-vault.json`, `ssh-keys.json`,
  `manifest.json` con `format: lazybackup-instance-v1`
  (`instance-export.ts:118-141`).
- **Citas:** `index.ts:1119-1185`; `instance-export.ts:74-174`.
- **Sin passphrase** en destino local **bajo `/backups`** se permite; fuera de la
  raíz o a server/S3/peer → falla (`index.ts:1130-1140`).

#### P1-10 — Unchanged-skip en S3
- **Config:** archive a S3: p. ej. `sourceType=docker_volume` (o path con
  `enableEncryption=true`) → `destinationKind=s3`, **sin** file retention.
- **Pasos:** run 1; run 2 sin cambios en origen.
- **Verificación:** run 2 `uploadSkipped=true`, `transferredSize=0`, misma
  `artifactPath`/`artifactSha256`; el log dice `Unchanged since the last upload
  … upload skipped` (`land-file.ts:103-124`). Cambiar 1 byte → vuelve a subir.
- **Citas:** `unchanged-skip.ts:26,35-41,89-116`; `index.ts:2301-2312`.

#### P1-11 — Bro recall
- **Pasos:** completar P0-15; **borrar** el objeto de staging del origin
  (p. ej. esperar ACK: el staging se elimina, `ack route:122-124`) y restaurar
  el run.
- **Verificación:** primer restore devuelve **202** `{status:'waiting',
  recallId}`; llamar `POST /api/peers {action:'syncNow'}` en el amigo; reintentar
  restore (o `POST /api/peers/recall` con `waitMs`) → restore OK; el log indica
  materialización desde peer.
- **Citas:** `recall-pending.ts`; `restore route:271-275`;
  `recall.ts:24-26`; `sync-worker.ts:245-298`.

#### P1-12 — Peer versioning / supersede
- **Config A (versioning off):** dos runs con contenido distinto → el segundo
  marca el history anterior `artifactRemoved=true` (razón “replaced by a newer
  run”), y restaurar el viejo da 400
  (`index.ts:2321-2340`; `retention.ts` `markSupersededPeerHistory`).
- **Config B (versioning on, versionsToKeep=2):** 3 runs; retención de peer
  borra la versión vieja (`index.ts:2282-2295`;
  `file-retention.ts:107-138`).
- **Verificación:** `GET /api/peers` (`storedBy`) y el volumen del amigo reflejan
  las versiones.

#### P1-13 — Token `read_only`
- **Pre:** password (≥12), login (guardar cookie), `POST /api/api-tokens
  {name, permissions:['read_only'], currentPassword}` → token `plaintext` una vez.
- **Verificación:** `GET /api/backups` 200; `POST /api/backups/:id/run` **403**
  `API token is read_only`; `POST /api/servers/test` 403;
  `POST /api/backups/:id/validate` 200; `POST /api/servers/:id/test` 200;
  `POST /api/servers/:id/authorize-key` permitido
  (`src/lib/auth/permissions.ts:129-145`; `middleware.ts:93-103`).
- **Citas:** `api-tokens/route.ts:48-72`; `permissions.ts`.

#### P1-14 — Success ping y timing
- **Pasos:** settings `successPingUrl=http://172.x.y.z:9000/ping` (GET default).
  Run local→local OK; run con pre-backup fallido; run a peer (sin ACK todavía).
- **Verificación:** ping 1 vez en el éxito local; 0 pings con el run fallido
  (sólo failure webhook); 0 pings mientras el peer está `waiting` y 1 tras ACK
  (`history.ts:174-183`; `mailbox-reconcile.ts:47-70`).
- **Citas:** `success-ping.ts:71-164`; `presets.ts:245-252`.

#### P1-15 — Password-only
- **Casos:** (a) path config con `destinationKind=server`, server password-only →
  save **400** `Host-side rsync/scp requires SSH key authentication…`
  (`ssh/index.ts:38-43`; `assert-transfer-keys.ts:66-69`).
  (b) `sourceType=database` con server password-only → **guarda**, pero el run
  falla al materializar el artifact (`materialize.ts:43-49`).
  (c) restore desde un destino SSH password-only → 400 con el mensaje de
  `pullServerDestinationArtifact` (`index.ts:568-572`).
- **Verificación:** `status=failed` + `errorMessage` concreta; no artifact.

#### P1-16 — S3 caído
- **Pasos:** `docker compose stop minio`; run a S3.
- **Verificación:** `status=failed`, `errorMessage` con error de conexión
  (`formatS3ConnectionError`), failure webhook disparado, sin artifact; al
  levantar minio, el mismo run funciona (reintento).
- **Citas:** `src/lib/s3/normalize.ts:40-46`; `index.ts:2356-2400` (catch).

#### P1-17 — SQLite en servidor
- **Config A:** `dbEngine=sqlite`, `sourcePath=/data/app.db` en `ssh-a` (con
  `sqlite3`) → `.sqlite.gz`; restore a `/data/app-restored.db`.
- **Config B (fallback):** quitar `sqlite3` (imagen auxiliar sin paquete) →
  dump con warning `sqlite3 is not installed … falling back to cp`
  (`database/index.ts:523-525`), run `success` pero con warning en el log.
- **Verificación:** restore reemplaza el archivo y borra `-wal/-shm`
  (`:692-713`); abrir con `sqlite3` y contar filas.
- **Citas:** `database/index.ts:516-529,1026-1045`.

#### P1-18 — server→s3 y s3→server
- **Verificación:** `server→s3` sube el árbol (uploadDirectory) y `s3→server`
  lo baja y lo empuja con rsync; inventarios coinciden.
- **Citas:** `index.ts:1968-2007,2024-2060`.

#### P1-19 — Restore desde destino SSH
- **Pasos:** backup local→`ssh-b:/data/art` (árbol o archive); restore con el
  destino original; el artifact se pullea desde `ssh-b` con clave.
- **Verificación:** log `Materialized artifact on this host for restore`; el
  contenido coincide; `probeRemotePathKind` distingue `dir` vs `file`.
- **Citas:** `index.ts:568-620`; `index.ts:2623-2700` (rama `server` de
  `resolveLocalPathRestoreTree`, `:2688-2697`).

---

### 9.5 Fichas P2

#### P2-01 — Volumen “local” (lb→dind)
- **Pre:** §0.2 resuelto (mismo volumen en `/tmp` de lb y dind, más
  `Y`/`TMPDIR`). Config `sourceKind=local`, `sourceType=docker_volume`.
- **Verificación:** `GET /api/docker/volumes` lista el volumen; run OK; restore
  OK. Sin el fix, el run falla con `ENOENT` al enganchar el tar (documentar como
  “no soportado sin FS compartido”).

#### P2-02 — DB con `docker exec` en dind
- **Pre:** un contenedor Postgres corriendo en dind (p. ej.
  `docker -H tcp://dind:2375 run -d --name pg -e POSTGRES_PASSWORD=… postgres:16-alpine`).
  Config `sourceKind=server` (`ssh-docker`), `dbClient=docker`,
  `dbContainer=pg`, `dbHost=127.0.0.1` (o el nombre del contenedor en la red de
  dind), creds por `docker inspect`/db-hints (`GET /api/servers/:id/docker/containers/…/db-hints`).
- **Verificación:** `.sql.gz` válido; restore con el mismo `dbClient`.
- **Citas:** `database/index.ts:371-388,407-418`.

#### P2-03 — s3→s3
- **Verificación:** relay vía LB (descarga a tmp y sube); conteos coinciden;
  no hay egress directo S3→S3.
- **Citas:** `index.ts:2067-2098`.

#### P2-04 — DR con recovery kit (peer)
- **Pasos:** en la instancia con peers, `POST /api/peers {action:'recoveryKit',
  peerId, currentPassword}` (sesión locked) → kit; instancia nueva (volumen de
  datos vacío): `POST /api/recovery {action:'importKit', kit}` →
  `requestInventory` → `fetch {objectKey}` → `stage {passphrase}` → reiniciar
  `lb` (el staged se aplica antes de abrir la BD,
  `src/instrumentation.node.ts:8-19`).
- **Verificación:** la BD nueva contiene la config/history; `data.db.pre-restore-*`
  queda como respaldo (`apply-pending.ts:40-47`).
- **Citas:** `src/app/api/recovery/route.ts`; `src/lib/recovery/*`.

#### P2-05 — Vault export/import + restore cifrado en LB nuevo
- **Pasos:** exportar identity (`POST /api/encryption {action:'exportPassphrase',
  keyId, passphrase}` → armored age, `encryption/route.ts:192-203`); en la
  instancia nueva, `POST /api/encryption {action:'import', identity}`. Para
  restaurar un artifact S3 viejo, la instancia nueva **necesita** history →
  copiar `data.db` (instance meta-backup) o re-crear el config y **no** hay
  endpoint de restore por artifact. **DUDA/limitación de producto**: documentar
  que el DR “solo S3” no existe; el camino es DB + vault.
- **Verificación:** un `.age` bajado se descifra con la identity importada
  (se puede probar con `age -d` fuera de LB).

#### P2-06 — Cuotas y owner controls de peer
- **Pasos:** `setAcceptBackups {enabled:false}` → run a peer falla 403
  (`accept_backups`); `setStoreLimit {storeLimitGb:0.001}` (o el mínimo) → subida
  rechazada por quota (`land-file.ts:246-252`;
  `staging.ts assertStagingQuota`); `purgeStoredBackups` (sólo sesión de
  navegador, no Bearer → 403, `peers/route.ts:293-301`).
- **Verificación:** errores 403/400 y `usedBytes` en `GET /api/peers`.

#### P2-07 — `authorize-key`
- **Pasos:** `POST /api/servers/:id/authorize-key` (sesión o `authorize_keys`/
  `remote_exec`) con una pubkey; luego `ssh -i <priv> root@ssh-a true`.
- **Verificación:** 200 + clave en `~/.ssh/authorized_keys`; `DELETE` la quita;
  audit `authorize_key`/`revoke_key`.
- **Citas:** `AGENTS.md` (tokens); `src/lib/ssh/authorize-key.ts`.

#### P2-08 — MCP read_only
- **Pasos:** token `read_only`, `POST /mcp` `tools/list` → sin tools mutantes;
  `exec_command` ausente; `POST /mcp` `tools/call` de escritura → error.
- **Citas:** `src/lib/mcp/discovery.ts`, `register.ts`; `AGENTS.md`.

---

## 10. Checklist de wiring para el compose (derivado de lo anterior)

1. `lb`/`lb-peer`: `ALLOW_ARBITRARY_LOCAL_PATHS=true`,
   `ALLOW_PRIVATE_S3_ENDPOINTS=true`, `ALLOW_PRIVATE_PEER_URLS=true`,
   `ALLOW_LAN_WEBHOOKS=true` (ya está), `BACKUP_STORAGE_PATH=/backups`,
   `DATABASE_URL=file:/app/data/data.db`, `HOSTNAME=0.0.0.0` (ya está).
2. `lb`/`lb-peer`: `DOCKER_HOST=tcp://dind:2375` y CLI de Docker (ya está);
   **volumen compartido con dind en `/tmp`** (falta; §0.2).
3. `ssh-docker`: mismo volumen en `/tmp` (falta) además de su wrapper
   `DOCKER_HOST` (ya está).
4. `dind`: `alpine` pre-pulleada (o egress, ya está), volúmenes de prueba creados
   ahí.
5. Receptor de webhooks: **IP fija** (`ipv4_address`) y URLs con IP literal
   (§0.3); si no, todos los tests de webhook fallan silenciosamente (el error
   queda en `docker compose logs lb`).
6. MinIO: perfil con `endpoint: http://minio:9000`, `forcePathStyle: true`,
   bucket `lbt-dst`/`lbt-src` (ya creados por `minio-init`).
7. Para tokens: setear password (≥12) antes de crearlos; correr los tests de auth
   en serie (buckets en memoria, §8).
8. Para Bro: `setBaseUrl` en ambas instancias **antes** de invitar; usar
   `syncNow` en el peer para ACKs rápidos; no encadenar >10 `pair` por 10 min.
9. Para volúmenes: crear datos en dind, no en el host; recordar que el tar se
   escribe con la imagen `alpine` (sin tag).

---

## 11. Dudas / verificar en la práctica

1. **`mariadb-client` y `mysqldump`:** `src/lib/database/index.ts:111-121`
   elige `mysqldump`/`mysql` para `dbEngine=mysql` y `mariadb-dump`/`mariadb`
   para `mariadb`. Alpine suele proveer symlinks `mysql`/`mysqldump` en
   `mariadb-client`, pero **no está verificado en este entorno**; chequear
   `command -v mysqldump mysql mariadb-dump mariadb` en `ssh-a` antes de sumar
   el caso `mysql`.
2. **Versión de `pg_dump` vs server:** `postgres:16-alpine` en el compose y
   `postgresql-client` de Alpine 3.21 pueden no ser la misma major. `pg_dump`
   más nuevo que el server funciona; más viejo falla. Fijar la versión del
   cliente o usar el contenedor de la DB (`dbClient=docker`).
3. **Semántica exacta de `docker -v` con path inexistente en el daemon:** el
   código asume que el tar queda en `<tmpdir>` del host del CLI. Docker crea un
   directorio vacío del lado del daemon, por lo que el fallo real puede ser
   `ENOENT` al enganchar o un artifact de 0 bytes; **probar una vez** y capturar
   el mensaje para el test de regresión.
4. **No hay env para el intervalo del sync worker** (45 s fijo,
   `sync-worker.ts:28`). Si se quiere un test periódico (sin `syncNow`), hay que
   esperar hasta ~45 s o tocar código.
5. **No hay endpoint para “restaurar un artifact S3 suelto”.** El DR requiere
   history (BD) o recovery kit; si el suite quiere un test de “S3 como única
   copia”, no es un flujo soportado por la UI/API actual.
6. **`age` CLI** no está en la imagen; para verificar a mano el instance backup
   hace falta un contenedor con `age`/`rage` o un script con `age-encryption`
   (Bun). El formato es estándar, así que el CLI sirve.
7. **`GET /api/status`** y `build-status` pueden reportar docker/destinos; no se
   auditó su contenido para asserts (fuera del alcance).
8. **Password-only + server source para database/volume/instance:** el save no
   lo bloquea (`assert-transfer-keys.ts` sólo mira path) y el run falla al
   necesitar `ssh-keygen`/clave; el mensaje exacto depende del punto
   (`resolvePrivateKeyForServer`, `src/lib/ssh/index.ts:38-43`).
