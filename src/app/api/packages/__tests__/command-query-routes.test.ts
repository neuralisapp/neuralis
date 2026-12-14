import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireSession: vi.fn(async () => ({ id: 'user-1' })),
  resolveProjectAccess: vi.fn(),
  canManagePackages: vi.fn(),
  ensureCommunityRuntime: vi.fn(async () => undefined),
  getPackage: vi.fn((_id: string): unknown => undefined),
  getCommunityPackageRegistry: vi.fn((): unknown => undefined),
  isPackageAddressable: vi.fn(async (_def: unknown, _projectId: string, _access: unknown) => true),
  hostedCallerLevel: vi.fn((): unknown => undefined),
  callerDefinitionOf: vi.fn((id: string, _caller: unknown): unknown => mocks.getPackage(id)),
  invalidateRuntime: vi.fn(),
  reloadPackage: vi.fn(async () => undefined),
  ensureProjectPackagesLoaded: vi.fn(async () => undefined),
  commandDispatch: vi.fn(async () => ({ success: true, data: { ok: true } })),
  queryDispatch: vi.fn(async () => ({ success: true, data: { ok: true } })),
}));

vi.mock('@/server/auth/session', () => ({
  requireSession: mocks.requireSession,
}));

vi.mock('@/server/projects/access', () => ({
  resolveProjectAccess: mocks.resolveProjectAccess,
  canManagePackages: mocks.canManagePackages,
}));

vi.mock('@/server/packages/runtime', () => ({
  ensureCommunityRuntime: mocks.ensureCommunityRuntime,
  getCommunityPackageRegistry: mocks.getCommunityPackageRegistry,
}));

vi.mock('@/server/packages/packageVisibility', () => ({
  isPackageAddressable: mocks.isPackageAddressable,
  hostedCallerLevel: mocks.hostedCallerLevel,
  callerDefinitionOf: mocks.callerDefinitionOf,
  isHostedUnreached: (answer: unknown) => typeof answer === 'object' && answer !== null && 'none' in answer,
}));

vi.mock('@/server/packages/projectPackages', () => ({
  ensureProjectPackagesLoaded: mocks.ensureProjectPackagesLoaded,
}));

// The REAL fallback handlers and unheld answers, over a stub runtime manager.
vi.mock('@/server/packages/PackageRuntimeManager', () => ({
  getPackageRuntimeManager: () => ({
    getRegistry: () => ({ getPackage: mocks.getPackage, hasPackage: (id: string) => mocks.getPackage(id) !== undefined }),
    getRuntime: () => ({ getRevision: () => 7, getSnapshot: () => ({ packages: [] }) }),
    invalidateRuntime: mocks.invalidateRuntime,
    reloadPackage: mocks.reloadPackage,
  }),
}));

vi.mock('@neuralis/package-system', () => ({
  PackageCommandRouter: class {
    registerFallbackHandler = vi.fn();
    dispatch = mocks.commandDispatch;
  },
  PackageQueryRouter: class {
    registerFallbackHandler = vi.fn();
    dispatch = mocks.queryDispatch;
  },
}));

import { handleDefaultCommunityPackageCommand, handleDefaultCommunityPackageQuery, unheldPackageQuery } from '@/server/packages/dispatch';
import { POST as postCommand } from '../command/route';
import { POST as postQuery } from '../query/route';

function post(url: string, body: unknown) {
  return new NextRequest(url, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

const access = {
  project: { id: 'proj-1' },
  member: { role: 'member' },
  role: { grantedFeatures: ['project.packages'] },
};

describe('package command/query routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireSession.mockResolvedValue({ id: 'user-1' });
    mocks.resolveProjectAccess.mockResolvedValue(access);
    mocks.canManagePackages.mockReturnValue(true);
    mocks.commandDispatch.mockResolvedValue({ success: true, data: { ok: true } });
    mocks.queryDispatch.mockResolvedValue({ success: true, data: { ok: true } });
    mocks.getPackage.mockReturnValue(undefined);
    mocks.getCommunityPackageRegistry.mockReturnValue({ getPackage: mocks.getPackage });
    mocks.isPackageAddressable.mockResolvedValue(true);
  });

  it('a package hidden for the caller answers byte-for-byte like an id the registry does not hold, with no side effect; a reached id is dispatched', async () => {
    // The router runs the fallback first, then the per-key handler (none for an unheld id).
    mocks.commandDispatch.mockImplementation((async (req: Parameters<typeof handleDefaultCommunityPackageCommand>[0]) =>
      (await handleDefaultCommunityPackageCommand(req)) ?? { success: false, error: `No command handler for ${req.packageId}:${req.operation}` }) as never);
    mocks.queryDispatch.mockImplementation((async (req: Parameters<typeof handleDefaultCommunityPackageQuery>[0]) =>
      (await handleDefaultCommunityPackageQuery(req)) ?? { success: false, error: `No query handler for ${req.packageId}:${req.operation}` }) as never);
    const ask = async (packageId: string, lane: 'command' | 'query', operation: string) => {
      const res = await (lane === 'command' ? postCommand : postQuery)(post(`http://localhost:3100/api/packages/${lane}`, { projectId: 'proj-1', packageId, operation }));
      return { status: res.status, body: await res.text() };
    };
    const cases: Array<['command' | 'query', string]> = [
      ['command', 'runtime.invalidate'], ['command', 'package.reload'], ['command', 'custom.op'], ['query', 'definition.get'],
    ];

    // Reached: the registered package is dispatched for real.
    mocks.getPackage.mockImplementation((id: string) => (id === '@acme/scoped' ? { id: '@acme/scoped' } : undefined));
    expect((await ask('@acme/scoped', 'command', 'package.reload')).status).toBe(200);
    expect(mocks.reloadPackage).toHaveBeenCalledWith('@acme/scoped');
    expect(mocks.isPackageAddressable).toHaveBeenCalledWith({ id: '@acme/scoped' }, 'proj-1', access);

    mocks.isPackageAddressable.mockResolvedValue(false);
    mocks.reloadPackage.mockClear();
    for (const [lane, operation] of cases) {
      const hidden = await ask('@acme/scoped', lane, operation);
      // Unregistered: the same request with the registry not holding the id.
      mocks.getPackage.mockImplementation(() => undefined);
      const unheld = await ask('@acme/scoped', lane, operation);
      mocks.getPackage.mockImplementation((id: string) => (id === '@acme/scoped' ? { id: '@acme/scoped' } : undefined));
      expect(hidden, `${lane} ${operation}`).toEqual(unheld);
      expect(hidden.status).toBe(404);
    }
    expect(mocks.invalidateRuntime).not.toHaveBeenCalled();
    expect(mocks.reloadPackage).not.toHaveBeenCalled();
  });

  it('a hosted name no level of which reaches the caller answers the query like an id the registry does not hold; a reached one answers', async () => {
    mocks.getPackage.mockReturnValue({ id: 'harlow-tools', name: 'harlow-tools', version: '1.0.0' });
    const request = { packageId: 'harlow-tools', operation: 'definition.identity', context: { projectId: 'proj-2', userId: 'user-1' } } as never;
    mocks.hostedCallerLevel.mockReturnValue({ none: true });
    expect(await handleDefaultCommunityPackageQuery(request)).toEqual(unheldPackageQuery('harlow-tools'));
    mocks.hostedCallerLevel.mockReturnValue(undefined);
    expect(await handleDefaultCommunityPackageQuery(request)).toMatchObject({ success: true, data: { id: 'harlow-tools', version: '1.0.0' } });
  });

  it('the query lane judges a hosted name on the caller\'s own level — the definition it answers with — and hides one no level reaches', async () => {
    const adopted = { id: 'harlow-tools', version: '1.0.0' };
    const own = { id: 'harlow-tools', version: '2.0.0' };
    mocks.getPackage.mockImplementation((id: string) => (id === 'harlow-tools' ? adopted : undefined));
    const query = async () => postQuery(post('http://localhost:3100/api/packages/query', { projectId: 'proj-1', packageId: 'harlow-tools', operation: 'definition.identity', agentId: 'scribe' }));
    mocks.callerDefinitionOf.mockImplementation(() => own);
    mocks.isPackageAddressable.mockImplementation(async (def: unknown) => def === own);
    expect((await query()).status).toBe(200);
    expect(mocks.callerDefinitionOf).toHaveBeenCalledWith('harlow-tools', { projectId: 'proj-1', userId: 'user-1', agentId: 'scribe' });
    expect(mocks.isPackageAddressable).toHaveBeenLastCalledWith(own, 'proj-1', access);
    // Control: the caller's level not addressable → the unheld 404, whatever the adopted level says.
    mocks.isPackageAddressable.mockImplementation(async (def: unknown) => def === adopted);
    expect((await query()).status).toBe(404);
    // No level reaches the caller → the unheld 404, the visibility ladder never asked.
    mocks.callerDefinitionOf.mockImplementation(() => undefined);
    mocks.isPackageAddressable.mockClear();
    expect((await query()).status).toBe(404);
    expect(mocks.isPackageAddressable).not.toHaveBeenCalled();
    mocks.callerDefinitionOf.mockImplementation((id: string) => mocks.getPackage(id));
  });

  it('requires projectId for package commands', async () => {
    const response = await postCommand(post('http://localhost:3100/api/packages/command', {
      packageId: 'pkg',
      operation: 'package.reload',
    }));

    expect(response.status).toBe(400);
    expect(mocks.commandDispatch).not.toHaveBeenCalled();
  });

  it('requires package management permission for package commands', async () => {
    mocks.canManagePackages.mockReturnValue(false);

    const response = await postCommand(post('http://localhost:3100/api/packages/command', {
      projectId: 'proj-1',
      packageId: 'pkg',
      operation: 'package.reload',
    }));

    expect(response.status).toBe(403);
    expect(mocks.commandDispatch).not.toHaveBeenCalled();
  });

  it('dispatches commands with verified project context', async () => {
    const response = await postCommand(post('http://localhost:3100/api/packages/command', {
      projectId: 'proj-1',
      packageId: 'pkg',
      operation: 'package.reload',
      payload: { projectRoot: '/tmp/forged' },
    }));

    expect(response.status).toBe(200);
    expect(mocks.ensureProjectPackagesLoaded).toHaveBeenCalledWith('proj-1');
    expect(mocks.commandDispatch).toHaveBeenCalledWith(expect.objectContaining({
      context: expect.objectContaining({ userId: 'user-1', projectId: 'proj-1' }),
    }));
  });

  it('requires project membership for package queries', async () => {
    mocks.resolveProjectAccess.mockResolvedValue(null);

    const response = await postQuery(post('http://localhost:3100/api/packages/query', {
      projectId: 'proj-1',
      packageId: '@neuralis/package-system',
      operation: 'definition.get',
    }));

    expect(response.status).toBe(403);
    expect(mocks.queryDispatch).not.toHaveBeenCalled();
  });

  it('requires package management permission for package queries', async () => {
    mocks.canManagePackages.mockReturnValue(false);

    const response = await postQuery(post('http://localhost:3100/api/packages/query', {
      projectId: 'proj-1',
      packageId: '@neuralis/package-system',
      operation: 'definition.get',
    }));

    expect(response.status).toBe(403);
    expect(mocks.queryDispatch).not.toHaveBeenCalled();
  });

  it('dispatches queries with verified project context', async () => {
    const response = await postQuery(post('http://localhost:3100/api/packages/query', {
      projectId: 'proj-1',
      packageId: '@neuralis/package-system',
      operation: 'definition.get',
      params: { projectRoot: '/tmp/forged' },
    }));

    expect(response.status).toBe(200);
    expect(mocks.ensureProjectPackagesLoaded).toHaveBeenCalledWith('proj-1');
    expect(mocks.queryDispatch).toHaveBeenCalledWith(expect.objectContaining({
      context: expect.objectContaining({ userId: 'user-1', projectId: 'proj-1' }),
    }));
  });
});
