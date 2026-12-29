/**
 * Markdown summary of the shard reports for the GitHub run page.
 *
 *   bun scripts/summary.ts <dir with lb-e2e-shard-N folders>
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const root = process.argv[2] ?? 'reports';
const attribute = (tag: string, name: string): string => new RegExp(`\\b${name}="([^"]*)"`).exec(tag)?.[1] ?? '';

let passed = 0;
let skipped = 0;
let slowest = 0;
const failures: string[] = [];
const missing: string[] = [];
let revision = '';

for (const folder of existsSync(root) ? readdirSync(root).sort() : []) {
  const dir = path.join(root, folder);
  const report = readdirSync(dir).find((name) => /^junit-.*\.xml$/.test(name));
  const rev = path.join(dir, 'lazybackup.rev');
  if (existsSync(rev)) revision = readFileSync(rev, 'utf8').trim();
  if (!report) {
    missing.push(folder);
    continue;
  }
  let seconds = 0;
  const xml = readFileSync(path.join(dir, report), 'utf8');
  // Everything between one <testcase and the next belongs to that test.
  for (const chunk of xml.split('<testcase').slice(1)) {
    const tag = chunk.slice(0, chunk.indexOf('>'));
    seconds += Number(attribute(tag, 'time'));
    if (/<(failure|error)\b/.test(chunk)) failures.push(`${path.basename(attribute(tag, 'file'))}: ${attribute(tag, 'name')}`);
    else if (chunk.includes('<skipped')) skipped += 1;
    else passed += 1;
  }
  slowest = Math.max(slowest, seconds);
}

console.log(`## LazyBackup end-to-end\n`);
console.log(`**${passed} passed**, ${failures.length} failed, ${skipped} skipped. Slowest shard: ${Math.round(slowest / 60)} min.\n`);
for (const name of missing) console.log(`- no report from ${name}: it stopped before finishing`);
for (const failure of failures) console.log(`- failed: ${failure}`);
if (revision) console.log(`\n\`\`\`\n${revision}\n\`\`\``);
