/**
 * The ONE fetcher of the runtime package install: an `InstallSource` (kernel
 * `contracts/installRecord.ts`) becomes a packed tarball in the request's
 * staging folder, plus the pin of what was fetched. No code of the package runs
 * here, and nothing outside the staging folder is written but git's throwaway
 * HOME (a temp folder, removed after the fetch).
 *
 *   npm       `npm pack <name>@<range>` from the configured registry (one tarball, no dependency)
 *   upload    the bytes the caller sent (a chunked upload, assembled — `uploadStore.ts`)
 *   path      the server folder, packed (`linkedPackages.ts`)
 *   uri       the files the route read from a source address with the ASKING
 *             session (brain-core's gated export reader), written as a tree
 *   github · url · git-subdir
 *             the address through the kernel's outbound floor (`resolveTarget`),
 *             then a git child on the kernel's hardened environment (`gitChildEnv`),
 *             https only (`protocol.allow`, so submodule and alternate URLs too —
 *             no submodule is fetched), no redirect (`http.followRedirects=false`,
 *             a redirect is refused by name), the address pinned to the resolved
 *             IP (`http.curloptResolve`), one shallow fetch of exactly the pinned
 *             commit. The tree is written from the raw blobs (`git cat-file`), so
 *             no checkout filter (`.gitattributes`) applies and a symlink is
 *             never written (`stagedTree.ts` resolves it inside the tree);
 *             `git-subdir` keeps only its folder.
 *   archive   `safeFetchBytes` (every redirect hop re-validated, DNS-pinned),
 *             the sha256 checked when the source names one; a .tgz through
 *             `extractTarGz` (streamed), a .zip through `zipReader.ts`.
 *
 * Every unpacked entry is judged before a byte of it lands (`writeArchiveTree`, and
 * `extractTarGz` entry by entry, removing the tree on a refusal: no
 * path escape, no device, the file-count and size caps; a link is resolved
 * inside the tree by `stagedTree.ts`, never written or followed), a code
 * package must be install-ready (it ships what its manifest points at — the
 * host never runs a build), and the tree is packed with `npm pack
 * --ignore-scripts` so every non-registry kind reaches npm as one tarball.
 *
 * The outbound policy (`resolveTarget`, `fetchBytes`) and git's transport
 * scheme are ARGUMENTS: the production values are the kernel's floor and
 * `https`; a test passes a local fixture's. Never an environment switch.
 *
 * Cost per fetch: git — the program looked up (`resolveGitBinary`, one `stat`
 * per candidate folder; none found ⇒ `503 git_unavailable` before any network),
 * three git children (ls-remote, fetch, ls-tree) and one `cat-file --batch`, the tree held once in memory while it is written; archive
 * — one HTTP fetch held in memory (capped) and one in-memory unpack (inflated off
 * the event loop, a loop turn after every entry: measured on a 100 MB, 2 000-entry
 * archive, the longest stall went from ≈ 550 ms to ≈ 65 ms); every kind
 * but npm and upload — one `npm pack` child. Peak staging bytes = git's object
 * store while it lives + the unpacked tree + the packed tarball: the tree is
 * bounded by `packageFetchMaxMb` / `packageFetchMaxFiles` before a blob is
 * read, the git download itself only by the install timeout (measured: 53
 * files, ≈ 400 ms, 17.9 KB peak, 11.8 KB after).
 */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, readFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, posix, resolve, sep } from 'node:path';
import { pipeline as connect, Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import type { InstallSource } from '@neuralis/package-system/contracts';
import { authoredBaseEnv, gitNullDevice, hardeningConfig, noGlobalFilesConfig, resolveGitBinary, sanitizedGitEnv } from '@neuralis/package-system/paths';
import { getDefaultOutboundPolicy, resolveAndValidateTarget, safeFetchBytes } from '@neuralis/package-system/web-common';
import { npmFailureText, sha512Integrity, type NpmRunner } from './npm';
import { stageFolder } from './linkedPackages';
import { resolveStagedLinks, type StagedLink, type StagedLinkReport } from './stagedTree';
import { ArchiveRefusal, readZip, type ArchiveCaps, type ArchiveEntry } from './zipReader';

/** A refusal of the fetch: the status, a stable code and the sentence a person reads (the install's own error type is built from it). */
export class FetchRefusal extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = 'FetchRefusal';
  }
}

export type ResolvedAddress = { hostname: string; port: number; address: string; family: 4 | 6 };
export type FetchedBytes = { bytes: Uint8Array; finalUrl: string };

export type SourceFetcherDeps = {
  npm: NpmRunner | null;
  registryUrl: () => string;
  timeoutMs: () => number;
  caps: () => ArchiveCaps;
  /** Folders a `path` source may never be inside of, nor contain (the home, the host's tree, the app root, the runtime root). */
  forbiddenRoots: () => readonly string[];
  log: (message: string, meta: Record<string, unknown>) => void;
  /** The outbound floor for a git address (production: the kernel's, public https on 443 only). */
  resolveTarget?: (url: string) => Promise<ResolvedAddress>;
  /** The outbound fetch of an archive (production: `safeFetchBytes`, which re-validates every hop). */
  fetchBytes?: (url: string, opts: { maxBytes: number; timeoutMs: number }) => Promise<FetchedBytes>;
  /** git's transport (production: `https`; a local fixture serves `http`). */
  gitScheme?: 'https' | 'http';
  /** The git a fetch runs, asked at each git fetch; null: this host has none (production: `resolveGitBinary` over the host's environment). */
  gitBinary?: () => string | null;
};

/** What one fetch staged: the packed tarball, the pin of what was fetched, and (npm) the registry and spec. */
/**
 * What a fetch staged: a packed tarball (npm, a tarball upload, a folder with a
 * `package.json`), or the unpacked tree of a git, archive, source-address or
 * plugin-folder source with the
 * `pack` that makes its tarball — packed only once the host has judged the
 * tree a code package (a plugin tree has no `package.json` to pack).
 */
export type FetchedSource = { pin: { commit?: string; sha256?: string; integrity?: string }; registry?: string; spec?: string; links?: StagedLinkReport } & ({ tgz: string } | { tree: string; pack: () => Promise<string> });

const PACKAGE_INSTALL_POLICY = (): ReturnType<typeof getDefaultOutboundPolicy> =>
  getDefaultOutboundPolicy({ name: 'package-install', allowedHosts: [], allowedPorts: [443] });

const ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
/** An upload's file by its bytes: a zip (its local-file magic), else the tarball. */
export const uploadFilename = (bytes: Buffer): 'package.zip' | 'package.tgz' => (bytes.subarray(0, 4).equals(ZIP_MAGIC) ? 'package.zip' : 'package.tgz');

const ADDRESS_REFUSED = 'This host fetches packages only from public https addresses; that address is not one.';

async function productionResolve(url: string): Promise<ResolvedAddress> {
  const target = await resolveAndValidateTarget(url, PACKAGE_INSTALL_POLICY());
  return { hostname: target.hostname, port: target.port, address: target.address, family: target.family };
}

export async function productionFetchBytes(url: string, opts: { maxBytes: number; timeoutMs: number }): Promise<FetchedBytes> {
  const res = await safeFetchBytes(url, { maxBytes: opts.maxBytes, timeoutMs: opts.timeoutMs, allowedHosts: [], allowedPorts: [443], policyName: 'package-install', networkRetries: 2, acceptHeader: 'application/octet-stream, */*;q=0.5' });
  if (res.status !== 200) throw new FetchRefusal(502, 'fetch_failed', `The archive address answered HTTP ${res.status}.`);
  return { bytes: res.bytes, finalUrl: res.finalUrl };
}

/** The outbound floor's refusal as the install names it — our policy, never the target's nature. */
function outboundRefusal(err: unknown): FetchRefusal {
  const message = err instanceof Error ? err.message : String(err);
  if (/^(OUTBOUND_|INVALID_INPUT)/.test(message)) return new FetchRefusal(422, 'address_refused', ADDRESS_REFUSED);
  if (message === 'RESPONSE_TOO_LARGE') return new FetchRefusal(413, 'archive_too_large', 'The archive is larger than this host fetches (the "Package Fetch Max (MB)" setting).');
  if (err instanceof FetchRefusal) return err;
  return new FetchRefusal(502, 'fetch_failed', 'The archive could not be fetched.');
}

// ---------------------------------------------------------------------------
// Archive trees
// ---------------------------------------------------------------------------

/** The bytes one tar metadata entry (a pax header, a GNU long name) may hold; a real one is a few hundred. */
const TAR_META_MAX = 1024 * 1024;
/** The read size of the inflate and of every file write: the most one step holds of an entry. */
const STREAM_CHUNK = 256 * 1024;

/** Exact reads over an inflating stream: a header at a time, an entry's data in the stream's own chunks. */
class TarReader {
  private buf: Buffer = Buffer.alloc(0);
  private ended = false;
  constructor(private readonly chunks: AsyncIterator<Buffer>) {}
  private async fill(): Promise<boolean> {
    if (this.ended) return false;
    const next = await this.chunks.next();
    if (next.done) {
      this.ended = true;
      return false;
    }
    this.buf = this.buf.length > 0 ? Buffer.concat([this.buf, next.value]) : next.value;
    return true;
  }
  /** `n` bytes (a copy), or null when the stream ends first. */
  async exact(n: number): Promise<Buffer | null> {
    while (this.buf.length < n) if (!(await this.fill())) return null;
    const out = Buffer.from(this.buf.subarray(0, n));
    this.buf = this.buf.subarray(n);
    return out;
  }
  /** The next `n` bytes as they arrive; a stream that ends first is a cut-short archive. */
  async *take(n: number): AsyncGenerator<Buffer> {
    for (let left = n; left > 0;) {
      if (this.buf.length === 0 && !(await this.fill())) throw new ArchiveRefusal('archive_unreadable', 'The archive is cut short.');
      const part = this.buf.subarray(0, Math.min(left, this.buf.length));
      this.buf = this.buf.subarray(part.length);
      left -= part.length;
      yield part;
    }
  }
  async skip(n: number): Promise<void> {
    for await (const part of this.take(n)) void part;
  }
}

/**
 * Unpack a gzipped tar (a file path, or bytes already in hand) under `dest`,
 * STREAMED: the inflate runs in zlib's thread pool a chunk at a time and every
 * file is written as its bytes arrive, so neither the archive nor one entry is
 * ever held whole and the host's other requests keep their turn. Each entry is
 * judged before its first byte lands — a safe relative path inside `dest`, a
 * file, a folder or a link (a device is refused by name), the entry and byte
 * caps from its header — and a refusal removes `dest`, so a refused archive
 * leaves nothing. A link is never written: once the whole archive is in, its
 * one shared top folder (a release archive's `<repo>-<ref>/`, npm's
 * `package/`) dropped, `stagedTree.ts` copies in what the links name inside the
 * tree and names the rest — the returned report.
 */
export async function extractTarGz(input: string | Uint8Array, dest: string, caps: ArchiveCaps): Promise<StagedLinkReport> {
  const base = resolve(dest);
  const source = typeof input === 'string' ? createReadStream(input, { highWaterMark: STREAM_CHUNK }) : Readable.from([Buffer.from(input)]);
  const inflate = createGunzip({ chunkSize: STREAM_CHUNK });
  // `connect` owns both streams' errors and destroys the pair on one; the reader below meets the same error on its next read.
  connect(source, inflate, () => undefined);
  const chunks = inflate[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
  const reader = new TarReader(chunks);
  const tops = new Set<string>();
  let topFile = false;
  let count = 0;
  let bytes = 0;
  // Every header and its padded body, metadata entries included: the bound on what the archive may INFLATE to.
  let inflated = 0;
  const inflateCap = caps.maxBytes + caps.maxFiles * 1536 + TAR_META_MAX;
  let longName: string | null = null;
  let longLink: string | null = null;
  const links: StagedLink[] = [];
  const tooLarge = (): ArchiveRefusal => new ArchiveRefusal('archive_too_large', `The archive unpacks to more than ${Math.round(caps.maxBytes / (1024 * 1024))} MB.`);
  try {
    await mkdir(base, { recursive: true });
    for (;;) {
      const header = await reader.exact(512);
      if (header === null || header.every((b) => b === 0)) break;
      const text = (at: number, length: number): string => header.toString('utf8', at, at + length).replace(/\0[\s\S]*$/, '');
      if ((header[124]! & 0x80) !== 0) throw new ArchiveRefusal('archive_too_large', 'The archive holds an entry larger than this host unpacks.');
      const size = parseInt(text(124, 12).trim() || '0', 8);
      if (!Number.isFinite(size) || size < 0) throw new ArchiveRefusal('archive_unreadable', 'The archive is cut short.');
      const padded = Math.ceil(size / 512) * 512;
      inflated += 512 + padded;
      if (inflated > inflateCap) throw tooLarge();
      const type = String.fromCharCode(header[156]!);
      const prefix = text(257, 6) === 'ustar' ? text(345, 155) : '';
      const name = longName ?? (prefix ? `${prefix}/${text(0, 100)}` : text(0, 100));
      const mode = parseInt(text(100, 8).trim() || '0', 8);
      if (type === 'x' || type === 'L' || type === 'K' || type === 'g') {
        if (size > TAR_META_MAX) throw new ArchiveRefusal('archive_unreadable', 'The archive is no package archive (an oversized tar header).');
        const meta = await reader.exact(padded);
        if (meta === null) throw new ArchiveRefusal('archive_unreadable', 'The archive is cut short.');
        // A pax header's `path=` / `linkpath=`, or a GNU long name / long link, names the NEXT entry.
        const metaText = meta.toString('utf8', 0, size);
        if (type === 'L') longName = metaText.replace(/\0[\s\S]*$/, '');
        else if (type === 'K') longLink = metaText.replace(/\0[\s\S]*$/, '');
        else if (type === 'x') {
          longName = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(metaText)?.[1] ?? null;
          longLink = /(?:^|\n)\d+ linkpath=([^\n]*)\n/.exec(metaText)?.[1] ?? null;
        }
        continue;
      }
      const linkName = longLink ?? text(157, 100);
      longName = null;
      longLink = null;
      if (type !== '0' && type !== '\0' && type !== '5' && type !== '7' && type !== '1' && type !== '2') throw new ArchiveRefusal('archive_link', `The archive's entry ${name} is no file or folder.`);
      if (++count > caps.maxFiles) throw new ArchiveRefusal('archive_too_large', `The archive holds more than ${caps.maxFiles} entries.`);
      bytes += size;
      if (bytes > caps.maxBytes) throw tooLarge();
      const dir = type === '5';
      const rel = safeRelative(dir ? name.replace(/\/+$/, '') : name);
      if (rel === null || (rel === '' && !dir)) throw new ArchiveRefusal('archive_path_escape', `The archive's entry ${JSON.stringify(name)} points outside its own folder.`);
      if (rel === '') {
        await reader.skip(padded);
        continue;
      }
      const target = resolve(base, ...rel.split('/'));
      if (!target.startsWith(`${base}${sep}`)) throw new ArchiveRefusal('archive_path_escape', `The archive's entry ${JSON.stringify(name)} points outside its own folder.`);
      tops.add(rel.split('/')[0]!);
      if (!rel.includes('/') && !dir) topFile = true;
      if (type === '1' || type === '2') {
        // A hard link names a path from the archive's root; a symbolic one a target from its own folder.
        const hard = type === '1' ? safeRelative(linkName) : null;
        links.push(type === '1' ? { path: rel, target: hard ?? '..', fromRoot: true } : { path: rel, target: linkName });
        await reader.skip(padded);
        continue;
      }
      const clash = (err: NodeJS.ErrnoException): never => {
        if (err.code === 'EEXIST' || err.code === 'ENOTDIR') throw new ArchiveRefusal('archive_unreadable', `The archive names ${rel} as both a file and a folder.`);
        throw err;
      };
      if (dir) {
        await mkdir(target, { recursive: true }).catch(clash);
        await reader.skip(padded);
        continue;
      }
      await mkdir(dirname(target), { recursive: true }).catch(clash);
      await pipeline(Readable.from(reader.take(size)), createWriteStream(target, { flags: 'wx', mode: (mode & 0o111) !== 0 ? 0o755 : 0o644, highWaterMark: STREAM_CHUNK })).catch((err: NodeJS.ErrnoException) => {
        if (err.code === 'EEXIST') throw new ArchiveRefusal('archive_unreadable', `The archive names ${rel} twice.`);
        throw err;
      });
      await chmod(target, (mode & 0o111) !== 0 ? 0o755 : 0o644);
      await reader.skip(padded - size);
    }
  } catch (err) {
    source.destroy();
    inflate.destroy();
    await rm(base, { recursive: true, force: true });
    if (err instanceof ArchiveRefusal) throw err;
    if (typeof (err as { code?: unknown })?.code === 'string' && (err as { code: string }).code.startsWith('Z_')) throw new ArchiveRefusal('archive_unreadable', 'The archive is no gzipped tar.');
    throw err;
  }
  source.destroy();
  inflate.destroy();
  const top = tops.size === 1 && !topFile ? [...tops][0]! : null;
  if (top !== null) {
    const aside = `${base}.top`;
    await rename(base, aside);
    await rename(join(aside, top), base);
    await rm(aside, { recursive: true, force: true });
  }
  const strip = (path: string): string => (top === null ? path : path.slice(top.length + 1));
  const staged = links.map((l) => ({
    ...l,
    path: strip(l.path),
    target: l.fromRoot ? (top === null ? l.target : l.target.startsWith(`${top}/`) ? l.target.slice(top.length + 1) : '..') : l.target,
  }));
  try {
    return await resolveStagedLinks(base, staged, caps, { files: count - links.length, bytes });
  } catch (err) {
    await rm(base, { recursive: true, force: true });
    throw err;
  }
}

/**
 * One relative path an archive may carry: forward slashes, no empty, `.` or `..`
 * segment, nothing absolute. A leading `./` (`tar czf x.tgz .`) names the
 * archive's own folder and is dropped; the folder itself answers `''`.
 */
function safeRelative(raw: string): string | null {
  const path = raw === '.' ? '' : raw.replace(/^(?:\.\/)+/, '');
  if (path.length === 0) return raw.length > 0 ? '' : null;
  if (path.includes('\0') || path.includes('\\') || path.startsWith('/') || /^[A-Za-z]:/.test(path)) return null;
  const parts = path.split('/');
  return parts.every((p) => p.length > 0 && p !== '.' && p !== '..') ? parts.join('/') : null;
}

/**
 * Write an archive's entries under `dest`, judged first: every path is a safe
 * relative one and stays inside `dest`; the caps hold. One shared top folder (a
 * release archive's `<repo>-<ref>/`, npm's `package/`) is dropped. A `link`
 * entry is never written: `stagedTree.ts` copies in what it names inside the
 * tree — the returned report.
 */
export async function writeArchiveTree(entries: readonly ArchiveEntry[], dest: string, caps: ArchiveCaps): Promise<StagedLinkReport> {
  const files = entries.filter((e) => e.type === 'file');
  if (files.length > caps.maxFiles) throw new ArchiveRefusal('archive_too_large', `The archive holds more than ${caps.maxFiles} files.`);
  if (files.reduce((n, e) => n + e.data.length, 0) > caps.maxBytes) throw new ArchiveRefusal('archive_too_large', `The archive unpacks to more than ${Math.round(caps.maxBytes / (1024 * 1024))} MB.`);
  const judged = entries.flatMap((entry): Array<{ entry: ArchiveEntry; path: string }> => {
    const rel = safeRelative(entry.path);
    if (rel === null || (rel === '' && entry.type !== 'dir')) throw new ArchiveRefusal('archive_path_escape', `The archive's entry ${JSON.stringify(entry.path)} points outside its own folder.`);
    return rel === '' ? [] : [{ entry, path: rel }];
  });
  const tops = new Set(judged.map((j) => j.path.split('/')[0]));
  const strip = tops.size === 1 && judged.every((j) => j.path.includes('/') || j.entry.type === 'dir');
  const base = resolve(dest);
  const links: StagedLink[] = [];
  for (const { entry, path } of judged) {
    const rel = strip ? path.split('/').slice(1).join('/') : path;
    if (rel === '') continue;
    if (entry.type === 'link') {
      links.push({ path: rel, target: entry.data.toString('utf8') });
      continue;
    }
    const target = resolve(base, ...rel.split('/'));
    if (!target.startsWith(`${base}${sep}`)) throw new ArchiveRefusal('archive_path_escape', `The archive's entry ${JSON.stringify(entry.path)} points outside its own folder.`);
    if (entry.type === 'dir') {
      await mkdir(target, { recursive: true });
      continue;
    }
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, entry.data, { flag: 'wx' }).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'EEXIST') throw new ArchiveRefusal('archive_unreadable', `The archive names ${rel} twice.`);
      throw err;
    });
    await chmod(target, entry.executable ? 0o755 : 0o644);
  }
  return resolveStagedLinks(base, links, caps, { files: files.length, bytes: files.reduce((n, e) => n + e.data.length, 0) });
}

/**
 * A code package from git, an archive or a folder is installed as published —
 * every file its manifest points at (`main`, `exports`) is in the tree, and a
 * TypeScript project ships its `dist`. The host never runs a build.
 */
export function refuseUnbuilt(tree: string): void {
  let manifest: { main?: unknown; exports?: unknown; neuralis?: unknown };
  try {
    manifest = JSON.parse(readFileSync(join(tree, 'package.json'), 'utf-8')) as typeof manifest;
  } catch {
    throw new FetchRefusal(422, 'not_a_package', 'The fetched tree holds no readable package.json at its root (a git-subdir source names the package\'s folder).');
  }
  if (manifest.neuralis === undefined) return;
  const targets: string[] = [];
  const walk = (value: unknown): void => {
    if (typeof value === 'string') targets.push(value);
    else if (value && typeof value === 'object') for (const v of Object.values(value)) walk(v);
  };
  walk(manifest.main);
  walk(manifest.exports);
  const missing = targets.filter((t) => !t.includes('*') && !existsSync(join(tree, t)));
  if (missing.length > 0 || (existsSync(join(tree, 'tsconfig.json')) && !existsSync(join(tree, 'dist')))) {
    throw new FetchRefusal(422, 'unbuilt_source', `Unbuilt source${missing.length > 0 ? ` (${missing.slice(0, 3).join(', ')} missing)` : ' (no dist)'}: install a packed release, or install from a folder after building it.`);
  }
}

// ---------------------------------------------------------------------------
// git
// ---------------------------------------------------------------------------

/** The environment of a git child: the authored base (no host secret), the kernel's git floor, a throwaway HOME. */
export function gitChildEnv(home: string, parent: Readonly<Record<string, string | undefined>> = process.env, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  const env = sanitizedGitEnv(authoredBaseEnv(platform, parent) as NodeJS.ProcessEnv);
  env.HOME = home;
  env.GIT_CONFIG_NOSYSTEM = '1';
  if (platform === 'win32') env.USERPROFILE = home;
  return env;
}

const GIT_UNAVAILABLE = 'This host has no git, so it cannot fetch a package from a git address. Install Git, then try again.';

/**
 * The `-c` settings of every git call of an install, on top of the kernel's
 * hardening: one transport scheme (submodule and alternate URLs included), no
 * redirect, the address pinned, no credential helper, no submodule, no symlink
 * on disk (`core.symlinks=false` — never turn it on: a link is resolved in the
 * staged tree, never by git).
 */
export function gitInstallConfig(target: ResolvedAddress, scheme: 'https' | 'http' = 'https', platform: NodeJS.Platform = process.platform): string[] {
  const nul = gitNullDevice(platform === 'win32' ? 'win32' : 'posix');
  const address = target.family === 6 ? `[${target.address}]` : target.address;
  return [
    'protocol.allow=never',
    `protocol.${scheme}.allow=always`,
    'http.followRedirects=false',
    `http.curloptResolve=${target.hostname}:${target.port}:${address}`,
    'credential.helper=',
    'submodule.recurse=false',
    'fetch.recurseSubmodules=false',
    'core.symlinks=false',
    'transfer.fsckObjects=true',
    ...hardeningConfig(nul),
    ...noGlobalFilesConfig(nul),
  ].flatMap((setting) => ['-c', setting]);
}

type GitRun = { code: number | null; stdout: Buffer; stderr: string; timedOut: boolean };

function runGit(binary: string, args: readonly string[], opts: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; input?: string; maxBytes: number }): Promise<GitRun> {
  return new Promise((done) => {
    const child = spawn(binary, args, { cwd: opts.cwd, env: opts.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const chunks: Buffer[] = [];
    let size = 0;
    let stderr = '';
    let timedOut = false;
    let over = false;
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > opts.maxBytes) { over = true; child.kill(); return; }
      chunks.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => { if (stderr.length < 20_000) stderr += chunk.toString(); });
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, opts.timeoutMs);
    child.once('error', (err) => { clearTimeout(timer); done({ code: null, stdout: Buffer.alloc(0), stderr: err.message, timedOut }); });
    child.once('close', (code) => {
      clearTimeout(timer);
      done({ code: over ? null : code, stdout: Buffer.concat(chunks), stderr: over ? 'OUTPUT_TOO_LARGE' : stderr, timedOut });
    });
    // A child that exits before reading its input (killed at a cap, refused at once) breaks the
    // pipe: its close carries the outcome, and an EPIPE here must never be an uncaught stream error.
    child.stdin.on('error', () => undefined);
    child.stdin.end(opts.input ?? '');
  });
}

/**
 * A failed git call as ONE sentence the asker can act on — the address and ref
 * they named, never a host path or git's raw output (that stays in the host
 * log): no such repository (or a private one), no such ref, an unreachable
 * host, or, for anything else, the one class git names.
 */
export function gitFailure(stderr: string, url: string, ref: string | undefined): FetchRefusal {
  if (/repository .*not found|returned error: 404|could not read Username|Authentication failed|terminal prompts disabled/i.test(stderr)) {
    return new FetchRefusal(404, 'repository_not_found', `${url} is no repository this host can read: it does not exist, or it is private.`);
  }
  if (/couldn't find remote ref|not our ref|no such remote ref|unadvertised object/i.test(stderr)) {
    return new FetchRefusal(404, 'ref_not_found', `The repository ${url} has no ${ref ? `ref ${ref}` : 'such commit'}.`);
  }
  if (/Could not resolve host|Failed to connect|Connection refused|timed out/i.test(stderr)) {
    return new FetchRefusal(502, 'git_failed', `The git host of ${url} could not be reached from this host.`);
  }
  return new FetchRefusal(502, 'git_failed', `git could not fetch ${url}${ref ? ` at ${ref}` : ''} (the host log has git's own words).`);
}

/** The commit a ref names on the remote (`ls-remote` output): an exact ref, a tag (peeled), a branch — in that order. */
export function commitOfRef(lsRemote: string, ref: string | undefined): string | null {
  const lines = new Map(lsRemote.split('\n').map((l) => l.split('\t')).filter((p) => p.length === 2).map(([sha, name]) => [name!.trim(), sha!.trim()]));
  const wanted = ref === undefined ? ['HEAD'] : [ref, `refs/tags/${ref}^{}`, `refs/tags/${ref}`, `refs/heads/${ref}`];
  for (const name of wanted) {
    const sha = lines.get(name);
    if (sha && /^[0-9a-f]{40}$/.test(sha)) return sha;
  }
  return null;
}

/** Parse `git cat-file --batch` output into blobs by id. */
function parseCatFile(out: Buffer): Map<string, Buffer> {
  const blobs = new Map<string, Buffer>();
  let at = 0;
  while (at < out.length) {
    const eol = out.indexOf(0x0a, at);
    if (eol < 0) break;
    const [sha, type, size] = out.toString('utf8', at, eol).split(' ');
    const length = Number(size);
    if (type !== 'blob' || !sha || !Number.isInteger(length)) throw new FetchRefusal(502, 'git_failed', 'git returned an object that is not a file.');
    blobs.set(sha, out.subarray(eol + 1, eol + 1 + length));
    at = eol + 1 + length + 1;
  }
  return blobs;
}

// ---------------------------------------------------------------------------
// The fetcher
// ---------------------------------------------------------------------------

/** What the caller hands the fetcher: an upload's bytes, or the files a source address read gave. */
export type GivenSource = Buffer | ReadonlyArray<{ path: string; data: Uint8Array }>;

export function createSourceFetcher(deps: SourceFetcherDeps): (source: InstallSource, dir: string, given?: GivenSource) => Promise<FetchedSource> {
  const resolveTarget = deps.resolveTarget ?? productionResolve;
  const fetchBytes = deps.fetchBytes ?? productionFetchBytes;
  const scheme = deps.gitScheme ?? 'https';
  const gitBinary = deps.gitBinary ?? ((): string | null => resolveGitBinary(process.platform, process.env, existsSync));
  const requireNpm = (): NpmRunner => {
    if (!deps.npm) throw new FetchRefusal(503, 'npm_unavailable', 'This host\'s Node.js ships no npm, so it cannot install packages while it runs.');
    return deps.npm;
  };

  /** `npm pack <tree>` with scripts off: the one tarball npm installs from. */
  const packTree = async (tree: string, dir: string): Promise<{ tgz: string; files: string[] }> => {
    const run = await requireNpm()(['pack', tree, '--json', '--pack-destination', dir], { cwd: dir, registry: deps.registryUrl(), timeoutMs: deps.timeoutMs() });
    const packed = run.code === 0 ? packedOf(run.stdout) : null;
    if (!packed) {
      deps.log('npm pack failed', { output: npmFailureText(run) });
      throw new FetchRefusal(502, 'npm_failed', 'npm could not pack the package. The host log has npm\'s output.');
    }
    return { tgz: join(dir, packed.filename), files: packed.files };
  };

  /** A fetched code tree's tarball: built (every file its manifest points at is there), then packed. */
  const packBuilt = async (tree: string, dir: string): Promise<string> => {
    refuseUnbuilt(tree);
    return (await packTree(tree, dir)).tgz;
  };

  const fetchGit = async (source: Extract<InstallSource, { source: 'github' | 'url' | 'git-subdir' }>, dir: string): Promise<FetchedSource> => {
    const git = gitBinary();
    if (git === null) throw new FetchRefusal(503, 'git_unavailable', GIT_UNAVAILABLE);
    const url = source.source === 'github' ? `https://github.com/${source.repo}.git` : source.url;
    const wire = scheme === 'https' ? url : url.replace(/^https:/, `${scheme}:`);
    let target: ResolvedAddress;
    try {
      target = await resolveTarget(wire);
    } catch (err) {
      throw outboundRefusal(err);
    }
    const caps = deps.caps();
    const home = await mkdtemp(join(tmpdir(), 'nrs-git-'));
    try {
      const env = gitChildEnv(home);
      const repo = join(dir, 'git');
      const config = gitInstallConfig(target, scheme);
      const call = async (args: string[], extra: { input?: string; maxBytes?: number } = {}): Promise<Buffer> => {
        const run = await runGit(git, [...config, ...args], { cwd: existsSync(repo) ? repo : dir, env, timeoutMs: deps.timeoutMs(), maxBytes: extra.maxBytes ?? 16 * 1024 * 1024, ...(extra.input !== undefined ? { input: extra.input } : {}) });
        if (run.code === 0) return run.stdout;
        deps.log('git failed', { args: args.slice(0, 2), output: run.stderr.slice(-2000) });
        if (/returned error: 30[12378]/.test(run.stderr)) throw new FetchRefusal(422, 'git_redirect', 'The git address redirects elsewhere; this host does not follow a redirect — name the address it redirects to.');
        if (run.stderr === 'OUTPUT_TOO_LARGE') throw new FetchRefusal(413, 'archive_too_large', 'The repository is larger than this host fetches (the "Package Fetch Max (MB)" setting).');
        if (run.timedOut) throw new FetchRefusal(504, 'git_failed', 'git did not finish within the install timeout.');
        // The program found a moment ago is gone (uninstalled mid-fetch): the same refusal as none at all.
        if (run.code === null && /\bENOENT\b/.test(run.stderr)) throw new FetchRefusal(503, 'git_unavailable', GIT_UNAVAILABLE);
        throw gitFailure(run.stderr, url, source.ref);
      };
      await call(['init', '-q', '--template=', repo]);
      let commit = source.sha;
      if (commit === undefined) {
        commit = commitOfRef((await call(['ls-remote', wire, source.ref ?? 'HEAD'])).toString('utf8'), source.ref) ?? undefined;
        if (commit === undefined) throw new FetchRefusal(404, 'ref_not_found', `The repository has no ${source.ref ? `ref ${source.ref}` : 'default branch'}.`);
      }
      await call(['fetch', '-q', '--depth=1', '--no-tags', '--no-recurse-submodules', wire, commit], { maxBytes: caps.maxBytes });
      const fetched = (await call(['rev-parse', '--verify', 'FETCH_HEAD^{commit}'])).toString('utf8').trim();
      if (fetched !== commit) throw new FetchRefusal(409, 'commit_mismatch', `The repository served commit ${fetched.slice(0, 12)}, not the pinned ${commit.slice(0, 12)}.`);
      const sub = source.source === 'git-subdir' ? posix.normalize(source.path).replace(/^\.?\/+|\/+$/g, '') : '';
      const listing = (await call(['ls-tree', '-r', '-z', '-l', '--full-tree', commit, ...(sub ? ['--', sub] : [])])).toString('utf8').split('\0').filter(Boolean);
      const blobs: Array<{ path: string; sha: string; executable: boolean; link: boolean }> = [];
      let bytes = 0;
      for (const line of listing) {
        const [meta, path] = line.split('\t') as [string, string];
        const [mode, type, sha, size] = meta.split(/\s+/);
        const rel = sub ? path.slice(sub.length + 1) : path;
        // A submodule is never fetched (its URL is the repository's, not the approver's).
        if (type === 'commit') continue;
        if (type !== 'blob' || !sha) continue;
        bytes += Number(size);
        if (blobs.length + 1 > caps.maxFiles || bytes > caps.maxBytes) throw new ArchiveRefusal('archive_too_large', `The repository is larger than this host unpacks (${caps.maxFiles} files, ${Math.round(caps.maxBytes / (1024 * 1024))} MB).`);
        // A symbolic link's blob is its target: `stagedTree.ts` resolves it inside the tree (the checkout keeps `core.symlinks=false`).
        blobs.push({ path: rel, sha, executable: mode === '100755', link: mode === '120000' });
      }
      if (blobs.length === 0) throw new FetchRefusal(422, 'not_a_package', sub ? `The repository has no folder ${sub} at that commit.` : 'The repository is empty at that commit.');
      const raw = parseCatFile(await call(['cat-file', '--batch'], { input: `${[...new Set(blobs.map((b) => b.sha))].join('\n')}\n`, maxBytes: bytes + blobs.length * 64 + 1024 }));
      const tree = join(dir, 'tree');
      await mkdir(tree);
      const links = await writeArchiveTree(blobs.map((b) => ({ path: `t/${b.path}`, type: b.link ? 'link' as const : 'file' as const, data: raw.get(b.sha) ?? Buffer.alloc(0), executable: b.executable })), tree, caps);
      await rm(repo, { recursive: true, force: true });
      return { tree, pack: () => packBuilt(tree, dir), pin: { commit }, links };
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  };

  const fetchArchive = async (source: Extract<InstallSource, { source: 'archive' }>, dir: string): Promise<FetchedSource> => {
    const caps = deps.caps();
    let fetched: FetchedBytes;
    try {
      fetched = await fetchBytes(source.url, { maxBytes: caps.maxBytes, timeoutMs: deps.timeoutMs() });
    } catch (err) {
      throw outboundRefusal(err);
    }
    const bytes = Buffer.from(fetched.bytes);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    if (source.sha256 !== undefined && source.sha256 !== sha256) throw new FetchRefusal(409, 'sha256_mismatch', `The archive's sha256 is ${sha256}, not the ${source.sha256} the source names.`);
    if (/\.zip$/i.test(new URL(source.url).pathname)) return { ...await unzipped(bytes, dir), pin: { sha256 } };
    const tree = join(dir, 'tree');
    return { tree, pack: () => packBuilt(tree, dir), pin: { sha256 }, links: await extractTarGz(bytes, tree, caps) };
  };

  /** A zip's files staged as `tree`, its links by the one link rule, within the fetch caps. */
  const unzipped = async (bytes: Buffer, dir: string): Promise<FetchedSource & { tree: string }> => {
    const caps = deps.caps();
    const tree = join(dir, 'tree');
    await mkdir(tree);
    return { tree, pack: () => packBuilt(tree, dir), pin: {}, links: await writeArchiveTree(await readZip(bytes, caps), tree, caps) };
  };

  const fetchNpm = async (source: Extract<InstallSource, { source: 'npm' }>, dir: string): Promise<FetchedSource> => {
    const registry = deps.registryUrl();
    const spec = `${source.package}@${source.version ?? 'latest'}`;
    const run = await requireNpm()(['pack', spec, '--json', '--pack-destination', dir], { cwd: dir, registry, timeoutMs: deps.timeoutMs() });
    if (run.code !== 0) {
      deps.log('npm pack failed', { spec, output: npmFailureText(run) });
      throw new FetchRefusal(502, 'npm_failed', `npm could not fetch ${spec}. The host log has npm's output.`);
    }
    const filename = packedOf(run.stdout)?.filename;
    if (!filename) throw new FetchRefusal(502, 'npm_failed', `npm fetched ${source.package} but named no tarball.`);
    const tgz = join(dir, filename);
    await stat(tgz).catch(() => { throw new FetchRefusal(502, 'npm_failed', `npm fetched ${source.package} but wrote no tarball.`); });
    return { tgz, pin: {}, registry, spec };
  };

  return async (source, dir, given) => {
    try {
      switch (source.source) {
        case 'npm': return await fetchNpm(source, dir);
        case 'upload': {
          const bytes = Buffer.isBuffer(given) ? given : Buffer.alloc(0);
          // A zip unpacks as an archive source's does, pinned like a tarball upload by the uploaded bytes' integrity.
          if (uploadFilename(bytes) === 'package.zip') return { ...await unzipped(bytes, dir), pin: { integrity: await sha512Integrity(bytes) } };
          const tgz = join(dir, 'package.tgz');
          await writeFile(tgz, bytes);
          return { tgz, pin: {} };
        }
        case 'uri': {
          if (!Array.isArray(given)) throw new FetchRefusal(503, 'uri_unreadable', 'A source address is read through the workspace, and this ask came without its reader.');
          const tree = join(dir, 'tree');
          await mkdir(tree);
          await writeArchiveTree(given.map((f) => ({ path: f.path, type: 'file' as const, data: Buffer.from(f.data), executable: false })), tree, deps.caps());
          return { tree, pack: () => packBuilt(tree, dir), pin: {} };
        }
        case 'path': {
          const staged = await stageFolder({ path: source.path, dir, forbiddenRoots: deps.forbiddenRoots(), caps: deps.caps(), pack: packTree });
          if ('tgz' in staged) return { tgz: staged.tgz, pin: {}, links: staged.links };
          return { tree: staged.tree, pack: async () => { refuseUnbuilt(staged.tree); return staged.pack(); }, pin: {}, links: staged.links };
        }
        case 'archive': return await fetchArchive(source, dir);
        default: return await fetchGit(source, dir);
      }
    } catch (err) {
      if (err instanceof ArchiveRefusal) throw new FetchRefusal(err.code === 'archive_too_large' ? 413 : 422, err.code, err.message);
      throw err;
    }
  };
}

/** What `npm pack --json` reports: the file name (`<scope>-<name>-<version>.tgz`, one plain name, never a path) and the packed paths. */
function packedOf(stdout: string): { filename: string; files: string[] } | null {
  try {
    const out = JSON.parse(stdout) as Array<{ filename?: unknown; files?: Array<{ path?: unknown }> }>;
    const name = typeof out[0]?.filename === 'string' ? out[0].filename.split(/[\\/]/).pop() ?? '' : '';
    const files = (out[0]?.files ?? []).map((f) => f.path).filter((p): p is string => typeof p === 'string');
    return /^[A-Za-z0-9._-]+\.tgz$/.test(name) ? { filename: name, files } : null;
  } catch {
    return null;
  }
}
