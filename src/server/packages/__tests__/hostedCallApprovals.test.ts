/**
 * A package runner's row an agent's run approved: its frames call only what
 * the PROJECT approved, per level. Driven through the real doors — the
 * cookie list, the `calls` approval, the `trust` revoke — and the real frame
 * bridge (`handlePackageAppCall`) over one in-memory project record.
 *
 * Pinned: the agent row's waiting calls are listed under the id that approves
 * them; approving it lets that level's frame call, and the project row (or a
 * user row) stays pending; an update that changes the declared list leaves the
 * changed entry pending; the revoke clears that level only; another member,
 * whom the agent row does not reach, gets the answer of an unknown package.
 */
import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { installRowReaches, installScopeKey, packageInstanceId } from '@neuralis/package-system/contracts';
import type { InstallRecord, InstallScope, PackageAppCall } from '@neuralis/package-system/contracts';

const h = vi.hoisted(() => ({
  user: 'owner',
  agentId: undefined as string | undefined,
  managers: new Set<string>(),
  project: { id: 'harlow-2', packageCallApprovals: undefined as Record<string, unknown[]> | undefined },
  rows: [] as Array<Record<string, unknown>>,
  manifests: new Map<string, { app?: { calls?: unknown[] } }>(),
  audit: [] as Array<Record<string, unknown>>,
  routed: [] as unknown[],
}));

vi.mock('@/server/packages/packageReadFloor', () => ({
  NO_READ_HIDDEN: { hiddenPackageIds: new Set<string>(), hiddenFileKeys: new Set<string>() },
  loadReadHiddenView: async () => ({ hiddenPackageIds: new Set<string>(), hiddenFileKeys: new Set<string>() }),
  loadPackageReadVerdict: async () => 'visible',
  isPackageReadVisible: async () => true,
  loadVisibleDisabledPackageIds: async () => new Set<string>(),
}));
vi.mock('@/server/auth/session', () => ({ requireSession: async () => ({ id: h.user }), getSessionUser: async () => ({ id: h.user }) }));
vi.mock('@/server/logging/setup', () => {
  const l: Record<string, unknown> = { debug() {}, info() {}, warn() {}, error() {} };
  l.child = () => l;
  return { getLogger: () => l };
});
vi.mock('@/server/projects/access', () => ({
  resolveProjectAccess: async (userId: string, projectId: string) => (projectId === h.project.id
    ? { project: h.project, member: { role: 'r' }, role: { canManageRoles: false, grantedFeatures: ['project.packages'] }, session: { userId, projectId, grantedFeatures: ['project.packages'] } }
    : null),
  canManagePackages: (access: { session: { userId: string } }) => h.managers.has(access.session.userId),
}));
vi.mock('@/server/store/ProjectStore', () => ({
  getProjectById: async (projectId: string) => (projectId === h.project.id ? h.project : null),
  setPackageTrust: async () => true,
  setPackageAccessFeature: async () => true,
  setPackageCallApprovals: async (_projectId: string, key: string, approved: unknown[] | null) => {
    const next = { ...(h.project.packageCallApprovals ?? {}) };
    if (!approved || approved.length === 0) delete next[key];
    else next[key] = approved;
    h.project.packageCallApprovals = Object.keys(next).length > 0 ? next : undefined;
    return true;
  },
}));
vi.mock('@/server/store/AuditStore', () => ({ writeAuditLog: async (entry: Record<string, unknown>) => { h.audit.push(entry); } }));
vi.mock('@/server/store/PlatformConfigStore', () => ({
  getPlatformConfigStore: () => ({ get: () => { throw new Error('Config key not registered'); } }),
}));
vi.mock('@/server/packages/projectPackages', () => ({
  resolveProjectPackageInstance: async () => null,
  ensureProjectPackagesLoaded: async () => {},
  listAllActivatedPackages: () => [],
  listDisabledPackageRows: () => [],
  packageOriginDevice: () => undefined,
  resetProjectPackageActivation: () => {},
  resyncProjectPackages: async () => ({ scanned: 0, errors: [] }),
}));
vi.mock('@/server/packages/PackageRuntimeManager', () => ({
  getPackageRuntimeManager: () => ({
    getLoader: () => ({ getStatus: () => ({ status: 'loaded' }) }),
    getPackageOwnerScope: () => undefined,
    getPackageOwnerOrigin: () => undefined,
  }),
}));
vi.mock('@/server/packages/runtime', () => ({
  getCommunityPackageRegistry: () => ({
    getPackage: (id: string) => (id === 'harlow-tools' ? { id, name: 'harlow-tools', access: { trust: 'confined' } } : undefined),
    listPackages: () => [],
  }),
}));
// The live table of runner rows (`builtinSlots`), over `h.rows`.
vi.mock('@/server/host/builtinSlots', () => {
  const rows = (): InstallRecord[] => h.rows as unknown as InstallRecord[];
  return {
    BUILTIN_PACKAGE_IDS: new Set<string>(),
    RUNTIME_INSTALL_DISCOVERY: { installed: new Set<string>(), rows: [] },
    hostedNames: () => [...new Set(rows().map((r) => r.name))],
    isHostedName: (id: string) => rows().some((r) => r.name === id),
    hostedRowsIn: (name: string, projectId: string) => rows().filter((r) => r.name === name && r.scope.level !== 'platform' && r.scope.projectId === projectId),
    hostedRuntimeRow: (name: string, scopeKey: string) => rows().find((r) => r.name === name && installScopeKey(r.scope) === scopeKey),
    runtimeRowTree: (row: InstallRecord) => `/store/${installScopeKey(row.scope)}`,
    codeReachOf: (id: string, caller: { projectId: string; userId?: string; agentId?: string }) => {
      const named = rows().filter((r) => r.name === id);
      if (named.length === 0) return 'exempt';
      return named.some((r) => installRowReaches(r, caller)) ? 'reaches' : 'hidden';
    },
    runtimeRowOf: () => undefined,
  };
});
vi.mock('@/server/packages/install/hostPlatformPackages', () => ({
  hostedRowId: (row: InstallRecord & { scope: Exclude<InstallScope, { level: 'platform' }> }) => packageInstanceId({
    kind: 'installed', name: row.name, origin: row.origin, projectId: row.scope.projectId,
    scope: row.scope.level === 'project' ? { kind: 'project' } : row.scope.level === 'user' ? { kind: 'user', userId: row.scope.userId } : { kind: 'agent', userId: row.scope.userId, agentId: row.scope.agentId },
  }),
  hostedRowManifest: (tree: string) => h.manifests.get(tree),
}));
// The frame bridge's own seams: the cookie session, a visible confined surface, and the runners'
// answer of which level a viewer reaches (the most specific one, as `HostedPackages.rowFor`).
vi.mock('@/server/auth/resolveSessionContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/auth/resolveSessionContext')>()),
  resolveSessionContext: async () => ({ userId: h.user, projectId: 'harlow-2', role: 'owner', priority: 100, grantedFeatures: ['core.chat'] }),
}));
vi.mock('@/server/auth/resolveVerifiedAgentScope', () => ({ resolveVerifiedAgentScope: async (_s: unknown, agentId?: string) => agentId }));
vi.mock('@/server/packages/packageVisibility', () => ({
  resolveVisiblePackageSurface: async () => ({ packageId: 'harlow-tools', surfaceKind: 'widget', surfaceId: 'panel', trust: 'confined', fingerprint: 'fp', generation: 'g', definition: { id: 'harlow-tools' } }),
  // The Packages panel row: one manifest per name here, the registry's.
  hostedCallerLevel: () => undefined,
  isHostedUnreached: () => false,
}));
vi.mock('@/server/host/bootstrap', () => ({
  getRuntime: async () => ({
    whenReady: async () => undefined,
    routePackage: async (...args: unknown[]) => { h.routed.push(args); return { status: 200, body: { pong: true } }; },
    hosted: {
      callsFor: (name: string, caller: { projectId: string; userId?: string; agentId?: string }) => {
        const named = (h.rows as unknown as InstallRecord[]).filter((r) => r.name === name && installRowReaches(r, caller));
        const row = ['agent', 'user', 'project'].map((level) => named.find((r) => r.scope.level === level)).find(Boolean);
        return row ? { scopeKey: installScopeKey(row.scope), calls: h.manifests.get(`/store/${installScopeKey(row.scope)}`)?.app?.calls, ...(row.installedBy ? { installedBy: row.installedBy } : {}) } : undefined;
      },
    },
  }),
}));

import { GET as LIST } from '@/app/api/projects/[id]/packages/route';
import { PUT as CALLS } from '@/app/api/projects/[id]/packages/[slug]/calls/route';
import { PUT as TRUST } from '@/app/api/projects/[id]/packages/[slug]/trust/route';
import { handlePackageAppCall, resetAppCallBudgetsForTests } from '@/server/packages/appCall';
import { getPackageAssetScopeAuthority } from '@/server/packages/PackageAssetScopeAuthority';

const PING: PackageAppCall = { package: 'harlow-tools', methods: ['GET'], path: 'ping' };
const NOTES: PackageAppCall = { package: 'harlow-tools', methods: ['GET'], path: 'notes/*' };
const PROJECT: InstallScope = { level: 'project', projectId: 'harlow-2' };
const AGENT: InstallScope = { level: 'agent', projectId: 'harlow-2', userId: 'owner', agentId: 'builder' };
const AGENT_ROW = packageInstanceId({ kind: 'installed', name: 'harlow-tools', origin: 'local', projectId: 'harlow-2', scope: { kind: 'agent', userId: 'owner', agentId: 'builder' } });

function install(scope: InstallScope, via: 'agent' | 'person', calls: PackageAppCall[]): void {
  h.rows = h.rows.filter((r) => installScopeKey(r.scope as InstallScope) !== installScopeKey(scope));
  h.rows.push({ name: 'harlow-tools', kind: 'code', origin: 'local', scope, installedBy: via === 'agent' ? { via: 'agent', agentId: 'builder' } : { via: 'person' } });
  h.manifests.set(`/store/${installScopeKey(scope)}`, { app: { calls } });
}

const params = (slug?: string) => ({ params: Promise.resolve({ id: 'harlow-2', ...(slug ? { slug } : {}) }) as Promise<{ id: string; slug: string }> });
const put = (body: unknown) => new Request('http://h/x', { method: 'PUT', body: JSON.stringify(body) }) as never;

async function listed(): Promise<Array<{ id: string; ownerScope: unknown; pendingCalls?: PackageAppCall[] }>> {
  const res = await LIST(new Request('http://h/x') as never, params());
  expect(res.status).toBe(200);
  return ((await res.json()) as { packages: Array<{ id: string; ownerScope: unknown; pendingCalls?: PackageAppCall[] }> }).packages;
}

/** The frame of the agent's (or, without one, the person's) view calls `ping`. */
async function frameCall(agentId?: string): Promise<string> {
  const handle = getPackageAssetScopeAuthority().mint({
    userId: h.user, projectId: 'harlow-2', ...(agentId ? { agentId } : {}), packageId: 'harlow-tools', purpose: 'document', surfaceKind: 'widget', surfaceId: 'panel',
    renderer: 'iframe', trust: 'confined', fingerprint: 'fp', generation: 'g', surfaceRoot: '/tmp/never-read', entryRelPath: 'index.html',
  }).handle;
  const res = await handlePackageAppCall(new NextRequest('http://localhost/api/package-app/call', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ handle, rpc: { jsonrpc: '2.0', id: 1, method: 'neuralis/route', params: { package: 'harlow-tools', method: 'GET', path: 'ping' } } }),
  }));
  const body = (await res.json()) as { error?: { message: string }; result?: { status: number } };
  return body.error?.message ?? `status ${body.result?.status}`;
}

beforeEach(() => {
  resetAppCallBudgetsForTests();
  h.user = 'owner';
  h.managers = new Set(['owner', 'maya']);
  h.project.packageCallApprovals = undefined;
  h.rows = [];
  h.manifests.clear();
  h.audit = [];
  h.routed = [];
  install(PROJECT, 'agent', [PING]);
  install(AGENT, 'agent', [PING]);
});

describe('the project approves an agent-approved runner row\'s calls, per level', () => {
  it('pending → approve → that level\'s frame calls; the project row stays pending', async () => {
    const rows = await listed();
    expect(rows.find((r) => r.id === AGENT_ROW)).toMatchObject({ ownerScope: { kind: 'agent', userId: 'owner', agentId: 'builder' }, pendingCalls: [PING] });
    expect(rows.find((r) => r.id === 'harlow-tools')).toMatchObject({ ownerScope: { kind: 'project' }, pendingCalls: [PING] });
    expect(await frameCall('builder')).toBe('call_not_approved');

    const res = await CALLS(put({ calls: [PING] }), params(AGENT_ROW));
    expect(res.status).toBe(200);
    expect(h.project.packageCallApprovals).toEqual({ [AGENT_ROW]: [PING] });
    expect(h.audit.filter((a) => a.action === 'package.calls.approve')).toEqual([expect.objectContaining({ target: `harlow-2/${AGENT_ROW}` })]);
    expect(await frameCall('builder')).toBe('status 200');
    // the project row (the person's frame without the agent) is another level: still pending
    expect(await frameCall()).toBe('call_not_approved');
    expect((await listed()).find((r) => r.id === 'harlow-tools')?.pendingCalls).toEqual([PING]);
    expect((await listed()).find((r) => r.id === AGENT_ROW)?.pendingCalls).toEqual([]);
  });

  it('the bare name approves the project row only; a person-approved level needs nothing and is not listed as waiting', async () => {
    install(AGENT, 'person', [PING]);
    expect((await CALLS(put({ calls: [PING] }), params('harlow-tools'))).status).toBe(200);
    expect(Object.keys(h.project.packageCallApprovals ?? {})).toEqual([packageInstanceId({ kind: 'installed', name: 'harlow-tools', origin: 'local', projectId: 'harlow-2', scope: { kind: 'project' } })]);
    expect(await frameCall()).toBe('status 200');
    expect(await frameCall('builder')).toBe('status 200');
    expect((await listed()).some((r) => r.id === AGENT_ROW)).toBe(false);
  });

  it('an update that changes the declared list leaves the changed entry pending; the approved one still calls', async () => {
    expect((await CALLS(put({ calls: [PING] }), params(AGENT_ROW))).status).toBe(200);
    install(AGENT, 'agent', [PING, NOTES]);
    expect((await listed()).find((r) => r.id === AGENT_ROW)?.pendingCalls).toEqual([NOTES]);
    expect(await frameCall('builder')).toBe('status 200');
    // a list shown before the update approves nothing
    expect((await CALLS(put({ calls: [] }), params(AGENT_ROW))).status).toBe(409);
    expect((await CALLS(put({ calls: [NOTES] }), params(AGENT_ROW))).status).toBe(200);
    expect(h.project.packageCallApprovals?.[AGENT_ROW]).toEqual([PING, NOTES]);
  });

  it('the revoke (trust null) clears that level only; trusting a runner row is refused', async () => {
    expect((await CALLS(put({ calls: [PING] }), params(AGENT_ROW))).status).toBe(200);
    expect((await CALLS(put({ calls: [PING] }), params('harlow-tools'))).status).toBe(200);
    expect((await TRUST(put({ trust: 'trusted' }), params(AGENT_ROW))).status).toBe(400);
    expect((await TRUST(put({ trust: null }), params(AGENT_ROW))).status).toBe(200);
    expect(h.audit.at(-1)).toMatchObject({ action: 'package.trust.change', target: `harlow-2/${AGENT_ROW}`, details: { trust: null, via: 'person' } });
    expect(await frameCall('builder')).toBe('call_not_approved');
    expect(await frameCall()).toBe('status 200');
  });

  it('another member the agent row does not reach gets the unknown-package answer; a non-manager the 403 first', async () => {
    h.user = 'maya';
    const unknown = await CALLS(put({ calls: [PING] }), params(AGENT_ROW));
    const nowhere = await CALLS(put({ calls: [PING] }), params('nope-pkg'));
    expect([unknown.status, nowhere.status]).toEqual([404, 404]);
    expect([await unknown.json(), await nowhere.json()].map((b) => (b as { code: string }).code)).toEqual(['package_not_found', 'package_not_found']);
    expect((await TRUST(put({ trust: null }), params(AGENT_ROW))).status).toBe(404);
    expect((await listed()).some((r) => r.id === AGENT_ROW)).toBe(false);
    h.managers.delete('maya');
    expect((await CALLS(put({ calls: [PING] }), params(AGENT_ROW))).status).toBe(403);
    expect(h.project.packageCallApprovals).toBeUndefined();
  });
});
