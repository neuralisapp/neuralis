/**
 * `source-zone-packages-v1` as the operator command runs it, over a 0.4.2-shaped
 * home (every kind at its declared version, the source configs at v8): the
 * project package folder's stored record gains `packageFolders: ['']`, and the
 * step must sort after the v8 step. Never the live home: every root is a temp dir.
 */

import { afterAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listDataFormatDeclarations } from '@neuralis/package-system/data';
import { loadUpgradeModules, pendingUpgrades, runUpgrade, UPGRADES_DIR } from '../../upgrade.mts';

const dirs: string[] = [];
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

const RW = { read: true, write: true, exec: false };
const record = (source: string, root: string, extra: Record<string, unknown> = {}) => ({
  source,
  scope: { kind: 'project' },
  connection: { kind: 'host', config: { root } },
  permissions: { default: RW, paths: [] },
  createdBy: 'u1',
  formatVersion: 8,
  ...extra,
});

/** A 0.4.2-shaped home: the ledger at every declared version except `brain-core/source-config` (v8). */
async function home042() {
  await loadUpgradeModules(UPGRADES_DIR); // the modules' graphs declare their kinds
  const root = mkdtempSync(join(tmpdir(), 'nrs-zone-packages-'));
  dirs.push(root);
  const roots = { home: root, appRoot: join(root, 'app'), projectsRoot: join(root, 'projects') };
  const dir = join(roots.appRoot, 'config', 'sources', 'main');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'packages.json'), JSON.stringify(record('packages', '_packages'), null, 2));
  writeFileSync(join(dir, 'data.json'), JSON.stringify(record('data', 'data', { packageFolders: ['agent-core/a1'] }), null, 2));
  const other = join(roots.appRoot, 'config', 'sources', 'side');
  mkdirSync(other, { recursive: true });
  writeFileSync(join(other, 'packages.json'), JSON.stringify(record('packages', 'elsewhere', { packageFolders: ['kit'] }), null, 2));
  const ledger = Object.fromEntries(listDataFormatDeclarations().map((decl) => [decl.kind, { version: decl.kind === 'brain-core/source-config' ? 8 : decl.version, raisedAt: 'x' }]));
  writeFileSync(join(roots.appRoot, 'config', 'data-formats.json'), JSON.stringify(ledger));
  const read = (project: string, name: string) => JSON.parse(readFileSync(join(roots.appRoot, 'config', 'sources', project, name), 'utf8')) as Record<string, unknown>;
  const logs: string[] = [];
  const run = (apply: boolean, modulesDir = UPGRADES_DIR) => runUpgrade({ apply, modulesDir, roots, offline: async () => ({ offline: true }), log: (line) => logs.push(line), appRuns: 'docker' });
  return { roots, read, run, logs };
}

describe('source-zone-packages-v1 — the project package folder is an ordinary package folder', { timeout: 60_000 }, () => {
  it('sorts after source-zone-merge-v1, raises source-config to v9, and is the one step a 0.4.2 home is behind on', async () => {
    const modules = await loadUpgradeModules(UPGRADES_DIR);
    const files = modules.map(({ file }) => file);
    expect(files.indexOf('source-zone-packages-v1.mts')).toBeGreaterThan(files.indexOf('source-zone-merge-v1.mts'));
    expect(modules.find(({ file }) => file === 'source-zone-packages-v1.mts')!.module.kinds).toEqual([{ kind: 'brain-core/source-config', to: 9 }]);
    const h = await home042();
    expect(await pendingUpgrades(UPGRADES_DIR, h.roots.appRoot)).toEqual(['source-zone-packages-v1: brain-core/source-config → v9']);
  });

  it('without the step the stored record loads nothing; the dry run writes nothing; apply writes the row once', async () => {
    const h = await home042();
    // Before: the record a 0.4.2 home holds carries no package folder — the drop loads only after the step.
    expect(h.read('main', 'packages.json').packageFolders).toBeUndefined();
    const file = join(h.roots.appRoot, 'config', 'sources', 'main', 'packages.json');
    const mtime = statSync(file).mtimeMs;
    await h.run(false);
    expect(statSync(file).mtimeMs).toBe(mtime);
    expect(h.logs.join('\n')).toContain('project package folders: 1 load the whole of _packages/; 1 on another root listed untouched; already v9 0');

    expect(await h.run(true)).toMatchObject({ applied: true });
    expect(h.read('main', 'packages.json')).toEqual({ ...record('packages', '_packages'), packageFolders: [''], formatVersion: 9 });
    expect(h.read('main', 'data.json')).toEqual({ ...record('data', 'data', { packageFolders: ['agent-core/a1'] }), formatVersion: 9 });
    expect(h.read('side', 'packages.json')).toEqual({ ...record('packages', 'elsewhere', { packageFolders: ['kit'] }), formatVersion: 9 });
    expect(await pendingUpgrades(UPGRADES_DIR, h.roots.appRoot)).toEqual([]);
    expect(await h.run(true)).toMatchObject({ applied: false });
  });

  it('control: the same modules with this step sorted BEFORE the v8 step are refused by name', async () => {
    const h = await home042();
    const reordered = join(h.roots.home, 'upgrades');
    mkdirSync(reordered);
    for (const name of readdirSync(UPGRADES_DIR).filter((entry) => entry.endsWith('.mts'))) {
      const as = name === 'source-zone-packages-v1.mts' ? 'source-zone-a-packages-v1.mts' : name;
      writeFileSync(join(reordered, as), `export { default } from ${JSON.stringify(join(UPGRADES_DIR, name))};\n`);
    }
    await expect(pendingUpgrades(reordered, h.roots.appRoot)).rejects.toThrow(/brain-core\/source-config: its upgrade chain .* must run in that order, but the module files sort differently/);
    await expect(pendingUpgrades(UPGRADES_DIR, h.roots.appRoot)).resolves.toHaveLength(1);
  });
});
