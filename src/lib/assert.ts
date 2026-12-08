/** Readable tree comparison for restored-vs-source assertions. */
import type { ManifestEntry } from './fixtures';

export class ManifestMismatchError extends Error {
  readonly differences: string[];

  constructor(label: string, differences: string[]) {
    super(
      `${label}: ${differences.length} difference(s)\n` + differences.map((d) => `  - ${d}`).join('\n')
    );
    this.name = 'ManifestMismatchError';
    this.differences = differences;
  }
}

function describe(entry: ManifestEntry): string {
  const bits = [`${entry.type} mode=${entry.mode}`];
  if (entry.type === 'file') bits.push(`size=${entry.size}`, `sha256=${entry.sha256}`);
  if (entry.type === 'symlink') bits.push(`-> ${entry.linkTarget}`);
  if (entry.type === 'other') bits.push(`size=${entry.size}`);
  return bits.join(' ');
}

/**
 * Diff two manifests by path. Returns human-readable differences; throws with
 * all of them (not just the first) so a failed restore is diagnosable at a
 * glance.
 */
export function manifestDifferences(
  expected: ManifestEntry[],
  actual: ManifestEntry[]
): string[] {
  const differences: string[] = [];
  const expectedByPath = new Map(expected.map((entry) => [entry.path, entry]));
  const actualByPath = new Map(actual.map((entry) => [entry.path, entry]));

  for (const [path, want] of expectedByPath) {
    const got = actualByPath.get(path);
    if (!got) {
      differences.push(`missing in actual: ${path} (${describe(want)})`);
      continue;
    }
    if (want.type !== got.type) {
      differences.push(`${path}: type ${want.type} != ${got.type}`);
      continue;
    }
    if (want.mode !== got.mode) {
      differences.push(`${path}: mode ${want.mode} != ${got.mode}`);
    }
    if (want.type === 'file') {
      if (want.size !== got.size) {
        differences.push(`${path}: size ${want.size} != ${got.size}`);
      }
      if (want.sha256 !== got.sha256) {
        differences.push(`${path}: sha256 ${want.sha256} != ${got.sha256}`);
      }
    }
    if (want.type === 'symlink' && want.linkTarget !== got.linkTarget) {
      differences.push(`${path}: symlink target ${want.linkTarget} != ${got.linkTarget}`);
    }
  }

  for (const path of actualByPath.keys()) {
    if (!expectedByPath.has(path)) {
      differences.push(`unexpected in actual: ${path} (${describe(actualByPath.get(path)!)})`);
    }
  }

  return differences;
}

/** Throw unless the two trees are byte/metadata identical. */
export function compareManifests(
  expected: ManifestEntry[],
  actual: ManifestEntry[],
  label = 'manifest mismatch'
): void {
  const differences = manifestDifferences(expected, actual);
  if (differences.length > 0) {
    throw new ManifestMismatchError(label, differences);
  }
}

/** Assert an entry exists and return it; useful for focused follow-ups. */
export function requireEntry(entries: ManifestEntry[], path: string): ManifestEntry {
  const entry = entries.find((candidate) => candidate.path === path);
  if (!entry) {
    throw new Error(`Manifest is missing expected entry ${JSON.stringify(path)}`);
  }
  return entry;
}
