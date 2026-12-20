/**
 * Assertions for the deduplicated stream/stage decision lines.
 *
 * LazyBackup logs one line per deduplicated landing, restore, download and
 * linked copy saying whether it streams through the chunk store or stages an
 * archive in the host temp dir (`lib/backup/dedup-archive-mode.ts`):
 *
 *   Deduplicated landing: streaming the <what> into chunks (no temporary archive; <reason>)
 *   Deduplicated landing: staging the <what> in <tmp> first (<reason>)
 *   Deduplicated <purpose>: streaming the archive from the chunk store (<passes>; no temporary archive; <reason>)
 *   Deduplicated <purpose>: staging the archive in <tmp> first (<reason>)
 *
 * The decision depends on `DEDUP_ARCHIVE_STAGING` (`auto` by default, `stream`
 * / `stage` force it) and, in `auto`, on the free space of the LazyBackup
 * host's temp dir versus `max(2 × estimate, estimate + 1 GiB)`. These helpers
 * read both from the running `lb` container, so the same scenario asserts the
 * exact promised line on the default image and on a forced-stream image.
 */
import { expect } from 'bun:test';
import { SERVICES, execInService } from './env';

export type DedupStagingSetting = 'auto' | 'stream' | 'stage';
export type DedupMode = 'stream' | 'stage';

const GIB = 1024 ** 3;
let settingCache: Promise<DedupStagingSetting> | null = null;

/** `DEDUP_ARCHIVE_STAGING` of the running lb container (unknown → auto). */
export function dedupStagingSetting(): Promise<DedupStagingSetting> {
  settingCache ??= execInService(SERVICES.lb, 'printf %s "${DEDUP_ARCHIVE_STAGING:-}"').then(
    (result) => {
      const value = result.stdout.trim().toLowerCase();
      return value === 'stream' || value === 'stage' ? value : 'auto';
    }
  );
  return settingCache;
}

/** Free bytes of the lb container's temp dir (`${TMPDIR:-/tmp}`). */
export async function lbTmpFreeBytes(): Promise<number> {
  const result = await execInService(
    SERVICES.lb,
    `df -Pk "\${TMPDIR:-/tmp}" | awk 'NR==2 {print $4}'`
  );
  const kib = Number(result.stdout.trim());
  if (!Number.isFinite(kib)) throw new Error(`df gave no free space: ${result.stdout}`);
  return kib * 1024;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function findLine(log: string, prefix: string, label: string): string {
  const line = log.split('\n').find((entry) => entry.startsWith(prefix));
  if (!line) {
    throw new Error(`${label}: no "${prefix}" line in log:\n${log.slice(-6000)}`);
  }
  return line;
}

/**
 * In `auto`, small archives (< ~1 GiB, every scenario) need
 * `estimate + 1 GiB` free to stage. With ≥ 4 GiB free the code promises
 * `stage`, with < 1 GiB `stream`; in between the test only checks that the
 * line is one of the two well-formed decisions.
 */
async function autoExpectation(): Promise<DedupMode | null> {
  const free = await lbTmpFreeBytes();
  if (free >= 4 * GIB) return 'stage';
  if (free < GIB) return 'stream';
  return null;
}

/**
 * Assert the `Deduplicated <purpose>: …` line of a restore / download /
 * linked copy log and return the mode it reports.
 *
 * - `autoMode: 'stream'` mirrors `resolveRestoreArtifactInput({autoMode:
 *   'stream'})` (dedup → dedup linked copies): always streams in `auto`.
 */
export async function expectDedupReadModeLine(
  log: string,
  options: {
    purpose: 'restore' | 'download' | 'linked copy';
    streamPasses: string;
    autoMode?: 'decide' | 'stream';
    label?: string;
  }
): Promise<DedupMode> {
  const label = options.label ?? `Deduplicated ${options.purpose}`;
  const prefix = `Deduplicated ${options.purpose}: `;
  const line = findLine(log, prefix, label);
  const setting = await dedupStagingSetting();
  const streamHead = `${prefix}streaming the archive from the chunk store (${options.streamPasses}; no temporary archive; `;

  if (setting === 'stream') {
    expect(line, label).toBe(`${streamHead}DEDUP_ARCHIVE_STAGING=stream)`);
    return 'stream';
  }
  if (setting === 'stage') {
    expect(line, label).toMatch(
      new RegExp(`^${escapeRegExp(prefix)}staging the archive in \\S+ first \\(DEDUP_ARCHIVE_STAGING=stage\\)$`)
    );
    return 'stage';
  }
  if (options.autoMode === 'stream') {
    expect(line, label).toBe(
      `${streamHead}single pass; nothing is committed before the verified stream ended)`
    );
    return 'stream';
  }

  const stageRe = new RegExp(
    `^${escapeRegExp(prefix)}staging the archive in (\\S+) first \\(\\1 free .+ ≥ .+ needed\\)$`
  );
  const streamRe = new RegExp(`^${escapeRegExp(streamHead)}\\S+ free .+ < .+ needed\\)$`);
  const expected = await autoExpectation();
  if (expected === 'stage') {
    expect(line, `${label} (auto, ample temp space)`).toMatch(stageRe);
    return 'stage';
  }
  if (expected === 'stream') {
    expect(line, `${label} (auto, low temp space)`).toMatch(streamRe);
    return 'stream';
  }
  if (stageRe.test(line)) return 'stage';
  expect(line, label).toMatch(streamRe);
  return 'stream';
}

/**
 * Assert the `Deduplicated landing: …` line of a deduplicated Docker volume
 * (`what: 'volume archive'`) or database (`what: 'dump'`) run.
 *
 * `firstRun` (no successful run of the config yet) streams in `auto` with the
 * reason `no size estimate yet`; later runs stage when the temp dir has room.
 */
export async function expectDedupLandingLine(
  log: string,
  options: { what: 'volume archive' | 'dump'; firstRun: boolean; label?: string }
): Promise<DedupMode> {
  const label = options.label ?? `Deduplicated landing (${options.what})`;
  const prefix = 'Deduplicated landing: ';
  const line = findLine(log, prefix, label);
  const setting = await dedupStagingSetting();
  const streamHead = `${prefix}streaming the ${options.what} into chunks (no temporary archive; `;
  if (setting === 'stream') {
    expect(line, label).toBe(`${streamHead}DEDUP_ARCHIVE_STAGING=stream)`);
    return 'stream';
  }
  if (setting === 'stage') {
    expect(line, label).toMatch(
      new RegExp(
        `^${escapeRegExp(`${prefix}staging the ${options.what} in `)}\\S+ first \\(DEDUP_ARCHIVE_STAGING=stage\\)$`
      )
    );
    return 'stage';
  }
  if (options.firstRun) {
    expect(line, label).toBe(`${streamHead}no size estimate yet)`);
    return 'stream';
  }
  const stageRe = new RegExp(
    `^${escapeRegExp(`${prefix}staging the ${options.what} in `)}(\\S+) first \\(\\1 free .+ ≥ .+ needed\\)$`
  );
  const streamRe = new RegExp(`^${escapeRegExp(streamHead)}\\S+ free .+ < .+ needed\\)$`);
  const expected = await autoExpectation();
  if (expected === 'stage') {
    expect(line, label).toMatch(stageRe);
    return 'stage';
  }
  if (expected === 'stream') {
    expect(line, label).toMatch(streamRe);
    return 'stream';
  }
  if (stageRe.test(line)) return 'stage';
  expect(line, label).toMatch(streamRe);
  return 'stream';
}
