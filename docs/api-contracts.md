# Contratos de la API HTTP de LazyBackup

Referencia para escribir escenarios E2E contra LazyBackup **solo por HTTP** (`/api/*` + `/mcp`), con sesión por cookie o `Authorization: Bearer`.

- Repo estudiado: `/home/cnk/L/lazybackup` @ `26bc653` (2026-12-04), versión `0.5.2`.
- Las rutas `archivo:línea` son **relativas a `/home/cnk/L/lazybackup`**. Son la fuente de verdad de cada contrato.
- Convención de este doc: `…` en una respuesta JSON significa "campos omitidos por brevedad", no que el campo no exista.
- Los IDs son `nanoid` o `randomUUID` según la tabla; **no asumas formato** (`src/lib/db/schema.ts`, AGENTS.md pitfall 9).

---

## 0. Reglas transversales

### 0.1 Formato de errores

Todas las rutas devuelven `{ "error": string, "details"?: unknown }`
(`src/app/api/[...notFound]/route.ts` para 404 de rutas inexistentes; cada ruta para el resto).

- `400` → validación Zod (`details` = `error.issues`) o regla de negocio.
- `401` → no autorizado / peer Bearer inválido / password de step-up incorrecta o token de step-up inválido.
- `403` → CSRF, token `read_only`, falta `remote_exec`, o falta la prueba de step-up.
- `404` → recurso inexistente.
- `405` → método no exportado en una ruta **estática** (`Allow` header).
- `409` → conflicto (destino duplicado, backup/restore concurrente, recurso en uso).
- `415` → falta `Content-Type: application/json` en una mutación con body.
- `429` → rate limit (login/setup/pair/step-up); trae `Retry-After`.
- `500` → error no clasificado.

### 0.2 Orden de los gates (middleware)

`src/middleware.ts`:

1. Rutas públicas (`src/lib/auth/public-paths.ts`) saltean el gate; solo se valida método (`src/middleware.ts:51-53`).
2. Auth: cookie `lb_session` **o** `Authorization: Bearer <api-token>` (`src/middleware.ts:55-73`, `src/lib/auth/index.ts:163-201`).
   - Sin auth en `/api/*` o `/mcp` → `401 {"error":"Unauthorized"}`.
   - Páginas → redirect a `/login`.
3. CSRF **solo si hay auth habilitada y la vía es cookie** (`src/middleware.ts:83-91`).
4. `read_only` en Bearer (`src/middleware.ts:93-103`).
5. Método no permitido → `405` + `Allow` (`src/middleware.ts:107-108`).
6. `Content-Type` JSON en mutaciones con body → `415` (`src/middleware.ts:110-122`).

Rutas públicas exactas (`src/lib/auth/public-paths.ts`): `/login`, `/api/health`, `/api/auth/status|login|setup`, `/api/auth/webauthn/login`, `/api/peers/pair`, `/manifest.webmanifest`, `/api/peers/store(/…)`, `/api/peers/agent/*`, assets de Next y archivos de la raíz. **`/api/auth/logout`, `/api/auth/password`, `/api/api-tokens`, `/api/encryption` y `/mcp` están detrás del gate.**

### 0.3 CSRF exacto (cliente con cookie)

`src/lib/auth/csrf.ts:93-131`:

- Solo aplica a métodos inseguros (`POST/PUT/PATCH/DELETE`); `GET/HEAD/OPTIONS` están exentos (`csrf.ts:14-18`).
- Si viene `Sec-Fetch-Site`: debe ser `same-origin` o `none`; cualquier otro valor → `403` (`csrf.ts:99-108`).
- Si **no** viene `Sec-Fetch-Site` y **no** viene `Origin` → **permitido** (cliente no-browser) (`csrf.ts:110-114`).
- Si viene `Origin`: su `host` (incluye puerto) debe estar en `{AUTH_PUBLIC_URL.host, X-Forwarded-Host si AUTH_TRUST_PROXY=true, Host}` (`csrf.ts:33-87, 116-130`).
- No hay token CSRF aparte.

**Recomendación para el cliente E2E:** no enviar `Sec-Fetch-Site` ni `Origin`, o enviar `Origin` exactamente igual al `Host` con el que se conecta (`http://127.0.0.1:3000` ≠ `http://localhost:3000`). Un `fetch` de Node no manda esos headers por defecto.

### 0.4 `Content-Type` JSON

`src/lib/auth/request-content.ts:35-46` + `13-19`:

- Aplica a métodos inseguros sobre `/api/*` y `/mcp` **cuando hay body** (`content-length != 0` o `transfer-encoding`).
- El media type debe ser exactamente `application/json` (se ignoran parámetros como `; charset=utf-8`).
- **Excepción**: las rutas peer excluidas del matcher (`/api/peers/store`, `/api/peers/store/…`, `/api/peers/agent/…`) no pasan por este chequeo; `agent/pending` y `store` reciben `application/octet-stream` (`src/middleware.ts:145-147`).
- `POST` sin body (p. ej. `…/run`, `…/toggle`, `…/validate`, `logout`) **no** exige `Content-Type`.
- `DELETE` sin body tampoco.

### 0.5 Permisos de API tokens

`src/lib/auth/permissions.ts`:

| permiso | efecto |
|---|---|
| (ninguno) | escritura completa por Bearer; **no** puede setear/cambiar `preBackupCommands` ni ejecutar shell remoto |
| `remote_exec` | permite `preBackupCommands`, `POST /api/servers/:id/exec`, y `authorize-key` |
| `read_only` | bloquea mutaciones REST y MCP; excepciones: `GET`, `/mcp`, `POST /api/backups/:id/validate`, `POST /api/servers/:id/test`, `POST /api/s3-profiles/:id/test`, `POST|DELETE /api/servers/:id/authorize-key` (`permissions.ts:129-145`) |
| `authorize_keys` | permite `POST|DELETE /api/servers/:id/authorize-key` (combinable con `read_only`) |

`read_only` y `remote_exec` son mutuamente excluyentes (`permissions.ts:60-63`).

---

## 1. Autenticación y sesión

### 1.1 `POST /api/auth/setup` — primer arranque (público)

`src/app/api/auth/setup/route.ts`

- Auth: pública. Rate limit `setup:<clientKey>` (mismo algoritmo que login).
- `Content-Type: application/json` obligatorio (`setup.ts:50-55`).
- Body (`src/app/api/auth/setup/route.ts:23-31`):

```ts
z.union([
  { skip: true },
  { password: string(min 1), skip?: true },
])
```

- Reglas: solo si `isAuthEnabled()` es false (`setup.ts:57-62`). `skip:true` sin password marca setup completado y **no** setea cookie (`setup.ts:67-71`). Password ≥ **12** caracteres (`src/lib/auth/constants.ts:32`, `password.ts:5-10`).
- Respuestas:
  - `200 {ok:true, skipped:true}` (skip)
  - `200 {ok:true, skipped:false}` + `Set-Cookie: lb_session=…` (password)
  - `400 {error:"Password is already configured"}` / `400 {error:"Password must be at least 12 characters"}` / `400` Zod / `415` / `429`.
- Ejemplo:

```json
{ "password": "correct horse battery" }
```

Con `curl -c jar.txt` o guardando `set-cookie` alcanza: la respuesta ya deja la sesión iniciada.

### 1.2 `POST /api/auth/login` (público)

`src/app/api/auth/login/route.ts`

- Body (`login.ts:19-21`): `{ "password": string(min 1) }`.
- `Content-Type: application/json` obligatorio (`login.ts:38-43`).
- Respuestas:
  - `200 {ok:true}` + cookie.
  - `400 {error:"Login is not enabled"}` si no hay password (passkey-only o instancia abierta) (`login.ts:46-52`).
  - `401 {error:"Invalid password"}` (cuenta como fallo de rate limit).
  - `429 {error:"Too many attempts. Try again shortly."}` + `Retry-After` (segundos).
- Rate limit (`src/lib/auth/rate-limit.ts:12-15, 85-105`): ventana 15 min, umbral 5 fallos; el bloqueo arranca en 1 s y duplica hasta 60 s (`min(60s, 2^(fallos-5))`). Un login exitoso borra el bucket (`rate-limit.ts:107-109`). Sin `AUTH_TRUST_PROXY=true` la clave es `instance`: **todos los clientes comparten el bucket**.

```json
{ "password": "correct horse battery" }
```

### 1.3 `POST /api/auth/logout`

`src/app/api/auth/logout/route.ts`

- Auth: sesión válida (cookie). Body: ninguno.
- `200 {ok:true}` + `Set-Cookie` que borra `lb_session` (Max-Age=0).
- `401 {error:"Unauthorized"}` sin sesión.

### 1.4 `GET /api/auth/status` (público)

`src/app/api/auth/status/route.ts` + `src/lib/auth/index.ts:203-226`

```json
{
  "authEnabled": true,
  "authSetupCompleted": true,
  "authenticated": true,
  "hasPassword": true,
  "hasPasskeys": false,
  "passkeyCount": 0
}
```

- `authenticated` es true cuando la instancia está abierta (sin auth) o cuando la cookie/Bearer es válida.
- Refresca la cookie deslizante si corresponde (`status.ts:19-21`).

### 1.5 Cookie de sesión

`src/lib/auth/session.ts` + `constants.ts:6-9`

- Nombre: `lb_session`. Valor firmado `exp.epoch.HMAC` (`session.ts:66-76`).
- Flags (`session.ts:161-169`): `HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000` (30 días). `Secure` solo si `AUTH_COOKIE_SECURE=true`.
- Refresh deslizante: se re-emite cuando le quedan ≤ 29 días (`SESSION_REFRESH_AFTER_SECONDS = 24h`), en `status`, en el middleware (`src/middleware.ts:124-128`) y en login/setup.
- El epoch (`sessionEpoch`) se incrementa al cambiar/setear password → **todas las cookies viejas dejan de valer** (`src/app/api/auth/password/route.ts:84-89, 137-139`).

### 1.6 Step-up (prueba fresca) y API tokens

`src/lib/crypto/vault-step-up.ts`

- Acciones que lo requieren: crear/listar/borrar API tokens, registrar passkey, y mutar/exportar el vault age (`vault-step-up.ts:43-53`, `src/app/api/api-tokens/route.ts:64-68`, `src/app/api/encryption/route.ts:145-154`).
- Formas de probarlo (`vault-step-up.ts:156-199`):
  1. `currentPassword` (si hay app password). Sin ella → `403`; incorrecta → `401`; exceso → `429` + `Retry-After`.
  2. `stepUpToken` de un assertion WebAuthn fresco (`POST /api/auth/webauthn/step-up`); token inválido/expirado → `401`.
  3. Instancia sin password ni passkeys: el gate de sesión alcanza.
- El token de step-up dura **2 minutos**, es de un solo uso y está atado a la cookie de sesión (`vault-step-up.ts:57-62, 68-96`).

#### `POST /api/api-tokens`

`src/app/api/api-tokens/route.ts:15-20`

```ts
{
  name: string (1..100),
  permissions?: Array<'remote_exec'|'read_only'|'authorize_keys'>,
  currentPassword?: string,
  stepUpToken?: string (min 20)
}
```

- Requiere **sesión de browser en instancia bloqueada** (`requireLockedBrowserSession`, `api-tokens/route.ts:50-56`). Es decir: con password o passkey configurados. En una instancia abierta (sin password) responde `401 {"error":"Session required to manage API tokens"}`.
- `201` + `{ id, name, tokenPrefix, permissions, createdAt, lastUsedAt, revokedAt, token }`; **`token` es el plaintext `lb_<64 hex>` y se devuelve una sola vez** (`api-tokens/route.ts:71-72`, `src/lib/auth/api-tokens.ts:48-78`).
- Errores: `401` sin cookie, `403` sin step-up, `429` step-up, `400` permiso desconocido o `read_only`+`remote_exec`.

```json
{
  "name": "e2e-runner",
  "permissions": [],
  "currentPassword": "correct horse battery"
}
```

Script mínimo (Node, sin dependencias):

```js
const BASE = process.env.LB_BASE ?? 'http://127.0.0.1:3000'

async function api(path, { method = 'GET', body, cookie, token } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      // Origin/ Sec-Fetch-Site omitidos a propósito (cliente no-browser)
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const setCookie = res.headers.get('set-cookie')
  const text = await res.text()
  return { status: res.status, json: text ? JSON.parse(text) : null, setCookie }
}

// 1) setup (solo primera vez)
await api('/api/auth/setup', { method: 'POST', body: { password: 'correct horse battery' } })
// 2) login
const login = await api('/api/auth/login', {
  method: 'POST',
  body: { password: 'correct horse battery' },
})
const cookie = login.setCookie.split(';')[0] // lb_session=…
// 3) mint token (step-up con currentPassword)
const minted = await api('/api/api-tokens', {
  method: 'POST',
  cookie,
  body: { name: 'e2e', permissions: [], currentPassword: 'correct horse battery' },
})
const token = minted.json.token
```

> `fetch` de Node puede exponer varias cookies en un mismo header `set-cookie`; en este flujo solo importa `lb_session`. Si usás cliente con cookie jar, alcanza con guardar `lb_session`.

#### Otros endpoints de tokens

- `GET /api/api-tokens` → array de `PublicApiToken` (sin plaintext). Sesión solamente (`api-tokens/route.ts:33-46`). `?includeRevoked=1` incluye revocados.
- `DELETE /api/api-tokens/:id` → `200` con el token revocado, `404` si no existe/ya revocado. Sesión solamente (`api-tokens/[id]/route.ts:5-28`).

---

## 2. SSH keys y servidores

### 2.1 `POST /api/ssh-keys`

`src/app/api/ssh-keys/route.ts`

- Auth: sesión/Bearer con escritura. `Content-Type: application/json`.
- Schema (`ssh-keys/route.ts:24-29`):

```ts
{
  name: string (min 1),
  privateKeyPath?: string,
  publicKeyPath?: string,
  privateKeyContent?: string
}
```

- Exactamente **uno** de `privateKeyContent` / `privateKeyPath` (ambos → `400`; ninguno → `400`) (`ssh-keys/route.ts:126-138`).
- El material se parsea antes de guardar (`validatePrivateKeyMaterial`): claves con passphrase se rechazan con mensaje explícito (`src/lib/ssh/key-validate.ts:84-158`). Acepta `\n` literales y CRLF.
- Respuesta `201`: `{ id, name, createdAt, updatedAt, hasPrivateKeyContent, [publicKeyPath|privateKeyPath] }` — **nunca** devuelve la privada (`src/lib/api/redact.ts:135-154`).

```json
{
  "name": "e2e-key",
  "privateKeyContent": "-----BEGIN OPENSSH PRIVATE KEY-----\n...\n-----END OPENSSH PRIVATE KEY-----\n"
}
```

Atajo: `POST /api/ssh-keys/generate` con `{ "name"?: string }` (o body vacío) crea una Ed25519 y devuelve
`201 { id, name, publicKey, installCommand, createdAt, updatedAt }` (`src/app/api/ssh-keys/generate/route.ts:11-49`). No devuelve la privada; usá el `installCommand` en el host destino.

Otros:

- `GET /api/ssh-keys` → `{ storedKeys: [...con usedByServers/usedByGitRepos], systemKeys: [] }`; `?includeSystem=true` lista `~/.ssh` del host (`ssh-keys/route.ts:73-111`).
- `GET /api/ssh-keys/:id` → metadata + usos, sin privada (`ssh-keys/[id]/route.ts:30-73`).
- `DELETE /api/ssh-keys/:id` → `409` si la usa un server o Git repo (`ssh-keys/[id]/route.ts:184-232`).
- `GET /api/ssh-keys/:id/install-command` → `{ id, name, publicKey, installCommand }`; `400` si la clave guardada no parsea o es solo path ilegible (`ssh-keys/[id]/install-command/route.ts:66-73`).

### 2.2 `POST /api/servers`

`src/app/api/servers/route.ts`

- Schema (`src/lib/ssh/key-validate.ts:23-38`):

```ts
{
  name: string (min 1),
  host: string (min 1),
  port: number int 1..65535 (default 22),
  username: string (min 1),
  authType: 'password' | 'key',
  password?: string | null,
  privateKey?: string | null,
  sshKeyId?: string | null,
  systemKeyPath?: string | null
}
```

- `authType=password` exige `password` no vacío (`key-validate.ts:239-247`).
- `authType=key` exige **al menos uno** de `privateKey`, `sshKeyId`, `systemKeyPath`; si viene `privateKey` inline se parsea; si viene `sshKeyId`, la fila debe existir y tener material usable; si viene `systemKeyPath`, el archivo debe existir y parsear (`servers/route.ts:48-78`, `key-validate.ts:250-277`).
- Solo se persisten los campos del método elegido (`servers/route.ts:80-103`).
- Respuesta `201`: fila redactada `{ id, name, host, port, username, authType, sshKeyId, systemKeyPath, hasPassword, hasPrivateKey, createdAt, updatedAt }` (`servers/route.ts:108-111`).

```json
{
  "name": "e2e-ssh",
  "host": "127.0.0.1",
  "port": 2222,
  "username": "tester",
  "authType": "key",
  "sshKeyId": "<sshKeyId>"
}
```

- `PUT /api/servers/:id`: mismos campos. `password`/`privateKey` vacíos conservan el secreto; `null` explícito también (el merge usa `validatedData.password?.trim() ? nuevo : existing`, así que para **borrar** un secreto usá `authType` distinto) (`servers/[id]/route.ts:106-122`). `sshKeyId`/`systemKeyPath` sí aceptan `null` para limpiar.
- `DELETE /api/servers/:id` → `409` con `backups` si está referenciado (`servers/[id]/route.ts:222-248`).
- `GET /api/servers` → array; cada item tiene `hasPassword/hasPrivateKey` (`src/lib/api/redact.ts:13-23`). `GET /api/servers/:id` agrega `usedByBackups` (`servers/[id]/route.ts:52-72`).

### 2.3 Test de conexión

- `GET /api/servers/:id/test` — **el route exporta GET**, no POST (`src/app/api/servers/[id]/test/route.ts:7-11`). Respuesta:

```json
{
  "success": true,
  "rsyncAvailable": true,
  "scpAvailable": true,
  "dockerAvailable": false,
  "message": "Connection successful. …",
  "authType": "key"
}
```

  (`src/lib/ssh/index.ts:240-291`). Error de conexión → igual `200` con `success:false` y `message`; `404` server inexistente.
- `POST /api/servers/test` — prueba ad-hoc **sin guardar**: body `{host, username, authType, port?, password?|privateKey?|sshKeyId?|systemKeyPath?}`; exige `host`, `username`, `authType` (`src/app/api/servers/test/route.ts:14-30`). Denegado a tokens `read_only` (`permissions.ts:137-144`).

### 2.4 Host key TOFU

`src/lib/ssh/known-hosts.ts:68-96`

- La primera conexión SSH **pinea** la host key en el archivo de known_hosts de la app y conecta; la respuesta no pide confirmación.
- Si la key cambia → falla cerrado con `SSH host key mismatch … Refusing to connect`, sin opción de override por API.
- Archivo: `LAZYBACKUP_KNOWN_HOSTS` si está seteado; si no, junto a la DB (`dirname(DATABASE_URL)` + `ssh_known_hosts`); si no, `BACKUP_STORAGE_PATH/ssh_known_hosts` (`known-hosts.ts:98-116`).
- Un `GET /api/servers/:id/test` ya pinea la key, así que un E2E que recrea el contenedor SSH en el mismo host:puerto con otra key va a fallar hasta borrar esa entrada.

### 2.5 Descubrimiento Docker (útil para armar payloads)

- `GET /api/docker/volumes` → `{ volumes: string[] }` del host (`src/app/api/docker/volumes/route.ts:8-34`).
- `GET /api/docker/containers` → `{ containers: string[] }` (corriendo) (`src/app/api/docker/containers/route.ts:8-35`).
- `GET /api/servers/:id/docker/volumes` → `{ volumes: string[] }` (`src/app/api/servers/[id]/docker/volumes/route.ts:9-43`).
- `GET /api/servers/:id/docker/containers` → `{ containers: string[] }`.
- `GET /api/servers/:id/docker/containers/:name/db-hints` → `{hints:{engine,user,password?,database,…}}` inferido de `docker inspect`; el password solo se incluye para sesión, un Bearer recibe `hasPassword` (`src/app/api/servers/[id]/docker/containers/[name]/db-hints/route.ts:34-47`, `src/lib/api/redact.ts:156-166`).
- Docker ausente → `400 {error, code}` (`src/app/api/docker/volumes/route.ts:21-33`).

---

## 3. S3 y Git

### 3.1 `POST /api/s3-profiles`

`src/app/api/s3-profiles/route.ts` + `src/lib/s3/schema.ts:4-16`

```ts
{
  name: string (trim, min 1),
  endpoint: string URL,
  region: string (trim, min 1, default "us-east-1"),
  bucket: string (trim, min 1),
  accessKeyId: string (trim, min 1),
  secretAccessKey: string (trim, min 1),
  forcePathStyle: boolean (default true)
}
```

- Validaciones de negocio al guardar (`src/lib/s3/bucket.ts:13-37, 58-82`):
  - Bucket 3..63, `[a-z0-9.-]`, empieza/termina alfanumérico, sin `..`, no IP.
  - Endpoint: `http(s)`; loopback/private/link-local/metadata se rechazan salvo `ALLOW_PRIVATE_S3_ENDPOINTS=true` (`src/lib/s3/endpoint.ts:120-158`). Hostnames se resuelven al **usar** el perfil (`endpoint.ts:160-179`).
- `201` con `{ id, name, endpoint, region, bucket, forcePathStyle, accessKeyId, hasSecretAccessKey, createdAt, updatedAt }`; Bearer ve `accessKeyId` enmascarado (`redact.ts:25-53`).
- `PUT /api/s3-profiles/:id`: `secretAccessKey` vacío/omitido conserva el guardado (`src/lib/s3/schema.ts:18-23`).
- `DELETE /api/s3-profiles/:id`: `409` si está en uso.

```json
{
  "name": "minio-e2e",
  "endpoint": "http://127.0.0.1:9000",
  "region": "us-east-1",
  "bucket": "lazybackup-e2e",
  "accessKeyId": "minioadmin",
  "secretAccessKey": "minioadmin",
  "forcePathStyle": true
}
```

(Con MinIO local hace falta `ALLOW_PRIVATE_S3_ENDPOINTS=true`.)

- `GET /api/s3-profiles/:id/test` — el route exporta **GET** (`src/app/api/s3-profiles/[id]/test/route.ts:7-21`): `200 {success:true,message:"S3 connection OK"}` o `400 {error}`.
- `POST /api/s3-profiles/test` — ad-hoc con el body del schema; no persiste (`src/app/api/s3-profiles/test/route.ts:7-27`). Denegado a `read_only`.

### 3.2 `POST /api/git-repos`

`src/app/api/git-repos/route.ts` + `src/lib/git/schema.ts:4-33`

```ts
{
  name: string (trim, min 1),
  url: string (trim, min 1),
  sshKeyId?: string | null
}
```

- URLs aceptadas (`src/lib/git/mirror.ts:27-79`): `https://…` (sin user/pass embebidos), `ssh://…`, `git@host:org/repo.git`.
- Si la URL es SSH (`ssh://` o scp-like) **exige** `sshKeyId` (`git/schema.ts:21-27`); la fila de la key debe existir y parsear (`git-repos/route.ts:20-38`).
- `201` → `{ id, name, url, sshKeyId, createdAt, updatedAt }`.
- `GET /api/git-repos/:id/test` — **GET** (`src/app/api/git-repos/[id]/test/route.ts:9-36`): `200 {success:true,message:"N refs",refCount:N}` o `400`. Timeout `ls-remote` 20 s, SSH connect 10 s (AGENTS.md pitfall 20).
- `POST /api/git-repos/test` — ad-hoc; `400`/`404` si la key no existe (`src/app/api/git-repos/test/route.ts:10-46`). Denegado a `read_only`.

```json
{ "name": "demo", "url": "https://github.com/octocat/Hello-World.git" }
```

---

## 4. Backups (`/api/backups`)

### 4.1 Schema de creación (POST)

`src/lib/backup/schema.ts:29-98` (`backupConfigSchema`), reglas `100-342`, normalización `343-416`.

| campo | tipo | req | default | notas |
|---|---|---|---|---|
| `name` | string min 1 | ✅ | — | |
| `sourceKind` | `local\|server\|s3\|git` | — | `server` | |
| `serverId` | string\|null | si `sourceKind=server` | null | debe existir |
| `sourceS3ProfileId` | string\|null | si `sourceKind=s3` | null | debe existir |
| `sourceGitRepoId` | string\|null | si `sourceKind=git` | null | debe existir |
| `destinationKind` | `local\|server\|s3\|peer` | — | `local` | |
| `destinationServerId` | string\|null | si `destinationKind=server` | null | |
| `destinationS3ProfileId` | string\|null | si `destinationKind=s3` | null | |
| `destinationPeerId` | string\|null | si `destinationKind=peer` | null | debe existir |
| `sourceType` | `path\|docker_volume\|database\|lazybackup_instance\|git_repo` | — | `path` | |
| `sourcePath` | string | salvo instance/git | `""` | path, prefijo S3, volumen, DB o archivo SQLite |
| `destinationPath` | string min 1 | ✅ | — | path, prefijo S3/peer, dir remoto |
| `schedule` | string cron 5 campos | ✅ | — | validado con `getNextCronDate` (`schema.ts:18-22`) |
| `excludePatterns` | string\|null | — | null | se limpia en instance/database/git |
| `preBackupCommands` | string\|null | — | null | Bearer sin `remote_exec` → `403`; se limpia en instance/git |
| `dbEngine` | `postgres\|mysql\|mariadb\|sqlite`\|null | si database | null | |
| `dbClient` | `native\|docker`\|null | si database no-sqlite | null | sqlite fuerza `native` |
| `dbContainer` | string\|null | si `dbClient=docker` | null | `^[a-zA-Z0-9][a-zA-Z0-9_.-]*$` |
| `dbHost` | string\|null | — | `127.0.0.1` | default aplicado en transform |
| `dbPort` | int 1..65535\|null | — | null | `""`/null → null |
| `dbUser` | string\|null | si database no-sqlite | null | |
| `dbPassword` | string\|null | — | `""` | se guarda; `null` → `""` |
| `instanceBackupPassphrase` | string\|null | — | null | ≥ **12** si se provee (`MIN_WRAP_PASSPHRASE_LENGTH`, `src/lib/crypto/constants.ts:1-2`); obligatoria si `destinationKind=peer` |
| `enabled` | boolean | — | `true` | |
| `enableEncryption` | boolean | — | `false` | forzado `true` en peer; forzado `false` en instance |
| `deleteExtraneous` | boolean | — | `false` | solo efectivo en path plano, dest no S3/peer, sin encryption |
| `enableVersioning` | boolean | — | `false` | |
| `versionsToKeep` | int 1..100\|null | — | `5` | null = conservar todas |
| `enableFileRetention` | boolean | — | `false` | incompatible con versioning |
| `retentionMaxAge` | int 1..3650\|null | — | `30` | |
| `retentionMaxAgeUnit` | `days\|months`\|null | — | `days` | |
| `retentionMinKeep` | int 1..10000\|null | — | `5` | |

Reglas que rechazan con `400` (Zod `superRefine`):

- `sourcePath` vacío salvo `lazybackup_instance` / `git_repo` (`schema.ts:102-108`).
- `sourceKind=server` sin `serverId`; `s3` sin `sourceS3ProfileId`; `git` sin `sourceGitRepoId` (`110-152`).
- `s3` solo admite `sourceType=path`; `git` solo `sourceType=git_repo`; `sourceType=git_repo` exige `sourceKind=git` (`120-160`).
- `destinationKind=server|s3|peer` sin su id (`162-190`).
- `docker_volume` solo con `sourceKind` local/server y nombre válido (`192-207`).
- `lazybackup_instance` exige `sourceKind=local`, passphrase ≥12 si viene, y passphrase obligatoria con destino peer (`209-232`).
- `database`: no S3; exige `dbEngine`; sqlite prohíbe `dbClient=docker`; no-sqlite exige `dbClient`, `dbUser`, `DB_NAME_RE(sourcePath)`; docker exige `dbContainer` (`234-307`).
- `enableVersioning` + `enableFileRetention` → `400` (`309-315`).
- Mismo path en el mismo endpoint (local↔local, mismo server, mismo perfil S3) → `400` (`317-341`).

Normalizaciones del transform (`schema.ts:343-416`): `sourceKind` se fuerza a `local` en instance y `git` en git; `sourcePath` se reemplaza por `lazybackup-instance` / `git-mirror`; ids que no aplican se ponen `null`; `enableEncryption` y `deleteExtraneous` se recalculan; `dbClient` sqlite → `native`; `dbHost` default `127.0.0.1`; `preBackupCommands`/`excludePatterns` se limpian donde no aplican.

Semántica de los campos de ejecución:

- `preBackupCommands`: comandos **separados por líneas**; se ejecutan todos en orden en el source (SSH si `sourceKind=server`, shell local si es local) **antes** de tocar el destino; cualquier exit ≠ 0 aborta y el `logOutput` del history fallido conserva la salida (`src/lib/backup/pre-backup.ts:1-60`, `src/lib/backup/index.ts:987-1017`). Se saltean en S3/Git/instance (`index.ts:233-239`).
- `excludePatterns`: patrones rsync **separados por líneas** (`split('\n').filter(Boolean)`, `src/lib/backup/index.ts:888-892`). Se aplican a rsync/push de path y al empaquetado cifrado; en Git no aplican y en un source S3 **no** filtran la descarga del prefijo (`downloadPrefix` no recibe patrones, `index.ts:2010-2021`).
- `deleteExtraneous`: `rsync --delete` para path trees. Se fuerza a `false` si hay cifrado, destino S3/peer, o source S3/Git (`schema.ts:354-361`).

**Además del Zod, el POST/PUT valida contra la DB:**

- Referencias inexistentes (`serverId`, `sourceS3ProfileId`, `sourceGitRepoId`, `destinationServerId`, `destinationS3ProfileId`, `destinationPeerId`) → `400` con `details: [{path, message:"… not found"}]` (`src/lib/backup/config-update.ts:194-288`).
- Path transfer con server password-only → `400` "Path transfers need an SSH key…" (`src/lib/backup/transfer-keys.ts:1-37`, `assert-transfer-keys.ts:24-70`).
  Ojo: el pre-check solo aplica a `sourceType=path`; volume/database con server password-only **se guardan** y fallan al correr.
- `destinationKind=peer` o `enableEncryption=true` (salvo instance) sin age key activa → `400` "Encryption is required … Create an encryption key…" (`assert-transfer-keys.ts:34-44`).
- Destino ya usado por otro backup (misma clave endpoint+path normalizado) → `409 {error, conflictingBackup:{id,name}}` (`src/app/api/backups/route.ts:89-107`; normalización en `src/lib/backup/destination.ts:136-165`).

Respuesta `201`: la config redactada + endpoints anidados + `lastValidation:null`. **No** incluye `scheduleLabel`/`nextRun`/`latestRun` (eso lo agregan GET lista/detalle). Secretos: `dbPassword` y `instanceBackupPassphrase` se reemplazan por `hasDbPassword`/`hasInstanceBackupPassphrase` (`src/lib/api/redact.ts:78-117`).

### 4.2 Matriz de combinaciones

| # | caso | `sourceKind` | `sourceType` | ids source | `sourcePath` | `destinationKind` | ids dest | `destinationPath` |
|---|---|---|---|---|---|---|---|---|
| 1 | path local→local | local | path | — | dir local | local | — | dir local |
| 2 | path server→local | server | path | `serverId` (key) | dir remoto | local | — | dir local |
| 3 | path local→server | local | path | — | dir local | server | `destinationServerId` (key) | dir remoto |
| 4 | path server→server | server | path | `serverId` (key) | dir remoto | server | `destinationServerId` (key) | dir remoto |
| 5 | path local→s3 | local | path | — | dir local | s3 | `destinationS3ProfileId` | prefijo |
| 6 | path s3→local | s3 | path | `sourceS3ProfileId` | prefijo | local | — | dir local |
| 7 | path server→s3 | server | path | `serverId` (key) | dir remoto | s3 | `destinationS3ProfileId` | prefijo |
| 8 | volumen local→X | local | docker_volume | — | nombre de volumen | local/server/s3/peer | según dest | según dest |
| 9 | volumen server→X | server | docker_volume | `serverId` | nombre de volumen | local/server/s3/peer | según dest | según dest |
| 10 | DB local nativa | local | database | — | nombre DB | local/server/s3/peer | según dest | según dest |
| 11 | DB server docker exec | server | database | `serverId` | nombre DB | local/server/s3/peer | según dest | según dest |
| 12 | SQLite local | local | database | — | path al `.db` | local/server/s3/peer | según dest | según dest |
| 13 | Git→local | git | git_repo | `sourceGitRepoId` | ignorado | local | — | dir local |
| 14 | Git→s3 | git | git_repo | `sourceGitRepoId` | ignorado | s3 | `destinationS3ProfileId` | prefijo |
| 15 | instancia LB→X | local | lazybackup_instance | — | ignorado | local/server/s3/peer | según dest | según dest |
| 16 | cualquier path/archivo→peer | según source | path/db/volume/git/instance | según source | según source | peer | `destinationPeerId` | prefijo |

`peer` fuerza `enableEncryption=true` **excepto** `lazybackup_instance` (que va con passphrase wrap y nunca usa el vault age).

### 4.3 Payloads mínimos válidos (uno por combinación)

Todos los payloads de esta sección se validaron ejecutando `backupConfigSchema.safeParse` (`src/lib/backup/schema.ts:83-416`) sobre cada ejemplo; campos, defaults y reglas están en §4.1. En ejecución, los placeholders `<serverId>`, `<s3ProfileId>`, `<gitRepoId>`, `<peerId>` deben reemplazarse por IDs existentes para pasar `assertBackupConfigReferences` y `assertTransferServersHaveKeys`.

Todos asumen `schedule` válido; `enabled` queda en `true`. Para no agendar nada, mandá `"enabled": false` (o usá `…/toggle`).

**1. path local→local**

```json
{
  "name": "e2e-local-local",
  "sourceKind": "local",
  "sourceType": "path",
  "sourcePath": "/backups/lb-e2e/src",
  "destinationKind": "local",
  "destinationPath": "/backups/lb-e2e/dst",
  "schedule": "0 3 * * *",
  "deleteExtraneous": true
}
```

`/backups/...` está permitido con el default `BACKUP_STORAGE_PATH=./backups` (se agregan `/backups` y `/app/backups`, `src/lib/backup/local-paths.ts:63-82`). Si la instancia usa otro storage root, consultá `GET /api/backups/storage-root` (§4.7) y usá ese prefijo. **El POST no valida que el destino esté bajo el storage root; el run sí** (`local-paths.ts:93-105`).

**2. path server→local** (server con `authType:key`)

```json
{
  "name": "e2e-server-local",
  "sourceKind": "server",
  "serverId": "<serverId>",
  "sourceType": "path",
  "sourcePath": "/srv/app",
  "destinationKind": "local",
  "destinationPath": "/backups/lb-e2e/from-server",
  "schedule": "0 3 * * *",
  "enableVersioning": true,
  "versionsToKeep": 3
}
```

**3. path local→server** (destino con key)

```json
{
  "name": "e2e-local-server",
  "sourceKind": "local",
  "sourceType": "path",
  "sourcePath": "/backups/lb-e2e/src",
  "destinationKind": "server",
  "destinationServerId": "<serverId>",
  "destinationPath": "/srv/backups/lb-e2e",
  "schedule": "0 3 * * *"
}
```

**4. path server→server** (dos servers con key, distintos)

```json
{
  "name": "e2e-server-server",
  "sourceKind": "server",
  "serverId": "<sourceServerId>",
  "sourceType": "path",
  "sourcePath": "/srv/app",
  "destinationKind": "server",
  "destinationServerId": "<destServerId>",
  "destinationPath": "/srv/backups/lb-e2e",
  "schedule": "0 3 * * *"
}
```

**5. path local→s3**

```json
{
  "name": "e2e-local-s3",
  "sourceKind": "local",
  "sourceType": "path",
  "sourcePath": "/backups/lb-e2e/src",
  "destinationKind": "s3",
  "destinationS3ProfileId": "<s3ProfileId>",
  "destinationPath": "e2e/local-src",
  "schedule": "0 3 * * *",
  "enableVersioning": true,
  "versionsToKeep": 2
}
```

**6. path s3→local**

```json
{
  "name": "e2e-s3-local",
  "sourceKind": "s3",
  "sourceS3ProfileId": "<s3ProfileId>",
  "sourceType": "path",
  "sourcePath": "e2e/prefix-origen",
  "destinationKind": "local",
  "destinationPath": "/backups/lb-e2e/from-s3",
  "schedule": "0 3 * * *"
}
```

**7. path server→s3**

```json
{
  "name": "e2e-server-s3",
  "sourceKind": "server",
  "serverId": "<serverId>",
  "sourceType": "path",
  "sourcePath": "/srv/app",
  "destinationKind": "s3",
  "destinationS3ProfileId": "<s3ProfileId>",
  "destinationPath": "e2e/from-server",
  "schedule": "0 3 * * *"
}
```

**8. docker_volume (docker local) → local**

```json
{
  "name": "e2e-volume-local",
  "sourceKind": "local",
  "sourceType": "docker_volume",
  "sourcePath": "e2e_data",
  "destinationKind": "local",
  "destinationPath": "/backups/lb-e2e/volumes",
  "schedule": "0 3 * * *",
  "enableFileRetention": true,
  "retentionMaxAge": 7,
  "retentionMaxAgeUnit": "days",
  "retentionMinKeep": 2
}
```

El volumen debe existir al correr: `docker volume inspect` primero y si falta el run falla (`AGENTS.md` pitfall 7). Requiere `docker` + imagen `alpine` en el host.

**9. docker_volume (servidor) → server**

```json
{
  "name": "e2e-volume-server",
  "sourceKind": "server",
  "serverId": "<sourceServerId>",
  "sourceType": "docker_volume",
  "sourcePath": "app_data",
  "destinationKind": "server",
  "destinationServerId": "<destServerId>",
  "destinationPath": "/srv/backups/volumes",
  "schedule": "0 3 * * *"
}
```

**10. database Postgres/MySQL/MariaDB nativa (local)**

```json
{
  "name": "e2e-db-postgres-native",
  "sourceKind": "local",
  "sourceType": "database",
  "dbEngine": "postgres",
  "dbClient": "native",
  "dbHost": "127.0.0.1",
  "dbPort": 5432,
  "dbUser": "postgres",
  "dbPassword": "postgres",
  "sourcePath": "appdb",
  "destinationKind": "local",
  "destinationPath": "/backups/lb-e2e/db",
  "schedule": "0 3 * * *"
}
```

Para MySQL/MariaDB: `dbEngine:"mysql"|"mariadb"`, puerto 3306, mismo resto. `sourcePath` debe matchear `^[a-zA-Z0-9][a-zA-Z0-9_$-]*$` (`schema.ts:8`).

**11. database con docker exec (server)**

```json
{
  "name": "e2e-db-mysql-docker",
  "sourceKind": "server",
  "serverId": "<serverId>",
  "sourceType": "database",
  "dbEngine": "mysql",
  "dbClient": "docker",
  "dbContainer": "e2e-mysql",
  "dbHost": "127.0.0.1",
  "dbPort": 3306,
  "dbUser": "root",
  "dbPassword": "root",
  "sourcePath": "appdb",
  "destinationKind": "s3",
  "destinationS3ProfileId": "<s3ProfileId>",
  "destinationPath": "e2e/db",
  "schedule": "0 3 * * *"
}
```

`dbHost` es el host **visto por el cliente dentro del contenedor** (usá `127.0.0.1` cuando el dump corre con `docker exec` en el mismo contenedor). Archive: `<db>.sql.gz` (`src/lib/database/index.ts:501-513`).

Para el mismo payload con `sourceKind:"server"` + `dbClient:"native"`, el dump corre con el cliente instalado en ese servidor; solo cambia `dbClient`, `dbContainer` se omite y el `sourcePath` sigue siendo el nombre de la DB. Postgres: `dbEngine:"postgres"`, puerto 5432, binario `pg_dump`; MySQL/MariaDB: 3306, `mysqldump`.

**12. SQLite (local, native-only)**

```json
{
  "name": "e2e-db-sqlite",
  "sourceKind": "local",
  "sourceType": "database",
  "dbEngine": "sqlite",
  "sourcePath": "/srv/app/data/app.db",
  "destinationKind": "local",
  "destinationPath": "/backups/lb-e2e/sqlite",
  "schedule": "0 3 * * *"
}
```

`dbClient` se fuerza a `native`; `dbUser`/`dbHost`/`dbPort` se ignoran (`schema.ts:387-401`). Path sin `..` ni saltos de línea (`src/lib/database/index.ts:50-62`). Archive: `<stem>.sqlite.gz` (`database/index.ts:505-510`).

**13. Git → local**

```json
{
  "name": "e2e-git-local",
  "sourceKind": "git",
  "sourceGitRepoId": "<gitRepoId>",
  "sourceType": "git_repo",
  "destinationKind": "local",
  "destinationPath": "/backups/lb-e2e/git",
  "schedule": "0 3 * * *"
}
```

`sourcePath` se ignora (transform → `git-mirror`). Pre-backup y `--delete` no aplican. Archive `.tar.gz` con `mirror.git`.

**14. Git → s3**

```json
{
  "name": "e2e-git-s3",
  "sourceKind": "git",
  "sourceGitRepoId": "<gitRepoId>",
  "sourceType": "git_repo",
  "destinationKind": "s3",
  "destinationS3ProfileId": "<s3ProfileId>",
  "destinationPath": "e2e/git",
  "schedule": "0 3 * * *"
}
```

**15. lazybackup_instance → local** (con passphrase; obligatoria si el destino no es local bajo el storage root)

```json
{
  "name": "e2e-instance",
  "sourceKind": "local",
  "sourceType": "lazybackup_instance",
  "instanceBackupPassphrase": "correct horse battery",
  "destinationKind": "local",
  "destinationPath": "/backups/lb-e2e/instance",
  "schedule": "0 3 * * *"
}
```

- `sourceKind` debe ser `local`; si mandás otro → `400` (`schema.ts:209-232`).
- `enableEncryption` se fuerza a `false` (`schema.ts:349-353`).
- Archive `lazybackup-instance-YYYY-MM-DD_HH-mm-ss.tar.gz` (+ `.age` si hay passphrase) (`src/lib/backup/index.ts:1142-1166`).
- Destino peer exige passphrase ≥12 (`schema.ts:225-231`).

**16. Destino peer (Bro Space)**

```json
{
  "name": "e2e-peer",
  "sourceKind": "local",
  "sourceType": "path",
  "sourcePath": "/backups/lb-e2e/src",
  "destinationKind": "peer",
  "destinationPeerId": "<peerId>",
  "destinationPath": "from-e2e-host",
  "schedule": "0 3 * * *",
  "enableVersioning": true,
  "versionsToKeep": 3
}
```

- Requiere peer `active` y **age key activa** al crear (si no, `400`). `enableEncryption` se guarda como `true` aunque no lo mandes (`schema.ts:349-353`).
- `transport` es `mailbox` para peers nuevos; el artefacto se estagea localmente y queda `mailboxPending:true` hasta el ACK.
- Instancia → peer: usá el payload 15 con `destinationKind:"peer"` + `destinationPeerId` + passphrase.

### 4.4 `GET /api/backups` y `GET /api/backups/:id`

`src/app/api/backups/route.ts:36-68`, `src/app/api/backups/[id]/route.ts:39-88`.

Lista = array de configs; cada una agrega:

```jsonc
{
  "…": "columnas de backup_configs + server/destinationServer/sourceS3Profile/destinationS3Profile/destinationPeer/sourceGitRepo redactados",
  "lastValidation": { "ok": true, "at": "2026-12-08T…", "checks": [ … ] } ,
  "scheduleLabel": "At 03:00",
  "timezone": "UTC",
  "nextRun": "2026-12-09T03:00:00.000Z",
  "nextRunFormatted": "…",
  "latestRun": { "id": "…", "status": "success", "startTime": "…", "endTime": "…", "errorMessage": null }
}
```

Detalle: igual + `scheduleLabel` siempre; `nextRun:null` si `enabled=false`. `lastValidation` es `null` hasta el primer `validate`.

### 4.5 `PUT /api/backups/:id` — merge semántico

`src/app/api/backups/[id]/route.ts:90-231` + `src/lib/backup/config-update.ts:100-159`.

- **Omitir** una clave = conservar el valor guardado.
- `null`:
  - columnas NOT NULL booleanas → default documentado (`enabled:true`, resto `false`) (`config-update.ts:42-48`).
  - nullables (ids, strings, `versionsToKeep`, `retention*`) → `NULL`.
- Valor → se valida y setea.
- `dbPassword` / `instanceBackupPassphrase`:
  - `null` → borra.
  - `""`/whitespace → **conserva** el guardado (`resolveSecret`, `config-update.ts:74-86`).
  - valor → reemplaza.
- Cambiar `sourceType` limpia campos de DB, secretos y `excludePatterns`; cambiar `sourceKind` limpia ids de source; cambiar `destinationKind` limpia ids de destino (`config-update.ts:50-72, 121-156`).
- El merge **revalida el candidato completo** contra `backupConfigSchema`: por ejemplo `{"enableVersioning":true}` sobre un backup con `enableFileRetention:true` → `400`; hay que mandar ambos.
- No se puede cambiar `id`, `createdAt`, `updatedAt`.
- Cada PUT borra la validación guardada (`[id]/route.ts:165-173`).
- Respuesta `200`: config redactada (sin `lastValidation` anidada en la respuesta del PUT, ver `[id]/route.ts:193-200` — sí la incluye `attachLastValidation`; lo que no incluye es `scheduleLabel/nextRun/latestRun`).

Ejemplos:

```json
{ "versionsToKeep": 7 }
```

```json
{ "enableVersioning": true, "enableFileRetention": false }
```

```json
{ "sourceKind": "local", "sourceType": "path", "serverId": null, "sourcePath": "/backups/otro" }
```

```json
{ "dbPassword": "nueva-clave" }
```

### 4.6 `POST /api/backups/:id/run` — disparo manual

`src/app/api/backups/[id]/run/route.ts`

- Body: ninguno (no hace falta `Content-Type`).
- No mira `enabled`: se puede correr un backup deshabilitado.
- `200 {success:true, message:"Backup started successfully", historyId}`. El run corre **asíncrono**; la respuesta solo confirma el encolado (`run/route.ts:60-69`).
- `404` config inexistente.
- `409 {error:"Backup is already running (history <id>)", historyId}` o `409` "Cannot start a backup while a restore …" (`run/route.ts:47-58`, `src/lib/backup/concurrent-run.ts:66-88, 157-174`).
- `500 {error, details}` si falla el arranque.
- `POST /api/backups/start` hace lo mismo con body `{configId}` y responde `201 {message, historyId}`; config inexistente → `404` (`src/app/api/backups/start/route.ts:13-59`).

### 4.7 `POST /api/backups/:id/validate`

`src/app/api/backups/[id]/validate/route.ts`

- Body: ninguno. Síncrono: puede tardar (probes SSH/S3/DB).
- `200`:

```json
{
  "ok": false,
  "checks": [
    { "id": "config-source", "label": "Source endpoint", "status": "pass", "message": "Source kind: server" },
    { "id": "dest-local", "label": "Local destination", "status": "pass", "message": "Writable: /backups/…" }
  ],
  "at": "2026-12-08T12:00:00.000Z"
}
```

- `status` de cada check: `pass|fail|warn`; `ok` es false si hay algún `fail` (`src/lib/backup/validate.ts:19-37, 627-628`).
- Persiste el resultado en la config (se ve como `lastValidation`).
- `404` config inexistente. Permitido a tokens `read_only`.

### 4.8 `POST /api/backups/:id/toggle`

`src/app/api/backups/[id]/toggle/route.ts`

- Body: ninguno. Invierte `enabled`, arranca/para el cron.
- `200` con la fila redactada **tal cual la tabla** (trae `lastValidatedAt`/`lastValidationOk`/`lastValidationChecks` planos, no el objeto anidado), sin `nextRun` (`toggle/route.ts:69-73`).
- `404` config inexistente.

### 4.9 Otros endpoints de backups

- `GET /api/backups/storage-root` → `{storageRoot, allowedRoots, allowArbitraryLocalPaths}` (`src/app/api/backups/storage-root/route.ts:16-28`). Útil para elegir `destinationPath` local válido.
- `GET /api/backups/:id/storage` → resumen del destino `{configuredPath,path,exists,totalBytes,totalSize,fileCount,directoryCount,lastModified,truncated,versioning:{…},topLevel:[…]}`; para server/S3/peer remoto devuelve contadores 0 (`src/lib/backup/storage-stats.ts:308-390`).
- `POST /api/backups/database/test` — probe `SELECT 1` ad-hoc con el body de `databaseConnectionTestSchema` (`src/lib/backup/schema.ts:440-517`); `200 {success,result}` o `400`; denegado a `read_only`. Soporta `useStoredPassword:true` + `backupId` solo si el target no cambió (`src/app/api/backups/database/test/route.ts:27-76`).
- `DELETE /api/backups/:id` → `200 {success:true}`; encola borrados de objetos peer antes del cascade (`[id]/route.ts:233-263`).

### 4.10 Schedule

- Cron de **5 campos** (`minuto hora día mes dia-semana`), validado con `getNextCronDate` (`src/lib/backup/schema.ts:17-22`). Ejemplo: `0 3 * * *`.
- Zona horaria: setting `timezone` (IANA, default `UTC`) (`src/lib/settings/timezone.ts:6-34`); se usa para calcular `nextRun` y para el cron.
- **No hay "sin schedule"**: `schedule` es obligatorio siempre. Para desactivar ejecuciones programadas: `enabled:false` (o toggle). Un cron lejano (`0 0 1 1 *`) + `enabled:false` es el patrón más claro.
- Cambiar `timezone` reinicia el scheduler (`src/app/api/settings/route.ts:147-153, 216-218`).

---

## 5. Historial y restore

### 5.1 `GET /api/history`

`src/app/api/history/route.ts`

Query params:

| param | efecto |
|---|---|
| `limit` | default `1000` (int) |
| `offset` | default `0` |
| `status` | `running\|success\|failed\|waiting` (`waiting` filtra `mailboxPending=true`) |
| `configId` (alias `backupId`) | runs de una config |
| `search` | nombre de config/server/sourcePath/destinationPath (LIKE) |
| `day` | un día calendario `YYYY-MM-DD` en la timezone de la app |
| `from` / `to` | rango inclusivo de días `YYYY-MM-DD` |

Respuesta (`history/route.ts:125-152`):

```json
{
  "history": [
    {
      "id": "…",
      "configId": "…",
      "startTime": "2026-12-08T03:00:00.000Z",
      "endTime": "2026-12-08T03:00:07.000Z",
      "status": "success",
      "fileCount": 12,
      "totalSize": 123456,
      "transferredSize": 123456,
      "errorMessage": null,
      "artifactPath": "/backups/lb-e2e/dst/2026-12-08_03-00-00",
      "artifactSha256": "…",
      "sourceSha256": null,
      "uploadSkipped": false,
      "artifactUploadedAt": "…",
      "mailboxPending": false,
      "artifactRemoved": false,
      "artifactRemovedReason": null,
      "deliveryError": null,
      "deliveryState": null,
      "mailboxError": null,
      "configSnapshot": "{…}",
      "backupConfig": { "id": "…", "name": "…", "…": "endpoints públicos" }
    }
  ],
  "pagination": { "total": 1, "limit": 1000, "offset": 0, "hasMore": false },
  "filters": { "status": null, "configId": null, "configName": null, "search": null, "day": null, "from": null, "to": null }
}
```

- **La lista NO devuelve `logOutput`** (`history/route.ts:96-107`); hay que pedir el detalle.
- `deliveryState`: `"stored" | "waiting" | "failed" | null` (solo runs peer terminados; `src/lib/backup/delivery-state.ts:51-64`).
- Orden: `startTime DESC` (`history/route.ts:104`).

Para encontrar el run de una config:

```bash
GET /api/history?configId=<configId>&limit=1
```

o usar el `historyId` que devolvió `…/run`.

### 5.2 `GET /api/history/:id`

`src/app/api/history/[id]/route.ts:15-59`

Igual que la fila de la lista **más**:

- `logOutput` (texto; se escribe al terminar, no durante el run; cap 512 KiB conservando la cola (`src/lib/backup/history.ts:12-37`)).
- `deliveryState`, `deliveryError`, `mailboxError`.
- `restoreDefaults`:

```json
{
  "targetPath": "/srv/app",
  "targetServerId": "<serverId>|null",
  "databaseName": "appdb",
  "volumeName": null,
  "configChangedSinceRun": false
}
```

  (`src/lib/backup/restore-snapshot.ts:279-303`; `null` si la fila no tiene snapshot, p. ej. legado).

- `404` si no existe.
- `DELETE /api/history/:id` → `200 {message}`; encola borrados peer (`history/[id]/route.ts:61-107`).

### 5.3 `POST /api/history/:id/restore`

`src/app/api/history/[id]/restore/route.ts`

- Auth: sesión/Bearer con escritura (`read_only` bloquea). `Content-Type: application/json` si hay body.
- Body (`src/lib/backup/history-schema.ts:4-12`):

```ts
{
  confirm: true,                    // obligatorio
  allowRetarget?: boolean,
  volumeName?: string,              // docker_volume
  databaseName?: string,            // database (o path si sqlite)
  targetPath?: string,              // path y git
  targetServerId?: string | null    // retarget a otro host
}
```

- Sin `confirm:true` → `400 {"error":"Refusing to restore: pass confirm=true to proceed"}` (`restore/route.ts:123-129`).
- `targetPath` debe estar **normalizado** (`path.posix.normalize(v) === v`); si no → `400 {"error":"Target path must be normalized"}` (`restore/route.ts:25-35, 133-138`).
- **Es síncrono**: espera todo el pipeline y devuelve el log. Para un artifact peer no estageado devuelve `202` (ver abajo) en vez de bloquear.
- Respuestas por tipo (`restore/route.ts:188-261`):
  - database → `200 {success:true, database, log}`
  - docker_volume → `200 {success:true, volumeName, log}`
  - path / git_repo → `200 {success:true, targetPath, log}`
  - `sourceType=lazybackup_instance` no es restaurable → `400` (`restore/route.ts:263-269`).
- Peer sin staging local: `202 {status:"waiting", recallId, message}` (`restore/route.ts:270-275`, `src/lib/peer/recall-pending.ts:2-20`). Se reintenta el **mismo POST** cuando el amigo subió el objeto; el segundo intento consume el recall y restaura.
- `retry:true` (leído del body crudo, fuera del schema) resetea un recall fallido antes de reintentar (`restore/route.ts:153-164`).
- Errores: `400` (validación/negocio), `404`, `409` (backup o restore ya corriendo para la config; `src/lib/backup/concurrent-run.ts:137-235`), `502` si el host de retarget no es alcanzable (`restore/route.ts:68-106`).
- `sourceKind=s3` restaura **de vuelta al prefijo S3** (`targetPath` es el prefijo), y retarget a server se rechaza (`src/lib/backup/restore-target.ts:44-54`, `src/lib/backup/index.ts:3377-3390`).

Ejemplos:

```json
{ "confirm": true }
```

```json
{ "confirm": true, "targetPath": "/srv/restore/app" }
```

```json
{ "confirm": true, "allowRetarget": true, "targetServerId": "<otroServerId>" }
```

```json
{ "confirm": true, "volumeName": "app_data_restored" }
```

```json
{ "confirm": true, "databaseName": "appdb_restored" }
```

```json
{ "confirm": true, "databaseName": "/srv/app/restored.db" }
```

(SQLite: `databaseName` es un path; la ruta se valida con `assertValidSqlitePath` en el route y con el guard de restore en el pipeline.)

```json
{ "confirm": true, "targetPath": "/srv/git/app.git" }
```

Reglas de elegibilidad: solo `status=success`, artifact presente, no `artifactRemoved`, y destino local/S3/peer/SSH-con-key (`src/lib/backup/restore-eligibility.ts:13-69, 106-140`). Restores de un run usan el `configSnapshot`, no la config viva (`restore-snapshot.ts:1-49`).

Destinos locales prohibidos (`src/lib/backup/local-paths.ts:117-210`): `/`, `/dev`, `/proc`, `/sys`, `/boot`, `/run`, `/var/lib/docker`, `~/.ssh`, los archivos de la DB (`*.db`, `-wal`, `-shm`, `-journal`), el directorio de datos de la instancia, el storage root exacto, el propio `destinationPath` del backup, y cualquier path que **contenga** al storage root o al data dir. `ALLOW_ARBITRARY_LOCAL_PATHS` **no** aplica a restores.

Otras reglas:

- Restaurar un run de Postgres/MySQL sobre una config que hoy es SQLite (o viceversa) → `400` por engine del artifact (`src/lib/backup/index.ts:3055-3078`).
- Restaurar una DB **no crea** la base: el client (`psql`/`mysql`) se conecta a la DB indicada, que debe existir. SQLite escribe/sobrescribe el archivo. El restore de volumen **sí** crea el volumen (`docker volume create`).
- Restaurar a otro server exige server con `authType=key`; password-only → `400` (`restore/route.ts:82-89`).

### 5.4 `GET /api/history/:id/download`

`src/app/api/history/[id]/download/route.ts`

- Auth: sesión/Bearer. `?retry=1` resetea un recall fallido y **requiere escritura** (`download/route.ts:101-123`).
- Misma elegibilidad que restore; si no → `400 {error}`.
- Si el artifact es un directorio (path tree), lo empaqueta a `.tar.gz` en un temp (`download/route.ts:182-186, 33-44`).
- `200` binario:

```
Content-Type: application/octet-stream
Content-Disposition: attachment; filename="…"
Content-Length: N
```

- Peer sin staging → `202 {status:"waiting", recallId, message}` (`download/route.ts:199-208`).

---

## 6. Cifrado (`/api/encryption`)

`src/app/api/encryption/route.ts`

- **Solo cookie de sesión** (`encryption/route.ts:27-37`): un Bearer recibe `401 {"error":"Session required to manage encryption keys"}`.
- `GET` → estado (`src/lib/crypto/keys.ts:95-109`):

```json
{
  "configured": true,
  "recipient": "age1…",
  "activeKeyId": "<id>",
  "keys": [
    { "id": "…", "label": "Key 2026-12-08", "recipient": "age1…", "status": "active", "createdAt": "…", "updatedAt": "…", "exportAcknowledgedAt": null }
  ],
  "recoveryRecipients": [
    { "id": "…", "label": "Recovery key", "recipient": "age1…", "createdAt": "…" }
  ],
  "needsExportAck": true,
  "encryptionInUse": true
}
```

  Nunca devuelve identidades privadas.
- `POST` body = unión discriminada por `action` (`encryption/route.ts:57-122`):

| action | campos | step-up | respuesta |
|---|---|---|---|
| `generate` | `label?` | sí | `201 {id,label,recipient,identity}` |
| `import` | `identity` (min 20), `label?` | sí | `200 {id,label,recipient,identity}` |
| `reveal` | `keyId` | sí | `200 {id,label,recipient,identity}` |
| `exportPassphrase` | `keyId`, `passphrase` (≥12) | sí | `200 {id,filename,armored}` |
| `acknowledgeExport` | `keyId` | no | `200 {key}` |
| `setActive` | `keyId` | sí | `200 {key}` |
| `setStatus` | `keyId`, `status:"retired"\|"compromised"` | sí | `200 {key}` |
| `updateLabel` | `keyId`, `label` (min 1) | no | `200 {key}` |
| `deleteKey` | `keyId` | sí | `200 {ok:true}` |
| `addRecovery` | `recipient` (min 10, `age1…`), `label?` | sí | `201 {recipient}` |
| `deleteRecovery` | `id` | sí | `200 {ok:true}` |
| `clear` | — | sí | `200 {configured:false,recipient:null}` |

- Step-up: `currentPassword` o `stepUpToken` en el mismo body (`encryption/route.ts:52-55, 145-154`). Errores de step-up: `403` faltante, `401` incorrecto/token inválido, `429` + `Retry-After`.
- `generate`: crea par age, **degrada la activa anterior a `retired`** (nunca sobrescribe) (`src/lib/crypto/keys.ts:148-159`). `identity` es la privada (`AGE-SECRET-KEY-…`): no loguearla.
- `exportPassphrase`: devuelve la identidad **armored y cifrada con passphrase** (`encryptWithPassphrase`, `src/lib/crypto/age.ts:126-134`).
- `addRecovery`: valida el recipient con `assertAgeRecipient` y rechaza duplicados (`keys.ts:289-311`).

Flujo típico E2E (con sesión):

```json
{ "action": "generate", "label": "e2e", "currentPassword": "correct horse battery" }
```

```json
{ "action": "acknowledgeExport", "keyId": "<id>" }
```

```json
{ "action": "exportPassphrase", "keyId": "<id>", "passphrase": "otra passphrase larga", "currentPassword": "correct horse battery" }
```

Impacto en backups:

- `enableEncryption:true` exige key activa **al crear** la config (400) y al correr.
- Destino peer fuerza encryption (salvo instance).
- Ciphertext de path trees: un único `.tar.gz.age`; volumen/DB: `<archive>.age`; instance: `.tar.gz.age` con passphrase wrap y sin vault age.
- Descifrar prueba **todas** las identidades del vault (activas, retiradas, comprometidas) (`keys.ts:123-133`).

---

## 7. Bro Space (`/api/peers`)

### 7.1 Prerrequisitos

1. **`instanceBaseUrl` en ambas instancias** (`settings.instanceBaseUrl`). Sin él, `createInvite`/`acceptInvite` responden `400` con "Set your Instance URL…" (`src/lib/peer/pairing.ts:518-524, 585-591`).
2. Para tests en la misma máquina / LAN: `ALLOW_PRIVATE_PEER_URLS=true`. Sin eso, URLs `http://127.0.0.1:PORT` o RFC1918 se rechazan al crear invite/aceptar (`src/lib/net/url-guard.ts:191-215, 435-442`). `http://` solo se permite para direcciones privadas/CGNAT; públicas requieren `https://`.
3. `POST /api/peers` y `GET /api/peers` requieren **sesión** (cookie); un Bearer no sirve en una instancia bloqueada (en una instancia abierta, sin auth, pasan sin cookie) (`src/app/api/peers/route.ts:31-40`).
4. Si el destino va a ser peer con backups age: crear key de cifrado antes (§6).

### 7.2 Emparejar dos LBs por API

Instancia A (invitadora):

```http
POST /api/peers
Content-Type: application/json

{ "action": "createInvite", "label": "A", "quotaGb": 10 }
```

→ `201` (`src/app/api/peers/route.ts:187-200`):

```json
{ "inviteCode": "eyJ2IjoxLCJ1IjoiaHR0cDovL2E6MzAwMCIs…", "expiresAt": "…", "quotaGb": 10 }
```

`inviteCode` es el payload codificado que contiene `u` (URL de A), `c` (code), `s` (secret), `q` (quota) y `n` (label) (`pairing.ts:512-557`). Un solo uso, TTL 72 h por defecto.

Instancia B (aceptante) — **requiere que B ya tenga su `instanceBaseUrl`**:

```http
POST /api/peers
Content-Type: application/json

{ "action": "acceptInvite", "inviteCode": "<inviteCode de A>", "label": "B" }
```

→ `201` con la fila pública del peer (`route.ts:202-207`). Internamente B hace `POST <A>/api/peers/pair` con `code/secret/acceptor{peerId,baseUrl,mode:"host",label,inboundToken,quotaBytes}` (`pairing.ts:574-701`); A valida secret/quota/URL, consume el invite y crea su fila (`pairing.ts:721-852`).

Respuesta del peer:

```json
{
  "id": "<peerId>",
  "name": "A",
  "remoteBaseUrl": "http://a:3000",
  "remotePeerId": "…",
  "quotaBytes": 10737418240,
  "usedBytes": 0,
  "transport": "mailbox",
  "status": "active",
  "inboundTokenPrefix": "lbpeer_…",
  "lastSeenAt": null,
  "kind": "lazybackup",
  "online": false,
  "remoteUsedBytes": null,
  "remoteQuotaBytes": null,
  "remoteLastError": null,
  "remoteLastSyncAt": null,
  "remoteDisconnectedAt": null,
  "storeLimitBytes": 10737418240,
  "storeLimitCustomBytes": null,
  "acceptBackups": true,
  "purgeAfter": null,
  "createdAt": "…",
  "updatedAt": "…"
}
```

(`src/lib/peer/types.ts:57-99`.)

Notas de pairing:

- `POST /api/peers/pair` es **público** y tiene rate limit por IP; errores uniformes `400 {"error":"Pairing failed"}` para invite inválido/secreto/quota (`src/app/api/peers/pair/route.ts:38-79`, `pairing.ts:741-769`).
- A y B deben poder alcanzarse mutuamente (ambos corren el worker). En Docker-in-Docker/LAN, usá la IP correcta, no `localhost`, salvo que ambos compartan red.
- `POST /api/peers` con `{"action":"setBaseUrl","baseUrl":"http://host:port"}` es equivalente a escribir el setting (útil para setearlo por API) (`route.ts:106-110, 182-185`).
- `GET /api/peers/addresses` sugiere candidatos (LAN/Tailscale) y `allowPrivatePeerUrls` (`src/app/api/peers/addresses/route.ts:48-83`).

### 7.3 Sincronización y entrega (ACK)

- Worker de mailbox en **cada** LB con peer remoto: corre al iniciar y cada **45 s** (`src/lib/peer/sync-worker.ts:28, 436-446`). Por peer hay backoff creciente si no responde (`sync-backoff.ts`).
- Forzar un pase con `POST /api/peers`:

```json
{ "action": "syncNow", "peerId": "<peerId>" }
```

  → `200 {ok, note}`; `ok:false` si no pudo alcanzar al peer (`route.ts:268-270`, `sync-worker.ts:401-434`). Para LazyBro (sin `remoteBaseUrl`) es no-op con nota.
- Flujo mailbox: el peer que corre el backup escribe en staging local (`mailboxPending=true`, `artifactPath=peer://<peerId>/<key>`) → el otro lado hace `GET /api/peers/agent/work`, descarga `GET /api/peers/agent/pending?key=…`, y confirma con `POST /api/peers/agent/ack {key,size,sha256}`. El ACK exige `sha256` y tamaño coincidentes; si no, `409` y no borra staging (`src/app/api/peers/agent/ack/route.ts:20-25, 106-148`).
- Cómo saber que quedó entregado:
  - `GET /api/history/:id` → `status:"success"`, `mailboxPending:false`, `deliveryState:"stored"`.
  - Mientras espera: `status:"success"`, `mailboxPending:true`, `deliveryState:"waiting"`.
  - Fallo de entrega: `deliveryState:"failed"` y `deliveryError` (alias `mailboxError`).
  - `GET /api/peers` → `pendingSyncCount`/`pendingBytes`/`oldestPendingAt` (bytes en staging), `online` (lastSeen < 90 s), `remoteLastSyncAt`, `remoteLastError` (`types.ts:18-47, 49`).
- No hay webhook de fallo ni success ping mientras el run está solo estageado (`deliveryState:"waiting"`); el success ping sale una vez con el ACK verificado (AGENTS.md; `src/lib/backup/mailbox-reconcile.ts`).

### 7.4 Recall / restore desde peer

- `POST /api/history/:id/restore` con `{"confirm":true}`:
  - Si el objeto sigue en staging local → restaura directo.
  - Si ya está solo en el peer → crea un recall y devuelve `202 {status:"waiting",recallId,message}`. Cuando el peer está online, sube el objeto; reintentá el mismo POST.
  - Si el peer está `revoked`/`removed` y no hay staging → `400` con "re-pair before restoring".
  - Si el recall anterior falló (digest), `{"confirm":true,"retry":true}`.
- Alternativa explícita: `POST /api/peers/recall` (sesión), body `{peerId, objectKey, historyId?, waitMs?, retry?}` (`src/app/api/peers/recall/route.ts:24-32`):
  - `200 {status:"ready", recallId, localPath, tempDir}` si ya está.
  - `200 {status:"staged", …}` si sigue en staging.
  - `202 {status:"waiting", recallId, message, peerId, objectKey}` tras `waitMs` (default 15 min, máx 60 min) (`recall.ts:24-26, 581-604`).
- Los recalls viven 24 h (`recall.ts:24`); el objeto se sube en chunks de 4 MiB (`PEER_RECALL_CHUNK_MAX_BYTES`).

### 7.5 Otros endpoints peer útiles

- `GET /api/peers` → `{instanceBaseUrl, peers:[…], removedPeers:[…], invites:[…]}` (`route.ts:56-97`).
- `POST /api/peers` acciones: `cancelInvite`, `revokePeer`, `renamePeer`, `removePeer` (`deleteNow?`), `recoveryKit` (step-up), `requestInventory`, `setStoreLimit` (`storeLimitGb`, null = quota), `setAcceptBackups` (`enabled`), `purgeStoredBackups`/`purgePeer` (solo browser, Bearer → `403`) (`route.ts:106-301`).
- Agente peer (`Authorization: Bearer lbpeer_…`, público en middleware): `GET /api/peers/agent/ping`, `POST` (reporte), `GET /api/peers/agent/work`, `GET /api/peers/agent/pending?key=`, `POST /api/peers/agent/ack`, `POST /api/peers/agent/inventory`, `PUT /api/peers/agent/recall/:id` (chunks).
- Límites: 32 GiB / 20 000 objetos por peer; uploads streameados; cola por peer 8 (`AGENTS.md` pitfall 19).

---

## 8. Settings

`src/app/api/settings/route.ts`

### 8.1 `GET /api/settings`

Devuelve un objeto plano `key → value` (strings). Omite `appPasswordHash`, `sessionSecret`, `sessionEpoch`, `ageIdentity`. Para Bearer, además oculta URLs/headers/bodies de webhooks (`redactSettingsForBearer`, `src/lib/api/redact.ts:168-177`; claves en `src/lib/auth/constants.ts:12-30`).

### 8.2 `POST /api/settings`

Dos formas (`route.ts:27-38`):

```json
{ "key": "timezone", "value": "America/Argentina/Buenos_Aires" }
```

```json
{ "settings": { "timezone": "UTC", "successPingMethod": "GET" } }
```

- Single: `200` si la key ya existía, `201` si es nueva; responde `{key,value}`.
- Batch: `200 {settings:{…}}`; valida todo antes de escribir (atómico) y reinicia el scheduler si cambió `timezone`.
- Claves sensibles (`appPasswordHash`, `sessionSecret`, `sessionEpoch`, `ageIdentity`) → `403`.
- Validaciones (`route.ts:55-86`):
  - `timezone`: IANA válida; si no → `400`.
  - `failureWebhookUrl` / `successPingUrl`: URL http(s), admite `{{tag}}` (se sustituye antes de parsear), permite privadas/LAN (policy de webhooks, `src/lib/net/url-guard.ts:217-225`).
  - `failureWebhookMethod` / `successPingMethod`: `GET|POST|PUT`.
  - Resto: string libre.

Claves que usa la app:

| key | valor |
|---|---|
| `timezone` | IANA, default `UTC` |
| `failureWebhookUrl` / `failureWebhookMethod` / `failureWebhookHeaders` / `failureWebhookBody` | webhook de fallo (`src/lib/notify/failure-webhook.ts:12-15`) |
| `successPingUrl` / `successPingMethod` / `successPingHeaders` / `successPingBody` | ping de éxito (`src/lib/notify/success-ping.ts:16-19`); method default `GET` |
| `instanceBaseUrl` | URL pública/LAN de Bro Space (mejor setearla vía `/api/peers` action `setBaseUrl`) |

Headers: JSON `{"Authorization":"Bearer x"}` o líneas `Name: value` (`failure-webhook.ts:parseWebhookHeaders`).

Plantillas (`{{tag}}`):

- Fallo (`event:"backup.failed"`): `event`, `backupName`, `configId`, `historyId`, `errorMessage`, `endedAt` (`failure-webhook.ts:19-26, 74-84`).
- Éxito (`event:"backup.succeeded"`): `event`, `backupName`, `configId`, `historyId`, `endedAt` (`success-ping.ts:19-27`).

### 8.3 `DELETE /api/settings?key=…`

Borra la key; `400` sin `key`; `403` si es sensible. `200 {success:true}` (`route.ts:242-272`).

### 8.4 Tests de notificación

- `POST /api/settings/webhook-test` (`src/app/api/settings/webhook-test/route.ts`):
  - **Solo cookie de sesión** (no Bearer), para limitar SSRF (`webhook-test/route.ts:40-47`).
  - Body opcional `{url?, method?: 'GET'|'POST'|'PUT', headers?, body?}`; omitir `url` = usar la guardada; `url` vacía explícita = error. Body malformado → `400 {error:"Invalid JSON body"}`.
  - `200 {success:true,message:"Test notification sent"}`; `400` URL/headers inválidos, `502` si el POST al webhook falla, `500` otro.
- `POST /api/settings/success-ping-test`: idéntico con `successPing*` y `200 {success:true,message:"Success ping sent"}` (`src/app/api/settings/success-ping-test/route.ts`).

---

## 9. SSE, dashboard y status

### 9.1 `GET /api/events` (SSE)

`src/app/api/events/route.ts`

- Auth: middleware normal (cookie o Bearer). `Content-Type: text/event-stream`, `Cache-Control: no-cache, no-transform`, `X-Accel-Buffering: no`.
- Al conectar manda `: connected\n\n`; keepalive `: ping\n\n` cada 25 s (`events/route.ts:32-34, 47`).
- Eventos (`src/lib/events/backup-events.ts:5-16`):

```
event: backup.started
data: {"type":"backup.started","historyId":"…","configId":"…","backupName":"…","status":"running","at":"…"}

event: backup.finished
data: {"type":"backup.finished","historyId":"…","configId":"…","backupName":"…","status":"success","mailboxPending":true,"at":"…"}
```

- `backup.finished` incluye `errorMessage?` si falló. Son globales (todas las configs); filtrar por `configId` en el cliente.
- SSE puede cortarse; el cliente E2E debe tolerar reconexión y, en paralelo, poder caer a polling de `/api/history/:id`.

### 9.2 `GET /api/dashboard`

`src/app/api/dashboard/route.ts:21-30, 286-311`

- `?days=1..365` (default 30).
- Claves: `days`, `since`, `servers`, `s3Profiles`, `gitRepos`, `backups`, `enabledBackups`, `serverList`, `s3ProfileList`, `backupList`, `statusCounts{running,success,failed}`, `totalRuns`, `successRate`, `waitingDelivery`, `deliveredSuccess`, `transferredBytes`, `reportedBackupBytes`, `avgBackupBytes`, `daily[]`, `recentHistory[]`, `lastFailure`, `lastSuccess`, `timezone`, `upcomingBackups[]`.
- `waitingDelivery` = runs peer `success` con `mailboxPending=true`; `deliveredSuccess = success - waitingDelivery` (`dashboard/route.ts:109-122`).

### 9.3 `GET /api/dashboard/storage`

`200` con los totales cacheados del storage local (walk con cache 5 min, se invalida al terminar un backup) (`src/app/api/dashboard/storage/route.ts`, `src/lib/backup/storage-stats.ts:266-293`).

### 9.4 `GET /api/status`

`200` con la postura operativa: `{generatedAt, timezone, summary{overall,criticalCount,warnCount,okCount,infoCount,headline}, auth{…}, encryption{…}, instanceBackup{…}, notifications{…}, apiTokens{…}, backups{…}, servers{…}, cookieSecure, checks[]}` (`src/lib/status/load-status.ts:31-82`, `src/lib/status/build-status.ts`). `checks[]` tiene `{id,severity:'ok'|'info'|'warn'|'critical',title,detail,href?,linkLabel?}`. Útil para asserts de "instancia protegida/vault configurado".

---

## 10. MCP (`/mcp`)

`src/app/mcp/route.ts`

- Transport: Streamable HTTP, **stateless** (`mcp-handler` con `legacy:"stateless"`). No hace falta `Mcp-Session-Id`.
- Auth: Bearer de API token (`lb_…`) o cookie. Mismo gate de middleware; `read_only` permite `/mcp` pero `tools/list` omite herramientas mutantes y `tools/call` de escritura falla (`route.ts:29-42`).
- Headers para `POST /mcp`: `Authorization: Bearer lb_…`, `Content-Type: application/json`, `Accept: application/json, text/event-stream` (si `Accept` no incluye ambos, el SDK puede responder `406`).
- Secuencia: `initialize` → `notifications/initialized` → `tools/list` / `tools/call`.
- La respuesta puede ser JSON o SSE (`text/event-stream` con `data: {jsonrpc…}`), según `Accept`.

Ejemplo mínimo (directo a `tools/call`; el handler stateless lo acepta):

```json
{
  "jsonrpc": "2.0",
  "id": 2,
  "method": "tools/call",
  "params": { "name": "list_backups", "arguments": {} }
}
```

Respuesta:

```json
{
  "jsonrpc": "2.0",
  "id": 2,
  "result": {
    "content": [{ "type": "text", "text": "[ { \"id\": \"…\", \"name\": \"…\" } ]" }]
  }
}
```

Herramientas relevantes (`src/lib/mcp/register.ts`): `find_server`, `list_servers`, `list_s3_profiles`, `list_docker_volumes`, `list_docker_containers`, `get_container_db_hints`, `test_server`, `test_database`, `list_backups`, `get_backup`, `validate_backup`, `list_history`, `get_history`, `get_dashboard`, `get_status`, `create_backup`, `update_backup`, `delete_backup`, `run_backup`, `toggle_backup`, `restore_history`, CRUD de servers/S3/Git, y `exec_command` solo con `remote_exec`. `restore_history` exige `confirm:true` y acepta `targetPath|volumeName|databaseName|targetServerId` (`register.ts:316-341`).

La respuesta de cada tool es `content[0].text` con JSON serializado (2 espacios), o `isError:true` con el mensaje.

---

## 11. Gotchas para E2E

1. **Rate limit de login/setup**: 5 fallos / 15 min comparten bucket de instancia si `AUTH_TRUST_PROXY != true`; el bloqueo crece 1→60 s y un éxito lo resetea. No martilles passwords incorrectos.
2. **Step-up**: mintear token o tocar el vault exige `currentPassword` (o passkey) además de la cookie; sin eso `403`. Un token no puede mintear tokens.
3. **Instancia sin password**: la API está abierta (sin cookie), pero `POST /api/api-tokens` y `/api/encryption` responden `401` porque exigen sesión bloqueada. Si necesitás Bearer, seteá password primero (setup o `/api/auth/password` action `set`).
4. **CSRF**: cookie + `Origin` que no coincide con el `Host` (o `Sec-Fetch-Site` cross-site) → `403`. Mandar `Origin` con **el mismo host:puerto** al que te conectás, o no mandarlo.
5. **`Content-Type`**: cualquier POST/PUT/PATCH/DELETE con body en `/api/*` debe ser `application/json` exacto (parámetros permitidos). `text/plain` → `415`. POST sin body, sin problema. Excepción: las rutas peer que el middleware no intercepta (`/api/peers/store…`, `/api/peers/agent/*`), donde `pending` y `store` usan `application/octet-stream`.
6. **Asincronía**: `…/run` responde `200` antes de ejecutar. Esperá `status != running` en `/api/history/:id` o el SSE. `status` queda `running` hasta que termina; los `logs` solo aparecen al final. Si el proceso se cae, la fila queda `running` y bloquea re-runs hasta el cutoff de **6 h** (`src/lib/backup/stale-running.ts:2`).
7. **Locks**: un run y un restore de la **misma config** se serializan. Run con run → `409` + `historyId`. Restore con run → `409`. Restore con restore → `409`. No hay retry automático.
8. **`validate` no es dry-run de transferencia**: crea directorios locales, pinea host keys, prueba SELECT 1, etc. Puede tardar y deja `lastValidation`.
9. **Destino local en POST no se valida contra el storage root**: se guarda y falla al correr/validar. Consultá `GET /api/backups/storage-root` y usá ese prefijo, o seteá `ALLOW_ARBITRARY_LOCAL_PATHS=true`.
10. **Unicidad de destino**: mismo path normalizado en el mismo endpoint → `409` al crear/editar. Paths anidados son solo warning en UI; la API los permite. Para tests paralelos, usá un subdirectorio único por config.
11. **Server password-only**: sirve para test/listar/dumps, pero **no** para mover path trees ni artifacts de volume/DB. El POST solo lo bloquea para `sourceType=path`; el resto falla en run.
12. **Host key TOFU**: recrear el contenedor SSH con otra host key en el mismo host:puerto hace fallar todo hasta borrar la entrada del known_hosts de la app.
13. **S3 privado**: MinIO/R2 local requiere `ALLOW_PRIVATE_S3_ENDPOINTS=true`; si no, el POST del perfil da `400`.
14. **Bro Space LAN**: requiere `ALLOW_PRIVATE_PEER_URLS=true` para `http://127.0.0.1`/RFC1918; el invite lleva la URL de A y ambos lados deben ser alcanzables. El worker tarda hasta 45 s; usá `syncNow`. `pendingSyncCount > 0` no es fallo.
15. **Entrega peer**: un run peer es `success` + `mailboxPending:true` hasta el ACK; `deliveryState` es `waiting`, no `success` visual. No dispares asserts de "success ping" hasta `deliveryState === "stored"`. El ACK exige sha256; si el objeto cambió, `409`.
16. **Restore peer**: el primer POST devuelve `202 {recallId}`; hay que reintentar cuando el peer esté online. `202` no es error (no dispara webhook de fallo).
17. **Restore targets prohibidos**: `/`, `/dev`, `/proc`, `/sys`, `/boot`, `/run`, `/var/lib/docker`, `~/.ssh`, archivos de la DB, data dir de la instancia, raíz del storage, el propio destino del backup, y paths que contengan esos roots. `ALLOW_ARBITRARY_LOCAL_PATHS` no aplica. Tampoco se permite `targetPath` sin normalizar (`a//b`).
18. **Restore DB**: el database target debe existir (no hay `CREATE DATABASE`); SQLite sobrescribe archivo. Restaurar un dump SQLite sobre config Postgres (o viceversa) → `400`.
19. **Campos redactados**: `dbPassword`→`hasDbPassword`, `instanceBackupPassphrase`→`hasInstanceBackupPassphrase`, server `password`/`privateKey`→`hasPassword`/`hasPrivateKey`, S3 `secretAccessKey`→`hasSecretAccessKey` (Bearer además enmascara `accessKeyId`), SSH key → `hasPrivateKeyContent`. En backup configs, `null` explícito borra `dbPassword`/`instanceBackupPassphrase` y `""`/omitido lo conserva. En servers, `password`/`privateKey` **no** se borran con `null` (solo cambiando `authType`); `sshKeyId`/`systemKeyPath` sí aceptan `null`.
20. **`GET /api/backups/:id` vs PUT/toggle**: solo GET agrega `nextRun`/`latestRun`/`lastValidation` anidada. El PUT la agrega; toggle devuelve las columnas planas.
21. **`/api/history` omite `logOutput`**: pedilo en el detalle. Está capado a 512 KiB (cola).
22. **Métodos reales**: `GET /api/servers/:id/test`, `GET /api/s3-profiles/:id/test`, `GET /api/git-repos/:id/test` (aunque AGENTS.md mencione POST). No hay POST en esas rutas dinámicas; un POST recibe el 405 vacío de Next.
23. **`read_only`**: `POST /api/servers/test`, `/api/s3-profiles/test`, `/api/git-repos/test`, `/api/backups/database/test` están denegados (SSRF); sí puede `validate` y tests por id.
24. **Paginar history**: default `limit=1000`; con muchos runs usá `offset`/`status`/`configId`.
25. **SSE global**: los eventos no se filtran por config; un test con varios runs debe correlacionar `historyId`.
26. **Timezone**: `day`/`from`/`to` y el cron usan el setting `timezone`, no la TZ del cliente.

---

## 12. Dudas / discrepancias detectadas

1. **`POST /api/servers/:id/test` vs GET**: `AGENTS.md` y `permissions.ts:142` hablan de POST, pero el route solo exporta `GET` (`src/app/api/servers/[id]/test/route.ts:7`). Lo mismo para `s3-profiles/[id]/test` y `git-repos/[id]/test`. Documenté el método real; conviene confirmar cuál es el contrato deseado.
2. **`/api/backups/:id/toggle`** devuelve la fila cruda (con `lastValidatedAt` plano) y no el shape de GET. Si el E2E espera `lastValidation` anidada, va a fallar.
3. **PUT de `password`/`privateKey` en servers**: el código no distingue `null` de `""` para esos dos campos (usa el guardado salvo que venga no-vacío), así que no hay forma de borrar un password/privateKey dejando `authType` igual; solo cambiando de `authType`. No está documentado en AGENTS.md.
4. **`instanceBackupPassphrase` vacía en PUT** conserva el secreto (misma semántica que `dbPassword`), pero el schema de creación permite `""` y la transform lo guarda como `""` (`null` solo si `?? null`). Conviene verificar con un test si `""` cuenta como "sin passphrase" al correr (el runtime hace `config.instanceBackupPassphrase?.trim()`, así que sí).
5. **Restore de `path` con origen S3**: `targetPath` es un prefijo S3 y no un path local; el mismo endpoint cambia de significado según `sourceKind`. Está en el código (`src/lib/backup/restore-target.ts:44-54`) pero no en la doc de usuario.
6. **`POST /api/history/:id/restore` acepta `retry` fuera del schema Zod**: funciona porque se lee del body crudo, pero no está tipado ni documentado en `history-schema.ts`. Lo mismo `useStoredPassword`/`backupId` en `database/test` (se leen fuera de `databaseConnectionTestSchema`).
7. **`DELETE /api/settings?key=`** no valida que la key exista: responde `200 {success:true}` igual. No es un problema para E2E, pero no sirve como assert de existencia.
