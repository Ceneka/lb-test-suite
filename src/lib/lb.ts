/**
 * Minimal LazyBackup REST client.
 *
 * - Keeps its own cookie jar (`lb_session`), because Bun's fetch does not.
 * - Sends `Origin: <baseUrl>` so cookie-authenticated mutations pass the
 *   same-origin CSRF check (`src/lib/auth/csrf.ts`).
 * - Sends `Content-Type: application/json` on mutations with a body; the
 *   middleware returns 415 otherwise (`src/lib/auth/request-content.ts`).
 * - Never follows redirects: an auth failure must surface as 401, not a login
 *   page.
 */
import { baseUrlFor, LB_PASSWORD, serviceLogs } from './env';

export type LbResponse<T = unknown> = {
  status: number;
  headers: Headers;
  text: string;
  data: T;
  url: string;
};

export class LbApiError extends Error {
  readonly status: number;
  readonly body: unknown;
  readonly method: string;
  readonly path: string;

  constructor(method: string, path: string, status: number, body: unknown, text: string) {
    const detail =
      typeof body === 'object' && body !== null && 'error' in body
        ? String((body as { error: unknown }).error)
        : text.trim().slice(0, 500);
    super(`${method} ${path} -> HTTP ${status}${detail ? `: ${detail}` : ''}`);
    this.name = 'LbApiError';
    this.status = status;
    this.body = body;
    this.method = method;
    this.path = path;
  }
}

export type RequestOptions = {
  body?: unknown;
  headers?: Record<string, string>;
  /** Return a non-2xx response instead of throwing. */
  allowError?: boolean;
};

export type AuthStatus = {
  authEnabled: boolean;
  authSetupCompleted: boolean;
  authenticated: boolean;
  hasPassword: boolean;
  hasPasskeys: boolean;
  passkeyCount?: number;
};

export type HistoryEntry = {
  id: string;
  configId: string;
  status: 'running' | 'success' | 'failed' | string;
  startTime?: string;
  endTime?: string;
  duration?: number | null;
  filesTransferred?: number | null;
  bytesTransferred?: number | null;
  artifactPath?: string | null;
  artifactSha256?: string | null;
  artifactRemoved?: boolean | null;
  artifactRemovedReason?: string | null;
  errorMessage?: string | null;
  deliveryState?: string | null;
  deliveryError?: string | null;
  logOutput?: string | null;
  [key: string]: unknown;
};

export type CreateServerInput = {
  name: string;
  host: string;
  port?: number;
  username: string;
  authType: 'password' | 'key';
  password?: string | null;
  privateKey?: string | null;
  sshKeyId?: string | null;
  systemKeyPath?: string | null;
};

export type CreateS3ProfileInput = {
  name: string;
  endpoint: string;
  region?: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle?: boolean;
};

export type RestoreOptions = {
  targetPath?: string;
  volumeName?: string;
  databaseName?: string;
  targetServerId?: string | null;
  allowRetarget?: boolean;
  /** Selective restore: relative paths (files or folders) to restore instead of the whole backup. */
  includePaths?: string[];
};

export type WaitForRunOptions = {
  timeoutMs?: number;
  intervalMs?: number;
  /** Called after every poll, e.g. to log progress. */
  onPoll?: (entry: HistoryEntry) => void;
};

export type SseEvent = {
  /** SSE `event:` name (e.g. `backup.started`, `run.progress`). */
  event: string;
  /** Parsed JSON `data:` payload (or raw text when it is not JSON). */
  data: unknown;
};

export type EventStreamHandle = {
  /** Every event received so far, in arrival order. */
  events: SseEvent[];
  /** Wait until an event matching `predicate` has been received. */
  waitFor(
    predicate: (event: SseEvent) => boolean,
    options?: { timeoutMs?: number; pollMs?: number }
  ): Promise<SseEvent>;
  close(): Promise<void>;
};

const SESSION_COOKIE = 'lb_session';

export class LbClient {
  readonly baseUrl: string;
  private readonly cookies = new Map<string, string>();
  /** Runs started by this client whose end was not reported yet. */
  private readonly runStartedAt = new Map<string, number>();

  constructor(baseUrl: string) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
  }

  /** Client for the main instance (`lb`) or the peer instance (`lb-peer`). */
  static async create(service: string = 'lb'): Promise<LbClient> {
    return new LbClient(await baseUrlFor(service));
  }

  clearSession(): void {
    this.cookies.delete(SESSION_COOKIE);
  }

  get hasSession(): boolean {
    return Boolean(this.cookies.get(SESSION_COOKIE));
  }

  async request<T = unknown>(
    method: string,
    apiPath: string,
    options: RequestOptions = {}
  ): Promise<LbResponse<T>> {
    const url = `${this.baseUrl}${apiPath}`;
    const headers = new Headers(options.headers ?? {});
    headers.set('Origin', this.baseUrl);
    headers.set('Accept', 'application/json');

    let body: BodyInit | undefined;
    if (options.body !== undefined) {
      if (
        typeof options.body === 'string' ||
        options.body instanceof Uint8Array ||
        options.body instanceof ArrayBuffer
      ) {
        body = options.body as BodyInit;
      } else {
        headers.set('Content-Type', 'application/json');
        body = JSON.stringify(options.body);
      }
    }

    if (this.cookies.size > 0) {
      headers.set(
        'Cookie',
        [...this.cookies.entries()].map(([name, value]) => `${name}=${value}`).join('; ')
      );
    }

    const response = await fetch(url, {
      method,
      headers,
      body,
      redirect: 'manual',
    });
    this.storeCookies(response.headers);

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

    if (!response.ok && !options.allowError) {
      throw new LbApiError(method, apiPath, response.status, data, text);
    }

    return {
      status: response.status,
      headers: response.headers,
      text,
      data: data as T,
      url,
    };
  }

  async get<T = unknown>(apiPath: string, options: Omit<RequestOptions, 'body'> = {}) {
    return this.request<T>('GET', apiPath, options);
  }

  async post<T = unknown>(apiPath: string, body?: unknown, options: Omit<RequestOptions, 'body'> = {}) {
    return this.request<T>('POST', apiPath, { ...options, body });
  }

  async put<T = unknown>(apiPath: string, body?: unknown, options: Omit<RequestOptions, 'body'> = {}) {
    return this.request<T>('PUT', apiPath, { ...options, body });
  }

  async del<T = unknown>(apiPath: string, options: Omit<RequestOptions, 'body'> = {}) {
    return this.request<T>('DELETE', apiPath, options);
  }

  // ---- auth -----------------------------------------------------------------

  async authStatus(): Promise<AuthStatus> {
    return (await this.get<AuthStatus>('/api/auth/status')).data;
  }

  async login(password = LB_PASSWORD): Promise<void> {
    this.clearSession();
    await this.post('/api/auth/login', { password });
  }

  async logout(): Promise<void> {
    await this.post('/api/auth/logout');
    this.clearSession();
  }

  /**
   * Make this client authenticated: first-run setup when the instance has no
   * password yet, otherwise a real login. Safe to call from every test file.
   */
  async bootstrap(password = LB_PASSWORD): Promise<this> {
    const status = await this.authStatus();
    if (!status.authEnabled) {
      try {
        await this.post('/api/auth/setup', { password });
      } catch (error) {
        // Another test file may have won the first-run race; a configured
        // password means setup returns 400 and login is the right path.
        if (!(error instanceof LbApiError) || error.status !== 400) throw error;
        await this.login(password);
      }
    } else {
      await this.login(password);
    }

    const after = await this.authStatus();
    if (!after.authenticated) {
      throw new Error(
        `bootstrap failed: authEnabled=${after.authEnabled} authenticated=${after.authenticated} ` +
          `hasPassword=${after.hasPassword} hasPasskeys=${after.hasPasskeys}`
      );
    }
    return this;
  }

  // ---- SSH keys / servers ---------------------------------------------------

  async createSshKey(name: string, privateKeyContent: string): Promise<{ id: string }> {
    const res = await this.post<{ id: string }>('/api/ssh-keys', {
      name,
      privateKeyContent,
    });
    return res.data;
  }

  async createServer(input: CreateServerInput): Promise<{ id: string; name: string; authType: string }> {
    const res = await this.post<{ id: string; name: string; authType: string }>(
      '/api/servers',
      { port: 22, ...input }
    );
    return res.data;
  }

  async testServer(id: string): Promise<{
    success: boolean;
    rsyncAvailable: boolean;
    scpAvailable: boolean;
    dockerAvailable: boolean;
    message?: string;
  }> {
    const res = await this.get<{
      success: boolean;
      rsyncAvailable: boolean;
      scpAvailable: boolean;
      dockerAvailable: boolean;
      message?: string;
    }>(`/api/servers/${id}/test`);
    return res.data;
  }

  // ---- S3 -------------------------------------------------------------------

  async createS3Profile(input: CreateS3ProfileInput): Promise<{ id: string; name: string }> {
    const res = await this.post<{ id: string; name: string }>('/api/s3-profiles', {
      region: 'us-east-1',
      forcePathStyle: true,
      ...input,
    });
    return res.data;
  }

  async testS3Profile(id: string): Promise<{ success: boolean; message?: string }> {
    return (await this.get<{ success: boolean; message?: string }>(`/api/s3-profiles/${id}/test`))
      .data;
  }

  // ---- backups ---------------------------------------------------------------

  /**
   * Scenarios state versioning themselves: the app's default for new backups is
   * on, while most scenarios assert fixed artifact paths. Post to
   * `/api/backups` directly to test the app's own default (scenario 180).
   */
  async createBackup<T = Record<string, unknown>>(input: Record<string, unknown>): Promise<T & { id: string }> {
    const res = await this.post<T & { id: string }>('/api/backups', {
      enableVersioning: false,
      ...input,
    });
    return res.data;
  }

  async runBackup(configId: string): Promise<string> {
    const res = await this.post<{ success: boolean; historyId: string }>(
      `/api/backups/${configId}/run`
    );
    if (!res.data?.historyId) {
      throw new Error(`runBackup(${configId}) returned no historyId: ${res.text}`);
    }
    this.runStartedAt.set(res.data.historyId, Date.now());
    return res.data.historyId;
  }

  async getHistory(historyId: string): Promise<HistoryEntry> {
    const res = await this.get<HistoryEntry>(`/api/history/${historyId}`);
    const started = this.runStartedAt.get(historyId);
    if (started !== undefined && res.data.status !== 'running') {
      // Changed files are found by size and whole-second mtime (documented
      // limit), so an edit made right after a fast run could go unseen. Report
      // the end of a run in a later second than the one it started in.
      this.runStartedAt.delete(historyId);
      await sleep(Math.max(0, (Math.floor(started / 1_000) + 1) * 1_000 - Date.now()));
    }
    return res.data;
  }

  /**
   * Poll a run until it is success/failed. Failure and timeout errors include
   * the run's logOutput (trimmed) plus the LB container log tail, which is what
   * makes a red test actionable.
   */
  async waitForRun(historyId: string, options: WaitForRunOptions = {}): Promise<HistoryEntry> {
    const timeoutMs = options.timeoutMs ?? 240_000;
    const intervalMs = options.intervalMs ?? 200;
    const deadline = Date.now() + timeoutMs;
    let last: HistoryEntry | null = null;

    while (Date.now() < deadline) {
      last = await this.getHistory(historyId);
      options.onPoll?.(last);
      if (last.status === 'success' || last.status === 'failed') {
        if (last.status === 'failed') {
          throw new Error(
            `Backup run ${historyId} failed.\n` +
              `--- LazyBackup logOutput ---\n${tail(last.logOutput, 12_000)}\n` +
              `--- lb container log ---\n${tail(await serviceLogs('lb', 120), 6_000)}`
          );
        }
        return last;
      }
      await sleep(intervalMs);
    }

    throw new Error(
      `Backup run ${historyId} did not finish within ${timeoutMs}ms ` +
        `(last status: ${last?.status ?? 'never fetched'}).\n` +
        `--- LazyBackup logOutput ---\n${tail(last?.logOutput, 12_000)}\n` +
        `--- lb container log ---\n${tail(await serviceLogs('lb', 120), 6_000)}`
    );
  }

  /** Run a config and wait for the resulting history entry. */
  async runBackupToCompletion(
    configId: string,
    options: WaitForRunOptions = {}
  ): Promise<HistoryEntry> {
    const historyId = await this.runBackup(configId);
    return this.waitForRun(historyId, options);
  }

  // ---- restore / download ----------------------------------------------------

  async restore(
    historyId: string,
    options: RestoreOptions = {}
  ): Promise<{ success: boolean; targetPath?: string; volumeName?: string; database?: string; log?: string }> {
    const body: Record<string, unknown> = { confirm: true };
    if (options.targetPath !== undefined) body.targetPath = options.targetPath;
    if (options.volumeName !== undefined) body.volumeName = options.volumeName;
    if (options.databaseName !== undefined) body.databaseName = options.databaseName;
    if (options.targetServerId !== undefined) body.targetServerId = options.targetServerId;
    if (options.includePaths !== undefined) body.includePaths = options.includePaths;
    // A restore to a different path/host is an explicit retarget in LazyBackup.
    body.allowRetarget = options.allowRetarget ?? true;

    try {
      const res = await this.post<{
        success: boolean;
        targetPath?: string;
        volumeName?: string;
        database?: string;
        log?: string;
      }>(`/api/history/${historyId}/restore?wait=1`, body);
      if (!res.data?.success) {
        throw new Error(`restore(${historyId}) returned no success: ${res.text}`);
      }
      return res.data;
    } catch (error) {
      // Restore errors happen inside a run; attach that run's log so the
      // failure is diagnosable without opening the UI.
      if (error instanceof LbApiError) {
        const entry = await this.getHistory(historyId).catch(() => null);
        throw new Error(
          `restore(${historyId}) failed: ${error.message}\n` +
            `--- LazyBackup logOutput ---\n${tail(entry?.logOutput, 12_000)}`
        );
      }
      throw error;
    }
  }

  /**
   * Raw GET with this client's session cookie (for binary bodies such as file
   * downloads). Non-2xx responses are returned instead of thrown.
   */
  async rawGet(apiPath: string): Promise<{
    status: number;
    headers: Headers;
    bytes: Uint8Array;
  }> {
    const headers = new Headers({ Origin: this.baseUrl, Accept: '*/*' });
    if (this.cookies.size > 0) {
      headers.set(
        'Cookie',
        [...this.cookies.entries()].map(([name, value]) => `${name}=${value}`).join('; ')
      );
    }
    const response = await fetch(`${this.baseUrl}${apiPath}`, {
      headers,
      redirect: 'manual',
    });
    this.storeCookies(response.headers);
    return {
      status: response.status,
      headers: response.headers,
      bytes: new Uint8Array(await response.arrayBuffer()),
    };
  }

  /** Download a run's artifact (a directory tree arrives as .tar.gz). */
  async download(historyId: string): Promise<{
    bytes: Uint8Array;
    filename: string | null;
    contentType: string | null;
  }> {
    const headers = new Headers({ Origin: this.baseUrl });
    if (this.cookies.size > 0) {
      headers.set(
        'Cookie',
        [...this.cookies.entries()].map(([name, value]) => `${name}=${value}`).join('; ')
      );
    }
    const response = await fetch(`${this.baseUrl}/api/history/${historyId}/download`, {
      headers,
      redirect: 'manual',
    });
    this.storeCookies(response.headers);
    if (!response.ok) {
      const text = await response.text();
      let body: unknown = text;
      try {
        body = JSON.parse(text);
      } catch {
        // keep text
      }
      throw new LbApiError('GET', `/api/history/${historyId}/download`, response.status, body, text);
    }
    const disposition = response.headers.get('content-disposition') ?? '';
    const match = /filename="?([^";]+)"?/i.exec(disposition);
    return {
      bytes: new Uint8Array(await response.arrayBuffer()),
      filename: match?.[1] ?? null,
      contentType: response.headers.get('content-type'),
    };
  }

  /**
   * Open the `/api/events` SSE stream with this client's session cookie.
   * Resolves once the response headers arrive; events accumulate in `events`
   * and can be awaited with `waitFor`. Call `close()` when done.
   */
  async openEvents(): Promise<EventStreamHandle> {
    const controller = new AbortController();
    const headers = new Headers({ Accept: 'text/event-stream' });
    if (this.cookies.size > 0) {
      headers.set(
        'Cookie',
        [...this.cookies.entries()].map(([name, value]) => `${name}=${value}`).join('; ')
      );
    }
    const response = await fetch(`${this.baseUrl}/api/events`, {
      headers,
      signal: controller.signal,
    });
    if (!response.ok || !response.body) {
      controller.abort();
      const text = await response.text().catch(() => '');
      throw new LbApiError('GET', '/api/events', response.status, text, text);
    }

    const events: SseEvent[] = [];
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const pump = (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let boundary = buffer.indexOf('\n\n');
          while (boundary !== -1) {
            const block = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            boundary = buffer.indexOf('\n\n');
            let eventName = 'message';
            const dataLines: string[] = [];
            for (const line of block.split('\n')) {
              if (line.startsWith(':')) continue;
              if (line.startsWith('event:')) eventName = line.slice(6).trim();
              else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
            }
            if (dataLines.length === 0) continue;
            const raw = dataLines.join('\n');
            let data: unknown = raw;
            try {
              data = JSON.parse(raw);
            } catch {
              // keep the raw text
            }
            events.push({ event: eventName, data });
          }
        }
      } catch {
        // Aborted on close() or the server ended the stream.
      }
    })();

    return {
      events,
      async waitFor(predicate, options = {}) {
        const limit = options.timeoutMs ?? 30_000;
        const pollMs = options.pollMs ?? 25;
        const deadline = Date.now() + limit;
        while (Date.now() < deadline) {
          const found = events.find(predicate);
          if (found) return found;
          await sleep(pollMs);
        }
        throw new Error(
          `Timed out after ${limit}ms waiting for an SSE event ` +
            `(${events.length} received, last: ${JSON.stringify(events.slice(-10))})`
        );
      },
      async close() {
        controller.abort();
        await reader.cancel().catch(() => {});
        await pump.catch(() => {});
      },
    };
  }

  private storeCookies(headers: Headers): void {
    const withGetter = headers as Headers & { getSetCookie?: () => string[] };
    const raw =
      typeof withGetter.getSetCookie === 'function'
        ? withGetter.getSetCookie()
        : headers.get('set-cookie')
          ? [headers.get('set-cookie') as string]
          : [];

    for (const line of raw) {
      const pair = line.split(';', 1)[0]?.trim() ?? '';
      const eq = pair.indexOf('=');
      if (eq <= 0) continue;
      const name = pair.slice(0, eq);
      const value = pair.slice(eq + 1);
      if (value === '' || /max-age=0/i.test(line)) {
        this.cookies.delete(name);
      } else {
        this.cookies.set(name, value);
      }
    }
  }
}

function tail(value: string | null | undefined, maxChars: number): string {
  const text = (value ?? '').trim();
  if (!text) return '(empty)';
  return text.length <= maxChars ? text : `…${text.slice(-maxChars)}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
