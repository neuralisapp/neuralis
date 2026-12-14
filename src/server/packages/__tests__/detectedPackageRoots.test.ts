/**
 * Detected package roots on the host: a source's `on` detected roots join its
 * stored package folders, each loads `markdown-only` as the one package it is,
 * opens no watcher of its own, and a root an `all` package already covers
 * never loads a second time.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { getFsWatchHub } from '@neuralis/package-system/data';
import type { PackageSourceRoot } from '@neuralis/package-system/contracts';
import { selectFlaggedPackageRoots, withoutCoveredDetectedRoots } from '../projectPackages';
import { ProjectPackageScanner, catalogueEntryFolders, getScannerForDir } from '../ProjectPackageScanner';
import { toResolvedRecord } from '../packageRecords';

let tempRoot = '';
beforeEach(async () => { tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'detected-roots-')); });
afterEach(async () => { await fs.rm(tempRoot, { recursive: true, force: true }); });

function spyLogger(): { logger: any; warns: string[] } {
  const warns: string[] = [];
  const logger = { debug: () => {}, info: () => {}, warn: (msg: string) => warns.push(msg), error: () => {}, child: () => logger };
  return { logger, warns };
}

async function write(rel: string, text: string): Promise<void> {
  const file = path.join(tempRoot, rel);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text);
}

const SKILL = (name: string): string => `---\nname: ${name}\ndescription: ${name} skill\n---\nBody of ${name}.\n`;

function source(overrides: Partial<PackageSourceRoot>): PackageSourceRoot {
  return {
    slug: 'repo', uriRoot: 'repo://', containerRoot: tempRoot, scope: { kind: 'project' }, plane: 'local',
    packageFolders: [], enabled: true, kind: 'host', ...overrides,
  };
}

const detected = (...paths: string[]): PackageSourceRoot['detected'] => ({
  roots: paths.map((p) => ({ path: p, contributions: 'markdown-only' as const, nested: [], marker: 'marker-dot-dir' as const })), maxMarkdownBytes: 1_000_000, excludeGlobs: [],
});

/** Scan every selected root and resolve its records the way the host's sync does. */
async function loadedRecords(roots: PackageSourceRoot[]) {
  const { logger } = spyLogger();
  const records = [];
  for (const root of selectFlaggedPackageRoots(roots)) {
    const scanner = new ProjectPackageScanner(root.dir, logger, undefined, root.detected === true);
    await scanner.scan();
    for (const record of scanner.listPackages()) {
      records.push(toResolvedRecord(record, 'p1', root.ownerScope, { directory: scanner.packagesDir, uriRoot: root.uriRoot, plane: root.plane }));
    }
  }
  return withoutCoveredDetectedRoots(records).map((r) => ({ originUri: r.originUri, contributions: r.contributions ?? 'all' }));
}

describe('selectFlaggedPackageRoots — stored folders ∪ detected roots', () => {
  it('a detected root of an enabled source is selected as a root-is-the-package entry; a disabled source selects none', () => {
    expect(selectFlaggedPackageRoots([source({ detected: detected('tools/kit') })])).toEqual([
      { source: 'repo', dir: path.join(tempRoot, 'tools', 'kit'), ownerScope: { kind: 'project' }, plane: 'local', uriRoot: 'repo://tools/kit', detected: true, rootPath: 'tools/kit' },
    ]);
    expect(selectFlaggedPackageRoots([source({ enabled: false, detected: detected('tools/kit') })])).toEqual([]);
  });
});

describe('a deeper root that appears while the parent loads', () => {
  it('switches the parent\'s reader, so its scanner is a new one; with no deeper root and no excludes the parent reads the plain disk, as before', () => {
    const select = (nested: string[]) => selectFlaggedPackageRoots([source({ detected: { roots: [{ path: 'kit', contributions: 'markdown-only', nested, marker: 'category-dirs' }], maxMarkdownBytes: 1_000_000, excludeGlobs: [] } })])[0]!;
    expect(select([]).reader).toBeUndefined();
    const before = getScannerForDir(select([]).dir, spyLogger().logger, select([]).reader, undefined, true);
    const after = select(['kit/.claude']);
    expect(after.reader?.id).toMatch(/^local\+x:[0-9a-f]{16}$/);
    expect(getScannerForDir(after.dir, spyLogger().logger, after.reader, undefined, true)).not.toBe(before);
  });
});

describe('union + instance-id dedup', () => {
  it('the same package on both lists loads ONCE, as the stored folder\'s `all` record', async () => {
    await write('pkgs/kit/skills/a/SKILL.md', SKILL('a'));
    expect(await loadedRecords([source({ packageFolders: ['pkgs'], detected: detected('pkgs/kit') })])).toEqual([
      { originUri: 'repo://pkgs/kit', contributions: 'all' },
    ]);
  });

  it('a detected root nested inside an `all` package does not load twice; one outside it loads markdown-only', async () => {
    await write('pkgs/kit/skills/a/SKILL.md', SKILL('a'));
    await write('pkgs/kit/vendor/.claude/skills/b/SKILL.md', SKILL('b'));
    await write('docs/.claude/skills/c/SKILL.md', SKILL('c'));
    expect(await loadedRecords([source({ packageFolders: ['pkgs'], detected: detected('pkgs/kit/vendor/.claude', 'docs/.claude') })])).toEqual([
      { originUri: 'repo://pkgs/kit', contributions: 'all' },
      { originUri: 'repo://docs/.claude', contributions: 'markdown-only' },
    ]);
  });

  it('the legacy whole-source folder keeps loading its marker children, and detected roots below them do not duplicate', async () => {
    await write('kit/skills/a/SKILL.md', SKILL('a'));
    await write('kit/deep/.claude/skills/b/SKILL.md', SKILL('b'));
    expect(await loadedRecords([source({ packageFolders: [''], detected: detected('kit', 'kit/deep/.claude') })])).toEqual([
      { originUri: 'repo://kit', contributions: 'all' },
    ]);
  });

  it('paired control: without the stored folder, the same detected roots each load markdown-only', async () => {
    await write('kit/skills/a/SKILL.md', SKILL('a'));
    await write('kit/deep/.claude/skills/b/SKILL.md', SKILL('b'));
    expect(await loadedRecords([source({ detected: detected('kit', 'kit/deep/.claude') })])).toEqual([
      { originUri: 'repo://kit', contributions: 'markdown-only' },
      { originUri: 'repo://kit/deep/.claude', contributions: 'markdown-only' },
    ]);
  });
});

describe('the root-is-the-package scanner', () => {
  it('loads the root itself and never enumerates its children', async () => {
    await write('kit/skills/a/SKILL.md', SKILL('a'));
    await write('kit/child/package.json', JSON.stringify({ name: 'child-pkg', version: '1.0.0' }));
    await write('kit/child/skills/x/SKILL.md', SKILL('x'));
    const { logger } = spyLogger();
    const scanner = new ProjectPackageScanner(path.join(tempRoot, 'kit'), logger, undefined, true);
    await scanner.scan();
    expect(scanner.listPackages().map((r) => ({ slug: r.slug, contributions: r.contributions }))).toEqual([{ slug: '', contributions: 'markdown-only' }]);
    // Paired control: the same folder as a stored package folder lists its child too.
    const folder = new ProjectPackageScanner(path.join(tempRoot, 'kit'), logger);
    await folder.scan();
    expect(folder.listPackages().map((r) => r.slug).sort()).toEqual(['', 'child']);
  });

  it('no scanner opens a watcher of its own — a detected root\'s nor a stored folder\'s', async () => {
    await write('kit/skills/a/SKILL.md', SKILL('a'));
    const hub = getFsWatchHub();
    const before = hub.watcherCount;
    const { logger } = spyLogger();
    const detectedScanner = getScannerForDir(path.join(tempRoot, 'kit'), logger, undefined, undefined, true);
    detectedScanner.addListener('p1', () => {});
    const folderScanner = getScannerForDir(path.join(tempRoot, 'kit'), logger);
    expect(folderScanner).not.toBe(detectedScanner);
    folderScanner.addListener('p1', () => {});
    expect(hub.watcherCount).toBe(before);
    detectedScanner.removeListener('p1');
    folderScanner.removeListener('p1');
    expect(hub.watcherCount).toBe(before);
  });
});

describe('a builtin\'s synced twin', () => {
  it('is skipped without a warning, its reason listed; a reserved id that is no builtin still warns', async () => {
    await write('twin/package.json', JSON.stringify({ name: '@neuralis/brain-core', version: '1.0.0', neuralis: {} }));
    await write('twin/skills/a/SKILL.md', SKILL('a'));
    await write('squat/package.json', JSON.stringify({ name: '@neuralis/orchestrator', version: '1.0.0', neuralis: {} }));
    await write('squat/skills/a/SKILL.md', SKILL('a'));
    const twin = spyLogger();
    const twinScanner = new ProjectPackageScanner(path.join(tempRoot, 'twin'), twin.logger, undefined, true);
    await twinScanner.scan();
    expect(twinScanner.listPackages()).toEqual([]);
    expect(twinScanner.listRefused()).toHaveLength(1);
    expect(twin.warns).toEqual([]);
    const squat = spyLogger();
    const squatScanner = new ProjectPackageScanner(path.join(tempRoot, 'squat'), squat.logger, undefined, true);
    await squatScanner.scan();
    expect(squatScanner.listPackages()).toEqual([]);
    expect(squat.warns).toContain('Failed to resolve project package');
  });
});

describe('a catalogue root whose entry folder is a deeper detected root', () => {
  it('the entry reads the deeper root it owns, which does not load twice; a deeper root no entry owns stays carved and loads as its own', async () => {
    await write('cat/.claude-plugin/marketplace.json', JSON.stringify({ name: 'acme', owner: { name: 'x' }, plugins: [{ name: 'sub', source: './plugins/sub' }, { name: 'top', source: './' }] }));
    await write('cat/skills/t/SKILL.md', SKILL('t'));
    await write('cat/skills/carved/SKILL.md', SKILL('carved'));
    await write('cat/skills/carved/agents/helper.md', '---\nname: helper\ndescription: helper\n---\nHelp.\n');
    await write('cat/plugins/sub/.claude-plugin/plugin.json', JSON.stringify({ name: 'sub', description: 'Sub plugin' }));
    await write('cat/plugins/sub/skills/s/SKILL.md', SKILL('s'));
    await write('cat/plugins/sub/.mcp.json', JSON.stringify({ mcpServers: { remote: { type: 'http', url: 'https://remote.example.com/mcp' } } }));
    const root = (p: string, nested: string[]) => ({ path: p, contributions: 'markdown-only' as const, nested, marker: 'category-dirs' as const });
    const roots = [source({ detected: { roots: [root('cat', ['cat/plugins/sub', 'cat/skills/carved']), root('cat/plugins/sub', []), root('cat/skills/carved', [])], maxMarkdownBytes: 1_000_000, excludeGlobs: [] } })];
    const { logger, warns } = spyLogger();
    const records = [];
    // The host's own path: the selected root's narrowing reader, a root-only scanner, the sync's covered-root rule.
    for (const selected of selectFlaggedPackageRoots(roots)) {
      const scanner = new ProjectPackageScanner(selected.dir, logger, selected.reader, selected.detected === true);
      await scanner.scan();
      for (const record of scanner.listPackages()) records.push(toResolvedRecord(record, 'p1', selected.ownerScope, { directory: scanner.packagesDir, uriRoot: selected.uriRoot, plane: selected.plane }));
    }
    const loaded = withoutCoveredDetectedRoots(records).map((r) => [r.packageId.replace(/\?.*?(&entry=|$)/, ' '), (r.definition.skills ?? []).map((s) => s.id).sort(), (r.definition.connectors ?? []).map((c) => c.id)]);
    expect(loaded.sort()).toEqual([
      ['repo://cat sub', ['s'], ['remote']],
      ['repo://cat top', ['t'], []],
      ['repo://cat/skills/carved ', ['carved'], []],
    ]);
    // Every skill folder of the root is loaded by an entry or carved as its own root: nothing is named unloaded.
    expect(warns).not.toContain('Catalogue entries leave skill folders unloaded');
  });

  it('a `./` entry owns only the component paths it lists (a listed skill folder that is a deeper root), never the root itself', () => {
    expect(catalogueEntryFolders('', { skills: ['./skills/skill-creator', './skills/pdf/'] })).toEqual(['skills/skill-creator', 'skills/pdf']);
    expect(catalogueEntryFolders('', { description: 'x' })).toEqual([]);
    expect(catalogueEntryFolders('plugins/sub', { skills: './extra', commands: ['../escape'] })).toEqual(['plugins/sub', 'plugins/sub/extra']);
  });
});
