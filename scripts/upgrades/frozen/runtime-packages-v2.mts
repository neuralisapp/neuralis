/**
 * The runtime package record and its shared npm folder as format v2 knew them,
 * FROZEN for the two offline steps that write v2 (`runtime-packages-1-root`,
 * `runtime-packages-instance-v3`): an older home runs those steps first, and
 * the host's live code reads and writes only v3 (one store folder per row, no
 * shared folder hash). Never import this from the running host; never change
 * what it computes — the golden test pins its output.
 *
 * Row rules stay the kernel's (`validateInstallRecords`): a v3 row is a
 * superset of a v2 row except that v3 requires an installed code row to name
 * its store folder, which a v2 code row never did — so a v2 code row without
 * `dir` is judged as if it named the leaf its origin and name would get.
 */

import { createHash, type Hash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, readlinkSync, type Dirent } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { installScopeKey, pluginCacheLeaf, validateInstallRecords, type InstallRecord, type InstallRecordProblem } from '@neuralis/package-system/contracts';

/** The record file version these steps write. */
export const INSTALL_RECORD_FILE_VERSION = 2;

/** The v2 record file: the rows and the hash of the shared npm folder's dependencies. */
export type InstallRecordFile = { version: typeof INSTALL_RECORD_FILE_VERSION; dependenciesHash?: string; packages: InstallRecord[] };

type SerializeResult = { ok: true; file: InstallRecordFile; text: string } | { ok: false; problems: InstallRecordProblem[] };

/** The v2 serializer: rows validated, sorted by `name` + scope key, written with two-space JSON and a trailing newline. */
export function serializeInstallRecordFile(file: InstallRecordFile, reservedNames: ReadonlySet<string>): SerializeResult {
  const judged = file.packages.map((r) => (r.kind === 'code' && r.dir === undefined && typeof r.origin === 'string' ? { ...r, dir: pluginCacheLeaf(r.origin, r.name, '0') } : r));
  const problems = validateInstallRecords(judged, reservedNames);
  if (problems.length > 0) return { ok: false, problems };
  const key = (r: InstallRecord): string => `${r.name}\u0000${installScopeKey(r.scope)}`;
  const packages = [...file.packages].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
  const out: InstallRecordFile = { version: INSTALL_RECORD_FILE_VERSION, ...(file.dependenciesHash !== undefined ? { dependenciesHash: file.dependenciesHash } : {}), packages };
  return { ok: true, file: out, text: `${JSON.stringify(out, null, 2)}\n` };
}

const byCodeUnit = (a: Dirent, b: Dirent): number => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

function hashTreeInto(hash: Hash, abs: string, rel: string): void {
  for (const entry of readdirSync(abs, { withFileTypes: true }).sort(byCodeUnit)) {
    const path = join(abs, entry.name);
    const name = rel === '' ? entry.name : `${rel}/${entry.name}`;
    if (entry.isSymbolicLink()) {
      hash.update(`link\0${name}\0${readlinkSync(path)}\0`);
    } else if (entry.isDirectory()) {
      hash.update(`dir\0${name}\0`);
      hashTreeInto(hash, path, name);
    } else if (entry.isFile()) {
      const bytes = readFileSync(path);
      hash.update(`file\0${name}\0${bytes.length}\0`);
      hash.update(bytes);
    } else {
      hash.update(`other\0${name}\0`);
    }
  }
}

/** sha256 (hex) over a package's tree; throws when the folder is absent. */
export function packageContentHash(dir: string): string {
  const hash = createHash('sha256');
  hashTreeInto(hash, dir, '');
  return hash.digest('hex');
}

/** The top-level package names of a `node_modules` folder (`@scope/name` read one level down), sorted; `.bin` and npm's hidden lock are no packages. */
function topLevelPackageNames(nodeModules: string): string[] {
  let entries: Dirent[];
  try {
    entries = readdirSync(nodeModules, { withFileTypes: true });
  } catch {
    return [];
  }
  const names: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    if (entry.name.startsWith('@') && entry.isDirectory()) {
      for (const child of readdirSync(join(nodeModules, entry.name))) if (!child.startsWith('.')) names.push(`${entry.name}/${child}`);
    } else {
      names.push(entry.name);
    }
  }
  return names.sort();
}

function declaredPeerNames(root: string, names: Iterable<string>): Set<string> {
  const peers = new Set<string>();
  for (const name of names) {
    try {
      const manifest = JSON.parse(readFileSync(join(root, 'node_modules', name, 'package.json'), 'utf-8')) as { peerDependencies?: Record<string, string> };
      for (const peer of Object.keys(manifest.peerDependencies ?? {})) peers.add(peer);
    } catch {
      /* an unreadable manifest declares nothing */
    }
  }
  return peers;
}

/** The peer names the record's packages declare (from `<root>/node_modules/<name>/package.json`) that are host dependency names. */
export function derivedPeerNames(root: string, recordNames: Iterable<string>, hostNames: ReadonlySet<string>): Set<string> {
  return new Set([...declaredPeerNames(root, recordNames)].filter((name) => hostNames.has(name)));
}

function isHostPeerLink(nodeModules: string, name: string, hostPeers: ReadonlyMap<string, string>): boolean {
  const hostCopy = hostPeers.get(name);
  if (hostCopy === undefined) return false;
  const path = join(nodeModules, name);
  try {
    return lstatSync(path).isSymbolicLink() && resolve(dirname(path), readlinkSync(path)) === resolve(hostCopy);
  } catch {
    return false;
  }
}

/** The shared part of `<root>/node_modules`: every top-level entry neither a record row nor a link to the host's copy explains, hashed by name and tree. */
export function dependenciesHashOf(root: string, recordNames: Iterable<string>, hostPeers: ReadonlyMap<string, string>): { hash: string; names: string[] } {
  const own = new Set(recordNames);
  const nodeModules = join(root, 'node_modules');
  const names = topLevelPackageNames(nodeModules).filter((name) => !own.has(name) && !isHostPeerLink(nodeModules, name, hostPeers));
  const hash = createHash('sha256');
  for (const name of names) {
    const path = join(nodeModules, name);
    hash.update(`package\0${name}\0`);
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) hash.update(`link\0${readlinkSync(path)}\0`);
    else if (stat.isDirectory()) hashTreeInto(hash, path, name);
    else hash.update(`other\0`);
  }
  return { hash: hash.digest('hex'), names };
}

/** The v2 reader (offline only): a v2 file whose rows the kernel accepts, judged as the serializer judges them. */
export function parseInstallRecordFile(text: string, reservedNames: ReadonlySet<string>): { ok: true; file: InstallRecordFile } | { ok: false; problems: InstallRecordProblem[] } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, problems: [{ index: -1, message: 'the record file is not JSON' }] };
  }
  const f = raw as Partial<InstallRecordFile> | null;
  if (f?.version !== INSTALL_RECORD_FILE_VERSION || !Array.isArray(f.packages)) return { ok: false, problems: [{ index: -1, message: 'the record file is no version-2 record' }] };
  const out = serializeInstallRecordFile(f as InstallRecordFile, reservedNames);
  return out.ok ? { ok: true, file: f as InstallRecordFile } : out;
}
