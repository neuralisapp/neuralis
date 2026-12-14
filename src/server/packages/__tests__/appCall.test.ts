/**
 * The app bridge's server half — `handlePackageAppCall` (`POST
 * /api/package-app/call {handle, rpc}`). Every refusal step with its positive
 * pair on the SAME fixture: session, handle, the record's user (A's handle
 * under B's session), drift revoke, visibility, the budget, the method
 * (`tools/call` ⇒ `method_not_found`), the calling package's trust, a declared
 * entry, an APPROVED entry (a pending one ⇒ `call_not_approved`), then the
 * dispatch with the viewer's session and `interactive` never set. One audit
 * row per call past the scope checks — never the body, never the handle.
 */
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PackageRouteRequest } from '@neuralis/package-system/contracts';

const mocks = vi.hoisted(() => ({
  resolveSessionContext: vi.fn(),
  getSessionUser: vi.fn(async (): Promise<{ id: string } | null> => ({ id: 'user-a' })),
  resolveVerifiedAgentScope: vi.fn(async (_s: unknown, agentId?: string) => agentId),
  resolveVisiblePackageSurface: vi.fn(),
  ensureProjectPackagesLoaded: vi.fn(async () => undefined),
  getProjectById: vi.fn(),
  writeAuditLog: vi.fn(async (_e: unknown) => undefined),
  config: new Map<string, unknown>(),
  routePackage: vi.fn(),
  callsFor: vi.fn(),
}));

vi.mock('@/server/auth/resolveSessionContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/auth/resolveSessionContext')>()),
  resolveSessionContext: mocks.resolveSessionContext,
}));
vi.mock('@/server/auth/session', () => ({ getSessionUser: mocks.getSessionUser }));
vi.mock('@/server/auth/resolveVerifiedAgentScope', () => ({ resolveVerifiedAgentScope: mocks.resolveVerifiedAgentScope }));
vi.mock('@/server/packages/packageVisibility', () => ({ resolveVisiblePackageSurface: mocks.resolveVisiblePackageSurface }));
vi.mock('@/server/packages/projectPackages', () => ({ ensureProjectPackagesLoaded: mocks.ensureProjectPackagesLoaded }));
vi.mock('@/server/store/ProjectStore', () => ({ getProjectById: mocks.getProjectById }));
vi.mock('@/server/store/AuditStore', () => ({ writeAuditLog: mocks.writeAuditLog }));
vi.mock('@/server/store/PlatformConfigStore', () => ({
  getPlatformConfigStore: () => ({
    get: (key: string) => {
      if (!mocks.config.has(key)) throw new Error(`Config key not registered: ${key}`);
      return mocks.config.get(key);
    },
  }),
}));
// A runner row's approval key is its level's row id (`packageCallApprovals.ts`, its own suite).
vi.mock('@/server/packages/packageCallApprovals', () => ({ hostedApprovalKey: (name: string, scopeKey: string) => `${name}@local?${scopeKey}` }));
vi.mock('@/server/host/bootstrap', () => ({
  getRuntime: async () => ({ whenReady: async () => undefined, routePackage: mocks.routePackage, hosted: { callsFor: mocks.callsFor } }),
}));

import { SessionResolutionError } from '@/server/auth/resolveSessionContext';
import { handlePackageAppCall, resetAppCallBudgetsForTests } from '@/server/packages/appCall';
import { getPackageAssetScopeAuthority } from '@/server/packages/PackageAssetScopeAuthority';

const PKG = 'packages://board?project=proj-1&scope=project';
const CALL = { package: 'agent-core', methods: ['GET'], path: 'sessions/*' };

function sessionOf(userId: string) {
  return { userId, projectId: 'proj-1', role: 'member', priority: 50, grantedFeatures: ['core.chat'] };
}

function surface(overrides: Record<string, unknown> = {}) {
  return {
    packageId: PKG,
    surfaceKind: 'widget',
    surfaceId: 'board',
    trust: 'trusted',
    fingerprint: 'fp-1',
    generation: 'gen-1',
    definition: { id: PKG, app: { calls: [CALL] } },
    ...overrides,
  };
}

function mint(userId = 'user-a', agentId?: string): string {
  return getPackageAssetScopeAuthority().mint({
    userId,
    projectId: 'proj-1',
    ...(agentId ? { agentId } : {}),
    packageId: PKG,
    purpose: 'document',
    surfaceKind: 'widget',
    surfaceId: 'board',
    renderer: 'iframe',
    trust: 'trusted',
    fingerprint: 'fp-1',
    generation: 'gen-1',
    surfaceRoot: '/tmp/never-read',
    entryRelPath: 'index.html',
  }).handle;
}

const ROUTE = { package: 'agent-core', method: 'GET', path: 'sessions/abc', query: { limit: '5' } };

function call(handle: unknown, method = 'neuralis/route', params: unknown = ROUTE): NextRequest {
  return new NextRequest('http://localhost:3100/api/package-app/call', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ handle, rpc: { jsonrpc: '2.0', id: 7, method, params } }),
  });
}

async function answer(res: Response): Promise<{ status: number; error?: string; result?: { status: number; body: unknown } }> {
  const body = (await res.json()) as { id: number; error?: { message: string }; result?: { status: number; body: unknown } };
  expect(body.id).toBe(7);
  return { status: res.status, error: body.error?.message, result: body.result };
}

beforeEach(() => {
  resetAppCallBudgetsForTests();
  mocks.config.clear();
  mocks.resolveSessionContext.mockImplementation(async () => sessionOf('user-a'));
  mocks.resolveVisiblePackageSurface.mockImplementation(async () => surface());
  mocks.getProjectById.mockImplementation(async () => ({ id: 'proj-1', packageCallApprovals: { [PKG]: [CALL] } }));
  mocks.routePackage.mockImplementation(async () => ({ status: 200, body: { sessions: ['abc'] } }));
  mocks.writeAuditLog.mockClear();
  mocks.routePackage.mockClear();
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('handlePackageAppCall — refusal layers and their positive pairs', () => {
  it('positive: an approved call runs the target route with the viewer\'s session, never interactive', async () => {
    const handle = mint();
    const out = await answer(await handlePackageAppCall(call(handle)));
    expect(out).toEqual({ status: 200, error: undefined, result: { status: 200, body: { sessions: ['abc'] } } });
    const [path, req] = mocks.routePackage.mock.calls[0] as [string[], PackageRouteRequest];
    expect(path).toEqual(['agent-core', 'sessions', 'abc']);
    expect(req.method).toBe('GET');
    expect(req.query).toEqual({ limit: '5' });
    expect(req.session.userId).toBe('user-a');
    expect(req.interactive).toBeUndefined();
    expect(mocks.writeAuditLog).toHaveBeenCalledTimes(1);
    const row = JSON.stringify(mocks.writeAuditLog.mock.calls[0][0]);
    expect(row).toContain('"action":"package.app_call"');
    expect(row).toContain('"status":200');
    expect(row).not.toContain(handle);
    expect(row).not.toContain('limit');
  });

  it('(1) no session ⇒ unauthenticated; a lost membership ⇒ forbidden', async () => {
    const handle = mint();
    mocks.resolveSessionContext.mockRejectedValueOnce(new SessionResolutionError(401, 'Unauthorized'));
    expect((await answer(await handlePackageAppCall(call(handle)))).error).toBe('unauthenticated');
    mocks.resolveSessionContext.mockRejectedValueOnce(new SessionResolutionError(403, 'Forbidden: no access to project'));
    expect((await answer(await handlePackageAppCall(call(handle)))).error).toBe('forbidden');
    expect(mocks.routePackage).not.toHaveBeenCalled();
  });

  it('(1) no signed-in person ⇒ unauthenticated BEFORE the handle is looked up, for a live and a bogus handle alike', async () => {
    const handle = mint();
    const lookup = vi.spyOn(getPackageAssetScopeAuthority(), 'get');
    mocks.getSessionUser.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    expect(await answer(await handlePackageAppCall(call(handle)))).toMatchObject({ status: 401, error: 'unauthenticated' });
    expect(await answer(await handlePackageAppCall(call('no-such-handle')))).toMatchObject({ status: 401, error: 'unauthenticated' });
    expect(lookup).not.toHaveBeenCalled();
    // Paired control: signed in, the same bogus handle reaches the lookup.
    expect((await answer(await handlePackageAppCall(call('no-such-handle')))).error).toBe('scope_not_found');
    expect(lookup).toHaveBeenCalledTimes(1);
    lookup.mockRestore();
  });

  it('(2) an unknown handle ⇒ scope_not_found; a malformed body ⇒ invalid_request', async () => {
    expect((await answer(await handlePackageAppCall(call('no-such-handle')))).error).toBe('scope_not_found');
    expect((await answer(await handlePackageAppCall(call(42)))).error).toBe('invalid_request');
  });

  it('(3) user A\'s handle under user B\'s session ⇒ forbidden, and A\'s scope stays live', async () => {
    const handle = mint('user-a');
    mocks.resolveSessionContext.mockImplementationOnce(async () => sessionOf('user-b'));
    const out = await answer(await handlePackageAppCall(call(handle)));
    expect(out).toMatchObject({ status: 403, error: 'forbidden' });
    expect(mocks.routePackage).not.toHaveBeenCalled();
    expect(mocks.writeAuditLog).not.toHaveBeenCalled();
    expect((await answer(await handlePackageAppCall(call(handle)))).status).toBe(200);
  });

  it('(3) a lost agent grant revokes the scope', async () => {
    const handle = mint('user-a', 'agent-1');
    mocks.resolveVerifiedAgentScope.mockImplementationOnce(async () => undefined);
    expect((await answer(await handlePackageAppCall(call(handle)))).error).toBe('scope_revoked');
    expect((await answer(await handlePackageAppCall(call(handle)))).error).toBe('scope_not_found');
  });

  it('(4) a fingerprint drift (the call list grew) revokes; the next call with that handle is refused', async () => {
    const handle = mint();
    mocks.resolveVisiblePackageSurface.mockImplementationOnce(async () => surface({ fingerprint: 'fp-2' }));
    expect((await answer(await handlePackageAppCall(call(handle)))).error).toBe('scope_revoked');
    expect((await answer(await handlePackageAppCall(call(handle)))).error).toBe('scope_not_found');
    expect(mocks.routePackage).not.toHaveBeenCalled();
  });

  it('(4) a surface no longer visible revokes', async () => {
    const handle = mint();
    mocks.resolveVisiblePackageSurface.mockImplementationOnce(async () => null);
    expect((await answer(await handlePackageAppCall(call(handle)))).error).toBe('scope_revoked');
  });

  it('(5) the per-user per-surface budget answers rate_limited, from the config key', async () => {
    mocks.config.set('packageAppCallsPerMin', 2);
    const handle = mint();
    expect((await answer(await handlePackageAppCall(call(handle)))).status).toBe(200);
    expect((await answer(await handlePackageAppCall(call(handle)))).status).toBe(200);
    expect((await answer(await handlePackageAppCall(call(handle)))).error).toBe('rate_limited');
    // Another user's budget on the same surface is their own.
    mocks.resolveSessionContext.mockImplementation(async () => sessionOf('user-b'));
    expect((await answer(await handlePackageAppCall(call(mint('user-b'))))).status).toBe(200);
  });

  it('(6) tools/call ⇒ method_not_found, audited without the body', async () => {
    const out = await answer(await handlePackageAppCall(call(mint(), 'tools/call', { name: 'secret-tool', arguments: { x: 'BODY' } })));
    expect(out).toMatchObject({ status: 404, error: 'method_not_found' });
    expect(mocks.routePackage).not.toHaveBeenCalled();
    expect(JSON.stringify(mocks.writeAuditLog.mock.calls[0][0])).not.toContain('BODY');
  });

  it('(6) a malformed neuralis/route ⇒ invalid_params', async () => {
    expect((await answer(await handlePackageAppCall(call(mint(), 'neuralis/route', { package: 'agent-core' })))).error).toBe('invalid_params');
  });

  it('(6) a bare-scope target or a "." / ".." path ⇒ invalid_params, before any matching', async () => {
    const bypass = [{ package: '@neuralis', methods: ['PUT'], path: 'admin/**' }];
    mocks.resolveVisiblePackageSurface.mockImplementation(async () => surface({ definition: { id: PKG, app: { calls: [CALL, ...bypass] } } }));
    mocks.getProjectById.mockImplementation(async () => ({ id: 'proj-1', packageCallApprovals: { [PKG]: [CALL, ...bypass] } }));
    const refused = [
      { package: '@neuralis', method: 'PUT', path: 'admin/platform-packages/x' },
      { package: 'agent-core', method: 'GET', path: 'sessions/..' },
      { package: 'agent-core', method: 'GET', path: 'sessions/%2e%2e' },
      { package: 'agent-core', method: 'GET', path: 'sessions/.' },
    ];
    for (const params of refused) {
      expect((await answer(await handlePackageAppCall(call(mint(), 'neuralis/route', params)))).error).toBe('invalid_params');
    }
    expect(mocks.routePackage).not.toHaveBeenCalled();
    // Paired control: the same approved entry with an ordinary segment runs.
    expect((await answer(await handlePackageAppCall(call(mint())))).status).toBe(200);
  });

  it('(6) the SAME package untrusted ⇒ package_not_trusted', async () => {
    mocks.resolveVisiblePackageSurface.mockImplementation(async () => surface({ trust: 'untrusted' }));
    const handle = getPackageAssetScopeAuthority().mint({
      userId: 'user-a', projectId: 'proj-1', packageId: PKG, purpose: 'document', surfaceKind: 'widget', surfaceId: 'board',
      renderer: 'iframe', trust: 'untrusted', fingerprint: 'fp-1', generation: 'gen-1', surfaceRoot: '/tmp/never-read', entryRelPath: 'index.html',
    }).handle;
    expect((await answer(await handlePackageAppCall(call(handle)))).error).toBe('package_not_trusted');
    expect(mocks.routePackage).not.toHaveBeenCalled();
  });

  describe('(6) a runner-hosted (confined) package\'s own frame', () => {
    const OWN = { package: PKG, methods: ['GET'], path: 'jobs/*' };
    const mintConfined = (): string => getPackageAssetScopeAuthority().mint({
      userId: 'user-a', projectId: 'proj-1', packageId: PKG, purpose: 'document', surfaceKind: 'widget', surfaceId: 'board',
      renderer: 'iframe', trust: 'confined', fingerprint: 'fp-1', generation: 'gen-1', surfaceRoot: '/tmp/never-read', entryRelPath: 'index.html',
    }).handle;
    beforeEach(() => {
      // The adopted catalog entry may carry another level's list; the viewer's level decides.
      mocks.resolveVisiblePackageSurface.mockImplementation(async () => surface({ trust: 'confined', definition: { id: PKG, app: { calls: [CALL] } } }));
      mocks.callsFor.mockImplementation(() => ({ scopeKey: 'project:proj-1', calls: [OWN], installedBy: { via: 'person' } }));
      mocks.getProjectById.mockImplementation(async () => ({ id: 'proj-1' }));
    });

    it('a declared own route answers with the VIEWER\'s session, never interactive, with no project approval entry', async () => {
      mocks.routePackage.mockImplementationOnce(async () => ({ status: 200, body: { jobs: [] } }));
      const out = await answer(await handlePackageAppCall(call(mintConfined(), 'neuralis/route', { package: PKG, method: 'GET', path: 'jobs/1' })));
      expect(out.result).toEqual({ status: 200, body: { jobs: [] } });
      const req = mocks.routePackage.mock.calls[0][1] as PackageRouteRequest;
      expect(req.session.userId).toBe('user-a');
      expect(req.interactive).toBeUndefined();
      expect(mocks.callsFor).toHaveBeenCalledWith(PKG, { projectId: 'proj-1', userId: 'user-a' });
    });

    it('a row an agent\'s run approved: its frame calls only what the project approved (as a trusted frame); a person-approved row stays declared-only', async () => {
      const own = { package: PKG, method: 'GET', path: 'jobs/1' };
      const level = (installedBy?: { via: string }) => () => ({ scopeKey: 'project:proj-1', calls: [OWN], ...(installedBy ? { installedBy } : {}) });
      mocks.routePackage.mockImplementation(async () => ({ status: 200, body: { jobs: [] } }));
      // agent-approved, nothing approved by the project ⇒ refused before any dispatch
      mocks.callsFor.mockImplementation(level({ via: 'agent' }));
      expect(await answer(await handlePackageAppCall(call(mintConfined(), 'neuralis/route', own)))).toMatchObject({ status: 403, error: 'call_not_approved' });
      expect(mocks.routePackage).not.toHaveBeenCalled();
      // no provenance on the hosted row ⇒ judged as an agent's (fail closed)
      mocks.callsFor.mockImplementation(level(undefined));
      expect(await answer(await handlePackageAppCall(call(mintConfined(), 'neuralis/route', own)))).toMatchObject({ status: 403, error: 'call_not_approved' });
      expect(mocks.routePackage).not.toHaveBeenCalled();
      // agent-approved, an approval under the bare name or another level's row does not count
      mocks.callsFor.mockImplementation(level({ via: 'agent' }));
      mocks.getProjectById.mockImplementation(async () => ({ id: 'proj-1', packageCallApprovals: { [PKG]: [OWN], [`${PKG}@local?user:proj-1:user-a`]: [OWN] } }));
      expect(await answer(await handlePackageAppCall(call(mintConfined(), 'neuralis/route', own)))).toMatchObject({ status: 403, error: 'call_not_approved' });
      // the project approved the entry for THIS level's row ⇒ answers
      mocks.getProjectById.mockImplementation(async () => ({ id: 'proj-1', packageCallApprovals: { [`${PKG}@local?project:proj-1`]: [OWN] } }));
      expect((await answer(await handlePackageAppCall(call(mintConfined(), 'neuralis/route', own)))).result).toEqual({ status: 200, body: { jobs: [] } });
      // person-approved (the UI or their CLI), no project approval ⇒ declared is enough
      mocks.getProjectById.mockImplementation(async () => ({ id: 'proj-1' }));
      for (const via of ['person', 'cli']) {
        mocks.callsFor.mockImplementation(level({ via }));
        expect((await answer(await handlePackageAppCall(call(mintConfined(), 'neuralis/route', own)))).result).toEqual({ status: 200, body: { jobs: [] } });
      }
    });

    it('a target the viewer\'s level does not declare ⇒ call_not_declared (the adopted entry\'s list does not count)', async () => {
      expect((await answer(await handlePackageAppCall(call(mintConfined())))).error).toBe('call_not_declared');
      expect(mocks.routePackage).not.toHaveBeenCalled();
    });

    it('a viewer no level of the name reaches ⇒ the answer of an invisible surface', async () => {
      mocks.callsFor.mockImplementation(() => undefined);
      expect(await answer(await handlePackageAppCall(call(mintConfined(), 'neuralis/route', { package: PKG, method: 'GET', path: 'jobs/1' })))).toMatchObject({ status: 410, error: 'scope_revoked' });
      expect(mocks.routePackage).not.toHaveBeenCalled();
    });
  });

  it('(6) a path no declared entry covers ⇒ call_not_declared', async () => {
    const out = await answer(await handlePackageAppCall(call(mint(), 'neuralis/route', { package: 'agent-core', method: 'DELETE', path: 'sessions/abc' })));
    expect(out.error).toBe('call_not_declared');
    expect((await answer(await handlePackageAppCall(call(mint(), 'neuralis/route', { package: 'admin', method: 'GET', path: 'sessions/abc' })))).error).toBe('call_not_declared');
  });

  it('(6) a declared entry the project has not approved ⇒ call_not_approved (the list starts empty)', async () => {
    mocks.getProjectById.mockImplementation(async () => ({ id: 'proj-1' }));
    const out = await answer(await handlePackageAppCall(call(mint())));
    expect(out).toMatchObject({ status: 403, error: 'call_not_approved' });
    expect(mocks.routePackage).not.toHaveBeenCalled();
  });

  it('(7) the target route\'s own refusal reaches the frame as its result', async () => {
    mocks.routePackage.mockImplementationOnce(async () => ({ status: 403, body: { error: 'Forbidden' } }));
    expect((await answer(await handlePackageAppCall(call(mint())))).result).toEqual({ status: 403, body: { error: 'Forbidden' } });
  });

  it('(7) a JSON answer with media-type parameters is relayed; a stream answer is refused and cancelled', async () => {
    mocks.routePackage.mockImplementationOnce(async () => ({ status: 200, headers: { 'content-type': 'application/json; charset=utf-8' }, body: { ok: 1 } }));
    expect((await answer(await handlePackageAppCall(call(mint())))).result).toEqual({ status: 200, body: { ok: 1 } });
    let cancelled = false;
    const stream = new ReadableStream({ pull: () => undefined, cancel: () => { cancelled = true; } });
    mocks.routePackage.mockImplementationOnce(async () => ({ status: 200, headers: { 'content-type': 'text/event-stream' }, body: stream }));
    expect(await answer(await handlePackageAppCall(call(mint())))).toMatchObject({ status: 502, error: 'unsupported_response' });
    expect(cancelled).toBe(true);
  });

  it('(7) the answer is bounded by the UI result cap', async () => {
    mocks.config.set('toolResultMetaCapChars', 2_000);
    mocks.routePackage.mockImplementationOnce(async () => ({ status: 200, body: { items: Array.from({ length: 500 }, (_, i) => `item-${i}`) } }));
    const out = await answer(await handlePackageAppCall(call(mint())));
    expect(JSON.stringify(out.result?.body).length).toBeLessThanOrEqual(2_000);
  });

  it('no refusal names a feature id, a package root or the handle', async () => {
    const handle = mint();
    mocks.resolveSessionContext.mockImplementationOnce(async () => sessionOf('user-b'));
    const texts = [JSON.stringify(await (await handlePackageAppCall(call(handle))).json())];
    mocks.getProjectById.mockImplementation(async () => ({ id: 'proj-1' }));
    texts.push(JSON.stringify(await (await handlePackageAppCall(call(handle))).json()));
    for (const text of texts) {
      expect(text).not.toContain(handle);
      expect(text).not.toContain('/tmp/never-read');
      expect(text).not.toContain('core.chat');
      expect(text).not.toContain('packages://');
    }
  });
});

describe('callPackageRoute — a runner-hosted package calls under its live caller', () => {
  const session = { userId: 'user-a', projectId: 'proj-1' } as never;
  it('a declared call runs with the CALLER\'s session; the runner origin needs no frame approval and is audited as the runner', async () => {
    const { callPackageRoute } = await import('@/server/packages/usecases/packageAppCall');
    const out = await callPackageRoute({ session, callerPackageId: PKG, declared: [CALL], origin: { kind: 'runner' }, method: 'neuralis/route', params: { package: 'agent-core', method: 'GET', path: 'sessions/abc', query: { limit: '5' } } });
    expect(out).toEqual({ ok: true, status: 200, body: { sessions: ['abc'] } });
    const [, req] = mocks.routePackage.mock.calls[0] as [string[], PackageRouteRequest];
    expect(req.session.userId).toBe('user-a');
    expect(JSON.stringify(mocks.writeAuditLog.mock.calls[0][0])).toContain('"origin":"runner"');
  });
  it('an undeclared call is call_not_declared and the route never runs (paired with the declared one above)', async () => {
    const { callPackageRoute } = await import('@/server/packages/usecases/packageAppCall');
    const out = await callPackageRoute({ session, callerPackageId: PKG, declared: [], origin: { kind: 'runner' }, method: 'neuralis/route', params: { package: 'agent-core', method: 'GET', path: 'sessions/abc' } });
    expect(out).toEqual({ ok: false, refusal: 'call_not_declared' });
    expect(mocks.routePackage).not.toHaveBeenCalled();
  });
});
