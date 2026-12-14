/**
 * A scoped code package's config — the level's right decides the writer
 * (a project row: package management; a user or agent row: its owner alone),
 * only a declared key is written, the value is checked against its declared
 * type, and a write lands in the project record and restarts the level's runner.
 * The project record is an in-memory map: no test here touches a real home.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  class PackageManageForbiddenError extends Error {}
  return {
    PackageManageForbiddenError,
    record: new Map<string, Record<string, unknown>>(),
    managers: new Set<string>(),
    members: new Set<string>(),
    rows: new Map<string, Record<string, unknown>>(),
    applyHostedRow: vi.fn(async () => undefined),
    writeAuditLog: vi.fn(async () => undefined),
    declarative: [] as Array<Record<string, unknown>>,
  };
});

vi.mock('@/server/packages/installedRoots', () => ({ heldInstallRows: () => mocks.declarative }));
vi.mock('@/server/packages/install/declarativePackages', () => ({
  rowAsks: async () => [
    { key: 'api_endpoint', label: 'Acme API endpoint', type: 'string', required: true, secret: false, lands: 'config' },
    { key: 'region', label: 'Region', type: 'string', options: ['eu', 'us'], default: 'eu', secret: false, lands: 'config' },
    { key: 'api_token', label: 'Acme API token', type: 'string', required: true, secret: true, lands: 'secret' },
  ],
}));

vi.mock('@/server/packages/rescanProjectPackages', () => ({
  PackageManageForbiddenError: mocks.PackageManageForbiddenError,
  assertCanManagePackages: async (userId: string) => {
    if (!mocks.managers.has(userId)) throw new mocks.PackageManageForbiddenError('no');
    return {};
  },
  auditVia: () => ({}),
}));
vi.mock('@/server/projects/access', () => ({ resolveProjectAccess: async (userId: string) => (mocks.members.has(userId) ? {} : null) }));
vi.mock('@/server/store/AuditStore', () => ({ writeAuditLog: mocks.writeAuditLog }));
vi.mock('@/server/host/builtinSlots', () => ({
  hostedRuntimeRow: (packageId: string, scopeKey: string) => mocks.rows.get(`${packageId}|${scopeKey}`),
  runtimeRowTree: () => '/store/harlow-tools',
}));
vi.mock('@/server/packages/install/hostPlatformPackages', () => ({
  applyHostedRow: mocks.applyHostedRow,
  hostedRowId: (row: { name: string; scope: { level: string } }) => `${row.name}@${row.scope.level}`,
  hostedRowManifest: () => ({
    configSettings: [
      { key: 'region', label: 'Region', type: 'string', default: 'eu' },
      { key: 'pageSize', label: 'Page size', type: 'number', default: 50 },
      { key: 'build', label: 'Build', type: 'string', default: '1', editable: false },
      { key: 'endpoint', label: 'Endpoint', type: 'string', required: true },
      { key: 'zone', label: 'Zone', type: 'string', options: ['eu', 'us'], default: 'eu' },
      { key: 'roots', label: 'Roots', type: 'string', multiple: true, format: 'directory', default: [] },
      { key: 'depth', label: 'Depth', type: 'number', min: 1, max: 5, default: 2 },
    ],
  }),
}));
vi.mock('@/server/store/ProjectStore', () => ({
  getProjectById: async (projectId: string) => ({ id: projectId, packages: Object.fromEntries([...mocks.record].map(([rowId, config]) => [rowId, { config }])) }),
  isProjectPackageEntry: (entry: unknown) => entry !== undefined,
  setPackageRowConfig: async (_projectId: string, rowId: string, key: string, value: unknown) => {
    const config = { ...(mocks.record.get(rowId) ?? {}) };
    if (value === null) delete config[key];
    else config[key] = value;
    mocks.record.set(rowId, config);
    return {};
  },
}));

import { packageInstanceId } from '@neuralis/package-system/contracts';
import { getPackageConfig, PackageConfigRefusal, readPackageRowConfig, setPackageConfig } from '@/server/packages/usecases/packageConfig';

const via = { kind: 'direct' } as never;
const refusal = async (p: Promise<unknown>): Promise<string> => p.then(() => 'ok', (e: unknown) => (e instanceof PackageConfigRefusal ? `${e.status}:${e.code}` : `threw:${String(e)}`));

beforeEach(() => {
  mocks.record.clear();
  mocks.managers.clear();
  mocks.members.clear();
  mocks.rows.clear();
  mocks.applyHostedRow.mockClear();
  mocks.writeAuditLog.mockClear();
  mocks.rows.set('harlow-tools|project:harlow-2', { name: 'harlow-tools', kind: 'code', scope: { level: 'project', projectId: 'harlow-2' } });
  mocks.rows.set('harlow-tools|user:harlow-2:jordan', { name: 'harlow-tools', kind: 'code', scope: { level: 'user', projectId: 'harlow-2', userId: 'jordan' } });
  mocks.declarative = [
    { name: 'acme-docs', kind: 'declarative', origin: 'github.com/acme/docs', scope: { level: 'project', projectId: 'harlow-2' } },
    { name: 'acme-docs', kind: 'declarative', origin: 'github.com/acme/docs', scope: { level: 'user', projectId: 'harlow-2', userId: 'jordan' } },
    { name: 'acme-all', kind: 'declarative', origin: 'github.com/acme/all', scope: { level: 'platform' } },
  ];
});

describe('a plugin\'s settings (a declarative row): what it asks for, by its own key', () => {
  const target = { packageId: 'acme-docs', level: 'project' as const };
  const acmeId = (scope: Record<string, unknown>, projectId = 'harlow-2') => packageInstanceId({ kind: 'installed', name: 'acme-docs', origin: 'github.com/acme/docs', projectId, scope } as never);

  it('lists the non-secret asks; a write is checked, floored, audited, never restarts anything, and answers the fixed sentence', async () => {
    mocks.managers.add('owner');
    const view = await getPackageConfig('owner', 'harlow-2', target);
    expect(view.settings.map((s) => [s.key, s.required ?? false, s.options ?? null, s.set])).toEqual([['api_endpoint', true, null, false], ['region', false, ['eu', 'us'], false]]);
    expect(await refusal(setPackageConfig('owner', 'harlow-2', target, 'region', 'asia', via))).toBe('400:invalid_value');
    expect(await refusal(setPackageConfig('owner', 'harlow-2', target, 'api_endpoint', 'https://x/?t=${API_TOKEN}', via))).toBe('400:invalid_value');
    expect(await refusal(setPackageConfig('owner', 'harlow-2', target, 'api_token', 'secret', via))).toBe('400:unknown_key');
    const written = await setPackageConfig('owner', 'harlow-2', target, 'api_endpoint', 'https://x.acme.example', via);
    expect(written.notice).toBe('Adopted servers keep the value they were adopted with — adopt again to apply.');
    expect(written.settings.find((s) => s.key === 'api_endpoint')).toMatchObject({ value: 'https://x.acme.example', set: true });
    expect(mocks.applyHostedRow).not.toHaveBeenCalled();
  });

  it('a plugin installed for every project has no row to hold its values: config_unavailable, in the approved words', async () => {
    mocks.managers.add('owner');
    const refused = await setPackageConfig('owner', 'harlow-2', { packageId: 'acme-all', level: 'project' }, 'region', 'us', via).catch((e: unknown) => e as PackageConfigRefusal);
    expect(refused).toMatchObject({ status: 409, code: 'config_unavailable', message: 'the values of acme-all cannot be set at this level — install it at project, user or agent level' });
  });

  it('readPackageRowConfig: the caller\'s own row only — values, defaults, secret NAMES; another member\'s row, another project and a source package are null', async () => {
    mocks.record.set('acme-docs@project', { api_endpoint: 'https://x.acme.example', region: 'asia' });
    mocks.record.set('acme-docs@user', { api_endpoint: 'https://jordan.acme.example' });
    const own = await readPackageRowConfig({ userId: 'maya', projectId: 'harlow-2' }, acmeId({ kind: 'project' }));
    // `asia` no longer fits the declaration: not a value, the default stands.
    expect(own).toEqual({ values: { api_endpoint: 'https://x.acme.example' }, defaults: { region: 'eu' }, secretKeys: ['api_token'] });
    expect(await readPackageRowConfig({ userId: 'jordan', projectId: 'harlow-2' }, acmeId({ kind: 'user', userId: 'jordan' }))).toMatchObject({ values: { api_endpoint: 'https://jordan.acme.example' } });
    // Paired: maya through jordan's user row, the same row from another project, a source package id.
    expect(await readPackageRowConfig({ userId: 'maya', projectId: 'harlow-2' }, acmeId({ kind: 'user', userId: 'jordan' }))).toBeNull();
    expect(await readPackageRowConfig({ userId: 'maya', projectId: 'other' }, acmeId({ kind: 'project' }, 'other'))).toBeNull();
    expect(await readPackageRowConfig({ userId: 'maya', projectId: 'harlow-2' }, 'packages://acme-docs?project=harlow-2&scope=project')).toBeNull();
  });
});

describe('a scoped code package\'s config', () => {
  it('a project row: a package manager writes, a plain member is refused (paired)', async () => {
    mocks.members.add('maya');
    mocks.managers.add('owner');
    const target = { packageId: 'harlow-tools', level: 'project' as const };
    expect(await refusal(setPackageConfig('maya', 'harlow-2', target, 'region', 'us', via))).toBe('403:package_manage_forbidden');
    expect(mocks.record.size).toBe(0);
    const view = await setPackageConfig('owner', 'harlow-2', target, 'region', 'us', via);
    expect(view.settings.find((s) => s.key === 'region')).toMatchObject({ value: 'us', default: 'eu' });
  });

  it('a user row is its owner\'s alone: another member naming it is refused, the owner writes', async () => {
    mocks.members.add('jordan').add('maya');
    const target = { packageId: 'harlow-tools', level: 'user' as const, userId: 'jordan' };
    expect(await refusal(setPackageConfig('maya', 'harlow-2', target, 'region', 'us', via))).toBe('403:package_config_owner_only');
    // Without a named owner the caller's own level is read — maya has no row there.
    expect(await refusal(getPackageConfig('maya', 'harlow-2', { packageId: 'harlow-tools', level: 'user' }))).toBe('404:package_not_found');
    expect(await refusal(setPackageConfig('jordan', 'harlow-2', target, 'region', 'us', via))).toBe('ok');
  });

  it('only a declared, editable key of the declared type is written', async () => {
    mocks.managers.add('owner');
    const target = { packageId: 'harlow-tools', level: 'project' as const };
    expect(await refusal(setPackageConfig('owner', 'harlow-2', target, 'apiKey', 'x', via))).toBe('400:unknown_key');
    expect(await refusal(setPackageConfig('owner', 'harlow-2', target, 'build', '2', via))).toBe('400:read_only');
    expect(await refusal(setPackageConfig('owner', 'harlow-2', target, 'pageSize', 'many', via))).toBe('400:invalid_value');
    expect(mocks.record.size).toBe(0);
    expect(mocks.applyHostedRow).not.toHaveBeenCalled();
  });

  it('a write lands in the project record, is audited and restarts the level\'s runner; null clears it', async () => {
    mocks.managers.add('owner');
    const target = { packageId: 'harlow-tools', level: 'project' as const };
    await setPackageConfig('owner', 'harlow-2', target, 'pageSize', 20, via);
    expect(mocks.record.get('harlow-tools@project')).toEqual({ pageSize: 20 });
    expect(mocks.writeAuditLog).toHaveBeenCalledWith(expect.objectContaining({ userId: 'owner', action: 'config.write', details: expect.objectContaining({ key: 'pageSize', level: 'project' }) }));
    expect(mocks.applyHostedRow).toHaveBeenCalledWith(expect.objectContaining({ name: 'harlow-tools' }), true);
    expect((await getPackageConfig('owner', 'harlow-2', target)).settings.find((s) => s.key === 'pageSize')?.value).toBe(20);
    await setPackageConfig('owner', 'harlow-2', target, 'pageSize', null, via);
    expect(mocks.record.get('harlow-tools@project')).toEqual({});
  });

  it('the new fields: a choice outside its options, a list of paths, a required key unset, a stored value the declaration no longer admits', async () => {
    mocks.managers.add('owner');
    const target = { packageId: 'harlow-tools', level: 'project' as const };
    expect(await refusal(setPackageConfig('owner', 'harlow-2', target, 'zone', 'asia', via))).toBe('400:invalid_value');
    expect(await refusal(setPackageConfig('owner', 'harlow-2', target, 'roots', ['relative'], via))).toBe('400:invalid_value');
    const view = await setPackageConfig('owner', 'harlow-2', target, 'roots', ['/srv', 'C:\\data'], via);
    const by = (key: string) => view.settings.find((s) => s.key === key);
    expect(by('roots')).toMatchObject({ value: ['/srv', 'C:\\data'], set: true, multiple: true, format: 'directory' });
    expect(by('endpoint')).toEqual({ key: 'endpoint', label: 'Endpoint', type: 'string', set: false, required: true });
    expect(by('zone')).toMatchObject({ options: ['eu', 'us'], default: 'eu', set: false });
    expect(by('depth')).toMatchObject({ min: 1, max: 5 });
    expect(by('build')).toMatchObject({ editable: false });
    // A value stored before the declaration narrowed: shown, but not set.
    mocks.record.set('harlow-tools@project', { zone: 'asia' });
    expect((await getPackageConfig('owner', 'harlow-2', target)).settings.find((s) => s.key === 'zone')).toMatchObject({ value: 'asia', set: false });
  });
});
