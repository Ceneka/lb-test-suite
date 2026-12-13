/**
 * v0.8 — update-check surface without any network dependency.
 *
 * The compose environment sets `DISABLE_UPDATE_CHECK=true`, so LazyBackup
 * makes no GitHub request and every surface has deterministic offline data:
 *
 * - `GET /api/version` (session-only) answers 200 with `status: disabled`,
 *   `latest: null`, `updateAvailable: false` and no advisories; a Bearer token
 *   is refused because the route requires a browser session;
 * - `GET /api/status` has `update: null` and neither an `app-update` nor an
 *   `app-security-advisory` check;
 * - `GET /api/metrics` omits `lazybackup_update_available` (and, while the
 *   cache is cold/disabled, `lazybackup_security_advisories_affecting`).
 *
 * If `DISABLE_UPDATE_CHECK` is not applied (custom image/compose) the offline
 * path reports `status: unknown` instead; the test accepts both and still
 * forbids any live GitHub data.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  bearerRequest,
  mintApiToken,
  type MintedToken,
} from '../src/lib/auth-notify';
import { LB_PASSWORD, baseUrlFor } from '../src/lib/env';
import { LbClient } from '../src/lib/lb';
import { TEST_TIMEOUT_MS } from '../src/lib/server-paths';

type VersionInfo = {
  current: string;
  latest: string | null;
  htmlUrl: string | null;
  updateAvailable: boolean;
  status: 'ok' | 'unknown' | 'disabled';
  checkedAt: string;
  advisories: unknown[];
};

type StatusCheck = { id: string; severity: string; title: string; detail: string };

type OperatorStatus = {
  generatedAt: string;
  summary: { overall: string };
  update: {
    available: boolean;
    latest: string | null;
    htmlUrl: string | null;
    current?: string | null;
    advisories?: unknown[];
  } | null;
  checks: StatusCheck[];
};

let lb: LbClient;
let baseUrl = '';
let token: MintedToken;

/** Value of the first sample line starting with `prefix`. */
function sampleValue(body: string, prefix: string): number | null {
  for (const line of body.split('\n')) {
    if (!line.startsWith(prefix)) continue;
    const value = Number(line.slice(prefix.length).trim());
    if (Number.isFinite(value)) return value;
  }
  return null;
}

beforeAll(async () => {
  lb = await LbClient.create('lb');
  await lb.bootstrap();
  baseUrl = await baseUrlFor('lb');
  token = await mintApiToken(lb, {
    name: `update-readonly-${Date.now().toString(36)}`,
    permissions: ['read_only'],
    currentPassword: LB_PASSWORD,
  });
}, TEST_TIMEOUT_MS);

afterAll(async () => {
  if (token?.id) await lb.del(`/api/api-tokens/${token.id}`, { allowError: true });
});

describe('93 update check surface', () => {
  test(
    'GET /api/version reports the opt-out/offline state and never live data',
    async () => {
      const response = await lb.get<VersionInfo>('/api/version');
      expect(response.status).toBe(200);
      const info = response.data;

      expect(info.current).toMatch(/^\d+\.\d+\.\d+/);
      // disabled is what the suite's compose env sets; unknown is the
      // no-network fallback if the opt-out is not applied.
      expect(['disabled', 'unknown']).toContain(info.status);
      expect(info.latest).toBeNull();
      expect(info.htmlUrl).toBeNull();
      expect(info.updateAvailable).toBe(false);
      expect(Array.isArray(info.advisories)).toBe(true);
      expect(info.advisories).toEqual([]);
      expect(Number.isNaN(Date.parse(info.checkedAt))).toBe(false);
    },
    TEST_TIMEOUT_MS
  );

  test('the version check is session-only, not Bearer-accessible', async () => {
    const response = await bearerRequest<{ error?: string }>(
      baseUrl,
      token.token,
      'GET',
      '/api/version'
    );
    expect(response.status).toBe(401);
    expect(response.data.error).toBe('Session required to check for updates');
  });

  test(
    'Status carries no update or security check while the check is off',
    async () => {
      const response = await lb.get<OperatorStatus>('/api/status');
      expect(response.status).toBe(200);
      const status = response.data;

      expect(status.update ?? null).toBeNull();
      expect(Array.isArray(status.checks)).toBe(true);
      expect(status.checks.some((check) => check.id === 'app-security-advisory')).toBe(false);
      expect(status.checks.some((check) => check.id === 'app-update')).toBe(false);
      expect(Number.isNaN(Date.parse(status.generatedAt))).toBe(false);
      expect(status.summary.overall.length).toBeGreaterThan(0);
    },
    TEST_TIMEOUT_MS
  );

  test('metrics omit the update gauges rather than reporting stale data', async () => {
    const response = await lb.get<string>('/api/metrics');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type') ?? '').toContain('text/plain');
    const body = response.text;

    expect(body).toContain('lazybackup_info');
    // null (cold or disabled) is omitted by the renderer; an `unknown` cached
    // check still leaves `updateAvailable` null, so this gauge never appears.
    expect(body).not.toContain('lazybackup_update_available');
    // A cached `unknown` result exposes advisories=0; disabled/cold omits it.
    const advisories = sampleValue(body, 'lazybackup_security_advisories_affecting ');
    if (advisories !== null) expect(advisories).toBe(0);
  });
});
