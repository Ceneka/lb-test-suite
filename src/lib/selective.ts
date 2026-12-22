/**
 * Shared plumbing for the browse-files / selective-restore scenarios (122–126).
 *
 * Everything drives LazyBackup through the public REST API and inspects the
 * containers' filesystems for byte/metadata assertions. No LazyBackup source
 * modules are imported.
 */
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { execInService, shQuote } from './env';
import type { LbClient } from './lb';

const execFileAsync = promisify(execFile);

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export type BackupFileEntry = {
  name: string;
  path: string;
  type: 'file' | 'dir' | 'symlink';
  size: number;
  mtime: number;
  mode: number;
  linkTarget?: string;
};

export type BackupFileListing =
  | {
      status: 'ready';
      entries: BackupFileEntry[];
      nextCursor: string | null;
      truncated?: boolean;
    }
  | { status: 'indexing'; progress?: { processedBytes: number; totalBytes: number | null } }
  | { status: 'waiting'; recallId: string; message: string };

export type FileListingResponse = {
  httpStatus: number;
  data: BackupFileListing | { error?: string } | string;
};

export type RawDownloadResponse = {
  status: number;
  headers: Headers;
  bytes: Uint8Array;
  text: string;
  json: unknown;
};

export type ListingParams = {
  path?: string;
  search?: string;
  cursor?: string;
  limit?: number;
};

export type Pump = () => Promise<unknown>;

export function parseJsonBytes(bytes: Uint8Array): unknown {
  const text = new TextDecoder().decode(bytes);
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export function filesListingPath(historyId: string, params: ListingParams = {}): string {
  const qs = new URLSearchParams();
  if (params.path !== undefined) qs.set('path', params.path);
  if (params.search !== undefined) qs.set('search', params.search);
  if (params.cursor !== undefined) qs.set('cursor', params.cursor);
  if (params.limit !== undefined) qs.set('limit', String(params.limit));
  const suffix = qs.toString();
  return `/api/history/${historyId}/files${suffix ? `?${suffix}` : ''}`;
}

export function filesDownloadPath(
  historyId: string,
  paths: readonly string[],
  options: { check?: boolean } = {}
): string {
  const qs = new URLSearchParams();
  for (const item of paths) qs.append('path', item);
  if (options.check) qs.set('check', '1');
  return `/api/history/${historyId}/files/download?${qs.toString()}`;
}

export async function requestFilesListing(
  lb: LbClient,
  historyId: string,
  params: ListingParams = {}
): Promise<FileListingResponse> {
  const res = await lb.get<BackupFileListing | { error?: string }>(
    filesListingPath(historyId, params),
    { allowError: true }
  );
  return { httpStatus: res.status, data: res.data };
}

export async function requestFilesDownloadRaw(
  lb: LbClient,
  historyId: string,
  paths: readonly string[],
  options: { check?: boolean } = {}
): Promise<RawDownloadResponse> {
  const res = await lb.rawGet(filesDownloadPath(historyId, paths, options));
  const text = new TextDecoder().decode(res.bytes);
  let json: unknown = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  return { status: res.status, headers: res.headers, bytes: res.bytes, text, json };
}

/**
 * Poll GET /files until it returns 200 {status:"ready"}. 202 indexing is
 * polled; 202 waiting calls `pump` (e.g. drive the Bro friend) when given.
 */
export async function waitForFilesReady(
  lb: LbClient,
  historyId: string,
  params: ListingParams = {},
  options: {
    pump?: Pump;
    timeoutMs?: number;
    intervalMs?: number;
    label?: string;
    onWaiting?: (waiting: { recallId: string; message: string }) => void;
  } = {}
): Promise<Extract<BackupFileListing, { status: 'ready' }>> {
  const timeoutMs = options.timeoutMs ?? 120_000;
  const intervalMs = options.intervalMs ?? 250;
  const deadline = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < deadline) {
    const res = await requestFilesListing(lb, historyId, params);
    last = `HTTP ${res.httpStatus}: ${JSON.stringify(res.data).slice(0, 600)}`;
    if (res.httpStatus === 200 && typeof res.data === 'object' && res.data !== null) {
      const data = res.data as BackupFileListing;
      if (data.status === 'ready') return data;
    }
    if (res.httpStatus >= 400) {
      throw new Error(
        `GET files ${historyId} (${JSON.stringify(params)}) failed: ${last}`
      );
    }
    const data = res.data as BackupFileListing | { error?: string };
    if (
      res.httpStatus === 202 &&
      typeof data === 'object' &&
      data !== null &&
      'status' in data &&
      data.status === 'waiting'
    ) {
      const waiting = data as Extract<BackupFileListing, { status: 'waiting' }>;
      options.onWaiting?.({ recallId: waiting.recallId, message: waiting.message });
      if (!options.pump) {
        throw new Error(
          `GET files ${historyId} is waiting for a Bro recall (${waiting.recallId}: ${waiting.message})`
        );
      }
      await options.pump();
    }
    await sleep(intervalMs);
  }
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for ${options.label ?? `files of ${historyId}`} (last: ${last})`
  );
}

/** Poll until GET /files answers 202 {status:"waiting"} (Bro dedup recall). */
export async function waitForFilesWaiting(
  lb: LbClient,
  historyId: string,
  options: { timeoutMs?: number; intervalMs?: number } = {}
): Promise<{ recallId: string; message: string }> {
  const timeoutMs = options.timeoutMs ?? 60_000;
  const intervalMs = options.intervalMs ?? 200;
  const deadline = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < deadline) {
    const res = await requestFilesListing(lb, historyId, {});
    last = `HTTP ${res.httpStatus}: ${JSON.stringify(res.data).slice(0, 600)}`;
    if (res.httpStatus === 202 && typeof res.data === 'object' && res.data !== null) {
      const data = res.data as BackupFileListing;
      if (data.status === 'waiting') {
        return { recallId: data.recallId, message: data.message };
      }
    }
    if (res.httpStatus >= 400) {
      throw new Error(`GET files ${historyId} failed while waiting: ${last}`);
    }
    await sleep(intervalMs);
  }
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for a 202 waiting listing of ${historyId} (last: ${last})`
  );
}

/** Poll GET /files/download until 200; handles 202 indexing/waiting. */
export async function downloadFilesReady(
  lb: LbClient,
  historyId: string,
  paths: readonly string[],
  options: {
    check?: boolean;
    pump?: Pump;
    timeoutMs?: number;
    intervalMs?: number;
    onWaiting?: (waiting: { recallId: string; message: string }) => void;
  } = {}
): Promise<RawDownloadResponse> {
  const timeoutMs = options.timeoutMs ?? 120_000;
  const intervalMs = options.intervalMs ?? 250;
  const deadline = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < deadline) {
    const res = await requestFilesDownloadRaw(lb, historyId, paths, {
      check: options.check,
    });
    last = `HTTP ${res.status}: ${res.text.slice(0, 600)}`;
    if (res.status === 200) return res;
    if (res.status >= 400) {
      throw new Error(
        `GET files/download ${historyId} (${JSON.stringify(paths)}) failed: ${last}`
      );
    }
    if (res.status === 202 && res.json && typeof res.json === 'object') {
      const data = res.json as { status?: string; recallId?: string; message?: string };
      if (data.status === 'waiting') {
        options.onWaiting?.({
          recallId: data.recallId ?? '',
          message: data.message ?? '',
        });
        if (!options.pump) {
          throw new Error(
            `GET files/download ${historyId} is waiting for a Bro recall (${data.recallId}: ${data.message})`
          );
        }
        await options.pump();
      }
    }
    await sleep(intervalMs);
  }
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for download of ${historyId} (last: ${last})`
  );
}

export type ExtractedEntry = {
  path: string;
  type: 'file' | 'dir' | 'symlink';
  mode: string;
  size: number;
  content: string;
  linkTarget: string;
};

async function walkExtracted(root: string, rel = ''): Promise<ExtractedEntry[]> {
  const out: ExtractedEntry[] = [];
  const names = (await fs.readdir(rel ? path.join(root, rel) : root)).sort();
  for (const name of names) {
    const abs = path.join(root, rel, name);
    const relPath = rel ? `${rel}/${name}` : name;
    const st = await fs.lstat(abs);
    const mode = (st.mode & 0o777).toString(8);
    if (st.isSymbolicLink()) {
      out.push({
        path: relPath,
        type: 'symlink',
        mode,
        size: 0,
        content: '',
        linkTarget: await fs.readlink(abs),
      });
    } else if (st.isDirectory()) {
      out.push({ path: relPath, type: 'dir', mode, size: 0, content: '', linkTarget: '' });
      out.push(...(await walkExtracted(root, relPath)));
    } else if (st.isFile()) {
      out.push({
        path: relPath,
        type: 'file',
        mode,
        size: st.size,
        content: await fs.readFile(abs, 'utf8'),
        linkTarget: '',
      });
    }
  }
  return out;
}

/** Extract a tar.gz buffer on the test runner and return its entries. */
export async function extractTarGzBytes(
  bytes: Uint8Array
): Promise<ExtractedEntry[]> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbt-selective-tar-'));
  try {
    const archive = path.join(dir, 'selection.tar.gz');
    const out = path.join(dir, 'out');
    await fs.writeFile(archive, bytes);
    await fs.mkdir(out);
    await execFileAsync('tar', ['-xzpf', archive, '-C', out], {
      maxBuffer: 32 * 1024 * 1024,
    });
    return await walkExtracted(out);
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export const SELECTIVE_CONTENT = {
  notes: 'notes for selective restore\n',
  secret: 'top secret source\n',
  other: 'other source file\n',
  tool: '#!/bin/sh\necho tool\n',
  keep: 'keep me\n',
  deep: 'deep selective\n',
  extra: 'extra nested\n',
} as const;

export const SELECTIVE_SELECTION = ['notes.txt', 'sub/nested'] as const;

/** Create the deterministic selective-restore source fixture inside a service. */
export async function createSelectiveSource(service: string, root: string): Promise<void> {
  if (!root.startsWith('/') || root === '/' || root.split('/').includes('..')) {
    throw new Error(`Unsafe selective source root: ${root}`);
  }
  // Use base64 to keep newlines/quotes intact.
  const write = async (rel: string, content: string, mode: string, owner?: string) => {
    const b64 = Buffer.from(content, 'utf8').toString('base64');
    await execInService(
      service,
      `printf '%s' ${shQuote(b64)} | base64 -d > ${shQuote(`${root}/${rel}`)} && chmod ${mode} ${shQuote(`${root}/${rel}`)}${owner ? ` && chown ${owner} ${shQuote(`${root}/${rel}`)}` : ''}`
    );
  };
  await execInService(
    service,
    `rm -rf ${shQuote(root)} && mkdir -p ${shQuote(`${root}/sub/nested`)} && chmod 755 ${shQuote(`${root}/sub`)} && chmod 750 ${shQuote(`${root}/sub/nested`)}`
  );
  await write('notes.txt', SELECTIVE_CONTENT.notes, '640', '1234:5678');
  await write('secret.txt', SELECTIVE_CONTENT.secret, '600');
  await write('other.txt', SELECTIVE_CONTENT.other, '644');
  await write('tool.sh', SELECTIVE_CONTENT.tool, '755');
  await write('sub/keep.txt', SELECTIVE_CONTENT.keep, '640');
  await write('sub/nested/deep.txt', SELECTIVE_CONTENT.deep, '644');
  await write('sub/nested/extra.txt', SELECTIVE_CONTENT.extra, '600');
  // Fixed mtimes make metadata assertions deterministic.
  await execInService(
    service,
    `find ${shQuote(root)} -mindepth 1 -exec touch -d @1600000100 {} \\;`
  );
}

export type TargetFixtureMeta = {
  parent: string;
  root: string;
  parentMode: string;
  parentMtime: number;
  rootMode: string;
  rootMtime: number;
  preexistingMode: string;
  preexistingMtime: number;
  preexistingUid: string;
  preexistingGid: string;
  preexistingContent: string;
  otherContent: string;
  otherMode: string;
  otherMtime: number;
  subMode: string;
  subMtime: number;
  subUid: string;
  subGid: string;
  keepOldContent: string;
  keepOldMode: string;
  keepOldMtime: number;
};

/**
 * Prepare an existing restore target with custom parent/root/sub metadata and
 * unselected neighbours that a selective restore must leave untouched.
 */
export async function prepareTargetFixture(
  service: string,
  parent: string
): Promise<TargetFixtureMeta> {
  if (!parent.startsWith('/') || parent === '/' || parent.split('/').includes('..')) {
    throw new Error(`Unsafe target parent: ${parent}`);
  }
  const root = `${parent}/restore`;
  const meta: TargetFixtureMeta = {
    parent,
    root,
    parentMode: '711',
    parentMtime: 1600000201,
    rootMode: '751',
    rootMtime: 1600000202,
    preexistingMode: '604',
    preexistingMtime: 1600000203,
    preexistingUid: '4321',
    preexistingGid: '8765',
    preexistingContent: 'preexisting target file\n',
    otherContent: 'target other stays\n',
    otherMode: '600',
    otherMtime: 1600000204,
    subMode: '701',
    subMtime: 1600000205,
    subUid: '2222',
    subGid: '3333',
    keepOldContent: 'neighbor in sub\n',
    keepOldMode: '640',
    keepOldMtime: 1600000206,
  };
  const write = async (target: string, content: string, mode: string, owner: string | null, mtime: number) => {
    const b64 = Buffer.from(content, 'utf8').toString('base64');
    await execInService(
      service,
      `printf '%s' ${shQuote(b64)} | base64 -d > ${shQuote(target)} && chmod ${mode} ${shQuote(target)}${owner ? ` && chown ${owner} ${shQuote(target)}` : ''} && touch -d @${mtime} ${shQuote(target)}`
    );
  };
  await execInService(
    service,
    `rm -rf ${shQuote(parent)} && mkdir -p ${shQuote(root)} ${shQuote(`${root}/sub`)}`
  );
  await write(`${root}/preexisting.txt`, meta.preexistingContent, meta.preexistingMode, `${meta.preexistingUid}:${meta.preexistingGid}`, meta.preexistingMtime);
  await write(`${root}/other.txt`, meta.otherContent, meta.otherMode, null, meta.otherMtime);
  await write(`${root}/sub/keep-old.txt`, meta.keepOldContent, meta.keepOldMode, null, meta.keepOldMtime);
  await execInService(
    service,
    `chown ${meta.subUid}:${meta.subGid} ${shQuote(`${root}/sub`)} && chmod ${meta.subMode} ${shQuote(`${root}/sub`)} && touch -d @${meta.subMtime} ${shQuote(`${root}/sub`)} && chmod ${meta.rootMode} ${shQuote(root)} && touch -d @${meta.rootMtime} ${shQuote(root)} && chmod ${meta.parentMode} ${shQuote(parent)} && touch -d @${meta.parentMtime} ${shQuote(parent)}`
  );
  return meta;
}

export type PathStat = {
  mode: string;
  uid: string;
  gid: string;
  mtime: number;
  ino: string;
  links: number;
  size: number;
  blocks: number;
};

export async function statPath(service: string, target: string): Promise<PathStat> {
  const res = await execInService(
    service,
    `stat -c '%a %u %g %Y %i %h %s %b' ${shQuote(target)}`
  );
  const [mode, uid, gid, mtime, ino, links, size, blocks] = res.stdout.trim().split(/\s+/);
  if (!mode || !uid || !gid || mtime === undefined || !ino || links === undefined || size === undefined || blocks === undefined) {
    throw new Error(`Unexpected stat output for ${target}: ${JSON.stringify(res.stdout)}`);
  }
  return {
    mode,
    uid,
    gid,
    mtime: Number(mtime),
    ino,
    links: Number(links),
    size: Number(size),
    blocks: Number(blocks),
  };
}

export async function pathExistsInService(service: string, target: string): Promise<boolean> {
  const res = await execInService(service, `test -e ${shQuote(target)}`, {
    allowFailure: true,
  });
  return res.code === 0;
}

export async function readFileInService(service: string, target: string): Promise<string> {
  const res = await execInService(service, `cat ${shQuote(target)}`);
  return res.stdout;
}

export async function sha256InService(service: string, target: string): Promise<string> {
  const res = await execInService(
    service,
    `sha256sum ${shQuote(target)} | cut -d' ' -f1`
  );
  return res.stdout.trim();
}

/**
 * Assert the restored target of a selective restore (notes.txt + sub/nested):
 * selected content/modes/owners restored, unselected backup paths absent,
 * preexisting neighbours and parent/root/sub metadata untouched.
 */
export async function assertSelectiveTarget(
  service: string,
  meta: TargetFixtureMeta,
  options: { s3Tree: boolean }
): Promise<void> {
  const { root } = meta;
  const contentChecks: Array<[string, string]> = [
    [`${root}/notes.txt`, SELECTIVE_CONTENT.notes],
    [`${root}/sub/nested/deep.txt`, SELECTIVE_CONTENT.deep],
    [`${root}/sub/nested/extra.txt`, SELECTIVE_CONTENT.extra],
  ];
  for (const [file, expected] of contentChecks) {
    const stat = await statPath(service, file);
    const actual = await readFileInService(service, file);
    if (actual !== expected) {
      throw new Error(
        `${service}:${file} content mismatch: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`
      );
    }
    if (options.s3Tree) {
      // S3 trees store no POSIX metadata: downloaded files land 0644.
      if (stat.mode !== '644') {
        throw new Error(`${service}:${file} mode expected 644 (S3 tree), got ${stat.mode}`);
      }
    } else {
      const expectedMode =
        file.endsWith('/notes.txt')
          ? '640'
          : file.endsWith('/deep.txt')
            ? '644'
            : '600';
      if (stat.mode !== expectedMode) {
        throw new Error(`${service}:${file} mode expected ${expectedMode}, got ${stat.mode}`);
      }
      if (file.endsWith('/notes.txt')) {
        if (stat.uid !== '1234' || stat.gid !== '5678') {
          throw new Error(
            `${service}:${file} owner expected 1234:5678, got ${stat.uid}:${stat.gid}`
          );
        }
      }
    }
  }
  const nestedStat = await statPath(service, `${root}/sub/nested`);
  const nestedMode = options.s3Tree ? '755' : '750';
  if (nestedStat.mode !== nestedMode) {
    throw new Error(
      `${service}:${root}/sub/nested mode expected ${nestedMode}, got ${nestedStat.mode}`
    );
  }

  // Unselected backup paths must not appear.
  for (const absent of [
    `${root}/secret.txt`,
    `${root}/tool.sh`,
    `${root}/sub/keep.txt`,
  ]) {
    if (await pathExistsInService(service, absent)) {
      throw new Error(`Unselected backup path was restored: ${service}:${absent}`);
    }
  }

  // Existing destination metadata and neighbours stay untouched.
  const rootStat = await statPath(service, root);
  if (rootStat.mode !== meta.rootMode || rootStat.mtime !== meta.rootMtime) {
    throw new Error(
      `${service}:${root} metadata changed: mode ${rootStat.mode} (want ${meta.rootMode}), mtime ${rootStat.mtime} (want ${meta.rootMtime})`
    );
  }
  const parentStat = await statPath(service, meta.parent);
  if (parentStat.mode !== meta.parentMode || parentStat.mtime !== meta.parentMtime) {
    throw new Error(
      `${service}:${meta.parent} metadata changed: mode ${parentStat.mode} (want ${meta.parentMode}), mtime ${parentStat.mtime} (want ${meta.parentMtime})`
    );
  }
  const subStat = await statPath(service, `${root}/sub`);
  if (subStat.mode !== meta.subMode || subStat.mtime !== meta.subMtime) {
    throw new Error(
      `${service}:${root}/sub metadata changed: mode ${subStat.mode} (want ${meta.subMode}), mtime ${subStat.mtime} (want ${meta.subMtime})`
    );
  }

  const preexisting = await statPath(service, `${root}/preexisting.txt`);
  if (
    preexisting.mode !== meta.preexistingMode ||
    preexisting.mtime !== meta.preexistingMtime ||
    preexisting.uid !== meta.preexistingUid ||
    preexisting.gid !== meta.preexistingGid
  ) {
    throw new Error(`${service}: preexisting.txt metadata changed: ${JSON.stringify(preexisting)}`);
  }
  const preexistingContent = await readFileInService(service, `${root}/preexisting.txt`);
  if (preexistingContent !== meta.preexistingContent) {
    throw new Error(`${service}: preexisting.txt content changed`);
  }

  const other = await statPath(service, `${root}/other.txt`);
  if (other.mode !== meta.otherMode || other.mtime !== meta.otherMtime) {
    throw new Error(`${service}: existing other.txt metadata changed: ${JSON.stringify(other)}`);
  }
  const otherContent = await readFileInService(service, `${root}/other.txt`);
  if (otherContent !== meta.otherContent) {
    throw new Error(
      `${service}: existing unselected other.txt was overwritten: ${JSON.stringify(otherContent)}`
    );
  }

  const keepOld = await statPath(service, `${root}/sub/keep-old.txt`);
  if (keepOld.mode !== meta.keepOldMode || keepOld.mtime !== meta.keepOldMtime) {
    throw new Error(`${service}: keep-old.txt metadata changed: ${JSON.stringify(keepOld)}`);
  }
  const keepOldContent = await readFileInService(service, `${root}/sub/keep-old.txt`);
  if (keepOldContent !== meta.keepOldContent) {
    throw new Error(`${service}: keep-old.txt content changed`);
  }
}

/** Verify a downloaded tar.gz selection's entries/content. */
export async function assertSelectionTarGz(
  bytes: Uint8Array,
  options: { s3Tree: boolean; expectedPaths?: string[] }
): Promise<void> {
  if (bytes.length < 2 || bytes[0] !== 0x1f || bytes[1] !== 0x8b) {
    throw new Error('selection download is not a gzip archive');
  }
  const entries = await extractTarGzBytes(bytes);
  const files = new Map(entries.filter((e) => e.type === 'file').map((e) => [e.path, e]));
  const expected = options.expectedPaths ?? [
    'notes.txt',
    'sub/nested/deep.txt',
    'sub/nested/extra.txt',
  ];
  for (const rel of expected) {
    const entry = files.get(rel);
    if (!entry) {
      throw new Error(
        `selection tar.gz missing ${rel}; entries: ${entries.map((e) => e.path).join(', ')}`
      );
    }
    const wanted = rel.endsWith('notes.txt')
      ? SELECTIVE_CONTENT.notes
      : rel.endsWith('deep.txt')
        ? SELECTIVE_CONTENT.deep
        : SELECTIVE_CONTENT.extra;
    if (entry.content !== wanted) {
      throw new Error(
        `selection tar.gz ${rel} content mismatch: ${JSON.stringify(entry.content)}`
      );
    }
    if (options.s3Tree) {
      if (entry.mode !== '644') {
        throw new Error(`selection tar.gz ${rel} mode expected 644, got ${entry.mode}`);
      }
    } else if (rel === 'notes.txt' && entry.mode !== '640') {
      throw new Error(`selection tar.gz notes.txt mode expected 640, got ${entry.mode}`);
    }
  }
  for (const rel of ['secret.txt', 'other.txt', 'tool.sh', 'sub/keep.txt']) {
    if (files.has(rel)) {
      throw new Error(`selection tar.gz unexpectedly contains ${rel}`);
    }
  }
}
