/**
 * packageVisibility — the ONE shared package/surface visibility predicate
 * (CARD1 3A). Covers the full `resolveVisiblePackageSurface` matrix:
 * cross-user/agent source-owner scope, per-surface features, base-access
 * feature + project override, trust (untrusted absolute drop), error status,
 * uninstall, and the fingerprint/generation revocation signals.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// The read floor has its own suite (`server/packages/__tests__/packageReadFloor.test.ts`);
// here every caller may read every source package file.
vi.mock('@/server/packages/packageReadFloor', () => ({
  NO_READ_HIDDEN: { hiddenPackageIds: new Set<string>(), hiddenFileKeys: new Set<string>() },
  loadReadHiddenView: async () => ({ hiddenPackageIds: new Set<string>(), hiddenFileKeys: new Set<string>() }),
  loadPackageReadVerdict: async () => 'visible',
  isPackageReadVisible: async () => true,
}));
import type { SessionContext } from '@neuralis/package-system/contracts';

const mocks = vi.hoisted(() => ({
  listPackages: vi.fn<() => unknown[]>(() => []),
  getProjectPackageIds: vi.fn(() => new Set<string>()),
  getPackageOwnerScope: vi.fn<() => unknown>(() => undefined),
  getPackageOwnerOrigin: vi.fn<() => unknown>(() => undefined),
  getPackageManifestId: vi.fn<() => string | undefined>(() => undefined),
  getStatus: vi.fn<() => unknown>(() => undefined),
  getProjectById: vi.fn<() => Promise<unknown>>(async () => ({ id: 'proj-1' })),
  /** The install-row answer per caller; default: no row (`exempt`). */
  codeReach: vi.fn<(id: string, caller: { projectId: string; userId?: string }) => 'exempt' | 'reaches' | 'hidden'>(() => 'exempt'),
  installed: new Set<string>(),
  hosted: new Set<string>(),
  rowForEveryone: false,
  /** The runners' answer per hosted name and caller (`hosted.definitionFor`); default: no runtime level. */
  definitionFor: vi.fn<(id: string, caller: { projectId: string; userId?: string; agentId?: string }) => unknown>(() => undefined),
}));

vi.mock('../../host/builtinSlots', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../host/builtinSlots')>()),
  codeReachOf: (id: string, caller: { projectId: string; userId?: string }) => mocks.codeReach(id, caller),
  RUNTIME_INSTALL_DISCOVERY: { get installed() { return mocks.installed; }, rows: [] },
  runtimeRowOf: () => (mocks.rowForEveryone ? { name: '@neuralis/agent-core' } : undefined),
  isHostedName: (id: string) => mocks.hosted.has(id),
}));

vi.mock('../runtime', () => ({
  getCommunityPackageRegistry: () => ({ listPackages: mocks.listPackages, getPackage: (id: string) => (mocks.listPackages() as Array<{ id: string }>).find((pkg) => pkg.id === id) }),
  getCommunityPackageRuntime: vi.fn(),
}));

vi.mock('../PackageRuntimeManager', () => ({
  getPackageRuntimeManager: () => ({
    getProjectPackageIds: mocks.getProjectPackageIds,
    getPackageOwnerScope: mocks.getPackageOwnerScope,
    getPackageOwnerOrigin: mocks.getPackageOwnerOrigin,
    getPackageManifestId: mocks.getPackageManifestId,
    getLoader: () => ({ getStatus: mocks.getStatus }),
  }),
}));

vi.mock('../../host/bootstrap', () => ({
  BUILTIN_PACKAGE_IDS: new Set(['@neuralis/agent-core']),
  peekRuntime: () => ({ hosted: { definitionFor: mocks.definitionFor } }),
}));

vi.mock('../../store/ProjectStore', () => ({
  getProjectById: mocks.getProjectById,
}));

import {
  resolveVisiblePackageSurface,
  resolveVisiblePackageDockImage,
  isDockEntryGranted,
  isPackageDefinitionVisible,
  computeSurfaceFingerprint,
  getDefinitionGeneration,
  normalizeSurfaceAssetMode,
} from '../packageVisibility';

/** The read verdict of a caller who may read every source package file. */
const READ_ALL = { hiddenPackageIds: new Set<string>(), hiddenFileKeys: new Set<string>() };

function makeSession(overrides: Partial<SessionContext> = {}): SessionContext {
  return {
    userId: 'user-1',
    projectId: 'proj-1',
    role: 'member',
    grantedFeatures: ['core.chat'],
    ...overrides,
  } as SessionContext;
}

function makePackage(overrides: Record<string, unknown> = {}) {
  return {
    id: 'example-package',
    name: 'example-package',
    version: '1.0.0',
    access: { trust: 'untrusted' },
    app: {
      surfaces: [
        {
          kind: 'widget',
          id: 'example_workspace.widget',
          type: 'example_workspace',
          title: 'Example',
          component: {
            renderer: 'iframe',
            url: './app/surfaces/widget/example_workspace/index.html',
          },
        },
        {
          kind: 'card',
          id: 'example_result.card',
          type: 'example_result',
          render: {
            renderer: 'iframe',
            url: './app/surfaces/card/example_result.card/index.html',
          },
        },
      ],
    },
    ...overrides,
  };
}

describe('resolveVisiblePackageSurface', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.listPackages.mockReturnValue([makePackage()]);
    mocks.getProjectPackageIds.mockReturnValue(new Set(['example-package']));
    mocks.getPackageOwnerScope.mockReturnValue(undefined);
    mocks.getPackageOwnerOrigin.mockReturnValue(undefined);
    mocks.getPackageManifestId.mockReturnValue(undefined);
    mocks.getStatus.mockReturnValue(undefined);
    mocks.getProjectById.mockResolvedValue({ id: 'proj-1' });
  });

  it('resolves a visible widget surface by its EXACT declared type (K1)', async () => {
    const result = await resolveVisiblePackageSurface(
      makeSession(), 'example-package', 'widget', 'example_workspace',
    );
    expect(result).not.toBeNull();
    expect(result?.surfaceId).toBe('example_workspace');
    expect(result?.renderer).toBe('iframe');
    expect(result?.entryUrl).toBe('./app/surfaces/widget/example_workspace/index.html');
    expect(result?.trust).toBe('untrusted');
    expect(result?.fingerprint).toBeTruthy();
    expect(result?.generation).toBeTruthy();
  });

  it('resolves a visible card surface by its EXACT declared id (K1)', async () => {
    const result = await resolveVisiblePackageSurface(
      makeSession(), 'example-package', 'card', 'example_result.card',
    );
    expect(result?.surfaceId).toBe('example_result.card');
  });

  it('BUG-A: carries the RAW manifest id (namespaced→manifest translated) for scanner lookups', async () => {
    const namespaced = 'p.proj-1.project.example-package';
    mocks.listPackages.mockReturnValue([makePackage({ id: namespaced })]);
    mocks.getProjectPackageIds.mockReturnValue(new Set([namespaced]));
    mocks.getPackageManifestId.mockReturnValue('example-package');
    const result = await resolveVisiblePackageSurface(
      makeSession(), namespaced, 'widget', 'example_workspace',
    );
    expect(result?.packageId).toBe(namespaced);
    expect(result?.manifestId).toBe('example-package');
    expect(mocks.getPackageManifestId).toHaveBeenCalledWith('proj-1', namespaced);
  });

  it('BUG-A: manifestId falls back to the registry id when no translation exists (builtins)', async () => {
    mocks.getPackageManifestId.mockReturnValue(undefined);
    const result = await resolveVisiblePackageSurface(
      makeSession(), 'example-package', 'widget', 'example_workspace',
    );
    expect(result?.manifestId).toBe('example-package');
  });

  it('does NOT resolve a card by its type (the identity is the id)', async () => {
    const result = await resolveVisiblePackageSurface(
      makeSession(), 'example-package', 'card', 'example_result',
    );
    expect(result).toBeNull();
  });

  it('returns null for an uninstalled package (project filter)', async () => {
    mocks.getProjectPackageIds.mockReturnValue(new Set<string>());
    const result = await resolveVisiblePackageSurface(
      makeSession(), 'example-package', 'widget', 'example_workspace',
    );
    expect(result).toBeNull();
  });

  it('returns null for an unknown package (registry miss = uninstall revoke)', async () => {
    mocks.listPackages.mockReturnValue([]);
    const result = await resolveVisiblePackageSurface(
      makeSession(), 'example-package', 'widget', 'example_workspace',
    );
    expect(result).toBeNull();
  });

  it('returns null for an error-status package (fail-closed)', async () => {
    mocks.getStatus.mockReturnValue({ status: 'error', error: 'boom' });
    const result = await resolveVisiblePackageSurface(
      makeSession(), 'example-package', 'widget', 'example_workspace',
    );
    expect(result).toBeNull();
  });

  it('still resolves a partial-status package (assets are static)', async () => {
    mocks.getStatus.mockReturnValue({ status: 'partial', reason: 'runtime-unavailable' });
    const result = await resolveVisiblePackageSurface(
      makeSession(), 'example-package', 'widget', 'example_workspace',
    );
    expect(result).not.toBeNull();
  });

  it('a TRUST-demoted package still serves its assets — every partial reason, not just the runtime ones', async () => {
    // `partial` means the CODE runtime is unavailable; the declarative half
    // registered, so the static assets are as valid as any other package's.
    // Enumerated rather than spot-checked: the gate is `status === 'error'`,
    // and a future reason must inherit that answer rather than acquire a new
    // one by accident.
    for (const reason of ['runtime-unavailable', 'untrusted-node', 'untrusted-mcp', 'device-offline']) {
      mocks.getStatus.mockReturnValue({ status: 'partial', reason });
      const result = await resolveVisiblePackageSurface(
        makeSession(), 'example-package', 'widget', 'example_workspace',
      );
      expect(result, `partial/${reason} lost its assets`).not.toBeNull();
    }
  });

  describe('source-owner scope (R2b cross-user / cross-agent)', () => {
    it('hides a user-scoped package from a foreign user', async () => {
      mocks.getPackageOwnerScope.mockReturnValue({ kind: 'user', userId: 'user-2' });
      const result = await resolveVisiblePackageSurface(
        makeSession(), 'example-package', 'widget', 'example_workspace',
      );
      expect(result).toBeNull();
    });

    it('shows a user-scoped package to its owning user', async () => {
      mocks.getPackageOwnerScope.mockReturnValue({ kind: 'user', userId: 'user-1' });
      const result = await resolveVisiblePackageSurface(
        makeSession(), 'example-package', 'widget', 'example_workspace',
      );
      expect(result).not.toBeNull();
    });

    it('hides an agent-scoped package when the session carries no verified agent', async () => {
      mocks.getPackageOwnerScope.mockReturnValue({ kind: 'agent', userId: 'user-1', agentId: 'agent-9' });
      const result = await resolveVisiblePackageSurface(
        makeSession({ agentId: undefined }), 'example-package', 'widget', 'example_workspace',
      );
      expect(result).toBeNull();
    });

    it('shows an agent-scoped package for the verified matching agent', async () => {
      mocks.getPackageOwnerScope.mockReturnValue({ kind: 'agent', agentId: 'agent-9', userId: 'user-1' });
      const result = await resolveVisiblePackageSurface(
        makeSession({ agentId: 'agent-9' }), 'example-package', 'widget', 'example_workspace',
      );
      expect(result).not.toBeNull();
    });

    it('a member\'s user-scope DEVICE package serves its owner alone — files.readOthers and \'*\' do not reach it; the same scope on the local plane does', async () => {
      mocks.getPackageOwnerScope.mockReturnValue({ kind: 'user', userId: 'user-2' });
      mocks.getPackageOwnerOrigin.mockReturnValue({ plane: 'device' });
      for (const grantedFeatures of [['files.readOthers'], ['*']]) {
        expect(await resolveVisiblePackageSurface(makeSession({ grantedFeatures }), 'example-package', 'widget', 'example_workspace'), grantedFeatures.join()).toBeNull();
      }
      expect(await resolveVisiblePackageSurface(makeSession({ userId: 'user-2' }), 'example-package', 'widget', 'example_workspace'), 'owner').not.toBeNull();
      mocks.getPackageOwnerOrigin.mockReturnValue({ plane: 'local' });
      expect(await resolveVisiblePackageSurface(makeSession({ grantedFeatures: ['files.readOthers'] }), 'example-package', 'widget', 'example_workspace'), 'local plane').not.toBeNull();
    });
  });

  describe('base-access feature + project override', () => {
    it('hides a package whose manifest accessFeature the caller lacks', async () => {
      mocks.listPackages.mockReturnValue([
        makePackage({ requires: { accessFeature: 'special.access' } }),
      ]);
      const result = await resolveVisiblePackageSurface(
        makeSession(), 'example-package', 'widget', 'example_workspace',
      );
      expect(result).toBeNull();
    });

    it('shows it when the caller holds the accessFeature', async () => {
      mocks.listPackages.mockReturnValue([
        makePackage({ requires: { accessFeature: 'special.access' } }),
      ]);
      const result = await resolveVisiblePackageSurface(
        makeSession({ grantedFeatures: ['special.access'] }),
        'example-package', 'widget', 'example_workspace',
      );
      expect(result).not.toBeNull();
    });

    it('honors the restrict-only project override (attach-never-grant)', async () => {
      mocks.getProjectById.mockResolvedValue({
        id: 'proj-1',
        packageAccessFeature: { 'example-package': 'locked.down' },
      });
      const denied = await resolveVisiblePackageSurface(
        makeSession(), 'example-package', 'widget', 'example_workspace',
      );
      expect(denied).toBeNull();
      const granted = await resolveVisiblePackageSurface(
        makeSession({ grantedFeatures: ['locked.down'] }),
        'example-package', 'widget', 'example_workspace',
      );
      expect(granted).not.toBeNull();
    });

    it('fails closed when the project record cannot be read', async () => {
      mocks.getProjectById.mockRejectedValue(new Error('store down'));
      const result = await resolveVisiblePackageSurface(
        makeSession(), 'example-package', 'widget', 'example_workspace',
      );
      expect(result).toBeNull();
    });
  });

  it('hides a feature-gated surface from an under-privileged caller (S2 parity)', async () => {
    mocks.listPackages.mockReturnValue([
      makePackage({
        app: {
          surfaces: [{
            kind: 'widget',
            id: 'w',
            type: 'gated_widget',
            title: 'G',
            component: { renderer: 'iframe', url: './app/surfaces/widget/gated_widget/index.html' },
            requires: { features: ['platform.config'] },
          }],
        },
      }),
    ]);
    const denied = await resolveVisiblePackageSurface(
      makeSession(), 'example-package', 'widget', 'gated_widget',
    );
    expect(denied).toBeNull();
    const granted = await resolveVisiblePackageSurface(
      makeSession({ grantedFeatures: ['platform.config'] }),
      'example-package', 'widget', 'gated_widget',
    );
    expect(granted).not.toBeNull();
  });

  it('drops an untrusted absolute-url surface (snapshot parity)', async () => {
    mocks.listPackages.mockReturnValue([
      makePackage({
        app: {
          surfaces: [{
            kind: 'widget',
            id: 'w',
            type: 'remote_widget',
            title: 'R',
            component: { renderer: 'iframe', url: 'https://evil.example.com/x.html' },
          }],
        },
      }),
    ]);
    const result = await resolveVisiblePackageSurface(
      makeSession(), 'example-package', 'widget', 'remote_widget',
    );
    expect(result).toBeNull();
  });

  it('keeps a trusted absolute-url surface visible', async () => {
    mocks.listPackages.mockReturnValue([
      makePackage({
        access: { trust: 'trusted' },
        app: {
          surfaces: [{
            kind: 'widget',
            id: 'w',
            type: 'remote_widget',
            title: 'R',
            component: { renderer: 'iframe', url: 'https://embed.example.com/x.html' },
          }],
        },
      }),
    ]);
    const result = await resolveVisiblePackageSurface(
      makeSession(), 'example-package', 'widget', 'remote_widget',
    );
    expect(result).not.toBeNull();
    expect(result?.trust).toBe('trusted');
  });

  it('fingerprint changes when the surface declaration changes (revoke signal)', () => {
    const base = {
      surfaceKind: 'widget' as const,
      surfaceId: 'w',
      renderer: 'iframe',
      url: './app/surfaces/widget/w/index.html',
      trust: 'untrusted' as const,
      assetMode: 'self-contained' as const,
      appCalls: [] as { package: string; methods: string[]; path: string }[],
    };
    const a = computeSurfaceFingerprint(base);
    expect(computeSurfaceFingerprint({ ...base })).toBe(a);
    expect(computeSurfaceFingerprint({ ...base, url: './app/surfaces/widget/w/other.html' })).not.toBe(a);
    expect(computeSurfaceFingerprint({ ...base, trust: 'trusted' as const })).not.toBe(a);
    // A grown `app.calls[]` changes what the live frame may call: it revokes.
    expect(
      computeSurfaceFingerprint({ ...base, appCalls: [{ package: 'other', methods: ['GET'], path: 'items' }] }),
    ).not.toBe(a);
    // The mode flip is the case that matters most: without it in the digest a
    // `bundle` → `self-contained` edit would leave every live scope un-revoked,
    // and its frame would keep running with a `<base>` no longer authorized.
    expect(computeSurfaceFingerprint({ ...base, assetMode: 'bundle' as const })).not.toBe(a);
  });

  describe('normalizeSurfaceAssetMode — shape is a request, never authority', () => {
    const ENTRY = 'app/surfaces/widget/w/index.html';

    it("honours 'bundle' ONLY on a relative iframe HTML entry", () => {
      expect(normalizeSurfaceAssetMode('bundle', 'iframe', ENTRY)).toBe('bundle');
      expect(normalizeSurfaceAssetMode('bundle', 'iframe', 'app/surfaces/widget/w/sub/e.htm')).toBe('bundle');
    });

    it('downgrades every other input to self-contained', () => {
      for (const [declared, renderer, url] of [
        // absent / explicit default
        [undefined, 'iframe', ENTRY],
        ['self-contained', 'iframe', ENTRY],
        // untrusted manifest input: a near-miss must not opt in
        ['Bundle', 'iframe', ENTRY],
        ['bundle ', 'iframe', ENTRY],
        [true, 'iframe', ENTRY],
        [{ mode: 'bundle' }, 'iframe', ENTRY],
        // wrong renderer — nothing to inject into
        ['bundle', 'direct', ENTRY],
        ['bundle', 'mcp', ENTRY],
        // absolute / missing url — served by someone else, no asset scope
        ['bundle', 'iframe', 'https://embed.example.com/x.html'],
        ['bundle', 'iframe', '//embed.example.com/x.html'],
        ['bundle', 'iframe', '/x.html'],
        ['bundle', 'iframe', undefined],
        // not an HTML document — a `<base>` string would be spliced into JSON
        ['bundle', 'iframe', 'app/surfaces/widget/w/index.svg'],
        ['bundle', 'iframe', 'app/surfaces/widget/w/data.json'],
      ] as ReadonlyArray<[unknown, string, string | undefined]>) {
        expect(normalizeSurfaceAssetMode(declared, renderer, url)).toBe('self-contained');
      }
    });

    it('is what resolveVisiblePackageSurface publishes, not the raw value', async () => {
      mocks.listPackages.mockReturnValue([
        makePackage({
          app: {
            surfaces: [
              {
                kind: 'widget',
                id: 'w',
                type: 'bundle_widget',
                title: 'B',
                // Declared 'bundle' but the entry is NOT an HTML document.
                component: { renderer: 'iframe', url: 'app/surfaces/widget/bundle_widget/index.svg', assetMode: 'bundle' },
              },
            ],
          },
        }),
      ]);
      const result = await resolveVisiblePackageSurface(
        makeSession(), 'example-package', 'widget', 'bundle_widget',
      );
      expect(result?.assetMode).toBe('self-contained');
    });
  });

  it('generation is stable per definition object and changes on re-register', () => {
    const defA = makePackage() as never;
    const defB = makePackage() as never;
    const genA = getDefinitionGeneration(defA);
    expect(getDefinitionGeneration(defA)).toBe(genA);
    expect(getDefinitionGeneration(defB)).not.toBe(genA);
  });

  it('isPackageDefinitionVisible skips the base-access gate without caller features (legacy unscoped)', () => {
    const def = makePackage({ requires: { accessFeature: 'special.access' } }) as never;
    const scope = { host: 'neuralis-workspace' as const, projectId: 'proj-1', userId: 'user-1', readHidden: READ_ALL };
    mocks.getProjectPackageIds.mockReturnValue(new Set(['example-package']));
    expect(isPackageDefinitionVisible(def, scope, undefined)).toBe(true);
    expect(isPackageDefinitionVisible(def, scope, ['other'])).toBe(false);
  });

  it('a host code package installed for one project: seen there by the member its row names, never in another project nor project-less', () => {
    const def = makePackage({ id: '@neuralis/agent-core' }) as never;
    const at = (projectId?: string) => ({ host: 'neuralis-workspace' as const, ...(projectId ? { projectId } : {}), userId: 'user-1', readHidden: READ_ALL });
    mocks.installed = new Set(['@neuralis/agent-core']);
    mocks.codeReach.mockImplementation((_id, caller) => (caller.projectId === 'proj-1' && caller.userId === 'user-1' ? 'reaches' : 'hidden'));
    try {
      expect(isPackageDefinitionVisible(def, at('proj-1'))).toBe(true);
      expect(isPackageDefinitionVisible(def, at('proj-2'))).toBe(false);
      expect(isPackageDefinitionVisible(def, { ...at('proj-1'), userId: 'user-2' })).toBe(false);
      expect(isPackageDefinitionVisible(def, at())).toBe(false);
      // Paired: a row for every project passes project-less too.
      mocks.rowForEveryone = true;
      expect(isPackageDefinitionVisible(def, at())).toBe(true);
    } finally {
      mocks.installed = new Set();
      mocks.rowForEveryone = false;
      mocks.codeReach.mockImplementation(() => 'exempt');
    }
  });
});

describe('resolveVisiblePackageDockImage — the dock picture rides the ONE dock rule', () => {
  function withDock(dock: Record<string, unknown>, extra: Record<string, unknown> = {}) {
    const base = makePackage();
    return {
      ...base,
      app: {
        surfaces: [
          ...base.app.surfaces,
          {
            kind: 'dock',
            id: 'example.dock',
            label: 'Example',
            icon: 'Package',
            image: 'app/shared/icon.png',
            action: { type: 'open-widget', widget: 'example_workspace' },
            ...dock,
          },
        ],
      },
      ...extra,
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.listPackages.mockReturnValue([withDock({})]);
    mocks.getProjectPackageIds.mockReturnValue(new Set(['example-package']));
    mocks.getPackageOwnerScope.mockReturnValue(undefined);
    mocks.getPackageOwnerOrigin.mockReturnValue(undefined);
    mocks.getStatus.mockReturnValue(undefined);
    mocks.getProjectById.mockResolvedValue({ id: 'proj-1' });
  });

  it('resolves the DECLARED picture of a visible dock entry', async () => {
    const result = await resolveVisiblePackageDockImage(makeSession(), 'example-package', 'example.dock');
    expect(result).toMatchObject({
      packageId: 'example-package',
      dockId: 'example.dock',
      imagePath: 'app/shared/icon.png',
      sharedRel: 'icon.png',
      trust: 'untrusted',
    });
    expect(result?.fingerprint).toBeTruthy();
    expect(result?.generation).toBeTruthy();
  });

  it('null for an entry without a picture, an unknown dock, or an invalid declared path', async () => {
    mocks.listPackages.mockReturnValue([withDock({ image: undefined })]);
    expect(await resolveVisiblePackageDockImage(makeSession(), 'example-package', 'example.dock')).toBeNull();
    mocks.listPackages.mockReturnValue([withDock({})]);
    expect(await resolveVisiblePackageDockImage(makeSession(), 'example-package', 'other.dock')).toBeNull();
    for (const image of ['app/shared/icon.svg', '../secret.png', 'https://x.example/i.png', 'app/surfaces/widget/example_workspace/i.png']) {
      mocks.listPackages.mockReturnValue([withDock({ image })]);
      expect(await resolveVisiblePackageDockImage(makeSession(), 'example-package', 'example.dock'), image).toBeNull();
    }
  });

  it("feature loss on the entry OR on its target widget hides the picture", async () => {
    mocks.listPackages.mockReturnValue([withDock({ requires: { features: ['dock.secret'] } })]);
    expect(await resolveVisiblePackageDockImage(makeSession(), 'example-package', 'example.dock')).toBeNull();
    expect(
      await resolveVisiblePackageDockImage(makeSession({ grantedFeatures: ['dock.secret'] }), 'example-package', 'example.dock'),
    ).not.toBeNull();

    const gatedTarget = withDock({});
    (gatedTarget.app.surfaces[0] as Record<string, unknown>).requires = { features: ['widget.secret'] };
    mocks.listPackages.mockReturnValue([gatedTarget]);
    expect(await resolveVisiblePackageDockImage(makeSession(), 'example-package', 'example.dock')).toBeNull();
    expect(
      await resolveVisiblePackageDockImage(makeSession({ grantedFeatures: ['widget.secret'] }), 'example-package', 'example.dock'),
    ).not.toBeNull();
  });

  it('a target widget no visible package declares leaves the entry (and its picture) visible — the snapshot semantics, as-is', async () => {
    mocks.listPackages.mockReturnValue([withDock({ action: { type: 'open-widget', widget: 'no.such.widget' } })]);
    expect(await resolveVisiblePackageDockImage(makeSession(), 'example-package', 'example.dock')).not.toBeNull();
  });

  it('the whole-package ladder applies: uninstalled, error status, base-access, foreign owner scope', async () => {
    mocks.getProjectPackageIds.mockReturnValue(new Set<string>());
    expect(await resolveVisiblePackageDockImage(makeSession(), 'example-package', 'example.dock')).toBeNull();
    mocks.getProjectPackageIds.mockReturnValue(new Set(['example-package']));

    mocks.getStatus.mockReturnValue({ status: 'error', error: 'boom' });
    expect(await resolveVisiblePackageDockImage(makeSession(), 'example-package', 'example.dock')).toBeNull();
    mocks.getStatus.mockReturnValue(undefined);

    mocks.listPackages.mockReturnValue([withDock({}, { requires: { accessFeature: 'pkg.access' } })]);
    expect(await resolveVisiblePackageDockImage(makeSession(), 'example-package', 'example.dock')).toBeNull();
    mocks.listPackages.mockReturnValue([withDock({})]);

    mocks.getPackageOwnerScope.mockReturnValue({ kind: 'user', userId: 'someone-else' });
    expect(await resolveVisiblePackageDockImage(makeSession(), 'example-package', 'example.dock')).toBeNull();
  });

  it('the fingerprint moves with the declared path, the target and the trust — never with nothing', async () => {
    const fingerprintOf = async (dock: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
      mocks.listPackages.mockReturnValue([withDock(dock, extra)]);
      return (await resolveVisiblePackageDockImage(makeSession(), 'example-package', 'example.dock'))?.fingerprint;
    };
    const base = await fingerprintOf({});
    expect(await fingerprintOf({})).toBe(base);
    expect(await fingerprintOf({ image: 'app/shared/other.png' })).not.toBe(base);
    expect(await fingerprintOf({ action: { type: 'action', id: 'go' } })).not.toBe(base);
    expect(await fingerprintOf({}, { access: { trust: 'trusted' } })).not.toBe(base);
    // A label/glyph change is not part of the served declaration.
    expect(await fingerprintOf({ label: 'Renamed', icon: 'Star' })).toBe(base);
  });

  it('isDockEntryGranted — the shared rule, enumerated', () => {
    const dock = { action: { type: 'open-widget' as const, widget: 'w' } };
    const gated = { requires: { features: ['f'] } };
    expect(isDockEntryGranted(dock, [], () => undefined)).toBe(true);
    expect(isDockEntryGranted(dock, [], () => gated)).toBe(false);
    expect(isDockEntryGranted(dock, ['f'], () => gated)).toBe(true);
    expect(isDockEntryGranted({ ...dock, requires: { features: ['g'] } }, ['f'], () => gated)).toBe(false);
    expect(isDockEntryGranted({ action: { type: 'action' as const, id: 'x' } }, [], () => gated)).toBe(true);
    // No caller scope (legacy unscoped call) passes, as everywhere else.
    expect(isDockEntryGranted(dock, undefined, () => gated)).toBe(true);
  });
});

describe('a hosted name (a code package of a project, user or agent) on the shared ladder', () => {
  it('passes where its rows reach the caller, never in another project or a project-less view; an unhosted name with no project row never passes', async () => {
    const { passesProjectAndOwnerScope } = await import('../packageVisibility');
    const def = { id: 'harlow-tools', name: 'Harlow tools' } as never;
    mocks.codeReach.mockImplementation((id, caller) => (id === 'harlow-tools' ? (caller.projectId === 'p1' ? 'reaches' : 'hidden') : 'exempt'));
    mocks.hosted.add('harlow-tools');
    try {
      expect(passesProjectAndOwnerScope(def, { host: 'neuralis-workspace', projectId: 'p1', userId: 'u1' } as never)).toBe(true);
      expect(passesProjectAndOwnerScope(def, { host: 'neuralis-workspace', projectId: 'p2', userId: 'u1' } as never)).toBe(false);
      expect(passesProjectAndOwnerScope(def, { host: 'neuralis-workspace', userId: 'u1' } as never)).toBe(false);
      mocks.hosted.delete('harlow-tools');
      expect(passesProjectAndOwnerScope(def, { host: 'neuralis-workspace', projectId: 'p1', userId: 'u1' } as never)).toBe(false);
    } finally {
      mocks.hosted.clear();
      mocks.codeReach.mockImplementation(() => 'exempt');
    }
  });
});

describe('a hosted name at the caller\'s own level — the surface and its tree', () => {
  const projectLevel = makePackage({ id: 'harlow-tools', version: '1.0.0', access: { trust: 'confined' } });
  const otherLevel = makePackage({ id: 'harlow-tools', version: '2.0.0', access: { trust: 'confined' } });
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.hosted.add('harlow-tools');
    mocks.codeReach.mockImplementation(() => 'reaches');
    mocks.listPackages.mockReturnValue([projectLevel]);
    mocks.getProjectById.mockResolvedValue({ id: 'proj-1' });
    mocks.getStatus.mockReturnValue({ status: 'loaded', packageRoot: '/trees/project-level' });
    // proj-2's caller holds the 2.0 level; proj-1's the registry's (the adopted one).
    mocks.definitionFor.mockImplementation((_id, caller) => (caller.projectId === 'proj-2'
      ? { definition: otherLevel, rows: {}, root: '/trees/proj-2-level', scopeKey: 'project:proj-2' }
      : { definition: projectLevel, rows: {}, root: '/trees/project-level', scopeKey: 'project:proj-1' }));
  });

  it('the widget\'s definition, generation and root come from the caller\'s level; the adopted level\'s caller keeps the registry\'s', async () => {
    const { callerPackageRoot } = await import('../packageVisibility');
    try {
      const mine = await resolveVisiblePackageSurface(makeSession({ projectId: 'proj-2' }), 'harlow-tools', 'widget', 'example_workspace');
      expect(mine?.definition).toBe(otherLevel);
      expect(mine?.generation).toBe(getDefinitionGeneration(otherLevel as never));
      expect(callerPackageRoot('harlow-tools', { projectId: 'proj-2', userId: 'user-1' })).toBe('/trees/proj-2-level');
      const adopted = await resolveVisiblePackageSurface(makeSession(), 'harlow-tools', 'widget', 'example_workspace');
      expect(adopted?.definition).toBe(projectLevel);
      expect(callerPackageRoot('harlow-tools', { projectId: 'proj-1', userId: 'user-1' })).toBe('/trees/project-level');
      expect(mine?.generation).not.toBe(adopted?.generation);
    } finally {
      mocks.hosted.clear();
      mocks.codeReach.mockImplementation(() => 'exempt');
      mocks.definitionFor.mockImplementation(() => undefined);
    }
  });

  it('a caller no level reaches gets nothing — no surface, no definition, no tree, hidden from the snapshot — never the registry\'s level', async () => {
    const { callerPackageRoot, callerDefinitionOf, hostedCallerLevels } = await import('../packageVisibility');
    try {
      // proj-3 holds no level (an install or removal in flight, or another tenant's name).
      mocks.definitionFor.mockImplementation((_id, caller) => (caller.projectId === 'proj-3'
        ? undefined
        : { definition: projectLevel, rows: {}, root: '/trees/project-level', scopeKey: 'project:proj-1' }));
      const caller = { projectId: 'proj-3', userId: 'user-1' };
      expect(await resolveVisiblePackageSurface(makeSession({ projectId: 'proj-3' }), 'harlow-tools', 'widget', 'example_workspace')).toBeNull();
      expect(callerDefinitionOf('harlow-tools', caller)).toBeUndefined();
      expect(callerPackageRoot('harlow-tools', caller)).toBeUndefined();
      expect([...hostedCallerLevels([projectLevel as never], caller).unreached]).toEqual(['harlow-tools']);
      // Paired control: the adopted level's own caller keeps all four.
      const own = { projectId: 'proj-1', userId: 'user-1' };
      expect(await resolveVisiblePackageSurface(makeSession(), 'harlow-tools', 'widget', 'example_workspace')).not.toBeNull();
      expect(callerDefinitionOf('harlow-tools', own)).toBe(projectLevel);
      expect(callerPackageRoot('harlow-tools', own)).toBe('/trees/project-level');
      expect(hostedCallerLevels([projectLevel as never], own).unreached.size).toBe(0);
    } finally {
      mocks.hosted.clear();
      mocks.codeReach.mockImplementation(() => 'exempt');
      mocks.definitionFor.mockImplementation(() => undefined);
    }
  });
});
