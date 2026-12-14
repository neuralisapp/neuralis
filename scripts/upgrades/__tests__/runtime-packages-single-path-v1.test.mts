/**
 * `runtime-packages-single-path-v1` on a throwaway home shaped like a v2
 * install: the shared npm folder `<home>/packages` with two code trees (one
 * `linked` — the approved packed copy), a peer link, a tarball, npm's two
 * files, and a v2 record. Never the live home.
 */

import { afterAll, describe, expect, it } from 'vitest';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { cpSync } from 'node:fs';
import { dependenciesHashOf, packageContentHash as v2Hash } from '../frozen/runtime-packages-v2.mts';
import { parseInstallRecordFile } from '@neuralis/package-system/contracts';
import { packageContentHash } from '../../../src/server/packages/install/runtimeIntegrity';
import upgrade from '../runtime-packages-single-path-v1.mts';
import { createRuntimePackagesUpgrade } from '../runtime-packages-1-root.mts';

const dirs: string[] = [];
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

const at = { approvedAt: '2026-11-20T00:00:00.000Z', approvedBy: 'owner' };
const integrity = `sha512-${Buffer.alloc(64, 7).toString('base64')}`;

function put(path: string, text: string): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, text);
}

function home(opts: { tamper?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'nrs-single-path-'));
  dirs.push(root);
  const appRoot = join(root, 'app');
  const shared = join(root, 'packages');
  put(join(shared, 'node_modules', '@acme', 'a', 'package.json'), JSON.stringify({ name: '@acme/a', version: '1.0.0', peerDependencies: { '@neuralis/package-system': '*' } }));
  put(join(shared, 'node_modules', '@acme', 'a', 'node_modules', 'ms', 'index.js'), 'module.exports = 1;');
  put(join(shared, 'node_modules', 'folder', 'package.json'), JSON.stringify({ name: 'folder', version: '0.2.0' }));
  mkdirSync(join(shared, 'node_modules', '@neuralis'), { recursive: true });
  symlinkSync(tmpdir(), join(shared, 'node_modules', '@neuralis', 'package-system'));
  put(join(shared, 'tarballs', 'a-1.0.0.tgz'), 'tgz');
  put(join(shared, 'package.json'), '{}');
  put(join(shared, 'package-lock.json'), '{}');
  const hashA = packageContentHash(join(shared, 'node_modules', '@acme', 'a'));
  const hashF = packageContentHash(join(shared, 'node_modules', 'folder'));
  if (opts.tamper) put(join(shared, 'node_modules', 'folder', 'extra.js'), 'x');
  put(join(appRoot, 'config', 'packages.lock.json'), JSON.stringify({ version: 2, dependenciesHash: 'e'.repeat(64), packages: [
    { name: '@acme/a', kind: 'code', scope: { level: 'platform' }, source: { source: 'npm', package: '@acme/a' }, origin: 'npm', pin: { version: '1.0.0', integrity }, contentHash: hashA, state: 'installed', ...at },
    { name: 'folder', kind: 'code', scope: { level: 'platform' }, source: { source: 'path', path: '/w/folder' }, origin: 'local', pin: { version: '0.2.0', integrity }, contentHash: hashF, state: 'linked', ...at },
    { name: 'gone', kind: 'code', scope: { level: 'platform' }, source: { source: 'npm', package: 'gone' }, origin: 'npm', pin: { version: '3.0.0', integrity }, contentHash: 'd'.repeat(64), state: 'image-removed', ...at, approvedBy: 'operator' },
    { name: 'notes', kind: 'declarative', scope: { level: 'project', projectId: 'p1' }, source: { source: 'path', path: '/w/notes' }, origin: 'local', dir: 'local/notes/1.0.0', contentHash: 'c'.repeat(64), state: 'installed', ...at },
  ] }));
  const logs: string[] = [];
  return { home: root, appRoot, projectsRoot: join(root, 'projects'), log: (line: string) => logs.push(line), hashA, hashF };
}

describe('runtime-packages-single-path-v1 — one store folder per installed package', () => {
  it('raises the runtime package kind to 3', () => {
    expect(upgrade.id).toBe('runtime-packages-single-path-v1');
    expect(upgrade.kinds).toEqual([{ kind: 'neuralis/runtime-packages', to: 3 }]);
  });

  it('moves each code tree (the linked copy too) into packages/cache, writes record v3 the host reads, removes the shared folder — and a second run is a no-op', async () => {
    const f = home();
    const plan = await upgrade.dryRun(f);
    expect(plan.blockers?.lines).toEqual([]);
    expect(plan.summary).toEqual([
      'code packages: 2 moves to packages/cache (@acme/a@npm, folder@local — the approved copies, hash-checked)',
      '1 image row left for the next rebuild (gone, image-removed)',
      'removes packages/package.json, package-lock.json, tarballs/ (1 file), node_modules/',
    ]);
    expect(plan.files).toContain('packages/cache/npm/@acme/a/1.0.0');
    await upgrade.apply(f);
    const a = join(f.home, 'packages', 'cache', 'npm', '@acme', 'a', '1.0.0');
    expect(readFileSync(join(a, 'node_modules', 'ms', 'index.js'), 'utf-8')).toBe('module.exports = 1;');
    expect(packageContentHash(a)).toBe(f.hashA);
    expect(packageContentHash(join(f.home, 'packages', 'cache', 'local', 'folder', '0.2.0'))).toBe(f.hashF);
    for (const rel of ['package.json', 'package-lock.json', 'tarballs', 'node_modules']) expect(existsSync(join(f.home, 'packages', rel))).toBe(false);
    expect(lstatSync(tmpdir()).isDirectory()).toBe(true); // the peer link's target is never followed
    const text = readFileSync(join(f.appRoot, 'config', 'packages.lock.json'), 'utf-8');
    expect(text).not.toContain('dependenciesHash');
    const parsed = parseInstallRecordFile(text, new Set());
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.file.version).toBe(3);
    expect(parsed.file.packages.map((r) => [r.name, r.state, r.dir])).toEqual([
      ['@acme/a', 'installed', 'npm/@acme/a/1.0.0'],
      ['folder', 'linked', 'local/folder/0.2.0'],
      ['gone', 'image-removed', undefined],
      ['notes', 'installed', 'local/notes/1.0.0'],
    ]);
    expect(existsSync(join(f.home, 'app', 'config', 'runtime-packages-single-path.json'))).toBe(false);
    await upgrade.apply(f);
    expect(readFileSync(join(f.appRoot, 'config', 'packages.lock.json'), 'utf-8')).toBe(text);
    expect((await upgrade.dryRun(f)).summary[0]).toBe('code packages: 0 moves to packages/cache');
  });

  it('plans beside an earlier pending step: a version-1 record is no blocker in the dry run, and still refused when the step itself applies', async () => {
    const f = home();
    const record = join(f.appRoot, 'config', 'packages.lock.json');
    const before = readFileSync(record, 'utf-8');
    writeFileSync(record, JSON.stringify({ version: 1, dependenciesHash: 'x', packages: [] }));
    const plan = await upgrade.dryRun(f);
    expect(plan.blockers?.lines).toEqual([]);
    expect(plan.summary).toEqual(['the install record is still version 1: package-instance-v3 raises it first in this run, and this step counts its code packages when it applies']);
    await expect(upgrade.apply(f)).rejects.toThrow('is no version-2 install record');
    expect(existsSync(join(f.home, 'packages', 'node_modules', '@acme', 'a', 'package.json'))).toBe(true);
    writeFileSync(record, before);
    await upgrade.apply(f);
    expect(existsSync(join(f.home, 'packages', 'cache', 'npm', '@acme', 'a', '1.0.0'))).toBe(true);
  });

  it('blocks, before anything moves, on a tree whose bytes are no longer the approved ones', async () => {
    const f = home({ tamper: true });
    const plan = await upgrade.dryRun(f);
    expect(plan.blockers?.lines).toEqual(['folder@local · its files changed since it was approved (packages/node_modules/folder)']);
    await expect(upgrade.apply(f)).rejects.toThrow(/files changed since it was approved/);
    expect(existsSync(join(f.home, 'packages', 'node_modules', '@acme', 'a'))).toBe(true);
    expect(existsSync(join(f.home, 'packages', 'cache'))).toBe(false);
  });

  it('resumes an interrupted run from its journal: a tree already moved is done', async () => {
    const f = home();
    await upgrade.apply(f);
    const record = readFileSync(join(f.appRoot, 'config', 'packages.lock.json'), 'utf-8');
    // Rebuild the half-done state: the journal written, the first tree moved, the record still v2.
    const g = home();
    const { journal } = { journal: JSON.parse(JSON.stringify({ version: 1, moves: [
      { name: '@acme/a@npm', source: 'packages/node_modules/@acme/a', target: 'packages/cache/npm/@acme/a/1.0.0' },
      { name: 'folder@local', source: 'packages/node_modules/folder', target: 'packages/cache/local/folder/0.2.0' },
    ], record })) };
    put(join(g.home, 'app', 'config', 'runtime-packages-single-path.json'), JSON.stringify(journal));
    mkdirSync(join(g.home, 'packages', 'cache', 'npm', '@acme', 'a'), { recursive: true });
    const { renameSync } = await import('node:fs');
    renameSync(join(g.home, 'packages', 'node_modules', '@acme', 'a'), join(g.home, 'packages', 'cache', 'npm', '@acme', 'a', '1.0.0'));
    expect((await upgrade.dryRun(g)).summary[0]).toContain('(resuming)');
    await upgrade.apply(g);
    expect(readFileSync(join(g.appRoot, 'config', 'packages.lock.json'), 'utf-8')).toBe(record);
    expect(existsSync(join(g.home, 'packages', 'cache', 'local', 'folder', '0.2.0', 'package.json'))).toBe(true);
  });

  /** What plain Node (no test runner's resolver) loads from `tree`'s entry: its value, or the error code. */
  const load = (tree: string): string => {
    const run = spawnSync(process.execPath, ['-e', `try { process.stdout.write(String(require(${JSON.stringify(join(tree, 'index.js'))}))) } catch (e) { process.stdout.write(e.code) }`], { encoding: 'utf8', cwd: tree, env: { PATH: process.env.PATH ?? '', NODE_ENV: 'test' } });
    return run.stdout;
  };

  /** A 0.4.2-shaped home: npm installed HOISTED, so `ms` (and its own `tiny`) sit beside the two rows that need it, and a stray package no row needs. */
  function hoisted(opts: { tamper?: boolean; rowInRow?: boolean } = {}) {
    const root = mkdtempSync(join(tmpdir(), 'nrs-hoisted-'));
    dirs.push(root);
    const shared = join(root, 'packages');
    const nm = join(shared, 'node_modules');
    for (const name of ['acme-a', 'acme-b']) {
      put(join(nm, name, 'package.json'), JSON.stringify({ name, version: '1.0.0', main: 'index.js', dependencies: { ms: '^2.0.0' } }));
      put(join(nm, name, 'index.js'), "module.exports = require('ms');");
    }
    put(join(nm, 'ms', 'package.json'), JSON.stringify({ name: 'ms', version: '2.1.3', main: 'index.js', dependencies: { tiny: '1.0.0' } }));
    put(join(nm, 'ms', 'index.js'), "module.exports = 'ms+' + require('tiny');");
    put(join(nm, 'ms', 'cli.js'), "console.log('ms');");
    mkdirSync(join(nm, '.bin'), { recursive: true });
    symlinkSync('../ms/cli.js', join(nm, '.bin', 'ms'));
    symlinkSync('../stray/cli.js', join(nm, '.bin', 'stray'));
    put(join(nm, 'tiny', 'package.json'), JSON.stringify({ name: 'tiny', version: '1.0.0', main: 'index.js' }));
    put(join(nm, 'tiny', 'index.js'), "module.exports = 'tiny';");
    put(join(nm, 'stray', 'package.json'), JSON.stringify({ name: 'stray', version: '0.0.1' }));
    put(join(shared, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: {
      '': { dependencies: { 'acme-a': '1.0.0', 'acme-b': '1.0.0' } },
      'node_modules/acme-a': { version: '1.0.0', dependencies: { ms: '^2.0.0' } },
      'node_modules/acme-b': { version: '1.0.0', dependencies: { ms: '^2.0.0', ...(opts.rowInRow ? { 'acme-a': '1.0.0' } : {}) } },
      'node_modules/ms': { version: '2.1.3', dependencies: { tiny: '1.0.0' } },
      'node_modules/tiny': { version: '1.0.0' },
      'node_modules/stray': { version: '0.0.1' },
    } }));
    const dependenciesHash = dependenciesHashOf(shared, ['acme-a', 'acme-b'], new Map()).hash;
    if (opts.tamper) put(join(nm, 'tiny', 'index.js'), "module.exports = 'changed';");
    const row = (name: string) => ({ name, kind: 'code', scope: { level: 'platform' }, source: { source: 'npm', package: name }, origin: 'npm', pin: { version: '1.0.0', integrity }, contentHash: v2Hash(join(nm, name)), state: 'installed', ...at });
    put(join(root, 'app', 'config', 'packages.lock.json'), JSON.stringify({ version: 2, dependenciesHash, packages: [row('acme-a'), row('acme-b')] }));
    return { home: root, appRoot: join(root, 'app'), projectsRoot: join(root, 'projects'), log: () => {} };
  }

  it('a 0.4.2 home installed hoisted: each row takes every dependency the old lock resolves for it into its own folder (a shared one into both), and resolves it after the move — the tree moved alone does not', async () => {
    const f = hoisted();
    // Paired control — what the step did before it carried anything: the row's tree alone cannot reach `ms`.
    const alone = join(mkdtempSync(join(tmpdir(), 'nrs-alone-')), 'acme-a');
    dirs.push(join(alone, '..'));
    cpSync(join(f.home, 'packages', 'node_modules', 'acme-a'), alone, { recursive: true });
    expect(load(alone)).toBe('MODULE_NOT_FOUND');

    const plan = await upgrade.dryRun(f);
    expect(plan.blockers?.lines).toEqual([]);
    expect(plan.summary).toEqual(expect.arrayContaining([
      'acme-a@npm takes its shared dependencies along: ms, tiny',
      'acme-b@npm takes its shared dependencies along: ms, tiny',
      'no row needs stray in packages/node_modules — removed with it',
    ]));
    expect(plan.summary.filter((line) => line.includes('as its own copy'))).toEqual([]);
    await upgrade.apply(f);
    const parsed = parseInstallRecordFile(readFileSync(join(f.appRoot, 'config', 'packages.lock.json'), 'utf-8'), new Set());
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    for (const name of ['acme-a', 'acme-b']) {
      const tree = join(f.home, 'packages', 'cache', 'npm', name, '1.0.0');
      expect(load(tree)).toBe('ms+tiny');
      // A carried dependency's command link comes along; a link into a package no row carries does not.
      expect(readlinkSync(join(tree, 'node_modules', '.bin', 'ms'))).toBe('../ms/cli.js');
      expect(existsSync(join(tree, 'node_modules', '.bin', 'ms'))).toBe(true);
      expect(readdirSync(join(tree, 'node_modules', '.bin'))).toEqual(['ms']);
      expect(parsed.file.packages.find((r) => r.name === name)?.contentHash).toBe(packageContentHash(tree));
    }
    expect(existsSync(join(f.home, 'packages', 'node_modules'))).toBe(false);
    expect(existsSync(join(f.home, 'packages', 'cache', '.single-path'))).toBe(false);
  });

  it('a row that needs another code row: the dry run names the second copy on its own line', async () => {
    const plan = await upgrade.dryRun(hoisted({ rowInRow: true }));
    expect(plan.summary.filter((line) => line.includes('as its own copy'))).toEqual(['acme-b@npm takes the code package acme-a along as its own copy — acme-a then runs twice, once from its own folder']);
  });

  it('blocks, before anything moves, on hoisted dependencies whose bytes are no longer the approved ones', async () => {
    const f = hoisted({ tamper: true });
    expect((await upgrade.dryRun(f)).blockers?.lines).toEqual(["packages/node_modules · the shared dependencies ms, tiny are no longer the approved ones (the record's dependenciesHash)"]);
    await expect(upgrade.apply(f)).rejects.toThrow(/no longer the approved ones/);
    expect(existsSync(join(f.home, 'packages', 'cache'))).toBe(false);
  });

  /** The first step of the chain, outside any container (its bind check is its own row). */
  const firstStep = createRuntimePackagesUpgrade({ inContainer: () => false, mountinfo: () => '' });

  /** Every file under `root` with its bytes. */
  const bytes = (root: string): Map<string, string> => {
    const out = new Map<string, string>();
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const abs = join(dir, name);
        if (lstatSync(abs).isDirectory()) walk(abs);
        else out.set(abs, readFileSync(abs, 'utf-8'));
      }
    };
    walk(root);
    return out;
  };

  /**
   * A home as 0.4.2 left it: no record, the npm project in `app/packages` (installed hoisted: `ms` beside the
   * registry row that needs it, an uploaded row from `tarballs/`). `clash`: the row also holds its own `tiny`
   * while the shared `ms` needs the shared one; `resumed`: a first step stopped after it began, and a stray
   * folder already sits where the registry row goes.
   */
  function appPackages(opts: { clash?: boolean; resumed?: boolean } = {}) {
    const root = mkdtempSync(join(tmpdir(), 'nrs-app-packages-'));
    dirs.push(root);
    const app = join(root, 'app', 'packages');
    put(join(app, 'package.json'), JSON.stringify({ name: 'neuralis-platform-packages', private: true, dependencies: { 'acme-a': '1.0.0', up: 'file:tarballs/up-1.0.0.tgz' } }));
    put(join(app, 'node_modules', 'acme-a', 'package.json'), JSON.stringify({ name: 'acme-a', version: '1.0.0', dependencies: { ms: '2.1.3' } }));
    put(join(app, 'node_modules', 'ms', 'package.json'), JSON.stringify({ name: 'ms', version: '2.1.3', dependencies: { tiny: '1.0.0' } }));
    put(join(app, 'node_modules', 'tiny', 'package.json'), JSON.stringify({ name: 'tiny', version: '1.0.0' }));
    put(join(app, 'node_modules', 'up', 'package.json'), JSON.stringify({ name: 'up', version: '1.0.0' }));
    put(join(app, 'tarballs', 'up-1.0.0.tgz'), 'tgz');
    if (opts.clash) put(join(app, 'node_modules', 'acme-a', 'node_modules', 'tiny', 'package.json'), JSON.stringify({ name: 'tiny', version: '2.0.0' }));
    put(join(app, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: {
      '': { dependencies: { 'acme-a': '1.0.0', up: 'file:tarballs/up-1.0.0.tgz' } },
      'node_modules/acme-a': { version: '1.0.0', integrity, dependencies: { ms: '2.1.3' } },
      ...(opts.clash ? { 'node_modules/acme-a/node_modules/tiny': { version: '2.0.0', integrity } } : {}),
      'node_modules/ms': { version: '2.1.3', integrity, dependencies: { tiny: '1.0.0' } },
      'node_modules/tiny': { version: '1.0.0', integrity },
      'node_modules/up': { version: '1.0.0', resolved: 'file:tarballs/up-1.0.0.tgz', integrity },
    } }));
    if (opts.resumed) {
      put(join(root, 'packages', '.moving-from-app-packages'), 'runtime-packages-1-root\n');
      put(join(root, 'packages', 'cache', 'npm', 'acme-a', '1.0.0', 'other.js'), 'not this package');
    }
    return { home: root, appRoot: join(root, 'app'), projectsRoot: join(root, 'projects'), log: () => {} };
  }

  it('a 0.4.2 home (no record yet, the packages in app/packages): the dry run plans from the first step\'s rows — each move by name, what it takes along — and names the moves the step makes once the record exists', async () => {
    const f = appPackages();
    const before = bytes(f.home);
    expect((await firstStep.dryRun(f)).blockers).toBeUndefined();
    const plan = await upgrade.dryRun(f);
    expect(plan.blockers?.lines).toEqual([]);
    expect(plan.summary).toEqual([
      'code packages: 2 moves to packages/cache once runtime-packages-1-root has recorded them (each hash is checked when this step applies)',
      'runtime packages: acme-a@npm → packages/cache/npm/acme-a/1.0.0',
      'runtime packages: up@local → packages/cache/local/up/1.0.0',
      'acme-a@npm takes its shared dependencies along: ms, tiny',
      'removes packages/package.json, package-lock.json, tarballs/ (1 file), node_modules/',
    ]);
    expect(bytes(f.home)).toEqual(before);
    // Paired control: the first step applied, the record exists — the plan this step makes then has the same moves.
    await firstStep.apply(f);
    const recorded = await upgrade.dryRun(f);
    expect(recorded.blockers?.lines).toEqual([]);
    expect(recorded.files.filter((file) => file.startsWith('packages/cache/'))).toEqual(plan.files.filter((file) => file.startsWith('packages/cache/')));
    expect(recorded.summary.slice(1)).toEqual([plan.summary[3], plan.summary[4]]);
  });

  it('blocks in the dry run, before the first step moved anything, on a hoisted dependency the row holds a different copy of', async () => {
    const f = appPackages({ clash: true });
    const before = bytes(f.home);
    expect((await firstStep.dryRun(f)).blockers).toBeUndefined();
    expect((await upgrade.dryRun(f)).blockers?.lines).toEqual([
      'acme-a@npm · it needs the shared tiny and holds a different copy of it in its own folder (app/packages/node_modules/acme-a/node_modules/tiny)',
    ]);
    expect(bytes(f.home)).toEqual(before);
  });

  it('blocks in the dry run on a target folder that already holds other files (a first step resumed: its own target check passes)', async () => {
    const f = appPackages({ resumed: true });
    expect((await firstStep.dryRun(f)).blockers).toBeUndefined();
    expect((await upgrade.dryRun(f)).blockers?.lines).toEqual(['acme-a@npm · packages/cache/npm/acme-a/1.0.0 already holds other files']);
  });
});
