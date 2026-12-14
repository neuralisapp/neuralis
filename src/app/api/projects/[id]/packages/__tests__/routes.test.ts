/**
 * The cookie doors of project-package governance — list, trust and the
 * access feature — over the ONE shared body in `rescanProjectPackages.ts`
 * (the admin `project-packages` route reaches the same body through the
 * package-maintenance port).
 *
 * Pinned: the FRESH `canManagePackages` floor answers 403 before anything is
 * read or written; a package outside the caller's WRITE reach answers the same
 * 404 as an unknown one, for every action (the access feature included — it
 * used to store an override under any id string); a native package's trust
 * never moves; every write carries its provenance on the audit row; the list
 * leaves out another member's package for a caller without `files.readOthers`
 * and stamps trust from the runtime, never the manifest.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

// The read floor has its own suite (`server/packages/__tests__/packageReadFloor.test.ts`);
// here every caller may read every source package file.
vi.mock('@/server/packages/packageReadFloor', () => ({
  NO_READ_HIDDEN: { hiddenPackageIds: new Set<string>(), hiddenFileKeys: new Set<string>() },
  loadReadHiddenView: async () => ({ hiddenPackageIds: new Set<string>(), hiddenFileKeys: new Set<string>() }),
  loadPackageReadVerdict: async () => 'visible',
  isPackageReadVisible: async () => true,
  // brain-core's source-level + path answer for the request's own session (its own arms: packageReadFloor.test.ts).
  loadVisibleDisabledPackageIds: async (session: { userId: string }, _projectId: string, rows: Array<{ packageId: string; sourceSlug: string }>) => {
    if (rows.length > 0) h.disabledAsks.push(session.userId);
    const slugs = new Set(h.readableDisabled.get(session.userId) ?? []);
    return new Set(rows.filter((row) => slugs.has(row.sourceSlug)).map((row) => row.packageId));
  },
}));
import type { PackageDefinition, SourceScope } from '@neuralis/package-system/contracts';
import { packageInstanceId } from '@neuralis/package-system/contracts';

const h = vi.hoisted(() => ({
  manager: true,
  granted: ['project.packages'] as string[],
  project: { id: 'p1', packageTrust: {} as Record<string, string>, packageAccessFeature: {} as Record<string, string>, packageCallApprovals: {} as Record<string, unknown[]> },
  records: new Map<string, { packageId: string; packageRoot: string; ownerScope?: unknown; ownerOrigin?: unknown; definition: Record<string, unknown> }>(),
  registry: new Map<string, Record<string, unknown>>(),
  owners: new Map<string, unknown>(),
  origins: new Map<string, unknown>(),
  status: new Map<string, { status: string; reason?: string; declaredAppCalls?: Array<{ package: string; methods: string[]; path: string }> }>(),
  activated: [] as string[],
  trustWrites: [] as unknown[][],
  featureWrites: [] as unknown[][],
  approvalWrites: [] as unknown[][],
  audit: [] as Array<Record<string, unknown>>,
  reloads: [] as string[],
  disabledRows: [] as Array<{ packageId: string; sourceSlug: string; name: string; version?: string; originUri: string; ownerScope: unknown }>,
  readableDisabled: new Map<string, string[]>(),
  disabledAsks: [] as string[],
  /** `@neuralis/brain-core`'s install-row reach per caller; default: no row (`exempt`). */
  reach: ((_caller: { projectId: string; userId?: string }) => 'exempt') as (caller: { projectId: string; userId?: string }) => 'exempt' | 'reaches' | 'hidden',
}));

vi.mock('@/server/auth/session', () => ({ requireSession: async () => ({ id: 'u1' }) }));
vi.mock('@/server/logging/setup', () => {
  const l: Record<string, unknown> = { debug() {}, info() {}, warn() {}, error() {} };
  l.child = () => l;
  return { getLogger: () => l };
});
vi.mock('@/server/projects/access', () => ({
  resolveProjectAccess: async (userId: string, projectId: string) => (projectId === h.project.id
    ? { project: h.project, member: { role: 'r' }, role: { canManageRoles: false, grantedFeatures: h.granted }, session: { userId, projectId, grantedFeatures: h.granted } }
    : null),
  canManagePackages: () => h.manager,
}));
vi.mock('@/server/store/ProjectStore', () => ({
  // Read only by the pre-extraction routes (the red-first run); the shared body takes the project from its access read.
  getProjectById: async (projectId: string) => (projectId === h.project.id ? h.project : null),
  setPackageTrust: async (...args: unknown[]) => { h.trustWrites.push(args); return true; },
  setPackageAccessFeature: async (...args: unknown[]) => { h.featureWrites.push(args); return true; },
  setPackageCallApprovals: async (...args: unknown[]) => { h.approvalWrites.push(args); return true; },
}));
vi.mock('@/server/store/AuditStore', () => ({ writeAuditLog: async (entry: Record<string, unknown>) => { h.audit.push(entry); } }));
vi.mock('@/server/packages/projectPackages', () => ({
  resolveProjectPackageInstance: async (_projectId: string, packageId: string) => h.records.get(packageId) ?? null,
  ensureProjectPackagesLoaded: async () => {},
  listAllActivatedPackages: () => [
    ...h.activated.map((packageId) => ({ packageId, source: 'local-dir', sourceRoot: '/srv/secret/path' })),
    ...h.disabledRows.map((row) => ({ packageId: row.packageId, source: 'local-dir', sourceDisabled: true, sourceSlug: row.sourceSlug })),
  ],
  listDisabledPackageRows: () => h.disabledRows,
  packageOriginDevice: () => undefined,
  resetProjectPackageActivation: () => {},
  resyncProjectPackages: async () => ({ scanned: 0, errors: [] }),
}));
vi.mock('@/server/packages/PackageRuntimeManager', () => ({
  getPackageRuntimeManager: () => ({
    reloadProjectPackage: async (_projectId: string, packageId: string) => { h.reloads.push(packageId); },
    getLoader: () => ({ getStatus: (id: string) => h.status.get(id) }),
    getPackageOwnerScope: (_projectId: string, id: string) => h.owners.get(id),
    getPackageOwnerOrigin: (_projectId: string, id: string) => h.origins.get(id),
  }),
}));
vi.mock('@/server/packages/runtime', () => ({
  getCommunityPackageRegistry: () => ({
    getPackage: (id: string) => h.registry.get(id),
    listPackages: () => [...h.registry.values()],
  }),
}));
vi.mock('@/server/host/builtinSlots', () => ({
  BUILTIN_PACKAGE_IDS: new Set(['@neuralis/brain-core']),
  RUNTIME_INSTALL_DISCOVERY: { installed: new Set(['@neuralis/brain-core']), rows: [] },
  codeReachOf: (_id: string, caller: { projectId: string; userId?: string }) => h.reach(caller),
  runtimeRowOf: () => undefined,
  hostedNames: () => [],
  isHostedName: () => false,
  hostedAgentApprovedIn: () => false,
}));

import { GET as LIST } from '../route';
import { PUT as TRUST } from '../[slug]/trust/route';
import { PUT as ACCESS } from '../[slug]/access-feature/route';
import { PUT as CALLS } from '../[slug]/calls/route';

const id = (dir: string, scope: SourceScope = { kind: 'project' }): string => packageInstanceId({ originUri: `packages://${dir}`, projectId: 'p1', scope });
const OWN = id('demo');
const OTHERS = id('theirs', { kind: 'user', userId: 'u2' });
const DEVICE = id('laptop', { kind: 'user', userId: 'u2' });
const UNKNOWN = id('nowhere');

function addPackage(packageId: string, ownerScope: SourceScope | undefined, extra: Partial<PackageDefinition> = {}, plane?: 'local' | 'device'): void {
  const definition = { id: packageId, name: packageId.split('?')[0].replace('packages://', ''), access: { trust: 'untrusted' }, ...extra };
  h.records.set(packageId, { packageId, packageRoot: `/projects/p1/_packages/${packageId}`, ...(ownerScope ? { ownerScope } : {}), ...(plane ? { ownerOrigin: { plane } } : {}), definition });
  h.registry.set(packageId, definition);
  if (ownerScope) h.owners.set(packageId, ownerScope);
  if (plane) h.origins.set(packageId, { plane });
  h.activated.push(packageId);
  h.status.set(packageId, { status: 'loaded' });
}

const params = (slug?: string) => ({ params: Promise.resolve({ id: 'p1', ...(slug ? { slug } : {}) }) as Promise<{ id: string; slug: string }> });
const put = (body: unknown) => new Request('http://h/x', { method: 'PUT', body: JSON.stringify(body) }) as never;
const post = () => new Request('http://h/x', { method: 'POST' }) as never;

beforeEach(() => {
  h.manager = true;
  h.granted = ['project.packages'];
  h.project.packageTrust = {};
  h.project.packageAccessFeature = {};
  h.project.packageCallApprovals = {};
  for (const map of [h.records, h.registry, h.owners, h.origins, h.status]) map.clear();
  h.activated = [];
  h.disabledRows = [];
  h.readableDisabled.clear();
  h.disabledAsks = [];
  h.trustWrites = [];
  h.featureWrites = [];
  h.approvalWrites = [];
  h.audit = [];
  h.reloads = [];
  h.reach = () => 'exempt';
  addPackage(OWN, undefined, { requires: { defaultRoleGrants: { member: ['demo.use'] } } } as Partial<PackageDefinition>);
  addPackage(OTHERS, { kind: 'user', userId: 'u2' });
  h.registry.set('@neuralis/brain-core', { id: '@neuralis/brain-core', name: 'Brain', access: { trust: 'native' }, requires: { accessFeature: 'files.read' } });
});

describe('the FRESH canManagePackages floor', () => {
  it('answers 403 on every door before reading or writing anything', async () => {
    h.manager = false;
    const answers = [
      await LIST(post(), params()),
      await TRUST(put({ trust: 'trusted' }), params(OWN)),
      await ACCESS(put({ featureId: 'files.read' }), params(OWN)),
    ];
    expect(answers.map((r) => r.status)).toEqual([403, 403, 403]);
    expect([h.trustWrites, h.featureWrites, h.audit, h.reloads].map((list) => list.length)).toEqual([0, 0, 0, 0]);
  });
});

describe('a package outside the caller\'s write reach answers like an absent one', () => {
  it('trust and the access feature give the SAME 404 for another member\'s package and an unknown id', async () => {
    for (const target of [OTHERS, UNKNOWN]) {
      const answers = [
        await TRUST(put({ trust: 'trusted' }), params(target)),
        await ACCESS(put({ featureId: 'files.read' }), params(target)),
      ];
      expect(answers.map((r) => r.status)).toEqual([404, 404]);
      const bodies = await Promise.all(answers.map((r) => r.json() as Promise<{ code?: string }>));
      expect(bodies.map((b) => b.code)).toEqual(['package_not_found', 'package_not_found']);
    }
    expect([h.trustWrites, h.featureWrites, h.audit].map((list) => list.length)).toEqual([0, 0, 0]);
  });

  it('a holder of files.writeOthers reaches another member\'s package (paired control)', async () => {
    h.granted = ['project.packages', 'files.writeOthers'];
    expect((await ACCESS(put({ featureId: 'files.read' }), params(OTHERS))).status).toBe(200);
    expect(h.featureWrites).toEqual([['p1', OTHERS, 'files.read']]);
  });

  it('a member\'s USER-scope DEVICE package stays out of reach for files.writeOthers and \'*\' — the same 404', async () => {
    addPackage(DEVICE, { kind: 'user', userId: 'u2' }, {}, 'device');
    for (const granted of [['project.packages', 'files.writeOthers'], ['*']]) {
      h.granted = granted;
      expect((await ACCESS(put({ featureId: 'files.read' }), params(DEVICE))).status, granted.join()).toBe(404);
    }
    expect(h.featureWrites).toEqual([]);
  });
});

describe('trust', () => {
  it('pins the trust, reloads the package and audits the person', async () => {
    const res = await TRUST(put({ trust: 'trusted' }), params(OWN));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, trust: 'trusted' });
    expect(h.trustWrites).toEqual([['p1', OWN, 'trusted']]);
    expect(h.reloads).toEqual([OWN]);
    expect(h.audit).toEqual([expect.objectContaining({ action: 'package.trust.change', userId: 'u1', details: expect.objectContaining({ trust: 'trusted', via: 'person' }) })]);
  });

  it('refuses a value it does not take, and a native package', async () => {
    expect((await TRUST(put({ trust: 'native' }), params(OWN))).status).toBe(400);
    h.records.get(OWN)!.definition.access = { trust: 'native' };
    expect((await TRUST(put({ trust: 'untrusted' }), params(OWN))).status).toBe(400);
    expect(h.trustWrites).toEqual([]);
  });

  it('a confined package\'s stamped trust is locked like a native one', async () => {
    h.records.get(OWN)!.definition.access = { trust: 'confined' };
    const res = await TRUST(put({ trust: 'trusted' }), params(OWN));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual(expect.objectContaining({ code: 'native_trust_locked' }));
    expect(h.trustWrites).toEqual([]);
  });
});

describe('a host code package installed for some users of the project', () => {
  const BRAIN = '@neuralis/brain-core';
  const rowFor = (userId: string) => (caller: { projectId: string; userId?: string }) => (caller.projectId === 'p1' && caller.userId === userId ? 'reaches' as const : 'hidden' as const);

  it('is listed and its access feature set for the member its row names; the same caller elsewhere meets the unknown-id answer', async () => {
    h.reach = rowFor('u1');
    const listed = (await (await LIST(post(), params())).json()) as { packages: Array<{ id: string }> };
    expect(listed.packages.map((row) => row.id)).toContain(BRAIN);
    expect((await ACCESS(put({ featureId: 'files.read' }), params(BRAIN))).status).toBe(200);

    h.reach = rowFor('u2');
    const hiddenList = (await (await LIST(post(), params())).json()) as { packages: Array<{ id: string }> };
    expect(hiddenList.packages.map((row) => row.id)).not.toContain(BRAIN);
    const hidden = await ACCESS(put({ featureId: 'files.read' }), params(BRAIN));
    const unknown = await ACCESS(put({ featureId: 'files.read' }), params(UNKNOWN));
    expect(hidden.status).toBe(404);
    expect((await hidden.json()).code).toBe((await unknown.json()).code);
    expect(h.featureWrites).toEqual([['p1', BRAIN, 'files.read']]);
  });
});

describe('app-call approvals', () => {
  const CALL = { package: 'agent-core', methods: ['GET'], path: 'sessions' };
  const GROWN = { package: 'admin', methods: ['GET'], path: 'dashboard' };

  it('the trust click approves the list it was shown when the reloaded package still declares it, with its own audit row', async () => {
    h.registry.get(OWN)!.app = { calls: [CALL] };
    expect((await TRUST(put({ trust: 'trusted', calls: [CALL] }), params(OWN))).status).toBe(200);
    expect(h.approvalWrites).toEqual([['p1', OWN, [CALL]]]);
    expect(h.audit.map((a) => a.action)).toEqual(['package.trust.change', 'package.calls.approve']);
  });

  it('a trust click with a stale list sets the trust, approves nothing and answers 409 calls_changed', async () => {
    // The row showed [CALL]; the package grew before the click.
    h.registry.get(OWN)!.app = { calls: [CALL, GROWN] };
    const res = await TRUST(put({ trust: 'trusted', calls: [CALL] }), params(OWN));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual(expect.objectContaining({ code: 'calls_changed' }));
    expect(h.trustWrites).toEqual([['p1', OWN, 'trusted']]);
    expect(h.approvalWrites).toEqual([]);
    // No list in the body is the empty list: a package that declares calls is not approved by an absent field.
    h.trustWrites = [];
    expect((await TRUST(put({ trust: 'trusted' }), params(OWN))).status).toBe(409);
    expect(h.approvalWrites).toEqual([]);
    // A malformed list is refused before any write.
    h.trustWrites = [];
    expect((await TRUST(put({ trust: 'trusted', calls: [{ package: '@neuralis', methods: ['PUT'], path: 'admin/**' }] }), params(OWN))).status).toBe(400);
    expect(h.trustWrites).toEqual([]);
  });

  it('setting untrusted approves nothing and clears the approvals the package had, so a later trust starts from none', async () => {
    h.registry.get(OWN)!.app = { calls: [CALL] };
    expect((await TRUST(put({ trust: 'untrusted' }), params(OWN))).status).toBe(200);
    expect(h.approvalWrites).toEqual([['p1', OWN, null]]);
    expect(h.audit.map((a) => a.action)).toEqual(['package.trust.change']);
  });

  it('PUT …/calls approves a trusted package\'s grown list when the shown pending entries are still the pending ones; untrusted and native are refused', async () => {
    h.records.get(OWN)!.definition.access = { trust: 'trusted' };
    h.registry.get(OWN)!.app = { calls: [CALL, GROWN] };
    h.project.packageCallApprovals = { [OWN]: [CALL] };
    const res = await CALLS(put({ calls: [GROWN] }), params(OWN));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, approved: [CALL, GROWN] });
    expect(h.audit).toEqual([expect.objectContaining({ action: 'package.calls.approve', userId: 'u1', details: expect.objectContaining({ via: 'person' }) })]);
    h.records.get(OWN)!.definition.access = { trust: 'untrusted' };
    expect(await (await CALLS(put({ calls: [GROWN] }), params(OWN))).json()).toEqual(expect.objectContaining({ code: 'package_not_trusted' }));
    h.records.get(OWN)!.definition.access = { trust: 'native' };
    expect(await (await CALLS(put({ calls: [GROWN] }), params(OWN))).json()).toEqual(expect.objectContaining({ code: 'native_trust_locked' }));
    expect(h.approvalWrites).toHaveLength(1);
    // A package runner's row is approved per level by its own door (`hostedCallApprovals.test.ts`), never as a scanned record.
    h.records.get(OWN)!.definition.access = { trust: 'confined' };
    expect(await (await CALLS(put({ calls: [GROWN] }), params(OWN))).json()).toEqual(expect.objectContaining({ code: 'package_not_trusted' }));
    expect(h.approvalWrites).toHaveLength(1);
  });

  it('PUT …/calls with a list that grew again between the listing and the click ⇒ 409 calls_changed, nothing approved', async () => {
    const LATER = { package: 'brain-core', methods: ['POST'], path: 'files/*' };
    h.records.get(OWN)!.definition.access = { trust: 'trusted' };
    h.registry.get(OWN)!.app = { calls: [CALL, GROWN, LATER] };
    h.project.packageCallApprovals = { [OWN]: [CALL] };
    const res = await CALLS(put({ calls: [GROWN] }), params(OWN));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual(expect.objectContaining({ code: 'calls_changed' }));
    expect(h.approvalWrites).toEqual([]);
    expect(h.audit).toEqual([]);
  });

  it('shares the trust PUT floor: 403 without the manage gate, 404 outside the write reach', async () => {
    h.manager = false;
    expect((await CALLS(put({ calls: [] }), params(OWN))).status).toBe(403);
    h.manager = true;
    expect((await CALLS(put({ calls: [] }), params(OTHERS))).status).toBe(404);
    expect(h.approvalWrites).toEqual([]);
  });

  it('the list row of a trusted package names its pendingCalls — the declared entries not yet approved', async () => {
    h.registry.get(OWN)!.access = { trust: 'trusted' };
    h.registry.get(OWN)!.app = { calls: [CALL, GROWN] };
    h.project.packageCallApprovals = { [OWN]: [CALL] };
    const { packages } = await (await LIST(post(), params())).json() as { packages: Array<Record<string, unknown>> };
    expect(packages[0].pendingCalls).toEqual([GROWN]);
    // Control: a below-trusted row that declares nothing carries none.
    h.registry.get(OWN)!.access = { trust: 'untrusted' };
    delete h.registry.get(OWN)!.app;
    const again = await (await LIST(post(), params())).json() as { packages: Array<Record<string, unknown>> };
    expect(again.packages[0].pendingCalls).toBeUndefined();
  });

  it('below trusted the row shows the DECLARED list the load stripped, and the trust click stores exactly that list', async () => {
    // The loader's view of an untrusted package: no calls on the definition, the declared ones on its status.
    h.registry.get(OWN)!.access = { trust: 'untrusted' };
    delete h.registry.get(OWN)!.app;
    h.status.set(OWN, { status: 'loaded', declaredAppCalls: [CALL, GROWN] });
    h.project.packageCallApprovals = { [OWN]: [CALL] };
    const { packages } = await (await LIST(post(), params())).json() as { packages: Array<Record<string, unknown>> };
    // Every declared entry, whatever a stale approval says: trusting approves the whole list.
    expect(packages[0].pendingCalls).toEqual([CALL, GROWN]);
    // The trusted reload carries the same list on the definition; the approval reads it.
    h.registry.get(OWN)!.app = { calls: [CALL, GROWN] };
    expect((await TRUST(put({ trust: 'trusted', calls: packages[0].pendingCalls }), params(OWN))).status).toBe(200);
    expect(h.approvalWrites).toEqual([['p1', OWN, packages[0].pendingCalls]]);
  });
});

describe('access feature', () => {
  it('attaches a grantable feature to a project package and to a native package', async () => {
    expect((await ACCESS(put({ featureId: 'files.read' }), params(OWN))).status).toBe(200);
    expect((await ACCESS(put({ featureId: 'files.read' }), params('@neuralis/brain-core'))).status).toBe(200);
    expect(h.featureWrites).toEqual([['p1', OWN, 'files.read'], ['p1', '@neuralis/brain-core', 'files.read']]);
    expect(h.audit.every((e) => (e.details as Record<string, unknown>).via === 'person')).toBe(true);
  });

  it('refuses a feature no package declares, and clears with null', async () => {
    expect((await ACCESS(put({ featureId: 'made.up' }), params(OWN))).status).toBe(400);
    expect((await ACCESS(put({ featureId: null }), params(OWN))).status).toBe(200);
    expect(h.featureWrites).toEqual([['p1', OWN, null]]);
  });
});

describe('list', () => {
  it('lists what the caller may read, with the runtime trust and the native rows, and no host path', async () => {
    h.project.packageTrust = { [OWN]: 'trusted' };
    h.registry.get(OWN)!.access = { trust: 'trusted' };
    const res = await LIST(post(), params());
    expect(res.status).toBe(200);
    const { packages } = await res.json() as { packages: Array<Record<string, unknown>> };
    expect(packages.map((p) => p.id)).toEqual([OWN, '@neuralis/brain-core']);
    expect(packages[0]).toEqual(expect.objectContaining({ slot: 'project', origin: 'packages://demo', trust: 'trusted', trustOverride: 'trusted', status: 'loaded', defaultRoleGrants: { member: ['demo.use'] } }));
    expect(packages[1]).toEqual(expect.objectContaining({ slot: 'native', trust: 'native', accessFeature: { feature: 'files.read', source: 'manifest' } }));
    expect(JSON.stringify(packages)).not.toContain('/srv/secret');
  });

  it('an installed package is the managed copy: slot native, its origin, never the source slot (no trust override offered); a source package stays source', async () => {
    const INSTALLED = packageInstanceId({ kind: 'installed', name: 'math-proof', origin: 'github.com/anthropics/claude-plugins-official', projectId: 'p1', scope: { kind: 'project' } });
    addPackage(INSTALLED, { kind: 'project' });
    const SOURCE = packageInstanceId({ originUri: 'repo://tools', projectId: 'p1', scope: { kind: 'project' } });
    addPackage(SOURCE, { kind: 'project' });
    const { packages } = await (await LIST(post(), params())).json() as { packages: Array<Record<string, unknown>> };
    expect(packages.find((p) => p.id === INSTALLED)).toEqual(expect.objectContaining({ slot: 'native', origin: 'github.com/anthropics/claude-plugins-official', trust: 'untrusted' }));
    expect(packages.find((p) => p.id === SOURCE)).toEqual(expect.objectContaining({ slot: 'source', origin: 'repo://tools' }));
  });

  it('a package that ships code below native lists as partial untrusted-node and offers no build', async () => {
    h.status.set(OWN, { status: 'partial', reason: 'untrusted-node' });
    const row = ((await (await LIST(post(), params())).json()) as { packages: Array<Record<string, unknown>> }).packages.find((p) => p.id === OWN)!;
    expect(row).toEqual(expect.objectContaining({ status: 'partial', partialReason: 'untrusted-node' }));
    expect(row).not.toHaveProperty('build');
  });

  it('shows another member\'s package to a holder of files.readOthers (paired control)', async () => {
    h.granted = ['project.packages', 'files.readOthers'];
    const { packages } = await (await LIST(post(), params())).json() as { packages: Array<{ id: string }> };
    expect(packages.map((p) => p.id)).toContain(OTHERS);
  });

  it('leaves out a member\'s USER-scope DEVICE package for files.readOthers and \'*\'; its owner sees it', async () => {
    addPackage(DEVICE, { kind: 'user', userId: 'u2' }, {}, 'device');
    const MINE = id('mydevice', { kind: 'user', userId: 'u1' });
    addPackage(MINE, { kind: 'user', userId: 'u1' }, {}, 'device');
    const ids = async () => ((await (await LIST(post(), params())).json()) as { packages: Array<{ id: string }> }).packages.map((p) => p.id);
    for (const granted of [['project.packages', 'files.readOthers'], ['*']]) {
      h.granted = granted;
      const listed = await ids();
      expect(listed, granted.join()).toContain(OTHERS);
      expect(listed, granted.join()).not.toContain(DEVICE);
    }
    h.granted = ['project.packages'];
    expect(await ids(), 'owner').toContain(MINE);
  });
});

describe('list — the package folders of a switched-off source', () => {
  const OFF_OWN = packageInstanceId({ originUri: 'off://pkgs/tool', projectId: 'p1', scope: { kind: 'project' } });
  const OFF_PRIVATE = packageInstanceId({ originUri: 'mine://pkgs/secret', projectId: 'p1', scope: { kind: 'user', userId: 'u2' } });
  const listed = async () => ((await (await LIST(post(), params())).json()) as { packages: Array<Record<string, unknown>> }).packages;

  beforeEach(() => {
    h.disabledRows = [
      { packageId: OFF_OWN, sourceSlug: 'off', name: 'Tool', version: '1.2.0', originUri: 'off://pkgs/tool', ownerScope: { kind: 'project' } },
      { packageId: OFF_PRIVATE, sourceSlug: 'mine', name: 'Secret', originUri: 'mine://pkgs/secret', ownerScope: { kind: 'user', userId: 'u2' } },
    ];
  });

  it('a row shows for a source this session reads at source level — manifest name and version, never loaded, no action', async () => {
    h.readableDisabled.set('u1', ['off']);
    const rows = await listed();
    expect(rows.map((p) => p.id)).toEqual([OWN, OFF_OWN, '@neuralis/brain-core']);
    expect(rows[1]).toEqual({ id: OFF_OWN, name: 'Tool', version: '1.2.0', slot: 'source', origin: 'off://pkgs/tool', trust: 'untrusted', status: 'source-disabled', ownerScope: { kind: 'project' } });
    expect(h.disabledAsks).toEqual(['u1']);
  });

  it('a package manager who is not the owner of a member\'s switched-off source sees none of its rows — the verdict gates, not the role (paired: its owner does)', async () => {
    h.granted = ['*'];
    h.readableDisabled.set('u1', ['off']);
    expect((await listed()).map((p) => p.id)).not.toContain(OFF_PRIVATE);
    h.readableDisabled.set('u1', ['off', 'mine']);
    expect((await listed()).map((p) => p.id)).toContain(OFF_PRIVATE);
  });

  it('a manifest\'s name and version reach the list as one capped line', async () => {
    h.readableDisabled.set('u1', ['off']);
    h.disabledRows[0] = { ...h.disabledRows[0]!, name: `Evil\nName\u2028${'x'.repeat(300)}`, version: '\n\t ' };
    const row = (await listed()).find((p) => p.id === OFF_OWN)!;
    expect(row.name).toBe(`Evil Name ${'x'.repeat(118)}`);
    expect(row).not.toHaveProperty('version');
  });

  it('an unanswered verdict lists no row, though the row\'s scope is the project\'s', async () => {
    expect((await listed()).map((p) => p.id)).toEqual([OWN, '@neuralis/brain-core']);
  });

  it('asks nothing when no source is switched off', async () => {
    h.disabledRows = [];
    await listed();
    expect(h.disabledAsks).toEqual([]);
  });
});
