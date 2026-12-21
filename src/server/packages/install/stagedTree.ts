/**
 * The STAGED tree of an install request: its links resolved, and the two
 * read-only previews an approver (or the asker) reads before anything installs.
 *
 * Links. An archive's link entry, a git tree's `120000` mode or a zip's
 * `S_IFLNK` entry is never written as a link: the unpacker writes regular files
 * and folders only and hands its links here (`resolveStagedLinks`). A link's
 * target is resolved LEXICALLY against the staged tree — through the other
 * links, never through the host's filesystem (nothing is followed on disk, and
 * git keeps `core.symlinks=false`) — and its content is copied from the staged
 * regular file or folder it names:
 *   - inside the tree → copied in (a linked folder whole, its own links by the
 *     same rule, recursively);
 *   - leaving the tree (`..` past its root, an absolute target) → `outside`;
 *   - naming nothing staged → `broken`;
 *   - a chain of more than `LINK_HOPS`, or a folder that holds the link itself
 *     (or one already copied on the way) → `loop`.
 * Everything left out is named; every copied byte and file counts into the
 * install's existing caps, and the tree hash is taken after this ran.
 *
 * Previews. `stagedFiles` lists a tree's regular files (sorted, with sizes and
 * whether the start of each is text); `stagedFile` reads one: the path is
 * checked lexically, then the tree root and the file are realpath'd and the
 * file must stay under the root, then it is opened `O_NOFOLLOW|O_NONBLOCK`,
 * `fstat`ed as a regular file and read through that one fd, at most `maxBytes`;
 * bytes that are not UTF-8 answer `binary`.
 *
 * Cost: links — one `lstat` per link and per copied entry, each copied byte
 * read and written once (inside the caps), no host link followed; list — one
 * walk of the tree plus a read of at most `TEXT_SNIFF_BYTES` per file; read —
 * two realpaths, one open and at most `maxBytes` read.
 */

import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, open, readdir, realpath, rename, rm, stat } from 'node:fs/promises';
import { join, posix, sep } from 'node:path';
import { INSTALL_LINKS_MAX, validateLinkReportInput, type InstallLinkLeftOut, type PlatformPackageLinks, type PlatformPackagesPort } from '@neuralis/package-system/contracts';
import type { StoredPackageRequest } from './pendingScope';
import { ArchiveRefusal, type ArchiveCaps } from './zipReader';

/** One link an unpacker met: its tree-relative path and the target it names (`fromRoot`: a tar hard link's target is a path from the archive's root). */
export type StagedLink = { path: string; target: string; fromRoot?: boolean };
/** What became of a tree's links: copied in, or left out with why — the record's `linksCopied` / `linksLeftOut`. */
export type StagedLinkReport = { linksCopied: string[]; linksLeftOut: InstallLinkLeftOut[] };
/**
 * An upload's link report as its asker sent it (npm packs no link, so a folder's account rides the ask):
 * checked by the kernel's one rule (400 `bad_links`), then held as a staging's report — display text,
 * used only where the bytes carry no link, never a path anything opens.
 */
export function askedLinkReport(links: unknown, refuse: (status: number, code: string, message: string) => Error): StagedLinkReport | undefined {
  if (links === undefined) return undefined;
  const bad = validateLinkReportInput(links);
  if (bad) throw refuse(400, 'bad_links', `The upload's link report is malformed: ${bad}.`);
  const { copied, leftOut } = links as PlatformPackageLinks;
  return { linksCopied: [...copied], linksLeftOut: leftOut.map((l) => ({ path: l.path, reason: l.reason })) };
}

/** A link report — a staging's, or a record row's `linksCopied` / `linksLeftOut` — as a request or a listed row names it (both lists empty when there is none). */
export function platformLinks(report?: { linksCopied?: readonly string[]; linksLeftOut?: readonly InstallLinkLeftOut[] } | null): PlatformPackageLinks {
  return { copied: [...(report?.linksCopied ?? [])], leftOut: (report?.linksLeftOut ?? []).map((l) => ({ path: l.path, reason: l.reason })) };
}

/** What the unpacker already counted against the caps. */
export type StagedUse = { files: number; bytes: number };

/** The most links one target may pass through: the kernel's `MAXSYMLINKS`. */
const LINK_HOPS = 40;
/** How much of each file the list reads to say whether it is text. */
const TEXT_SNIFF_BYTES = 4096;

type Resolved = { segments: string[] } | { leftOut: 'outside' | 'loop' };

/**
 * `path` with every link on it replaced by its target, lexically, until no
 * prefix is a link: the staged path it names, or why it names none.
 */
function canonical(path: string, links: ReadonlyMap<string, StagedLink>): Resolved {
  const queue = path.split('/');
  const out: string[] = [];
  let hops = 0;
  while (queue.length > 0) {
    const segment = queue.shift()!;
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (out.length === 0) return { leftOut: 'outside' };
      out.pop();
      continue;
    }
    out.push(segment);
    const link = links.get(out.join('/'));
    if (!link) continue;
    if (++hops > LINK_HOPS) return { leftOut: 'loop' };
    out.pop();
    if (link.fromRoot) out.length = 0;
    else if (link.target.startsWith('/') || /^[A-Za-z]:/.test(link.target) || link.target.includes('\\')) return { leftOut: 'outside' };
    queue.unshift(...link.target.split('/'));
  }
  return { segments: out };
}

const inside = (dir: string, path: string): boolean => dir === '' || path === dir || path.startsWith(`${dir}/`);

/**
 * Resolve the unpacker's `links` in the staged tree at `base`, by the module
 * docblock's rule; `used` is what the unpack already counted against `caps`.
 */
export async function resolveStagedLinks(base: string, links: readonly StagedLink[], caps: ArchiveCaps, used: StagedUse): Promise<StagedLinkReport> {
  const report: StagedLinkReport = { linksCopied: [], linksLeftOut: [] };
  if (links.length === 0) return report;
  const byPath = new Map(links.map((l) => [l.path, l]));
  let { files, bytes } = used;
  const count = (size: number): void => {
    files += 1;
    bytes += size;
    if (files > caps.maxFiles) throw new ArchiveRefusal('archive_too_large', `The package holds more than ${caps.maxFiles} files once its links are copied in.`);
    if (bytes > caps.maxBytes) throw new ArchiveRefusal('archive_too_large', `The package unpacks to more than ${Math.round(caps.maxBytes / (1024 * 1024))} MB once its links are copied in.`);
  };
  const abs = (rel: string): string => join(base, ...rel.split('/'));
  /** Copy the staged folder `from` (a real one: no link is ever on disk here) to `to`, file by file within the caps. */
  const copyTree = async (from: string, to: string): Promise<void> => {
    await mkdir(abs(to), { recursive: true });
    for (const entry of await readdir(abs(from), { withFileTypes: true })) {
      const src = from ? `${from}/${entry.name}` : entry.name;
      if (byPath.has(src)) continue; // a link inside the copied folder lands by its own queue entry
      if (entry.isDirectory()) await copyTree(src, `${to}/${entry.name}`);
      else if (entry.isFile()) await copyOne(src, `${to}/${entry.name}`);
    }
  };
  const copyOne = async (from: string, to: string): Promise<void> => {
    const info = await lstat(abs(from));
    if (!info.isFile()) return;
    count(info.size);
    await copyFile(abs(from), abs(to), constants.COPYFILE_EXCL);
  };
  // `at` is where the copy lands; `chain` the folders already copied on the way to it.
  const queue: Array<{ path: string; at: string; chain: string[] }> = links.map((l) => ({ path: l.path, at: l.path, chain: [] }));
  while (queue.length > 0) {
    const { path, at, chain } = queue.shift()!;
    const leftOut = (reason: InstallLinkLeftOut['reason']): void => { report.linksLeftOut.push({ path: at, reason }); };
    const target = canonical(path, byPath);
    if ('leftOut' in target) { leftOut(target.leftOut); continue; }
    const rel = target.segments.join('/');
    const info = target.segments.length === 0 ? await lstat(base) : await lstat(abs(rel)).catch(() => null);
    if (!info || (!info.isFile() && !info.isDirectory())) { leftOut('broken'); continue; }
    // Where the link itself sits, resolved: a folder holding it would copy itself forever.
    const parent = canonical(posix.dirname(path) === '.' ? '' : posix.dirname(path), byPath);
    if (await lstat(abs(at)).catch(() => null)) { leftOut('broken'); continue; } // the archive also names a file there
    if (info.isFile()) {
      await mkdir(abs(posix.dirname(at)), { recursive: true });
      await copyOne(rel, at);
    } else {
      if (chain.includes(rel) || ('segments' in parent && inside(rel, parent.segments.join('/')))) { leftOut('loop'); continue; }
      await copyTree(rel, at);
      for (const nested of links) {
        if (!nested.path.startsWith(`${rel}/`)) continue;
        const tail = nested.path.slice(rel.length + 1);
        queue.push({ path: `${path}/${tail}`, at: `${at}/${tail}`, chain: [...chain, rel] });
      }
    }
    report.linksCopied.push(at);
    if (report.linksCopied.length + report.linksLeftOut.length > INSTALL_LINKS_MAX * 2) {
      throw new ArchiveRefusal('archive_too_large', `The package carries more than ${INSTALL_LINKS_MAX * 2} links.`);
    }
  }
  if (report.linksCopied.length > INSTALL_LINKS_MAX || report.linksLeftOut.length > INSTALL_LINKS_MAX) {
    throw new ArchiveRefusal('archive_too_large', `The package carries more than ${INSTALL_LINKS_MAX} links of one kind (copied in, or left out).`);
  }
  report.linksCopied.sort();
  report.linksLeftOut.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return report;
}

/** One file of a staged tree, as the preview lists it. */
export type StagedFileEntry = { path: string; size: number; text: boolean };
/** One file of a staged tree, as the preview reads it. */
export type StagedFileRead = { path: string; size: number; text?: string; truncated?: true; binary?: true };

function utf8(bytes: Uint8Array, partial: boolean): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: partial });
  } catch {
    return null;
  }
}

async function readHead(path: string, max: number): Promise<{ bytes: Buffer; size: number } | null> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
  if (!handle) return null;
  try {
    const info = await handle.stat();
    if (!info.isFile()) return null;
    const bytes = Buffer.alloc(Math.min(info.size, max));
    let at = 0;
    while (at < bytes.length) {
      const { bytesRead } = await handle.read(bytes, at, bytes.length - at, at);
      if (bytesRead === 0) break;
      at += bytesRead;
    }
    return { bytes: bytes.subarray(0, at), size: info.size };
  } finally {
    await handle.close();
  }
}

/** Every regular file of the staged tree at `root`, sorted by path (`/`-separated), with its size and whether it starts as text. */
export async function stagedFiles(root: string): Promise<StagedFileEntry[]> {
  const out: StagedFileEntry[] = [];
  const walk = async (dir: string, rel: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(join(dir, entry.name), path);
      else if (entry.isFile()) {
        const head = await readHead(join(dir, entry.name), TEXT_SNIFF_BYTES);
        if (head) out.push({ path, size: head.size, text: !head.bytes.includes(0) && utf8(head.bytes, head.size > head.bytes.length) !== null });
      }
    }
  };
  await walk(root, '');
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** A path the preview reads: `/`-separated segments, none empty, `.` or `..`, no backslash or control character. */
function cleanPath(path: string): string[] | null {
  if (path.length === 0 || path.length > 1024 || path.includes('\\') || /[\u0000-\u001f\u007f]/.test(path)) return null;
  const segments = path.split('/');
  return segments.every((s) => s !== '' && s !== '.' && s !== '..') ? segments : null;
}

/** One file of the staged tree at `root`, at most `maxBytes` of it; `null` when the path names no regular file inside the tree. */
export async function stagedFile(root: string, path: string, maxBytes: number): Promise<StagedFileRead | null> {
  const segments = cleanPath(path);
  if (!segments) return null;
  let realRoot: string;
  let real: string;
  try {
    realRoot = await realpath(root);
    real = await realpath(join(root, ...segments));
  } catch {
    return null;
  }
  if (!real.startsWith(`${realRoot}${sep}`)) return null;
  if (!(await stat(real).catch(() => null))?.isFile()) return null;
  const head = await readHead(real, Math.max(0, maxBytes));
  if (!head) return null;
  const truncated = head.size > head.bytes.length;
  const text = head.bytes.includes(0) ? null : utf8(head.bytes, truncated);
  return { path: segments.join('/'), size: head.size, ...(text === null ? { binary: true as const } : { text }), ...(truncated ? { truncated: true as const } : {}) };
}

/** A waiting request as the preview reads it: its folder's artifact (`tree` — a declarative staging — or `package.tgz`). */
type PreviewedRequest = StoredPackageRequest & { artifact?: string };
type PreviewPort = Pick<PlatformPackagesPort, 'previewFiles' | 'previewFile'>;

/**
 * The two preview members of the package port over the request store: `find`
 * answers a request the caller may preview (or null); a declarative request's
 * staged tree is read as it is, a code request's tarball is unpacked ONCE
 * beside it (`preview/`, through `unpack` within the fetch caps, then renamed
 * into place); a request with no bytes (a removal, an ask recorded without a
 * fetch) has no tree — null.
 */
export function createRequestPreview(deps: { requestsRoot: string; find: (caller: Parameters<PreviewPort['previewFiles']>[0], requestId: string) => Promise<PreviewedRequest | null>; unpack: (tgz: string, dest: string) => Promise<unknown>; newId: () => string }): PreviewPort {
  const treeOf = async (caller: Parameters<PreviewPort['previewFiles']>[0], requestId: string): Promise<{ stored: PreviewedRequest; tree: string } | null> => {
    const stored = await deps.find(caller, requestId);
    if (!stored || stored.action !== 'install' || stored.artifact === undefined) return null;
    const dir = join(deps.requestsRoot, stored.id);
    if (stored.artifact !== 'package.tgz') return { stored, tree: join(dir, stored.artifact) };
    const tree = join(dir, 'preview');
    if (!(await lstat(tree).catch(() => null))) {
      const aside = join(dir, `preview.${deps.newId()}`);
      await deps.unpack(join(dir, 'package.tgz'), aside);
      await rename(aside, tree).catch(() => rm(aside, { recursive: true, force: true }));
    }
    return { stored, tree };
  };
  return {
    async previewFiles(caller, requestId) {
      const found = await treeOf(caller, requestId);
      return found ? { requestId: found.stored.id, packageId: found.stored.summary.id, files: await stagedFiles(found.tree) } : null;
    },
    async previewFile(caller, requestId, path, maxBytes) {
      const found = await treeOf(caller, requestId);
      return found ? stagedFile(found.tree, path, maxBytes) : null;
    },
  };
}
