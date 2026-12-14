/**
 * Unit tests for the cross-tenant scope-hidden resolver (tenant-fencing-otter).
 *
 * The stream/overview path consumes the GLOBAL, scope-blind runtime snapshot and
 * is gated ONLY by subtracting this hide-list, so the resolver is the single
 * cross-tenant isolation boundary. Covers every axis + the registry-read
 * fail-soft (an unguarded registry read here would be a stream-breaking DoS).
 */

import { describe, expect, it, vi } from 'vitest';
import { installRowReaches, type CodeReachResolver, type PackageDefinition, type ScopeOrigin, type SourceScope } from '@neuralis/package-system/contracts';
import { resolveScopeHiddenIds, BUILTIN_PACKAGE_IDS } from '../bootstrap';

const BUILTIN_ID = [...BUILTIN_PACKAGE_IDS][0]!;

type RegistryEntry = { id: string; requires?: { accessFeature?: string } };

function makeManager(opts: {
  projectPkgIds: Record<string, string[]>;
  ownerScopes?: Record<string, SourceScope>;
  ownerOrigins?: Record<string, ScopeOrigin>;
  manifestIds?: Record<string, string>;
  registry?: RegistryEntry[];
  registryThrows?: boolean;
}) {
  return {
    getProjectPackageIds: (projectId: string) => new Set(opts.projectPkgIds[projectId] ?? []),
    getPackageOwnerScope: (_projectId: string, id: string) => opts.ownerScopes?.[id],
    getPackageOwnerOrigin: (_projectId: string, id: string) => opts.ownerOrigins?.[id],
    // namespaced loader id → manifest id (undefined ⇒ the id IS its own manifest id).
    getPackageManifestId: (_projectId: string, id: string) => opts.manifestIds?.[id],
    getRegistry: () => {
      if (opts.registryThrows) throw new Error('runtime state not ready');
      return { listPackages: () => (opts.registry ?? []) as PackageDefinition[] };
    },
  } as never;
}

function makeDeps(
  mgr: ReturnType<typeof makeManager>,
  overrides: Record<string, string> = {},
  codeReach: CodeReachResolver = () => 'exempt',
  hostedNames: readonly string[] = [],
) {
  const logger = { warn: vi.fn() };
  return {
    deps: {
      runtimeManager: mgr,
      getProjectById: vi.fn(async () => ({ packageAccessFeature: overrides })) as never,
      codeReach,
      hostedNames: () => hostedNames,
      logger,
    },
    logger,
  };
}

const memberCaller = (projectId: string) => ({
  projectId,
  userId: 'u1',
  role: 'member',
  grantedFeatures: [] as string[],
});

describe('resolveScopeHiddenIds — a hosted name (a code package of a project, user or agent)', () => {
  it('is a host package: visible where its rows reach, hidden where none does — never by the cross-project axis', async () => {
    const mgr = makeManager({ projectPkgIds: { p1: [] }, registry: [{ id: 'harlow-tools' }, { id: 'foreign-drop' }] });
    const reach: CodeReachResolver = (id, caller) => (id !== 'harlow-tools' ? 'exempt' : caller.projectId === 'p1' ? 'reaches' : 'hidden');
    const { deps } = makeDeps(mgr, {}, reach, ['harlow-tools']);
    expect([...await resolveScopeHiddenIds(deps, memberCaller('p1'))]).toEqual(['foreign-drop']);
    expect([...await resolveScopeHiddenIds(deps, memberCaller('p2'))].sort()).toEqual(['foreign-drop', 'harlow-tools']);
    // Paired control: the same name, not hosted, is a foreign package to every project.
    const { deps: unhosted } = makeDeps(mgr, {}, reach, []);
    expect([...await resolveScopeHiddenIds(unhosted, memberCaller('p1'))].sort()).toEqual(['foreign-drop', 'harlow-tools']);
  });
});

describe('resolveScopeHiddenIds — Axis 1 scope, on the source\'s plane', () => {
  it('a member\'s USER-scope DEVICE package is hidden from a files.readOthers or \'*\' holder; its owner and the local-plane control are not', async () => {
    const mgr = makeManager({
      projectPkgIds: { p1: ['dev-pkg', 'srv-pkg'] },
      ownerScopes: { 'dev-pkg': { kind: 'user', userId: 'm1' }, 'srv-pkg': { kind: 'user', userId: 'm1' } },
      ownerOrigins: { 'dev-pkg': { plane: 'device' }, 'srv-pkg': { plane: 'local' } },
      registry: [{ id: 'dev-pkg' }, { id: 'srv-pkg' }],
    });
    const { deps } = makeDeps(mgr);
    for (const grantedFeatures of [['files.readOthers'], ['*']]) {
      const hidden = await resolveScopeHiddenIds(deps, { projectId: 'p1', userId: 'admin1', role: 'admin', grantedFeatures });
      expect([...hidden], grantedFeatures.join()).toEqual(['dev-pkg']);
    }
    expect([...await resolveScopeHiddenIds(deps, { projectId: 'p1', userId: 'm1', role: 'member', grantedFeatures: [] })], 'owner').toEqual([]);
  });
});

describe('resolveScopeHiddenIds — Axis 1 for an INSTALLED package: the record row\'s identity, exactly', () => {
  it('a member\'s user-scoped install is hidden from a files.readOthers or \'*\' holder\'s agent, who still reads that member\'s SOURCE package; the member and the member\'s agent see it', async () => {
    const installed = 'notes@npm?project=p1&scope=user&user=m1';
    const agentInstall = 'notes@npm?project=p1&scope=agent&user=m1&agent=a1';
    const source = 'repo://notes?project=p1&scope=user&user=m1';
    const mgr = makeManager({
      projectPkgIds: { p1: [installed, agentInstall, source] },
      ownerScopes: { [installed]: { kind: 'user', userId: 'm1' }, [agentInstall]: { kind: 'agent', userId: 'm1', agentId: 'a1' }, [source]: { kind: 'user', userId: 'm1' } },
      ownerOrigins: { [installed]: { plane: 'local' }, [agentInstall]: { plane: 'local' }, [source]: { plane: 'local' } },
      registry: [{ id: installed }, { id: agentInstall }, { id: source }],
    });
    const { deps } = makeDeps(mgr);
    for (const grantedFeatures of [['files.readOthers'], ['*']]) {
      const hidden = await resolveScopeHiddenIds(deps, { projectId: 'p1', userId: 'owner', agentId: 'helper', role: 'owner', grantedFeatures });
      expect([...hidden].sort(), grantedFeatures.join()).toEqual([agentInstall, installed].sort());
    }
    expect([...await resolveScopeHiddenIds(deps, { projectId: 'p1', userId: 'm1', role: 'member', grantedFeatures: [] })], 'the member').toEqual([agentInstall]);
    expect([...await resolveScopeHiddenIds(deps, { projectId: 'p1', userId: 'm1', agentId: 'a1', role: 'member', grantedFeatures: [] })], 'the member\'s agent').toEqual([]);
  });
});

describe('resolveScopeHiddenIds — Axis 3 cross-project isolation', () => {
  it('hides a FOREIGN project package, keeps the caller-project package and builtins', async () => {
    const mgr = makeManager({
      projectPkgIds: { 'proj-a': ['pkg-a'], 'proj-b': ['pkg-b'] },
      registry: [{ id: BUILTIN_ID }, { id: 'pkg-a' }, { id: 'pkg-b' }],
    });
    const { deps } = makeDeps(mgr);

    const hidden = await resolveScopeHiddenIds(deps, memberCaller('proj-a'));

    expect(hidden.has('pkg-b')).toBe(true); // foreign project → hidden
    expect(hidden.has('pkg-a')).toBe(false); // own project → visible
    expect(hidden.has(BUILTIN_ID)).toBe(false); // builtin → always visible
  });

  it('is symmetric — proj-b hides pkg-a, not pkg-b', async () => {
    const mgr = makeManager({
      projectPkgIds: { 'proj-a': ['pkg-a'], 'proj-b': ['pkg-b'] },
      registry: [{ id: BUILTIN_ID }, { id: 'pkg-a' }, { id: 'pkg-b' }],
    });
    const { deps } = makeDeps(mgr);

    const hidden = await resolveScopeHiddenIds(deps, memberCaller('proj-b'));

    expect(hidden.has('pkg-a')).toBe(true);
    expect(hidden.has('pkg-b')).toBe(false);
    expect(hidden.has(BUILTIN_ID)).toBe(false);
  });
});

describe('resolveScopeHiddenIds — Axis 0 code reach', () => {
  // The record's answer for BUILTIN_ID: one project row in proj-a, another
  // user's row — the kernel predicate decides, the resolver only reads it.
  const rows = [{ scope: { level: 'project', projectId: 'proj-a' } }, { scope: { level: 'user', projectId: 'proj-b', userId: 'jordan' } }] as const;
  const codeReach: CodeReachResolver = (id, caller) =>
    id !== BUILTIN_ID ? 'exempt' : rows.some((row) => installRowReaches(row as never, caller)) ? 'reaches' : 'hidden';

  it('hides a code package in the project its rows do not reach and keeps it where they do (two-project pair)', async () => {
    const mgr = makeManager({ projectPkgIds: { 'proj-a': [], 'proj-b': [] }, registry: [{ id: BUILTIN_ID }] });
    const { deps } = makeDeps(mgr, {}, codeReach);
    expect((await resolveScopeHiddenIds(deps, memberCaller('proj-a'))).has(BUILTIN_ID), 'its project').toBe(false);
    expect((await resolveScopeHiddenIds(deps, memberCaller('proj-c'))).has(BUILTIN_ID), 'another project').toBe(true);
    expect((await resolveScopeHiddenIds(deps, { ...memberCaller('proj-b'), userId: 'jordan' })).has(BUILTIN_ID), 'its user').toBe(false);
    expect((await resolveScopeHiddenIds(deps, memberCaller('proj-b'))).has(BUILTIN_ID), 'another user of that project').toBe(true);
  });

  it('a hidden code package stays hidden when the registry read fails', async () => {
    const mgr = makeManager({ projectPkgIds: { 'proj-c': [] }, registryThrows: true });
    const { deps } = makeDeps(mgr, {}, codeReach);
    expect([...await resolveScopeHiddenIds(deps, memberCaller('proj-c'))]).toEqual([BUILTIN_ID]);
  });
});

describe('resolveScopeHiddenIds — Axis 2 base-access feature', () => {
  it('hides an OWN-project package gated by a manifest feature the caller lacks', async () => {
    const mgr = makeManager({
      projectPkgIds: { 'proj-a': ['pkg-gated'] },
      registry: [{ id: 'pkg-gated', requires: { accessFeature: 'pkg.access' } }],
    });
    const { deps } = makeDeps(mgr);

    const hidden = await resolveScopeHiddenIds(deps, memberCaller('proj-a'));
    expect(hidden.has('pkg-gated')).toBe(true); // own project but feature-gated
  });

  it('hides a BUILTIN gated by a host packageAccessFeature override', async () => {
    const mgr = makeManager({
      projectPkgIds: { 'proj-a': [] },
      registry: [{ id: BUILTIN_ID }],
    });
    const { deps } = makeDeps(mgr, { [BUILTIN_ID]: 'native.access' });

    const hidden = await resolveScopeHiddenIds(deps, memberCaller('proj-a'));
    expect(hidden.has(BUILTIN_ID)).toBe(true); // base-access override applies to builtins
  });

  it('uses the exact instance override without inheriting the same authored name', async () => {
    const NS_ID = 'packages://one?project=proj-a&scope=project';
    const sibling = 'other://two?project=proj-a&scope=project';
    const mgr = makeManager({
      projectPkgIds: { 'proj-a': [NS_ID, sibling] },   // loaded under the scope-namespaced id
      manifestIds: { [NS_ID]: 'securepkg' },  // namespaced → manifest
      registry: [{ id: NS_ID }, { id: sibling }],              // no manifest accessFeature; override only
    });
    // An unmigrated authored-name override must not leak across instances.
    const { deps } = makeDeps(mgr, { securepkg: 'secure.access' });

    const hidden = await resolveScopeHiddenIds(deps, memberCaller('proj-a'));
    expect(hidden.has(NS_ID)).toBe(false);
    const exact = makeDeps(mgr, { [NS_ID]: 'secure.access' });
    const restricted = await resolveScopeHiddenIds(exact.deps, memberCaller('proj-a'));
    expect(restricted.has(NS_ID)).toBe(true);
    expect(restricted.has(sibling)).toBe(false);
  });
});

describe('resolveScopeHiddenIds — fail-soft', () => {
  it('does NOT throw when the registry read throws; logs and returns Axis-1 result', async () => {
    const mgr = makeManager({
      projectPkgIds: { 'proj-a': ['pkg-a'] },
      registryThrows: true,
    });
    const { deps, logger } = makeDeps(mgr);

    const hidden = await resolveScopeHiddenIds(deps, memberCaller('proj-a'));

    // Registry-dependent axes (2 + 3) skipped → no foreign hiding this call,
    // but the stream is NOT broken. Axis 1 (manager maps) still ran.
    expect(hidden.size).toBe(0);
    expect(logger.warn).toHaveBeenCalledOnce();
  });
});
