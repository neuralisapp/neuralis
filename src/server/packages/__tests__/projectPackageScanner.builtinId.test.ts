/**
 * A package under a builtin's id: a detected root (a synced copy of the
 * builtin's own tree, a usable manifest) is that builtin, skipped with its reason listed; a `_packages/`
 * drop or a package folder under the same id is REFUSED and says so.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

vi.mock('../../host/builtinSlots', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../host/builtinSlots')>()),
  BUILTIN_PACKAGE_IDS: new Set(['@neuralis/brain-core', 'neuralis']),
}));

import { ProjectPackageScanner } from '../ProjectPackageScanner';

let dir = '';
const warns: Array<{ msg: string; meta: unknown }> = [];
const logger = { debug: () => {}, info: () => {}, error: () => {}, warn: (msg: string, meta: unknown) => { warns.push({ msg, meta }); }, child: () => logger } as never;

beforeEach(async () => {
  warns.length = 0;
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'builtin-id-'));
  const pkg = path.join(dir, 'brain');
  await fs.mkdir(path.join(pkg, 'skills', 'a'), { recursive: true });
  await fs.writeFile(path.join(pkg, 'package.json'), JSON.stringify({ name: '@neuralis/brain-core', version: '1.0.0', neuralis: { id: '@neuralis/brain-core', name: 'Brain' } }));
  await fs.writeFile(path.join(pkg, 'skills', 'a', 'SKILL.md'), '---\nname: a\ndescription: a\n---\nbody\n');
});
afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }); });

describe('a package under a builtin id', () => {
  it('a package folder scan refuses it with a warning — never a silent skip', async () => {
    const scanner = new ProjectPackageScanner(dir, logger);
    expect(await scanner.scan()).toBe(0);
    expect(warns.map((w) => w.msg)).toContain('Failed to resolve project package');
  });

  it('paired control: the same tree as a detected root is the builtin itself — skipped, no warning', async () => {
    const scanner = new ProjectPackageScanner(path.join(dir, 'brain'), logger, undefined, true);
    expect(await scanner.scan()).toBe(0);
    expect(warns).toEqual([]);
  });
});

/** A device-style reader over `base`: its `/x` is `base/x`; `inFlight` records which package folders a call is in at once. */
function deviceReader(base: string, packagesDir: string, overlaps?: Set<string>): import('@neuralis/package-system/contracts').PackageReader {
  const live = new Map<string, number>();
  const at = (p: string): string => path.join(base, p);
  const track = async <T>(p: string, run: () => Promise<T>): Promise<T> => {
    const child = path.relative(packagesDir, p).split(path.sep)[0] ?? '';
    live.set(child, (live.get(child) ?? 0) + 1);
    if (overlaps && child && [...live].some(([other, n]) => other && other !== child && n > 0)) overlaps.add(child);
    try { await new Promise((r) => setTimeout(r, 2)); return await run(); } finally { live.set(child, (live.get(child) ?? 1) - 1); }
  };
  return {
    id: `device:test:${packagesDir}`, transport: 'device',
    readText: (p) => track(p, () => fs.readFile(at(p), 'utf-8')),
    list: (p) => track(p, async () => (await fs.readdir(at(p), { withFileTypes: true })).map((e) => ({ name: e.name, isDirectory: e.isDirectory(), isFile: e.isFile() }))),
    stat: (p) => track(p, async () => { try { return { isDirectory: (await fs.stat(at(p))).isDirectory() }; } catch { return null; } }),
  };
}

describe('a detected root is named for where it sits, not for a plain package.json', () => {
  beforeEach(async () => {
    await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'neuralis', private: true }));
    await fs.writeFile(path.join(dir, 'CLAUDE.md'), '# Project rules\n');
  });

  it('a source root whose plain package.json carries a builtin name loads as ONE package under the source slug', async () => {
    const scanner = new ProjectPackageScanner(dir, logger, undefined, true);
    expect(await scanner.scan()).toBe(1);
    expect(scanner.listPackages({ source: 'repo', atSourceRoot: true }).map((r) => [r.packageId, r.definition.id])).toEqual([['repo', 'repo']]);
    expect(warns).toEqual([]);
  });

  it('a deep `Neuralis/` folder under a wider source loads as `neuralis.<slug>` — never "id is reserved"', async () => {
    const deep = path.join(dir, 'Neuralis');
    await fs.mkdir(deep);
    await fs.writeFile(path.join(deep, 'package.json'), JSON.stringify({ name: 'neuralis-monorepo' }));
    await fs.writeFile(path.join(deep, 'CLAUDE.md'), '# rules\n');
    const scanner = new ProjectPackageScanner(deep, logger, undefined, true);
    expect(await scanner.scan()).toBe(1);
    expect(scanner.listPackages({ source: 'projects', atSourceRoot: false }).map((r) => r.packageId)).toEqual(['neuralis.projects']);
    expect(JSON.stringify(warns)).not.toContain('reserved');
  });

  it('paired control: a USABLE builtin manifest is skipped, and its reason is on the refusal list', async () => {
    const scanner = new ProjectPackageScanner(path.join(dir, 'brain'), logger, undefined, true);
    expect(await scanner.scan()).toBe(0);
    expect(scanner.listRefused().map((r) => r.reason)).toEqual([expect.stringContaining('@neuralis/brain-core')]);
    expect(scanner.listRefused()[0]!.reason).not.toContain(dir);
  });

  it('two sources on one shared directory name the same root each after their own slug', async () => {
    const scanner = new ProjectPackageScanner(dir, logger, undefined, true);
    await scanner.scan();
    expect(scanner.listPackages({ source: 'repo', atSourceRoot: true })[0]!.packageId).toBe('repo');
    expect(scanner.listPackages({ source: 'mirror', atSourceRoot: true })[0]!.packageId).toBe('mirror');
  });
});

describe('a device folder', () => {
  it('a `/`-rooted source (an empty folder name) is named after the source', async () => {
    await fs.writeFile(path.join(dir, 'CLAUDE.md'), '# rules\n');
    const scanner = new ProjectPackageScanner('/', logger, deviceReader(dir, '/'), true);
    expect(await scanner.scan()).toBe(1);
    expect(scanner.listPackages({ source: 'ubuntu', atSourceRoot: true }).map((r) => r.packageId)).toEqual(['ubuntu']);
  });

  it('its package folders are probed one at a time — never two at once over the link', async () => {
    for (const name of ['a', 'b', 'c']) {
      await fs.mkdir(path.join(dir, 'kits', name, 'skills', 's'), { recursive: true });
      await fs.writeFile(path.join(dir, 'kits', name, 'skills', 's', 'SKILL.md'), '---\nname: s\ndescription: s\n---\nbody\n');
    }
    const overlaps = new Set<string>();
    const scanner = new ProjectPackageScanner('/kits', logger, deviceReader(dir, '/kits', overlaps));
    expect(await scanner.scan()).toBe(3);
    expect([...overlaps]).toEqual([]);
  });
});
