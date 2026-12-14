/**
 * Discovery + trust unit tests for the scope-agnostic builtin-class loading
 * (crystalline-lagoon). Covers verification items #1 (discovery), #2 (trust)
 * and #8 (R2 ordering: exclusion BEFORE trust-overwrite).
 */

import { describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { selectBuiltinPackageIds, assignBuiltinProvenance, builtinDependencyLines, codeReachOf, codeReachOfRows, discoverBuiltinRoots, isLoadableRuntimeRow, resolveHostRoot, runtimeRowOf, HOST_ROOT, type DepManifest } from '../builtinSlots';
import { installScopeKey, type InstallRecord, type PackageDefinition } from '@neuralis/package-system/contracts';

const FIXTURE_DEPS: Record<string, string> = {
  '@acme/demo': 'file:/somewhere/acme-demo',
  '@acme/refonly': '^1.0.0',
  '@acme/contract-example': '^1.0.0',
  '@neuralis/agent-core': 'workspace:*',
  '@neuralis/package-system': 'workspace:*',
  '@neuralis/example-builtin': 'workspace:*',
  zod: '^3.0.0',
  react: '^19.0.0',
  'not-installed': '^1.0.0',
};

const FIXTURE_MANIFESTS: Record<string, DepManifest | undefined> = {
  '@acme/demo': { neuralis: { id: '@acme/demo' } },
  '@acme/refonly': { neuralis: { id: '@acme/refonly', referenceOnly: true } },
  // The example-builtin shape from a foreign scope: carries a block with
  // a deliberate trusted+embedded combination — must be excludable via
  // referenceOnly, never silently promoted.
  '@acme/contract-example': {
    neuralis: { id: '@acme/contract-example', referenceOnly: true, access: { trust: 'trusted' } },
  },
  '@neuralis/agent-core': { neuralis: { id: '@neuralis/agent-core' } },
  // package-system has NO neuralis block in reality — signal #2 excludes it
  // even without the explicit reference-only set.
  '@neuralis/package-system': {},
  '@neuralis/example-builtin': { neuralis: { id: '@neuralis/example-builtin' } },
  zod: {},
  react: {},
  'not-installed': undefined, // resolution failure
};

const readFixtureManifest = (name: string): DepManifest | undefined => FIXTURE_MANIFESTS[name];

describe('selectBuiltinPackageIds (discovery signal)', () => {
  it('includes any-scope deps that carry a neuralis block', () => {
    const ids = selectBuiltinPackageIds(FIXTURE_DEPS, readFixtureManifest);
    expect(ids).toContain('@acme/demo');
    expect(ids).toContain('@neuralis/agent-core');
  });

  it('excludes plain npm deps without a neuralis block', () => {
    const ids = selectBuiltinPackageIds(FIXTURE_DEPS, readFixtureManifest);
    expect(ids).not.toContain('zod');
    expect(ids).not.toContain('react');
  });

  it('excludes unresolvable deps without throwing', () => {
    const ids = selectBuiltinPackageIds(FIXTURE_DEPS, readFixtureManifest);
    expect(ids).not.toContain('not-installed');
  });

  it('honors the scope-agnostic neuralis.referenceOnly opt-out', () => {
    const ids = selectBuiltinPackageIds(FIXTURE_DEPS, readFixtureManifest);
    expect(ids).not.toContain('@acme/refonly');
  });

  it('R2: a reference-only trusted+embedded package is excluded BEFORE any trust assignment', () => {
    // Discovery must never surface it — bootstrap's native overwrite only
    // runs on discovery output, so exclusion here IS the ordering guarantee.
    const ids = selectBuiltinPackageIds(FIXTURE_DEPS, readFixtureManifest);
    expect(ids).not.toContain('@acme/contract-example');
  });

  it('R2: the explicit REFERENCE_ONLY set excludes the platform reference packages even when they carry a block', () => {
    const ids = selectBuiltinPackageIds(FIXTURE_DEPS, readFixtureManifest);
    // example-builtin carries a block in this fixture (as in reality) —
    // the belt-and-suspenders set must still exclude it.
    expect(ids).not.toContain('@neuralis/example-builtin');
    expect(ids).not.toContain('@neuralis/package-system');
  });

  it('returns a sorted, deterministic list', () => {
    const ids = selectBuiltinPackageIds(FIXTURE_DEPS, readFixtureManifest);
    expect(ids).toEqual([...ids].sort());
  });

  it('the load-bearing comment on REFERENCE_ONLY_PACKAGE_IDS is present (R2 guard)', () => {
    const source = readFileSync(new URL('../builtinSlots.ts', import.meta.url), 'utf-8');
    expect(source).toMatch(/LOAD-BEARING \(R2\)/);
  });
});

describe('the host root — the code that runs, whatever the working directory', () => {
  it('the host package that holds this module, from any folder the command was typed in', () => {
    const moduleFile = join('/opt', 'host', 'src', 'server', 'host', 'builtinSlots.ts');
    expect(resolveHostRoot(join('/home', 'op', 'elsewhere'), moduleFile)).toBe(resolve('/opt', 'host'));
    expect(resolveHostRoot(join('/opt', 'host', 'scripts'), moduleFile)).toBe(resolve('/opt', 'host'));
    expect(HOST_ROOT).toBe(resolve(__dirname, '..', '..', '..', '..'));
  });

  it('the built server in `_runtime/` anchors one level up; a `_runtime` with no host package above is no exception', () => {
    const root = mkdtempSync(join(tmpdir(), 'nrs-host-root-'));
    try {
      mkdirSync(join(root, 'host', '_runtime'), { recursive: true });
      writeFileSync(join(root, 'host', 'package.json'), '{"name":"neuralis"}');
      // The flattened chunks' `import.meta.url`: a path no file is at.
      const moved = join(root, 'host', 'neuralis', 'src', 'server', 'host', 'builtinSlots.ts');
      expect(resolveHostRoot(join(root, 'host', '_runtime'), moved)).toBe(join(root, 'host'));
      mkdirSync(join(root, 'bare', '_runtime'), { recursive: true });
      expect(resolveHostRoot(join(root, 'bare', '_runtime'), join(root, 'src', 'server', 'host', 'builtinSlots.ts'))).toBe(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('builtinDependencyLines (which manifest lines discovery reads)', () => {
  const hostPackage = { dependencies: { '@neuralis/agent-core': '0.2.0', '@neuralis/brain-core': '0.2.0', zod: '^3.0.0' } };
  const unreachable = (): never => { throw new Error('the host package must not be read for the host manifest itself'); };

  it('the host manifest itself is read as it is (the image, the clone, the monorepo)', () => {
    const own = { dependencies: { '@neuralis/agent-core': 'workspace:*', '@acme/demo': 'file:/x' } };
    expect(builtinDependencyLines(own, unreachable)).toEqual(own.dependencies);
    expect(builtinDependencyLines({}, unreachable)).toEqual({});
  });

  it('an npm install folder reads the host package lines plus its own, never the host line — the derived image manifest', () => {
    const folder = { dependencies: { neuralis: '0.2.0', '@acme/demo': '1.0.0' } };
    const lines = builtinDependencyLines(folder, () => hostPackage);
    expect(lines).toEqual({ ...hostPackage.dependencies, '@acme/demo': '1.0.0' });
    expect(selectBuiltinPackageIds(lines, readFixtureManifest)).toEqual(['@acme/demo', '@neuralis/agent-core']);
  });
});

describe('assignBuiltinProvenance (host-assigned native)', () => {
  it('overwrites a missing self-declaration to native', () => {
    const def = { id: '@acme/demo', name: 'Acme Demo' } as PackageDefinition;
    expect(assignBuiltinProvenance(def).access?.trust).toBe('native');
  });

  it('overwrites a weaker self-declaration (source-based authorization)', () => {
    const def = {
      id: '@acme/demo',
      name: 'Acme Demo',
      access: { trust: 'untrusted', externalPolicy: 'oauth-only' },
    } as PackageDefinition;
    const assigned = assignBuiltinProvenance(def);
    expect(assigned.access?.trust).toBe('native');
    // Other access fields survive the overwrite.
    expect(assigned.access?.externalPolicy).toBe('oauth-only');
  });

  it('stamps source.kind neuralis on a manifest that declares none — the record lane needs no field', () => {
    const def = { id: '@acme/demo', name: 'Acme Demo' } as PackageDefinition;
    const assigned = assignBuiltinProvenance(def);
    expect(assigned.source).toEqual({ kind: 'neuralis' });
    expect(assigned.access?.trust).toBe('native');
  });

  it('overwrites a manifest\'s own source, as it overwrites its trust', () => {
    for (const kind of ['npm', 'local-dir'] as const) {
      const assigned = assignBuiltinProvenance({ id: '@acme/demo', name: 'Acme Demo', source: { kind, location: { npm: '@acme/demo' } }, access: { trust: 'untrusted' } } as PackageDefinition);
      expect(assigned.source, kind).toEqual({ kind: 'neuralis' });
      expect(assigned.access?.trust, kind).toBe('native');
    }
  });

  it('does not mutate the input definition', () => {
    const def = { id: '@acme/demo', name: 'Acme Demo', access: { trust: 'untrusted' } } as PackageDefinition;
    assignBuiltinProvenance(def);
    expect(def.access?.trust).toBe('untrusted');
  });
});

describe('discoverBuiltinRoots (host deps ∪ the runtime install record)', () => {
  const manifests: Record<string, DepManifest> = {
    '/host/nm/@neuralis/agent-core/package.json': { neuralis: { id: '@neuralis/agent-core' } },
    '/host/nm/zod/package.json': {},
    '/rec/nm/@acme/late/package.json': { neuralis: { id: '@acme/late' } },
    '/rec/nm/@acme/refonly/package.json': { neuralis: { referenceOnly: true } },
    '/rec/nm/plain/package.json': {},
    '/rec/nm/@neuralis/agent-core/package.json': { neuralis: { id: '@neuralis/agent-core' } },
  };
  const resolver = (prefix: string) => (name: string): string => {
    const path = `${prefix}/${name}/package.json`;
    if (!(path in manifests)) throw new Error(`cannot resolve ${name}`);
    return path;
  };
  const discover = (recordLines: Record<string, string>, hostRoot = '/nohost') => discoverBuiltinRoots({
    hostRoot,
    hostLines: { '@neuralis/agent-core': 'workspace:*', zod: '^3' },
    recordLines,
    resolveHost: resolver('/host/nm'),
    resolveRecord: resolver('/rec/nm'),
    readManifest: (path) => manifests[path],
  });

  it('a record entry is a builtin with ITS OWN root, by the same exclusion order as a host dep', () => {
    const found = discover({ '@acme/late': '1.0.0', '@acme/refonly': '1.0.0', plain: '1.0.0', 'not-installed': '1.0.0' });
    expect([...found.roots]).toEqual([
      ['@neuralis/agent-core', '/host/nm/@neuralis/agent-core'],
      ['@acme/late', '/rec/nm/@acme/late'],
    ]);
    expect([...found.runtimeInstalled]).toEqual(['@acme/late']);
    expect(found.shadowed).toEqual([]);
  });

  it('a record entry the host itself ships is never read — the image copy wins, by name', () => {
    const found = discover({ '@neuralis/agent-core': '9.9.9', zod: '9.9.9' });
    expect(found.roots.get('@neuralis/agent-core')).toBe('/host/nm/@neuralis/agent-core');
    expect(found.runtimeInstalled.size).toBe(0);
    expect(found.shadowed).toEqual(['@neuralis/agent-core', 'zod']);
  });

  it('no record: exactly the host discovery', () => {
    const found = discover({});
    expect([...found.roots.keys()]).toEqual(['@neuralis/agent-core']);
  });

  it('the third arm: the host root itself under `neuralis`, by the same exclusion order; a record line of that name is shadowed', () => {
    manifests['/host/package.json'] = { neuralis: { id: 'neuralis' } };
    manifests['/refhost/package.json'] = { neuralis: { referenceOnly: true } };
    manifests['/plainhost/package.json'] = {};
    const found = discover({ neuralis: 'x', '@acme/late': '1.0.0' }, '/host');
    expect([...found.roots]).toEqual([
      ['@neuralis/agent-core', '/host/nm/@neuralis/agent-core'],
      ['neuralis', '/host'],
      ['@acme/late', '/rec/nm/@acme/late'],
    ]);
    expect(found.shadowed).toEqual(['neuralis']);
    expect([...found.runtimeInstalled]).toEqual(['@acme/late']);
    for (const root of ['/refhost', '/plainhost', '/nohost']) expect(discover({}, root).roots.has('neuralis')).toBe(false);
  });
});

describe('the host package in this process (every caller of the root map)', () => {
  it('is a builtin rooted at HOST_ROOT, never require-resolved, and loads markdown-only', async () => {
    const slots = await import('../builtinSlots');
    expect(slots.BUILTIN_PACKAGE_IDS.has('neuralis')).toBe(true);
    expect(slots.BUILTIN_ROOTS.get('neuralis')).toBe(HOST_ROOT);
    expect(slots.resolveBuiltinRoot('neuralis')).toBe(HOST_ROOT);
    expect([...slots.BUILTIN_LOAD_OPTIONS]).toEqual([['neuralis', { contributions: 'markdown-only' }]]);
    const [definition] = await slots.readBuiltinManifests(new Map([['neuralis', HOST_ROOT]]));
    expect(definition).toMatchObject({ id: 'neuralis', name: 'neuralis', source: { kind: 'neuralis' }, access: { trust: 'native' } });
    // builtinFeatures reads every builtin's root through the same resolver: the host's block adds no feature.
    const { getNativeFeatures } = await import('../builtinFeatures');
    expect(() => getNativeFeatures()).not.toThrow();
    // The UI module table resolves it too: no `app/` tree, no module, so no sheet source.
    const ui = await import('../../packages/packageUiModules');
    expect(ui.isNativeBuiltin(definition)).toBe(true);
    expect(ui.packageSheetSources(HOST_ROOT, false)).toEqual([]);
  });

  it('enforceBuiltinLoadModes: a builtin loaded in another mode than the host named is unloaded (fail closed); the named mode stays', async () => {
    const { enforceBuiltinLoadModes } = await import('../builtinSlots');
    const modes = new Map([['neuralis', { contributions: 'markdown-only' as const }]]);
    const errors: unknown[] = [];
    const loaderWith = (loadOptions: { contributions?: 'all' | 'markdown-only' } | undefined) => {
      const unloaded: string[] = [];
      return {
        unloaded,
        getStatus: (id: string) => (id === 'neuralis' ? { packageId: id, definition: { id, name: id }, status: 'loaded' as const, ...(loadOptions ? { loadOptions } : {}) } : undefined),
        unload: async (id: string) => { unloaded.push(id); return true; },
      };
    };
    const ignored = loaderWith(undefined);
    expect(await enforceBuiltinLoadModes(ignored, modes, { error: (_m, meta) => errors.push(meta) })).toEqual(['neuralis']);
    expect(ignored.unloaded).toEqual(['neuralis']);
    expect(errors).toEqual([{ packageId: 'neuralis', wanted: 'markdown-only', loaded: 'all' }]);
    const honoured = loaderWith({ contributions: 'markdown-only' });
    expect(await enforceBuiltinLoadModes(honoured, modes, { error: () => {} })).toEqual([]);
    expect(honoured.unloaded).toEqual([]);
  });

  it('a NEURALIS_BUILTINS override keeps the host package', async () => {
    const before = process.env.NEURALIS_BUILTINS;
    process.env.NEURALIS_BUILTINS = '@neuralis/agent-core';
    try {
      vi.resetModules();
      const slots = await import('../builtinSlots');
      expect([...slots.BUILTIN_PACKAGE_IDS]).toEqual(['@neuralis/agent-core', 'neuralis']);
      expect(slots.BUILTIN_ROOTS.get('neuralis')).toBe(slots.HOST_ROOT);
      expect(slots.BUILTIN_LOAD_OPTIONS.get('neuralis')).toEqual({ contributions: 'markdown-only' });
    } finally {
      if (before === undefined) delete process.env.NEURALIS_BUILTINS;
      else process.env.NEURALIS_BUILTINS = before;
      vi.resetModules();
    }
  });
});

describe('codeReachOf — how a loaded code package reaches a caller (three answers, fail closed)', () => {
  const codeRow = (scope: InstallRecord['scope'], over: Partial<InstallRecord> = {}): InstallRecord => ({
    name: 'harlow-tools', kind: 'code', scope, source: { source: 'upload', filename: 'harlow-tools-0.1.0.tgz' }, origin: 'local',
    pin: { integrity: 'sha512-AAAA' }, contentHash: 'b'.repeat(64), state: 'installed', approvedAt: '2026-11-27T10:00:00.000Z', approvedBy: 'u-owner', ...over,
  } as InstallRecord);
  const maya = { projectId: 'harlow', userId: 'u-maya' };

  it('no runtime row, or one for every project, is exempt — the image\'s, the host\'s or a platform package', () => {
    expect(codeReachOfRows([], maya)).toBe('exempt');
    expect(codeReachOfRows([codeRow({ level: 'platform' })], maya)).toBe('exempt');
    expect(codeReachOfRows([codeRow({ level: 'platform' }, { for: { projects: [] } })], maya)).toBe('exempt');
    expect(codeReachOfRows([codeRow({ level: 'project', projectId: 'test' }), codeRow({ level: 'platform' })], maya)).toBe('exempt');
  });

  it('a row that reaches the caller is reaches; its scope and audience decide, never the name', () => {
    expect(codeReachOfRows([codeRow({ level: 'project', projectId: 'harlow' })], maya)).toBe('reaches');
    expect(codeReachOfRows([codeRow({ level: 'platform' }, { for: { projects: ['harlow'] } })], maya)).toBe('reaches');
    expect(codeReachOfRows([codeRow({ level: 'user', projectId: 'harlow', userId: 'u-maya' })], maya)).toBe('reaches');
  });

  it('a name whose runtime rows reach nobody here is hidden, never exempt', () => {
    expect(codeReachOfRows([codeRow({ level: 'project', projectId: 'harlow' })], { projectId: 'test', userId: 'u-maya' })).toBe('hidden');
    expect(codeReachOfRows([codeRow({ level: 'platform' }, { for: { projects: ['test'] } })], maya)).toBe('hidden');
    expect(codeReachOfRows([codeRow({ level: 'user', projectId: 'harlow', userId: 'u-jordan' }), codeRow({ level: 'agent', projectId: 'harlow', userId: 'u-maya', agentId: 'a-builder' })], maya)).toBe('hidden');
  });

  it('this process: an id no runtime row loaded is exempt and has no row', () => {
    expect(codeReachOf('@neuralis/agent-core', maya)).toBe('exempt');
    expect(runtimeRowOf('@neuralis/agent-core', maya)).toBeUndefined();
    expect(runtimeRowOf('@neuralis/agent-core')).toBeUndefined();
  });

  it('a start loads a platform code row of any audience — a project, user or agent row never loads in the host', () => {
    expect(isLoadableRuntimeRow(codeRow({ level: 'platform' }))).toBe(true);
    expect(isLoadableRuntimeRow(codeRow({ level: 'platform' }, { state: 'linked', source: { source: 'path', path: '/srv/p' }, pin: undefined }))).toBe(true);
    expect(isLoadableRuntimeRow(codeRow({ level: 'platform' }, { for: { projects: ['harlow'] } }))).toBe(true);
    expect(isLoadableRuntimeRow(codeRow({ level: 'project', projectId: 'harlow' }))).toBe(false);
    expect(isLoadableRuntimeRow(codeRow({ level: 'platform' }, { state: 'image' }))).toBe(false);
  });

  it('a row installed while the host runs is read by every copy of this module (a route bundle sees what the install wrote)', async () => {
    vi.resetModules();
    const writer = await import('../builtinSlots');
    vi.resetModules();
    const reader = await import('../builtinSlots');
    expect(reader).not.toBe(writer);
    const live = codeRow({ level: 'agent', projectId: 'harlow', userId: 'u-maya', agentId: 'builder' }, { name: 'live-tools', installedBy: { via: 'agent', agentId: 'builder' } });
    const key = installScopeKey(live.scope);
    writer.setHostedRuntimeRow('live-tools', key, live);
    try {
      expect(reader.isHostedName('live-tools')).toBe(true);
      expect(reader.hostedNames()).toContain('live-tools');
      expect(reader.hostedRuntimeRow('live-tools', key)).toBe(live);
      expect(reader.hostedRowsIn('live-tools', 'harlow')).toEqual([live]);
      expect(reader.hostedRowsIn('live-tools', 'elsewhere')).toEqual([]);
      expect(reader.codeReachOf('live-tools', { projectId: 'harlow', userId: 'u-maya', agentId: 'builder' })).toBe('reaches');
    } finally {
      writer.setHostedRuntimeRow('live-tools', key, null);
      vi.resetModules();
    }
    expect(reader.isHostedName('live-tools')).toBe(false);
  });
});
