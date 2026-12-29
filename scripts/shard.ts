/**
 * Split the scenario files into N balanced shards and print one of them.
 *
 *   bun scripts/shard.ts <index> <total>        files of shard <index> (1-based)
 *   bun scripts/shard.ts --plan <total>         every shard with its estimate
 *   bun scripts/shard.ts --record <junit.xml..> update tests/timings.json
 *
 * Each shard runs in its own environment, so files never share state across
 * shards. Weights come from tests/timings.json (seconds per file, measured);
 * a file that is not listed yet gets the median, so new scenarios need no
 * bookkeeping. Assignment is longest-first onto the least loaded shard, and
 * is deterministic: every runner of a matrix computes the same split.
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const TIMINGS = path.join(ROOT, 'tests', 'timings.json');

type Timings = Record<string, number>;

export function planShards(files: string[], timings: Timings, total: number): Array<{ seconds: number; files: string[] }> {
  const known = files.map((file) => timings[file]).filter((value): value is number => value !== undefined);
  const median = known.sort((a, b) => a - b)[Math.floor(known.length / 2)] ?? 30;
  const weighted = files
    .map((file) => ({ file, seconds: timings[file] ?? median }))
    .sort((a, b) => b.seconds - a.seconds || a.file.localeCompare(b.file));
  const shards = Array.from({ length: total }, () => ({ seconds: 0, files: [] as string[] }));
  for (const { file, seconds } of weighted) {
    const target = shards.reduce((least, shard) => (shard.seconds < least.seconds ? shard : least));
    target.files.push(file);
    target.seconds += seconds;
  }
  for (const shard of shards) shard.files.sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  return shards;
}

function readTimings(): Timings {
  try {
    return JSON.parse(readFileSync(TIMINGS, 'utf8')) as Timings;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
}

function scenarioFiles(): string[] {
  return readdirSync(path.join(ROOT, 'tests')).filter((name) => name.endsWith('.test.ts'));
}

function record(reports: string[]): void {
  const existing = new Set(scenarioFiles());
  const measured: Timings = {};
  for (const report of reports) {
    // The suite named after its own file is the whole file, hooks included;
    // the nested ones are its describe() blocks.
    for (const [tag] of readFileSync(report, 'utf8').matchAll(/<testsuite\b[^>]*>/g)) {
      const source = /\bfile="([^"]+)"/.exec(tag)?.[1] ?? '';
      if (/\bname="([^"]+)"/.exec(tag)?.[1] !== source) continue;
      const file = path.basename(source);
      if (existing.has(file)) measured[file] = Number(/\btime="([^"]+)"/.exec(tag)?.[1] ?? 0);
    }
  }
  const merged = { ...readTimings(), ...measured };
  const sorted = Object.keys(merged)
    .filter((file) => existing.has(file))
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
    .map((file) => [file, Math.max(1, Math.round(merged[file]!))]);
  writeFileSync(TIMINGS, `${JSON.stringify(Object.fromEntries(sorted), null, 2)}\n`);
  console.log(`[shard] recorded ${Object.keys(measured).length} files in tests/timings.json`);
}

function positive(value: string | undefined, name: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) throw new Error(`${name} must be a positive integer, got ${value}`);
  return parsed;
}

if (import.meta.main) {
  const [first, ...rest] = process.argv.slice(2);
  if (first === '--record') {
    record(rest);
  } else if (first === '--plan') {
    planShards(scenarioFiles(), readTimings(), positive(rest[0], 'total')).forEach((shard, index) => {
      console.log(`shard ${index + 1}: ${Math.round(shard.seconds)}s, ${shard.files.length} files: ${shard.files.join(' ')}`);
    });
  } else {
    const index = positive(first, 'index');
    const total = positive(rest[0], 'total');
    if (index > total) throw new Error(`shard ${index} of ${total} does not exist`);
    const shard = planShards(scenarioFiles(), readTimings(), total)[index - 1]!;
    for (const file of shard.files) console.log(`./tests/${file}`);
  }
}
