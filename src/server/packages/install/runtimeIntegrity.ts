/**
 * The byte proof of the runtime package record (`packages.lock.json`): what the
 * approve transaction writes and every start checks before a runtime package
 * is imported.
 *
 * `contentHash` (per row): sha256 over the row's store folder
 * `<home>/packages/cache/<dir>` — every file's path and bytes, every link's
 * path and target text (never followed). A code row's dependencies live in
 * its own `node_modules` inside that folder, so the hash covers them. The one
 * entry it leaves out is a peer link the start derives (`peerLinks.ts`): a
 * top-level `node_modules/<peer>` that is a link whose resolved target IS the
 * host's copy of that peer, against the ONE `sharedPeers` map the start links
 * from — by name AND target, never by name alone (with the folder it alone
 * fills, which the link made). A real folder, or a link
 * that points anywhere else, is hashed whatever it is called; so a start LINKS
 * first and checks after, and a link the relink could not repair refuses the
 * row.
 *
 * No cache: a start reads every byte it vouches for (the cost is the boot's,
 * measured in the suite).
 */

import { createHash, type Hash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, readlinkSync, type Dirent } from 'node:fs';
import { open, readdir, readlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

/** A top-level entry of a tree the hash leaves out (its `/`-separated path from the tree's root). */
type Skip = (rel: string) => boolean;

const byCodeUnit = (a: Dirent, b: Dirent): number => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

function hashTreeInto(hash: Hash, abs: string, rel: string, skip?: Skip): void {
  for (const entry of readdirSync(abs, { withFileTypes: true }).sort(byCodeUnit)) {
    const path = join(abs, entry.name);
    const name = rel === '' ? entry.name : `${rel}/${entry.name}`;
    if (skip?.(name)) continue;
    if (entry.isSymbolicLink()) {
      hash.update(`link\0${name}\0${readlinkSync(path)}\0`);
    } else if (entry.isDirectory()) {
      hash.update(`dir\0${name}\0`);
      hashTreeInto(hash, path, name, skip);
    } else if (entry.isFile()) {
      const bytes = readFileSync(path);
      hash.update(`file\0${name}\0${bytes.length}\0`);
      hash.update(bytes);
    } else {
      hash.update(`other\0${name}\0`);
    }
  }
}

/** sha256 (hex) over a package's tree (without the host's peer links, when `hostPeers` names them); throws when the folder is absent. */
export function packageContentHash(dir: string, hostPeers?: ReadonlyMap<string, string>): string {
  const hash = createHash('sha256');
  hashTreeInto(hash, dir, '', hostPeers ? hostPeerSkip(dir, hostPeers) : undefined);
  return hash.digest('hex');
}

/** The read size of the streamed hash: the most it holds of one file. */
const HASH_CHUNK = 1024 * 1024;

async function hashTreeIntoStreamed(hash: Hash, abs: string, rel: string, skip?: Skip): Promise<void> {
  for (const entry of (await readdir(abs, { withFileTypes: true })).sort(byCodeUnit)) {
    const path = join(abs, entry.name);
    const name = rel === '' ? entry.name : `${rel}/${entry.name}`;
    if (skip?.(name)) continue;
    if (entry.isSymbolicLink()) {
      hash.update(`link\0${name}\0${await readlink(path)}\0`);
    } else if (entry.isDirectory()) {
      hash.update(`dir\0${name}\0`);
      await hashTreeIntoStreamed(hash, path, name, skip);
    } else if (entry.isFile()) {
      const file = await open(path, 'r');
      try {
        const { size } = await file.stat();
        hash.update(`file\0${name}\0${size}\0`);
        let read = 0;
        for await (const chunk of file.createReadStream({ highWaterMark: HASH_CHUNK, autoClose: false }) as AsyncIterable<Buffer>) {
          read += chunk.length;
          hash.update(chunk);
        }
        // A file that changed size while it was read is no stable tree: the hash would describe neither state.
        if (read !== size) throw new Error(`${name} changed while it was hashed`);
      } finally {
        await file.close();
      }
    } else {
      hash.update(`other\0${name}\0`);
    }
  }
}

/**
 * `packageContentHash`, the same bytes in the same order, STREAMED: one file
 * chunk at a time off the event loop's back, for a request path (an install's
 * ask and approve). The start check keeps the synchronous form (no request is
 * served yet).
 */
export async function packageContentHashOf(dir: string, hostPeers?: ReadonlyMap<string, string>): Promise<string> {
  const hash = createHash('sha256');
  await hashTreeIntoStreamed(hash, dir, '', hostPeers ? hostPeerSkip(dir, hostPeers) : undefined);
  return hash.digest('hex');
}

/** Every peer name the given package trees declare (read from their own manifests). */
export function declaredPeerNames(trees: Iterable<string>): Set<string> {
  const peers = new Set<string>();
  for (const tree of trees) {
    try {
      const manifest = JSON.parse(readFileSync(join(tree, 'package.json'), 'utf-8')) as { peerDependencies?: Record<string, string> };
      for (const peer of Object.keys(manifest.peerDependencies ?? {})) peers.add(peer);
    } catch {
      /* an unreadable manifest declares nothing; its own hash refuses the package */
    }
  }
  return peers;
}

/** A tree entry `node_modules/<name>` that is a link whose resolved target IS the host's copy of that peer (`sharedPeers`). */
export function isHostPeerLink(nodeModules: string, name: string, hostPeers: ReadonlyMap<string, string>): boolean {
  const hostCopy = hostPeers.get(name);
  if (hostCopy === undefined) return false;
  const path = join(nodeModules, name);
  try {
    return lstatSync(path).isSymbolicLink() && resolve(dirname(path), readlinkSync(path)) === resolve(hostCopy);
  } catch {
    return false;
  }
}

/**
 * The hash's one exemption in `tree`: `node_modules/<peer>` while it is the link to the host's copy — name AND target —
 * and a folder (`node_modules`, `node_modules/@scope`) that holds nothing but such links, since the start makes it
 * for them: a tree hashed before its first link (an offline move) and after it is the same tree.
 */
function hostPeerSkip(tree: string, hostPeers: ReadonlyMap<string, string>): Skip {
  const nodeModules = join(tree, 'node_modules');
  const links = [...hostPeers.keys()].filter((name) => isHostPeerLink(nodeModules, name, hostPeers));
  const skipped = new Set(links.map((name) => `node_modules/${name}`));
  const onlyLinks = (rel: string): boolean => {
    try {
      return readdirSync(join(tree, ...rel.split('/'))).every((entry) => skipped.has(`${rel}/${entry}`));
    } catch {
      return false;
    }
  };
  for (const scope of new Set(links.filter((name) => name.startsWith('@')).map((name) => name.split('/')[0]!))) if (onlyLinks(`node_modules/${scope}`)) skipped.add(`node_modules/${scope}`);
  if (links.length > 0 && onlyLinks('node_modules')) skipped.add('node_modules');
  return (rel) => skipped.has(rel);
}

export type RuntimeIntegrityRefusal = { name: string; reason: string };

/**
 * The start's check over the record's loadable rows (`installed` and `linked`
 * alike — a folder source is a copy (packed when it has a `package.json`), changed only by an approved
 * update), each against its own store folder AFTER the start linked its peers:
 * a row whose folder is missing, that carries no `contentHash`, or whose hash
 * differs is refused alone.
 */
export function checkRuntimeIntegrity(rows: readonly { name: string; tree: string | undefined; contentHash: string | undefined; hostPeers: ReadonlyMap<string, string> }[]): RuntimeIntegrityRefusal[] {
  const refused: RuntimeIntegrityRefusal[] = [];
  for (const row of rows) {
    if (row.contentHash === undefined) {
      refused.push({ name: row.name, reason: 'it has no approved hash' });
      continue;
    }
    let actual: string;
    try {
      if (row.tree === undefined) throw new Error('no store folder');
      actual = packageContentHash(row.tree, row.hostPeers);
    } catch {
      refused.push({ name: row.name, reason: 'its files are missing' });
      continue;
    }
    if (actual !== row.contentHash) refused.push({ name: row.name, reason: 'its files changed since it was approved' });
  }
  return refused;
}
