/**
 * The host side of a `markdown-only` record: the mode rides to the loader on
 * every load and reload (explicitly, so leaving it loads `all`), it is part of
 * the reload key, and the record writes no role grant — its `all` twin does.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PackageDefinition, PackageLoadOptions, RuntimeLoaderPort, RuntimePackageStatus } from '@neuralis/package-system/contracts';
import { packageInstanceId } from '@neuralis/package-system/contracts';

const h = vi.hoisted(() => ({
  core: null as unknown,
  updates: [] as string[],
  calls: [] as Array<{ op: 'load' | 'reload'; id: string; options?: PackageLoadOptions }>,
}));
vi.mock('../../host/bootstrap', () => ({ getRuntime: async () => h.core, BUILTIN_PACKAGE_IDS: new Set<string>() }));
vi.mock('../../host/builtinFeatures', () => ({ getNativeFeatures: () => [] }));
vi.mock('../../store/AuditStore', () => ({ writeAuditLog: async () => {} }));
vi.mock('../../store/ProjectStore', () => ({
  getProjectById: async (id: string) => ({ id, roles: { member: { grantedFeatures: [], priority: 50, agents: 'own', canInvite: false, canManageRoles: false } }, packageTrust: {} }),
  removeDeletedPackageReferences: async () => {},
  updateProject: async (id: string) => { h.updates.push(id); },
}));

import { getPackageRuntimeManager } from '../PackageRuntimeManager';
import type { ResolvedPackageRecord } from '../packageRecords';

const loaded = new Map<string, RuntimePackageStatus>();
const loader = {
  load: async (definition: PackageDefinition, _r?: string, _m?: string, _o?: string, options?: PackageLoadOptions) => {
    h.calls.push({ op: 'load', id: definition.id, ...(options ? { options } : {}) });
    loaded.set(definition.id, { packageId: definition.id, definition, status: 'loaded' } as RuntimePackageStatus);
  },
  reload: async (definition: PackageDefinition, _r?: string, _m?: string, _o?: string, options?: PackageLoadOptions) => {
    h.calls.push({ op: 'reload', id: definition.id, ...(options ? { options } : {}) });
    loaded.set(definition.id, { packageId: definition.id, definition, status: 'loaded' } as RuntimePackageStatus);
  },
  unload: async (id: string) => loaded.delete(id),
  start: async () => {},
  getStatus: (id: string) => loaded.get(id),
  listLoaded: () => [...loaded.values()].map((s) => s.definition),
} as unknown as RuntimeLoaderPort;
h.core = { whenReady: async () => {}, getLoader: () => loader, getRegistry: () => ({}), getRuntime: () => ({ invalidate: () => {} }) };

function record(projectId: string, folder: string, contributions?: 'markdown-only'): ResolvedPackageRecord {
  const packageId = packageInstanceId({ originUri: `repo://${folder}`, projectId, scope: { kind: 'project' } });
  return {
    packageId,
    manifestId: folder,
    originUri: `repo://${folder}`,
    scope: 'project',
    ownerScope: { kind: 'project' },
    ownerProjectId: projectId,
    sourceKind: 'local-dir',
    packageRoot: `/nonexistent/${folder}`,
    definition: {
      id: packageId, name: folder, version: '1.0.0', source: { kind: 'local-dir' }, access: { trust: 'untrusted' },
      requires: { providesFeatures: ['g.use'], defaultRoleGrants: { member: ['g.use'] } },
    },
    ...(contributions ? { contributions } : {}),
  };
}

beforeEach(() => {
  h.updates.length = 0;
  h.calls.length = 0;
});

describe('a markdown-only record on the host', () => {
  it('row 7: grants nothing; the same record loaded `all` grants its defaults (paired control)', async () => {
    const manager = getPackageRuntimeManager();
    await manager.syncProjectPackagesToRuntime('p-md', [record('p-md', 'notes', 'markdown-only')]);
    expect(h.calls).toEqual([{ op: 'load', id: record('p-md', 'notes').packageId, options: { contributions: 'markdown-only' } }]);
    expect(h.updates).toEqual([]);

    await manager.syncProjectPackagesToRuntime('p-all', [record('p-all', 'notes')]);
    expect(h.calls.at(-1)?.options).toEqual({ contributions: 'all' });
    expect(h.updates).toEqual(['p-all']);
  });

  it('row 9: the mode is part of the reload key — in and out of `markdown-only` both reload, and an unchanged record does not', async () => {
    const manager = getPackageRuntimeManager();
    await manager.syncProjectPackagesToRuntime('p-key', [record('p-key', 'docs')]);
    h.calls.length = 0;
    await manager.syncProjectPackagesToRuntime('p-key', [record('p-key', 'docs')]);
    expect(h.calls).toEqual([]);
    await manager.syncProjectPackagesToRuntime('p-key', [record('p-key', 'docs', 'markdown-only')]);
    expect(h.calls.map((c) => [c.op, c.options?.contributions])).toEqual([['reload', 'markdown-only']]);
    await manager.syncProjectPackagesToRuntime('p-key', [record('p-key', 'docs')]);
    expect(h.calls.map((c) => [c.op, c.options?.contributions])).toEqual([['reload', 'markdown-only'], ['reload', 'all']]);
  });
});
