/**
 * Shared plumbing for the auth / notifications scenario group ("auth-notify").
 *
 * - The `webhook` compose sidecar records every request as JSON lines under
 *   /tmp/webhook inside the container; tests read it with `execInService`.
 * - Raw Bearer requests (LbClient is cookie-session only) and API-token minting.
 * - Settings snapshots so notification settings are restored in afterAll.
 * - Terminal-run polling that also returns failed runs (lb.waitForRun throws).
 */
import { execInService } from './env';
import type { HistoryEntry, LbClient } from './lb';

export const WEBHOOK_SERVICE = 'webhook';
export const WEBHOOK_PORT = 8080;
const WEBHOOK_DIR = '/tmp/webhook';
const WEBHOOK_LOG = `${WEBHOOK_DIR}/requests.jsonl`;

export type WebhookRequest = {
  n: number;
  method: string;
  path: string;
  query: string;
  headers: Record<string, string>;
  body: string;
};

export type RawResponse<T = unknown> = {
  status: number;
  headers: Headers;
  text: string;
  data: T;
};

export type MintedToken = {
  id: string;
  name: string;
  token: string;
  tokenPrefix: string;
  permissions: string[];
};

/** Collision-free suffix for resource names/paths inside the shared env. */
export function uniqueSuffix(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Poll `check` until it returns a truthy value, or throw a labelled timeout. */
export async function waitFor<T>(
  check: () => Promise<T | null | undefined | false>,
  options: { timeoutMs?: number; intervalMs?: number; label: string }
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const intervalMs = options.intervalMs ?? 250;
  const deadline = Date.now() + timeoutMs;
  let last: T | null | undefined | false = null;
  while (Date.now() < deadline) {
    last = await check();
    if (last) return last as T;
    await sleep(intervalMs);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${options.label}`);
}

// ---- webhook receiver sidecar ------------------------------------------------

/** Wait until the webhook sidecar answers its health endpoint. */
export async function waitForWebhookReceiver(timeoutMs = 60_000): Promise<void> {
  await waitFor(
    async () => {
      const result = await execInService(
        WEBHOOK_SERVICE,
        `curl -fsS http://127.0.0.1:${WEBHOOK_PORT}/health`,
        { allowFailure: true }
      );
      return result.code === 0;
    },
    { timeoutMs, intervalMs: 300, label: `${WEBHOOK_SERVICE} receiver health` }
  );
}

let cachedWebhookIp: string | null = null;

/**
 * Container IPv4 of the webhook sidecar. LazyBackup rejects http:// DNS names
 * for webhooks (`webhookUrlPolicy` does not defer name checks), so tests must
 * configure a literal private IP.
 */
export async function webhookIp(): Promise<string> {
  if (cachedWebhookIp) return cachedWebhookIp;
  const result = await execInService(WEBHOOK_SERVICE, `hostname -i | awk '{print $1}'`);
  const ip = result.stdout.trim().split(/\s+/)[0] ?? '';
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) {
    throw new Error(`Could not resolve ${WEBHOOK_SERVICE} container IPv4 (got ${JSON.stringify(result.stdout)})`);
  }
  cachedWebhookIp = ip;
  return ip;
}

export async function webhookUrl(path: string): Promise<string> {
  const suffix = path.startsWith('/') ? path : `/${path}`;
  return `http://${await webhookIp()}:${WEBHOOK_PORT}${suffix}`;
}

export async function readWebhookRequests(): Promise<WebhookRequest[]> {
  const result = await execInService(
    WEBHOOK_SERVICE,
    `if [ -f ${WEBHOOK_LOG} ]; then cat ${WEBHOOK_LOG}; fi`,
    { allowFailure: true }
  );
  if (result.code !== 0) return [];
  const requests: WebhookRequest[] = [];
  for (const line of result.stdout.split('\n')) {
    if (!line.trim()) continue;
    try {
      requests.push(JSON.parse(line) as WebhookRequest);
    } catch {
      // A partially written line can only be the tail; ignore it.
    }
  }
  return requests;
}

export async function clearWebhookRequests(): Promise<void> {
  await execInService(WEBHOOK_SERVICE, `printf '' > ${WEBHOOK_LOG}`);
}

export async function waitForWebhookRequest(
  predicate: (request: WebhookRequest) => boolean,
  options: { timeoutMs?: number; label: string }
): Promise<WebhookRequest> {
  return waitFor(
    async () => {
      const requests = await readWebhookRequests();
      return requests.find(predicate);
    },
    { ...options, intervalMs: 200 }
  );
}

/** Requests captured for one path, in arrival order. */
export async function webhookRequestsForPath(path: string): Promise<WebhookRequest[]> {
  const requests = await readWebhookRequests();
  return requests.filter((request) => request.path === path);
}

// ---- raw HTTP / Bearer -------------------------------------------------------

async function parseResponse<T>(response: Response): Promise<RawResponse<T>> {
  const text = await response.text();
  let data: unknown = text;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  } else {
    data = null;
  }
  return {
    status: response.status,
    headers: response.headers,
    text,
    data: data as T,
  };
}

/**
 * Request with `Authorization: Bearer <token>`; never throws on non-2xx so the
 * caller can assert 401/403/405 explicitly.
 */
export async function bearerRequest<T = unknown>(
  baseUrl: string,
  token: string,
  method: string,
  apiPath: string,
  body?: unknown
): Promise<RawResponse<T>> {
  const headers = new Headers({
    Authorization: `Bearer ${token}`,
    Accept: 'application/json',
    Origin: baseUrl,
  });
  let payload: BodyInit | undefined;
  if (body !== undefined) {
    headers.set('Content-Type', 'application/json');
    payload = JSON.stringify(body);
  }
  const response = await fetch(`${baseUrl}${apiPath}`, {
    method,
    headers,
    body: payload,
    redirect: 'manual',
  });
  return parseResponse<T>(response);
}

/** Login with a raw request and return the `lb_session=…` cookie pair. */
export async function loginCookie(baseUrl: string, password: string): Promise<string> {
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl },
    body: JSON.stringify({ password }),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`login failed: HTTP ${response.status} ${text.slice(0, 300)}`);
  }
  const withGetter = response.headers as Headers & { getSetCookie?: () => string[] };
  const lines =
    typeof withGetter.getSetCookie === 'function'
      ? withGetter.getSetCookie()
      : (response.headers.get('set-cookie') ?? '').split(/,(?=\s*lb_session=)/);
  for (const line of lines) {
    const pair = line.split(';', 1)[0]?.trim() ?? '';
    if (pair.startsWith('lb_session=')) return pair;
  }
  throw new Error(`login succeeded but no lb_session cookie was returned (${text.slice(0, 200)})`);
}

/**
 * Cookie-authenticated raw request with full header control (CSRF tests need
 * to send/omit Origin and Sec-Fetch-Site, which LbClient always overrides).
 */
export async function cookieRequest<T = unknown>(
  baseUrl: string,
  cookie: string,
  method: string,
  apiPath: string,
  options: { body?: unknown; headers?: Record<string, string>; rawBody?: string } = {}
): Promise<RawResponse<T>> {
  const headers = new Headers(options.headers ?? {});
  if (cookie) headers.set('Cookie', cookie);
  headers.set('Accept', 'application/json');
  let payload: BodyInit | undefined;
  if (options.rawBody !== undefined) {
    payload = options.rawBody;
  } else if (options.body !== undefined) {
    if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
    payload = JSON.stringify(options.body);
  }
  const response = await fetch(`${baseUrl}${apiPath}`, {
    method,
    headers,
    body: payload,
    redirect: 'manual',
  });
  return parseResponse<T>(response);
}

// ---- MCP (streamable HTTP, stateless) ---------------------------------------

export type McpResponse<T = unknown> = {
  status: number;
  json: T | null;
  raw: string;
};

/**
 * POST a JSON-RPC payload to /mcp. Accepts either a JSON body or an SSE stream
 * (`data: {…}`), which is what mcp-handler may answer.
 */
export async function mcpRequest<T = unknown>(
  baseUrl: string,
  token: string,
  payload: unknown
): Promise<McpResponse<T>> {
  const response = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Origin: baseUrl,
    },
    body: JSON.stringify(payload),
  });
  const raw = await response.text();
  const contentType = response.headers.get('content-type') ?? '';
  let json: unknown = null;

  if (contentType.includes('text/event-stream')) {
    for (const block of raw.split(/\n\n/)) {
      const data = block
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice('data:'.length).trim())
        .join('\n');
      if (!data) continue;
      try {
        json = JSON.parse(data);
      } catch {
        // Ignore keepalive/partial frames.
      }
    }
  } else if (raw.trim()) {
    try {
      json = JSON.parse(raw);
    } catch {
      json = null;
    }
  }

  return { status: response.status, json: json as T, raw };
}

// ---- API tokens --------------------------------------------------------------
/** Mint a token with the current browser session (step-up via currentPassword). */
export async function mintApiToken(
  lb: LbClient,
  input: { name: string; permissions?: string[]; currentPassword: string }
): Promise<MintedToken> {
  const response = await lb.post<MintedToken>('/api/api-tokens', {
    name: input.name,
    ...(input.permissions ? { permissions: input.permissions } : {}),
    currentPassword: input.currentPassword,
  });
  const token = response.data;
  if (!token?.token?.startsWith('lb_')) {
    throw new Error(`mintApiToken returned no plaintext token: ${response.text.slice(0, 300)}`);
  }
  return token;
}

// ---- settings snapshot -------------------------------------------------------

export type SettingsSnapshot = Record<string, string | undefined>;

/** Read the current values of `keys` (undefined = key absent). */
export async function snapshotSettings(
  lb: LbClient,
  keys: readonly string[]
): Promise<SettingsSnapshot> {
  const all = (await lb.get<Record<string, string | null>>('/api/settings')).data;
  const snapshot: SettingsSnapshot = {};
  for (const key of keys) {
    snapshot[key] = all[key] ?? undefined;
  }
  return snapshot;
}

/** Put back a snapshot: existing keys are re-written, absent keys deleted. */
export async function restoreSettings(
  lb: LbClient,
  snapshot: SettingsSnapshot
): Promise<void> {
  const values: Record<string, string> = {};
  const deletes: string[] = [];
  for (const [key, value] of Object.entries(snapshot)) {
    if (value === undefined) deletes.push(key);
    else values[key] = value;
  }
  if (Object.keys(values).length > 0) {
    await lb.post('/api/settings', { settings: values });
  }
  for (const key of deletes) {
    await lb.del(`/api/settings?key=${encodeURIComponent(key)}`, { allowError: true });
  }
}

export async function setSettings(
  lb: LbClient,
  values: Record<string, string>
): Promise<void> {
  await lb.post('/api/settings', { settings: values });
}

// ---- runs --------------------------------------------------------------------

/**
 * Poll a run until it is terminal and return it, including failed runs.
 * `LbClient.waitForRun` throws on failure; notification tests need the row.
 */
export async function waitForRunTerminal(
  lb: LbClient,
  historyId: string,
  options: { timeoutMs?: number; intervalMs?: number } = {}
): Promise<HistoryEntry> {
  const timeoutMs = options.timeoutMs ?? 240_000;
  const intervalMs = options.intervalMs ?? 1_000;
  const deadline = Date.now() + timeoutMs;
  let last: HistoryEntry | null = null;
  while (Date.now() < deadline) {
    last = await lb.getHistory(historyId);
    if (last.status !== 'running') return last;
    await sleep(intervalMs);
  }
  throw new Error(
    `Run ${historyId} did not finish within ${timeoutMs}ms (last status ${last?.status ?? 'unknown'}).\n` +
      `--- logOutput ---\n${(last?.logOutput ?? '(empty)').slice(-8_000)}`
  );
}

/** Enable one config and run it to completion (terminal, success or failed). */
export async function runBackupTerminal(
  lb: LbClient,
  configId: string,
  options: { timeoutMs?: number } = {}
): Promise<HistoryEntry> {
  const historyId = await lb.runBackup(configId);
  return waitForRunTerminal(lb, historyId, options);
}

/** Local -> local path backup payload used by notification tests. */
export function localPathBackupInput(options: {
  name: string;
  sourcePath: string;
  destinationPath: string;
  preBackupCommands?: string;
}) {
  return {
    name: options.name,
    sourceKind: 'local',
    destinationKind: 'local',
    sourceType: 'path',
    sourcePath: options.sourcePath,
    destinationPath: options.destinationPath,
    schedule: '0 3 * * *',
    enabled: false,
    enableEncryption: false,
    deleteExtraneous: false,
    enableVersioning: false,
    enableFileRetention: false,
    ...(options.preBackupCommands ? { preBackupCommands: options.preBackupCommands } : {}),
  };
}
