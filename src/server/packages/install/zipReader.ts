/**
 * A zip archive read in memory — the central directory, then each entry's bytes
 * through Node's own raw inflate. Only what a published package archive needs:
 * `stored` and `deflate` entries, one disk, 32-bit sizes. An encrypted entry, a
 * zip64 archive, a multi-disk archive, another compression method or a device
 * entry is refused by name, never skipped; a symlink entry is handed on as a
 * `link` (its data is the target) for `stagedTree.ts` to resolve inside the
 * tree. No path is written here: the caller (`fetchSource.ts`
 * `writeArchiveTree`) judges every name before a byte lands on disk.
 *
 * Cost: one pass over the central directory, then one inflate per file entry,
 * each bounded by its declared size; the declared sizes and the entry count are
 * checked against the caller's caps BEFORE anything is inflated. Each inflate
 * runs off the event loop (zlib's thread pool) and the loop gets a turn after
 * every file entry, so a large archive never stalls the host's other requests.
 */

import { setImmediate as nextTurn } from 'node:timers/promises';
import { promisify } from 'node:util';
import { crc32, inflateRaw } from 'node:zlib';

const inflated = promisify(inflateRaw);

/** Why an archive was refused — a closed code; the message is what a person reads. */
export class ArchiveRefusal extends Error {
  constructor(readonly code: 'archive_unreadable' | 'archive_unsupported' | 'archive_link' | 'archive_too_large' | 'archive_path_escape', message: string) {
    super(message);
    this.name = 'ArchiveRefusal';
  }
}

/** One archive entry; a `link`'s `data` is its target. */
export type ArchiveEntry = { path: string; type: 'file' | 'dir' | 'link'; data: Buffer; executable: boolean };
export type ArchiveCaps = { maxFiles: number; maxBytes: number };

const EOCD = 0x06054b50;
const ZIP64_LOCATOR = 0x07064b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
const S_IFMT = 0o170000;
const S_IFREG = 0o100000;
const S_IFDIR = 0o040000;
const S_IFLNK = 0o120000;

const unreadable = (why: string): never => { throw new ArchiveRefusal('archive_unreadable', `The zip archive cannot be read (${why}).`); };

function endOfCentralDirectory(buf: Buffer): number {
  const floor = Math.max(0, buf.length - 22 - 0xffff);
  for (let at = buf.length - 22; at >= floor; at--) if (buf.readUInt32LE(at) === EOCD) return at;
  return unreadable('no end of central directory');
}

/** Every entry of a zip, judged by type and size; rejects with an `ArchiveRefusal` on the first entry the reader refuses. */
export async function readZip(buf: Buffer, caps: ArchiveCaps): Promise<ArchiveEntry[]> {
  if (buf.length < 22) unreadable('too short');
  const end = endOfCentralDirectory(buf);
  const disk = buf.readUInt16LE(end + 4);
  const centralDisk = buf.readUInt16LE(end + 6);
  const onDisk = buf.readUInt16LE(end + 8);
  const total = buf.readUInt16LE(end + 10);
  const size = buf.readUInt32LE(end + 12);
  const offset = buf.readUInt32LE(end + 16);
  if ((end >= 20 && buf.readUInt32LE(end - 20) === ZIP64_LOCATOR) || total === 0xffff || size === 0xffffffff || offset === 0xffffffff) {
    throw new ArchiveRefusal('archive_unsupported', 'The archive is a zip64 archive, which this host does not read — publish a .tgz or a plain zip.');
  }
  if (disk !== 0 || centralDisk !== 0 || onDisk !== total) throw new ArchiveRefusal('archive_unsupported', 'The archive spans several disks, which this host does not read.');
  if (offset + size > end) unreadable('the central directory lies outside the file');
  if (total > caps.maxFiles) throw new ArchiveRefusal('archive_too_large', `The archive holds ${total} entries; this host unpacks at most ${caps.maxFiles}.`);

  const headers: Array<{ name: string; method: number; crc: number; compressed: number; size: number; local: number; mode: number }> = [];
  let declared = 0;
  let at = offset;
  for (let i = 0; i < total; i++) {
    if (at + 46 > end || buf.readUInt32LE(at) !== CENTRAL) unreadable('a central directory entry is damaged');
    const madeBy = buf.readUInt16LE(at + 4) >> 8;
    const flags = buf.readUInt16LE(at + 8);
    const method = buf.readUInt16LE(at + 10);
    const nameLength = buf.readUInt16LE(at + 28);
    const name = buf.toString('utf8', at + 46, at + 46 + nameLength);
    if ((flags & 0x41) !== 0 || method === 99) throw new ArchiveRefusal('archive_unsupported', `The archive's entry ${name} is encrypted.`);
    if (method !== 0 && method !== 8) throw new ArchiveRefusal('archive_unsupported', `The archive's entry ${name} uses compression method ${method}; only stored and deflate are read.`);
    const entrySize = buf.readUInt32LE(at + 24);
    // A unix-made archive carries the file type in the high half of the external attributes.
    const mode = madeBy === 3 ? buf.readUInt32LE(at + 38) >>> 16 : 0;
    headers.push({ name, method, crc: buf.readUInt32LE(at + 16), compressed: buf.readUInt32LE(at + 20), size: entrySize, local: buf.readUInt32LE(at + 42), mode });
    declared += entrySize;
    if (declared > caps.maxBytes) throw new ArchiveRefusal('archive_too_large', `The archive unpacks to more than ${Math.round(caps.maxBytes / (1024 * 1024))} MB.`);
    at += 46 + nameLength + buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32);
  }

  const out: ArchiveEntry[] = [];
  for (const h of headers) {
    const type = h.mode & S_IFMT;
    const isDir = h.name.endsWith('/') || type === S_IFDIR;
    if (type !== 0 && type !== S_IFREG && type !== S_IFDIR && type !== S_IFLNK) throw new ArchiveRefusal('archive_link', `The archive's entry ${h.name} is no file or folder.`);
    if (isDir) {
      out.push({ path: h.name.replace(/\/+$/, ''), type: 'dir', data: Buffer.alloc(0), executable: false });
      continue;
    }
    if (h.local + 30 > buf.length || buf.readUInt32LE(h.local) !== LOCAL) unreadable(`the entry ${h.name} has no local header`);
    const start = h.local + 30 + buf.readUInt16LE(h.local + 26) + buf.readUInt16LE(h.local + 28);
    const raw = buf.subarray(start, start + h.compressed);
    if (raw.length !== h.compressed) unreadable(`the entry ${h.name} is cut short`);
    let data: Buffer;
    try {
      data = h.method === 0 ? Buffer.from(raw) : await inflated(raw, { maxOutputLength: Math.max(1, h.size) });
    } catch {
      return unreadable(`the entry ${h.name} does not inflate to its declared size`);
    }
    if (data.length !== h.size || crc32(data) !== h.crc) unreadable(`the entry ${h.name} fails its checksum`);
    // A link's data is its target: `stagedTree.ts` resolves it inside the tree, never on the host.
    out.push({ path: h.name, type: type === S_IFLNK ? 'link' : 'file', data, executable: (h.mode & 0o111) !== 0 });
    await nextTurn();
  }
  return out;
}
