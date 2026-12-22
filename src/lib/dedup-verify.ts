/**
 * Shared plumbing for the deduplicated-storage verify → repair scenarios
 * (112–116).
 *
 * Everything goes through the public REST API (`POST /api/backups/:id/verify`,
 * `POST /api/backups/:id/repair`, `GET /api/verifications/:id`,
 * `GET /api/backups/:id/verify`, `GET /api/history/:id`) and the containers'
 * filesystems for the actual damage.
 */
import path from 'node:path';
import { execInService, shQuote } from './env';
import { readTextFile } from './fixtures';
import type { LbClient } from './lb';

export type VerifyDamage = {
  packs: string[];
  indexes: string[];
  truncated: boolean;
  manifests: Array<{ relPath: string; missingChunks: number; damagedChunks: number }>;
};

export type VerifyResultPayload = {
  destinationKind: string;
  checkedAt: string;
  expectedManifests: number;
  ignoredHistoryRuns: number;
  ok: boolean;
  readData: boolean;
  label: string;
  manifests: { count: number; references: number };
  indexes: { count: number };
  packs: { count: number; bytes: number; orphans: number };
  chunks: { live: number; missing: number };
  issues: Array<{
    severity: 'error' | 'warning';
    code: string;
    message: string;
    object?: string;
    count?: number;
    examples?: string[];
  }>;
  errorCount: number;
  warningCount: number;
  damage: VerifyDamage;
};

export type RepairResultPayload = {
  checkedPacks: number;
  healthyPacks: string[];
  retiredPacks: string[];
  retiredIndexes: string[];
  salvagedChunks: number;
  writtenPacks: number;
  lostChunks: number;
  skipped: Array<{ object: string; reason: string }>;
  /** Broker/peer repair: indexes/manifests re-uploaded to the friend. */
  reuploadedIndexes?: string[];
  reuploadedManifests?: string[];
};

export type RepairRunResult = {
  repair: RepairResultPayload;
  verify: VerifyResultPayload;
};

export type VerifyRunResult = VerifyResultPayload | RepairRunResult;

export type VerifyRunDetail = {
  id: string;
  configId: string;
  kind: 'verify' | 'repair';
  readData: boolean;
  startTime: string;
  endTime: string | null;
  status: 'running' | 'waiting' | 'ok' | 'problems' | 'failed';
  result: VerifyRunResult | null;
  errorMessage: string | null;
  logOutput: string | null;
  triggeredBy: string | null;
};

export type VerifyRunSummary = Omit<VerifyRunDetail, 'logOutput' | 'result'> & {
  result: unknown;
};

export type BackupVerifySummary = {
  runs: VerifyRunSummary[];
  running: {
    id: string;
    configId: string;
    kind: 'verify' | 'repair';
    readData: boolean;
    status: 'running' | 'waiting';
    triggeredBy: string | null;
    startTime: string;
  } | null;
  lastOk: string | null;
  lastDeepOk: string | null;
};

export type HistoryArtifactDamage = {
  missingChunks: number;
  damagedChunks: number;
  verifyRunId: string | null;
  detectedAt: string;
};

export type HistoryWithDamage = {
  id: string;
  artifactDamage?: HistoryArtifactDamage | null;
  artifactRemoved?: boolean | null;
  [key: string]: unknown;
};

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitFor<T>(
  check: () => Promise<T | null | undefined | false>,
  options: { timeoutMs?: number; intervalMs?: number; label: string }
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 60_000;
  const intervalMs = options.intervalMs ?? 500;
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const result = await check();
      if (result) return result as T;
    } catch (error) {
      last = error;
    }
    await sleep(intervalMs);
  }
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for ${options.label}` +
      (last instanceof Error ? `: ${last.message}` : '')
  );
}

/** True for a verify/repair result produced by the repair endpoint. */
export function isRepairResult(result: VerifyRunResult | null | undefined): result is RepairRunResult {
  return Boolean(result && typeof result === 'object' && 'repair' in result && 'verify' in result);
}

/** The verify payload of a verify run or of a repair run's post-verify. */
export function verifyPayloadOf(result: VerifyRunResult | null | undefined): VerifyResultPayload | null {
  if (!result) return null;
  return isRepairResult(result) ? result.verify : result;
}

/** `GET /api/backups/:id/verify` — latest runs, active job and last OKs. */
export async function getVerifySummary(
  lb: LbClient,
  configId: string
): Promise<BackupVerifySummary> {
  const response = await lb.get<BackupVerifySummary>(`/api/backups/${configId}/verify`);
  return response.data;
}

/** `GET /api/verifications/:id` — one check/repair row with result and log. */
export async function getVerifyRun(lb: LbClient, verifyId: string): Promise<VerifyRunDetail> {
  const response = await lb.get<VerifyRunDetail>(`/api/verifications/${verifyId}`);
  return response.data;
}

/** Poll one verify/repair row until it leaves `running`/`waiting`. */
export async function waitForVerifyRun(
  lb: LbClient,
  verifyId: string,
  timeoutMs = 240_000
): Promise<VerifyRunDetail> {
  return waitFor(
    async () => {
      const detail = await getVerifyRun(lb, verifyId);
      return detail.status === 'running' || detail.status === 'waiting' ? null : detail;
    },
    { timeoutMs, intervalMs: 500, label: `verification ${verifyId} to finish` }
  );
}

/** Start a check (async 202) and wait for its finished row. */
export async function verifyAndWait(
  lb: LbClient,
  configId: string,
  readData = false,
  timeoutMs = 240_000
): Promise<VerifyRunDetail> {
  const response = await lb.post<VerifyRunDetail>(`/api/backups/${configId}/verify`, {
    readData,
    wait: true,
  });
  if (response.status !== 200 || !response.data?.id) {
    throw new Error(
      `verifyAndWait(${configId}, readData=${readData}) returned HTTP ${response.status}: ${response.text.slice(0, 500)}`
    );
  }
  return response.data;
}

/** `POST /api/backups/:id/verify` without `wait` (expects 202 `{verifyId}`). */
export async function startVerify(
  lb: LbClient,
  configId: string,
  readData = false
): Promise<{ verifyId: string }> {
  const response = await lb.post<{ verifyId?: string; status?: string }>(
    `/api/backups/${configId}/verify`,
    { readData }
  );
  if (response.status !== 202 || !response.data?.verifyId) {
    throw new Error(
      `startVerify(${configId}) expected 202 {verifyId}, got ${response.status}: ${response.text.slice(0, 500)}`
    );
  }
  return { verifyId: response.data.verifyId };
}

/** `POST /api/backups/:id/repair {confirm:true}` (expects 202 `{verifyId}`). */
export async function startRepair(lb: LbClient, configId: string): Promise<{ verifyId: string }> {
  const response = await lb.post<{ verifyId?: string }>(`/api/backups/${configId}/repair`, {
    confirm: true,
  });
  if (response.status !== 202 || !response.data?.verifyId) {
    throw new Error(
      `startRepair(${configId}) expected 202 {verifyId}, got ${response.status}: ${response.text.slice(0, 500)}`
    );
  }
  return { verifyId: response.data.verifyId };
}

/** Start a repair job and wait for its finished row. */
export async function repairAndWait(
  lb: LbClient,
  configId: string,
  timeoutMs = 240_000
): Promise<VerifyRunDetail> {
  const { verifyId } = await startRepair(lb, configId);
  return waitForVerifyRun(lb, verifyId, timeoutMs);
}

/**
 * Wait until an automatic after-run quick verification (triggered when a
 * successful backup finds history rows with artifactDamage) appears and
 * finishes. `excludeIds` are the verify ids that existed before the backup.
 */
export async function waitForAfterRunVerify(
  lb: LbClient,
  configId: string,
  options: { excludeIds?: readonly string[]; timeoutMs?: number } = {}
): Promise<VerifyRunDetail> {
  const exclude = new Set(options.excludeIds ?? []);
  const summary = await waitFor(
    async () => {
      const current = await getVerifySummary(lb, configId);
      const candidate = current.runs.find(
        (run) =>
          run.triggeredBy === 'after-run' &&
          !exclude.has(run.id) &&
          !['running', 'waiting'].includes(run.status)
      );
      if (!candidate) return null;
      if (current.running) return null;
      return current;
    },
    {
      timeoutMs: options.timeoutMs ?? 120_000,
      intervalMs: 500,
      label: `after-run verification of ${configId}`,
    }
  );
  const run = summary.runs.find(
    (entry) =>
      entry.triggeredBy === 'after-run' &&
      !exclude.has(entry.id) &&
      !['running', 'waiting'].includes(entry.status)
  )!;
  return getVerifyRun(lb, run.id);
}

/** Current verify-run ids of a config, to exclude pre-existing rows later. */
export async function verifyRunIds(lb: LbClient, configId: string): Promise<string[]> {
  const summary = await getVerifySummary(lb, configId);
  return summary.runs.map((run) => run.id);
}

/** `GET /api/history/:id` with the parsed artifactDamage field. */
export async function getHistoryWithDamage(
  lb: LbClient,
  historyId: string
): Promise<HistoryWithDamage> {
  const response = await lb.get<HistoryWithDamage>(`/api/history/${historyId}`);
  return response.data;
}

/** Wait until a history row's artifactDamage satisfies `predicate`. */
export async function waitForHistoryDamage(
  lb: LbClient,
  historyId: string,
  predicate: (damage: HistoryArtifactDamage | null) => boolean,
  label: string,
  timeoutMs = 60_000
): Promise<HistoryWithDamage> {
  return waitFor(
    async () => {
      const row = await getHistoryWithDamage(lb, historyId);
      const damage = row.artifactDamage ?? null;
      return predicate(damage) ? row : null;
    },
    { timeoutMs, intervalMs: 500, label }
  );
}

/** Relative manifest path (as stored in verify results) under a local/SSH base. */
export function manifestRelPath(artifactPath: string, baseDir: string): string {
  const normalizedBase = baseDir.replace(/\/+$/, '');
  if (!artifactPath.startsWith(`${normalizedBase}/`)) {
    throw new Error(`Artifact ${artifactPath} is not under ${baseDir}`);
  }
  return artifactPath.slice(normalizedBase.length + 1);
}

/** Size in bytes of a file inside a service container. */
export async function fileSizeInService(service: string, filePath: string): Promise<number> {
  const result = await execInService(service, `stat -c %s ${shQuote(filePath)}`);
  const size = Number(result.stdout.trim());
  if (!Number.isInteger(size) || size < 0) {
    throw new Error(`Could not stat ${filePath} in ${service}: ${JSON.stringify(result.stdout)}`);
  }
  return size;
}

/**
 * Flip one byte (XOR 0xff) at `offset` in a file inside a service, keeping the
 * file size identical. Returns the byte values and the size for assertions.
 */
export async function flipFileByte(
  service: string,
  filePath: string,
  offset?: number
): Promise<{ offset: number; before: number; after: number; size: number }> {
  const size = await fileSizeInService(service, filePath);
  if (size < 2) throw new Error(`${filePath} is too small to flip a byte (${size} bytes)`);
  const target = offset ?? Math.floor(size / 2);
  if (target < 0 || target >= size) {
    throw new Error(`Offset ${target} out of range for ${filePath} (${size} bytes)`);
  }
  const read = await execInService(
    service,
    `od -An -tu1 -j ${target} -N 1 ${shQuote(filePath)}`
  );
  const before = Number(read.stdout.trim());
  if (!Number.isInteger(before) || before < 0 || before > 255) {
    throw new Error(`Could not read byte at ${target} of ${filePath}: ${JSON.stringify(read.stdout)}`);
  }
  const after = before ^ 0xff;
  const octal = after.toString(8).padStart(3, '0');
  await execInService(
    service,
    `printf '\\${octal}' | dd of=${shQuote(filePath)} bs=1 seek=${target} count=1 conv=notrunc 2>/dev/null`
  );
  const confirm = await execInService(
    service,
    `od -An -tu1 -j ${target} -N 1 ${shQuote(filePath)}`
  );
  const now = Number(confirm.stdout.trim());
  if (now !== after) {
    throw new Error(
      `Byte flip at ${target} of ${filePath} did not stick (wanted ${after}, got ${now})`
    );
  }
  const sizeAfter = await fileSizeInService(service, filePath);
  if (sizeAfter !== size) {
    throw new Error(`Byte flip changed ${filePath} size from ${size} to ${sizeAfter}`);
  }
  return { offset: target, before, after, size };
}

/**
 * Flip a byte inside the largest chunk blob of an unencrypted pack (using its
 * JSON pack index), keeping the pack size unchanged. Fails if the chunk is not
 * where the index says it is (fidx bytes are not returned in full).
 */
export async function corruptPackChunk(
  service: string,
  destinationBase: string,
  packId: string,
  storeDir = '.lazybackup-chunks'
): Promise<{ packPath: string; indexName: string; chunkId: string; offset: number; size: number }> {
  const indexName = `${packId}.idx`;
  const indexText = await readTextFile(
    service,
    `${destinationBase}/${storeDir}/index/${indexName}`
  );
  const parsed = JSON.parse(indexText) as {
    pack: string;
    packSize: number;
    chunks: Array<[string, number, number]>;
  };
  if (parsed.pack !== packId) {
    throw new Error(`Pack index ${indexName} belongs to ${parsed.pack}, expected ${packId}`);
  }
  let chosen: [string, number, number] | null = null;
  for (const entry of parsed.chunks) {
    if (!chosen || entry[2] > chosen[2]) chosen = entry;
  }
  if (!chosen) throw new Error(`Pack index ${indexName} has no chunks`);
  const offset = chosen[1] + Math.floor(chosen[2] / 2);
  const packPath = `${destinationBase}/${storeDir}/packs/${packId}.pack`;
  const flip = await flipFileByte(service, packPath, offset);
  return { packPath, indexName, chunkId: chosen[0], offset, size: flip.size };
}

/** Truncate a file inside a service to `newSize` bytes (must shrink it). */
export async function truncateFileInService(
  service: string,
  filePath: string,
  newSize: number
): Promise<{ before: number; after: number }> {
  const before = await fileSizeInService(service, filePath);
  if (newSize < 1 || newSize >= before) {
    throw new Error(`Invalid truncation size ${newSize} for ${filePath} (${before} bytes)`);
  }
  const tmp = path.posix.join(
    path.posix.dirname(filePath),
    `.truncate-${Math.random().toString(36).slice(2)}`
  );
  await execInService(
    service,
    `head -c ${newSize} ${shQuote(filePath)} > ${shQuote(tmp)} && mv ${shQuote(tmp)} ${shQuote(filePath)}`
  );
  const after = await fileSizeInService(service, filePath);
  if (after !== newSize) {
    throw new Error(`Truncate of ${filePath} left ${after} bytes, expected ${newSize}`);
  }
  return { before, after };
}
