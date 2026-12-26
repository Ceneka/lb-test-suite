/**
 * Shared plumbing for the data-safety scenarios (150–155).
 *
 * These scenarios provoke a fault (empty source, killed instance, friend away…)
 * and then assert bytes: what was at the destination before is still there, and
 * restores give back exactly what the run stored. Runs are therefore returned
 * for both outcomes instead of throwing on `failed`.
 */
import { expect } from 'bun:test';
import { compareManifests } from './assert';
import {
  readWebhookRequests,
  setSettings,
  sleep,
  webhookUrl,
  type WebhookRequest,
} from './auth-notify';
import { MINIO, SSH, execInService, shQuote } from './env';
import type { ManifestEntry } from './fixtures';
import type { HistoryEntry, LbClient } from './lb';
import { treeManifest } from './server-paths';

export type SafetyEndpoint =
  | { kind: 'local'; path: string }
  | { kind: 'server'; path: string; serverId: string }
  | { kind: 's3'; path: string; profileId: string };

export type SafetyBackupOptions = {
  name: string;
  source: SafetyEndpoint;
  destination: SafetyEndpoint;
} & Record<string, unknown>;

/** Path backup payload between any two endpoints; extra keys go through as is. */
export function safetyBackup(options: SafetyBackupOptions): Record<string, unknown> {
  const { name, source, destination, ...extra } = options;
  return {
    name,
    sourceType: 'path',
    sourceKind: source.kind,
    sourcePath: source.path,
    ...(source.kind === 'server' ? { serverId: source.serverId } : {}),
    ...(source.kind === 's3' ? { sourceS3ProfileId: source.profileId } : {}),
    destinationKind: destination.kind,
    destinationPath: destination.path,
    ...(destination.kind === 'server' ? { destinationServerId: destination.serverId } : {}),
    ...(destination.kind === 's3' ? { destinationS3ProfileId: destination.profileId } : {}),
    schedule: '0 3 * * *',
    enabled: false,
    enableEncryption: false,
    enableDedup: false,
    deleteExtraneous: false,
    enableVersioning: false,
    versionsToKeep: 5,
    enableFileRetention: false,
    ...extra,
  };
}

/** Run a config and return the finished row, whatever its outcome. */
export async function runAny(lb: LbClient, configId: string): Promise<HistoryEntry> {
  return waitAny(lb, await lb.runBackup(configId));
}

export async function waitAny(
  lb: LbClient,
  historyId: string,
  timeoutMs = 180_000
): Promise<HistoryEntry> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const row = await lb.getHistory(historyId);
    if (row.status !== 'running') return row;
    await sleep(250);
  }
  throw new Error(`Run ${historyId} did not finish within ${timeoutMs}ms`);
}

export function describeRun(run: HistoryEntry): string {
  return `run ${run.id}: ${run.status} ${run.errorMessage ?? ''}\n${(run.logOutput ?? '').slice(-6_000)}`;
}

export async function runOk(lb: LbClient, configId: string): Promise<HistoryEntry> {
  const run = await runAny(lb, configId);
  expect(run.status, describeRun(run)).toBe('success');
  return run;
}

export async function historyRows(lb: LbClient, configId: string): Promise<HistoryEntry[]> {
  const res = await lb.get<{ history: HistoryEntry[] }>(
    `/api/history?configId=${encodeURIComponent(configId)}&limit=50`
  );
  return res.data.history
    .slice()
    .sort((a, b) => Date.parse(String(a.startTime)) - Date.parse(String(b.startTime)));
}

/** Like the UI: a version of the tree that ignores what S3 cannot store. */
export function filesOnly(entries: ManifestEntry[]): ManifestEntry[] {
  return entries
    .filter((entry) => entry.type === 'file')
    .map((entry) => ({ ...entry, mode: '' }));
}

export async function expectTree(
  service: string,
  root: string,
  expected: ManifestEntry[],
  label: string,
  options: { contentOnly?: boolean } = {}
): Promise<void> {
  const actual = await treeManifest(service, root);
  if (options.contentOnly) compareManifests(filesOnly(expected), filesOnly(actual), label);
  else compareManifests(expected, actual, label);
}

/** Restore a run to a new folder and compare every byte. */
export async function expectRestores(
  lb: LbClient,
  run: Pick<HistoryEntry, 'id'>,
  options: {
    /** Service that holds the restored folder. */
    service: string;
    targetPath: string;
    targetServerId?: string | null;
    expected: ManifestEntry[];
    label: string;
    contentOnly?: boolean;
  }
): Promise<void> {
  await lb.restore(run.id, {
    targetPath: options.targetPath,
    ...(options.targetServerId !== undefined ? { targetServerId: options.targetServerId } : {}),
  });
  await expectTree(options.service, options.targetPath, options.expected, options.label, options);
}

export async function sh(service: string, script: string): Promise<string> {
  return (await execInService(service, `set -eu\n${script}`)).stdout;
}

/** Remove everything inside a folder, keeping the folder: an unmounted disk. */
export async function emptyFolder(service: string, root: string): Promise<void> {
  if (!/^\/(data|backups)\/[^/]/.test(root)) throw new Error(`Refusing to empty ${root}`);
  await sh(service, `find ${shQuote(root)} -mindepth 1 -delete`);
}

export async function addServer(
  lb: LbClient,
  options: { host: string; keyId: string; label: string; username?: string }
): Promise<string> {
  const server = await lb.createServer({
    name: options.label,
    host: options.host,
    port: SSH.port,
    username: options.username ?? SSH.root.username,
    authType: 'key',
    sshKeyId: options.keyId,
  });
  const tested = await lb.testServer(server.id);
  expect(tested.success, tested.message ?? '').toBe(true);
  return server.id;
}

export async function addMinioProfile(
  lb: LbClient,
  options: { name: string; bucket: string; accessKeyId?: string; secretAccessKey?: string }
): Promise<string> {
  const profile = await lb.createS3Profile({
    name: options.name,
    endpoint: MINIO.endpoint,
    region: MINIO.region,
    bucket: options.bucket,
    accessKeyId: options.accessKeyId ?? MINIO.accessKeyId,
    secretAccessKey: options.secretAccessKey ?? MINIO.secretAccessKey,
    forcePathStyle: true,
  });
  return profile.id;
}

export const FAILURE_WEBHOOK_KEYS = [
  'failureWebhookUrl',
  'failureWebhookMethod',
  'failureWebhookHeaders',
  'failureWebhookBody',
] as const;

/** Point the failure webhook at the receiver under `path` (or at `url`). */
export async function useFailureWebhook(
  lb: LbClient,
  target: { path: string } | { url: string }
): Promise<void> {
  await setSettings(lb, {
    failureWebhookUrl: 'url' in target ? target.url : await webhookUrl(target.path),
    failureWebhookMethod: 'POST',
    failureWebhookHeaders: '{}',
    failureWebhookBody: JSON.stringify({
      event: '{{event}}',
      historyId: '{{historyId}}',
      configId: '{{configId}}',
      errorMessage: '{{errorMessage}}',
    }),
  });
}

/** Alerts received for one run, on any path of the receiver. */
export async function alertsForRun(historyId: string): Promise<WebhookRequest[]> {
  return (await readWebhookRequests()).filter((request) =>
    request.body.includes(`"historyId":"${historyId}"`)
  );
}

/** Names of the version folders below a destination, sorted. */
export async function versionFolders(service: string, base: string): Promise<string[]> {
  const out = await sh(service, `ls -1A ${shQuote(base)}`);
  return out.split('\n').filter((name) => /^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}/.test(name)).sort();
}

export function versionNameOf(run: HistoryEntry): string {
  const match = /(\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}(?:-\d+)?)/.exec(run.artifactPath ?? '');
  if (!match) throw new Error(`No version folder in ${String(run.artifactPath)}`);
  return match[1]!;
}
