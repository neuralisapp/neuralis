/**
 * The start's byte check of the runtime package record, on hand-built store
 * folders in a mkdtemp home (never the live data folder): each code row's
 * tree is its own `<home>/packages/cache/<dir>`, its dependencies nested in
 * it, so a changed file refuses that package alone, and the peer link to the
 * host's copy is the one entry its hash leaves out — by name AND target.
 * The timing of the same check over a real nested npm tree is in the
 * increment's evidence (a wall-clock bound here would be flaky).
 */

import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { InstallRecord } from '@neuralis/package-system/contracts';
import { readRuntimeRecord } from '../../../host/builtinSlots';
import { linkSharedPeers, sharedPeers } from '../peerLinks';
import { checkRuntimeIntegrity, packageContentHash, packageContentHashOf } from '../runtimeIntegrity';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const temp = (): string => { const d = mkdtempSync(join(tmpdir(), 'nrs-integrity-')); dirs.push(d); return d; };

function write(path: string, text: string): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, text);
}

const PEER = '@neuralis/package-system';

/** Two store folders, one with a nested dependency, each with its own link to the host's copy of the peer they declare. */
function store(): { trees: Record<string, string>; host: string; peers: Map<string, string>; rows: Array<{ name: string; tree: string; contentHash: string; hostPeers: Map<string, string> }> } {
  const home = temp();
  const host = join(home, 'host-package-system');
  mkdirSync(host, { recursive: true });
  const trees = { '@acme/a': join(home, 'packages', 'cache', 'npm', '@acme', 'a', '1.0.0'), b: join(home, 'packages', 'cache', 'local', 'b', '2.0.0') };
  write(join(trees['@acme/a'], 'package.json'), JSON.stringify({ name: '@acme/a', version: '1.0.0', peerDependencies: { [PEER]: '*' } }));
  write(join(trees['@acme/a'], 'node_modules', 'ms', 'index.js'), 'module.exports = 1;');
  write(join(trees.b, 'package.json'), JSON.stringify({ name: 'b', version: '2.0.0', peerDependencies: { [PEER]: '*' } }));
  write(join(trees.b, 'index.js'), 'export default 2;');
  const peers = new Map([[PEER, host]]);
  for (const tree of Object.values(trees)) linkSharedPeers(tree, peers);
  const rows = Object.entries(trees).map(([name, tree]) => ({ name, tree, contentHash: packageContentHash(tree, peers), hostPeers: peers }));
  return { trees, host, peers, rows };
}

describe('checkRuntimeIntegrity — the start refuses bytes that are not the approved ones, row by row', () => {
  it('the approved trees pass; a nested dependency is part of the hash, the link to the host\'s copy is not', () => {
    const s = store();
    expect(checkRuntimeIntegrity(s.rows)).toEqual([]);
    // Another host copy re-derives the map: the link to ITS copy is left out the same way.
    const other = join(temp(), 'other-host');
    mkdirSync(other);
    const moved = new Map([[PEER, other]]);
    linkSharedPeers(s.trees.b, moved);
    expect(checkRuntimeIntegrity(s.rows.map((r) => (r.name === 'b' ? { ...r, hostPeers: moved } : r)))).toEqual([]);
  });

  it('the offline move\'s hash (no peer link in the tree) is the one the start derives after it links', () => {
    const tree = join(temp(), 'cache', 'local', 'c', '1.0.0');
    write(join(tree, 'package.json'), JSON.stringify({ name: 'c', version: '1.0.0', peerDependencies: { [PEER]: '*' } }));
    const moved = packageContentHash(tree);
    const host = join(temp(), 'host-package-system');
    mkdirSync(host);
    // The start: ONE map for the link, the hash and the check.
    const peers = sharedPeers(tree, () => host);
    expect([...peers.keys()]).toEqual([PEER]);
    linkSharedPeers(tree, peers);
    expect(packageContentHash(tree, peers)).toBe(moved);
    expect(checkRuntimeIntegrity([{ name: 'c', tree, contentHash: moved, hostPeers: peers }])).toEqual([]);
    // Paired: with no map the link is hashed like any entry.
    expect(packageContentHash(tree)).not.toBe(moved);
    // A tree with dependencies of its own: only the scope folder the link alone fills goes with it, `node_modules` stays hashed.
    const s = store();
    const withDeps = s.trees['@acme/a'];
    rmSync(join(withDeps, 'node_modules', '@neuralis'), { recursive: true });
    const before = packageContentHash(withDeps);
    linkSharedPeers(withDeps, s.peers);
    expect(packageContentHash(withDeps, s.peers)).toBe(before);
    // A file beside the link in that folder is no folder the link made: hashed, refused.
    writeFileSync(join(withDeps, 'node_modules', '@neuralis', 'extra.js'), 'planted beside the link');
    expect(checkRuntimeIntegrity([{ name: '@acme/a', tree: withDeps, contentHash: before, hostPeers: s.peers }])).toEqual([{ name: '@acme/a', reason: 'its files changed since it was approved' }]);
  });

  it('a peer link re-pointed away from the host\'s copy (the relink failed) is hashed and refuses THAT package — the name alone is no exemption', () => {
    const s = store();
    rmSync(join(s.trees['@acme/a'], 'node_modules', PEER));
    symlinkSync(tmpdir(), join(s.trees['@acme/a'], 'node_modules', PEER));
    expect(checkRuntimeIntegrity(s.rows)).toEqual([{ name: '@acme/a', reason: 'its files changed since it was approved' }]);
    // A real folder under the peer's name is no link at all: hashed, refused.
    const t = store();
    rmSync(join(t.trees.b, 'node_modules', PEER));
    write(join(t.trees.b, 'node_modules', PEER, 'index.js'), 'a copy of its own');
    expect(checkRuntimeIntegrity(t.rows)).toEqual([{ name: 'b', reason: 'its files changed since it was approved' }]);
  });

  it('a hand-edited file of one package — its own or a nested dependency\'s — refuses that package alone; a missing tree is named', () => {
    for (const edit of ['package.json', join('node_modules', 'ms', 'index.js')]) {
      const s = store();
      writeFileSync(join(s.trees['@acme/a'], edit), 'changed');
      expect(checkRuntimeIntegrity(s.rows), edit).toEqual([{ name: '@acme/a', reason: 'its files changed since it was approved' }]);
    }
    const gone = store();
    rmSync(gone.trees.b, { recursive: true });
    expect(checkRuntimeIntegrity(gone.rows)).toEqual([{ name: 'b', reason: 'its files are missing' }]);
    expect(checkRuntimeIntegrity([{ ...gone.rows[0]!, tree: undefined }])).toEqual([{ name: '@acme/a', reason: 'its files are missing' }]);
    expect(checkRuntimeIntegrity([{ ...gone.rows[0]!, contentHash: undefined }])).toEqual([{ name: '@acme/a', reason: 'it has no approved hash' }]);
  });

  it('a planted file in another package\'s folder refuses only that package; nothing outside a store folder is read', () => {
    const s = store();
    write(join(s.trees.b, 'node_modules', 'evil', 'index.js'), 'x');
    write(join(s.trees['@acme/a'], '..', '..', '..', '..', 'planted', 'index.js'), 'beside the store, read by nobody');
    expect(checkRuntimeIntegrity(s.rows)).toEqual([{ name: 'b', reason: 'its files changed since it was approved' }]);
  });

  it('the streamed hash is the start check\'s hash, byte for byte: folders, files, an executable, a link; a changed byte moves both', async () => {
    const dir = temp();
    mkdirSync(join(dir, 'skills', 'b'), { recursive: true });
    writeFileSync(join(dir, 'skills', 'b', 'SKILL.md'), '---\nname: b\n---\n');
    writeFileSync(join(dir, 'big.bin'), Buffer.alloc(3 * 1024 * 1024 + 7, 1));
    writeFileSync(join(dir, 'run.sh'), '#!/bin/sh\n', { mode: 0o755 });
    writeFileSync(join(dir, 'Z'), 'upper sorts first');
    symlinkSync('skills', join(dir, 'link'));
    mkdirSync(join(dir, 'empty'));
    const before = packageContentHash(dir);
    expect(await packageContentHashOf(dir)).toBe(before);
    writeFileSync(join(dir, 'big.bin'), Buffer.alloc(3 * 1024 * 1024 + 7, 2));
    expect(await packageContentHashOf(dir)).toBe(packageContentHash(dir));
    expect(packageContentHash(dir)).not.toBe(before);
    // With a peer map, both forms leave out the same link.
    const s = store();
    expect(await packageContentHashOf(s.trees.b, s.peers)).toBe(packageContentHash(s.trees.b, s.peers));
  });
});

describe('the record is the source — discovery reads the rows', () => {
  const row = (over: Partial<InstallRecord>): InstallRecord => ({
    name: '@acme/a', kind: 'code', scope: { level: 'platform' }, source: { source: 'npm', package: '@acme/a', version: '1.0.0' }, origin: 'npm', dir: 'npm/@acme/a/1.0.0',
    pin: { integrity: 'sha512-AAAA', version: '1.0.0' }, contentHash: 'a'.repeat(64), state: 'installed',
    approvedAt: '2026-11-23T00:00:00.000Z', approvedBy: 'u-owner', ...over,
  });

  it('readRuntimeRecord: absent → empty and readable; a file breaking the rules or of another version → unreadable; only installed/linked code rows load', () => {
    const dir = temp();
    expect(readRuntimeRecord(join(dir, 'absent.json'))).toEqual({ rows: [], hosted: [], unreadable: false });
    writeFileSync(join(dir, 'bad.json'), JSON.stringify({ version: 3, packages: [{ name: 'neuralis' }] }));
    expect(readRuntimeRecord(join(dir, 'bad.json'))).toEqual({ rows: [], hosted: [], unreadable: true });
    writeFileSync(join(dir, 'v2.json'), JSON.stringify({ version: 2, packages: [row({})] }));
    expect(readRuntimeRecord(join(dir, 'v2.json'))).toEqual({ rows: [], hosted: [], unreadable: true });
    writeFileSync(join(dir, 'ok.json'), JSON.stringify({
      version: 3,
      packages: [row({}), row({ name: '@acme/refused', source: { source: 'npm', package: '@acme/refused' }, dir: undefined, state: 'refused', reason: 'x' }), row({ name: '@acme/later', source: { source: 'npm', package: '@acme/later' }, dir: undefined, state: 'image-pending', pin: { version: '1.0.0' }, contentHash: undefined })],
    }));
    const read = readRuntimeRecord(join(dir, 'ok.json'));
    expect(read.unreadable).toBe(false);
    expect(read.rows.map((r) => [r.name, r.dir])).toEqual([['@acme/a', 'npm/@acme/a/1.0.0']]);
    expect(read.hosted).toEqual([]);
  });

  it('readRuntimeRecord: a project-level code row is hosted (a package runner), never a host slot', () => {
    const dir = temp();
    writeFileSync(join(dir, 'scoped.json'), JSON.stringify({
      version: 3,
      packages: [row({ name: '@acme/p', source: { source: 'npm', package: '@acme/p' }, dir: 'npm/@acme/p/1.0.0', scope: { level: 'project', projectId: 'p1' } })],
    }));
    const read = readRuntimeRecord(join(dir, 'scoped.json'));
    expect(read.rows).toEqual([]);
    expect(read.hosted.map((r) => [r.name, r.scope.level])).toEqual([['@acme/p', 'project']]);
  });
});
