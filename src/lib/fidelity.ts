/**
 * Helpers for the backup-fidelity scenarios (events, preserveMetadata,
 * restore.failed): xattr fixtures via crafted pax tar headers (the SSH fixture
 * image ships GNU tar + libacl/libattr but no setfattr/setfacl binaries),
 * sparse files and xattr readback.
 */
import { execInService, shQuote } from './env';

function pad512(buf: Buffer): Buffer {
  const rem = buf.length % 512;
  return rem === 0 ? buf : Buffer.concat([buf, Buffer.alloc(512 - rem)]);
}

function octalField(value: number, width: number): string {
  return `${value.toString(8).padStart(width - 1, '0')}\0`;
}

function paxRecord(key: string, value: string): Buffer {
  const body = ` ${key}=${value}\n`;
  let len = Buffer.byteLength(body) + 1;
  while (`${len}${body}`.length !== len) {
    len = `${len}${body}`.length;
  }
  return Buffer.from(`${len}${body}`, 'utf8');
}

function ustarHeader(name: string, size: number, type: string, mode = 0o644): Buffer {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, 'utf8');
  header.write(octalField(mode, 8), 100, 8, 'ascii');
  header.write(octalField(0, 8), 108, 8, 'ascii');
  header.write(octalField(0, 8), 116, 8, 'ascii');
  header.write(octalField(size, 12), 124, 12, 'ascii');
  header.write(octalField(1600000000, 12), 136, 12, 'ascii');
  header.fill(0x20, 148, 156);
  header.write(type, 156, 1, 'ascii');
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return header;
}

/** Build a minimal ustar+pax archive with one regular file carrying a user xattr. */
export function paxTarWithXattr(
  fileName: string,
  content: string,
  xattrKey: string,
  xattrValue: string
): Buffer {
  const data = Buffer.from(content, 'utf8');
  const pax = Buffer.concat([
    paxRecord(`SCHILY.xattr.${xattrKey}`, xattrValue),
    paxRecord('mtime', '1600000000'),
  ]);
  return Buffer.concat([
    ustarHeader('PaxHeaders/entry', pax.length, 'x'),
    pad512(pax),
    ustarHeader(fileName, data.length, '0', 0o644),
    pad512(data),
    Buffer.alloc(1024),
  ]);
}

/** Extract a pax tar with xattrs into `dir` inside a service (GNU tar required). */
export async function installPaxXattrFile(
  service: string,
  dir: string,
  fileName: string,
  content: string,
  xattrKey: string,
  xattrValue: string
): Promise<void> {
  const tar = paxTarWithXattr(fileName, content, xattrKey, xattrValue);
  const b64 = tar.toString('base64');
  const archive = `/tmp/lbt-xattr-${Date.now().toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 8)}.tar`;
  await execInService(
    service,
    `set -eu; mkdir -p ${shQuote(dir)}; printf '%s' ${shQuote(b64)} | base64 -d > ${shQuote(archive)}; tar --xattrs --xattrs-include='*' -xf ${shQuote(archive)} -C ${shQuote(dir)}; rm -f ${shQuote(archive)}`
  );
}

/** Read an xattr from a GNU-tar-capable service by re-tarring the file. */
export async function readXattrViaGnuTar(
  service: string,
  filePath: string,
  xattrKey: string,
  expectedValue: string
): Promise<number> {
  const slash = filePath.lastIndexOf('/');
  const dir = slash > 0 ? filePath.slice(0, slash) : '/';
  const base = filePath.slice(slash + 1);
  const needle = `SCHILY.xattr.${xattrKey}=${expectedValue}`;
  const result = await execInService(
    service,
    `cd ${shQuote(dir)} && tar --xattrs --xattrs-include='*' -cf - ${shQuote(base)} | grep -a -F -c ${shQuote(needle)} || true`
  );
  return Number(result.stdout.trim() || '0');
}

/** Read a user xattr from a file in the LazyBackup container (musl libc FFI). */
export async function readXattrInLb(
  filePath: string,
  attrName: string
): Promise<string | null> {
  const script = `
import { dlopen, FFIType, ptr } from "bun:ffi";
const libc = process.arch === "arm64" ? "libc.musl-aarch64.so.1" : "libc.musl-x86_64.so.1";
const lib = dlopen(libc, {
  getxattr: {
    args: [FFIType.cstring, FFIType.cstring, FFIType.ptr, FFIType.u64],
    returns: FFIType.i64,
  },
});
const buf = new Uint8Array(1024);
const n = Number(
  lib.symbols.getxattr(
    process.env.LBT_XATTR_PATH,
    process.env.LBT_XATTR_NAME,
    ptr(buf),
    buf.length
  )
);
if (n < 0) process.exit(0);
process.stdout.write(new TextDecoder().decode(buf.slice(0, n)));
`;
  const result = await execInService('lb', `bun -e ${shQuote(script)}`, {
    env: { LBT_XATTR_PATH: filePath, LBT_XATTR_NAME: attrName },
  });
  return result.stdout.length > 0 ? result.stdout : null;
}

/** Create a sparse file of `size` bytes with small head/tail payloads. */
export async function createSparseFile(
  service: string,
  filePath: string,
  size: number,
  head: string,
  tail: string
): Promise<void> {
  const slash = filePath.lastIndexOf('/');
  const dir = slash > 0 ? filePath.slice(0, slash) : '/';
  const tailOffset = size - Buffer.byteLength(tail);
  await execInService(
    service,
    `set -eu
mkdir -p ${shQuote(dir)}
rm -f ${shQuote(filePath)}
dd if=/dev/zero of=${shQuote(filePath)} bs=1 count=0 seek=${size} 2>/dev/null
printf '%s' ${shQuote(head)} | dd of=${shQuote(filePath)} bs=1 seek=0 conv=notrunc 2>/dev/null
printf '%s' ${shQuote(tail)} | dd of=${shQuote(filePath)} bs=1 seek=${tailOffset} conv=notrunc 2>/dev/null`
  );
}

/** Read a binary xattr (e.g. system.posix_acl_access) from a file in `lb` as hex. */
export async function readXattrHexInLb(
  filePath: string,
  attrName: string
): Promise<string | null> {
  const script = `
import { dlopen, FFIType, ptr } from "bun:ffi";
const libc = process.arch === "arm64" ? "libc.musl-aarch64.so.1" : "libc.musl-x86_64.so.1";
const lib = dlopen(libc, {
  getxattr: {
    args: [FFIType.cstring, FFIType.cstring, FFIType.ptr, FFIType.u64],
    returns: FFIType.i64,
  },
});
const buf = new Uint8Array(4096);
const n = Number(
  lib.symbols.getxattr(
    process.env.LBT_XATTR_PATH,
    process.env.LBT_XATTR_NAME,
    ptr(buf),
    buf.length
  )
);
if (n < 0) process.exit(0);
process.stdout.write(Buffer.from(buf.slice(0, n)).toString("hex"));
`;
  const result = await execInService('lb', `bun -e ${shQuote(script)}`, {
    env: { LBT_XATTR_PATH: filePath, LBT_XATTR_NAME: attrName },
  });
  return result.stdout.trim().length > 0 ? result.stdout.trim() : null;
}
