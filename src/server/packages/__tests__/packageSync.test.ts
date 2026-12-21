/**
 * The project package sync — a rescan, a reload or a rebuild leaves every
 * project package exactly as it is on disk.
 *
 * Runs the REAL host chain (`ensureProjectPackagesLoaded` → `syncFromScanners`,
 * `rescanProjectPackages`, `PackageRuntimeManager`, `ProjectPackageScanner`)
 * over an in-test loader typed by the kernel `RuntimeLoaderPort` (a host test
 * importing the runtime package is a host→product edge the coupling guard
 * refuses). The fake keeps the two loader behaviours the sync must survive:
 * it stores its OWN mutated copy of a definition (a `lifecycle` shell), and its
 * `load` yields before refusing an id already loaded — so two interleaved
 * syncs reproduce "Package already loaded". Bootstrap, env, logger, project
 * store and access are faked as well.
 *
 * The rules pinned: a rescan syncs EVERY scanner (a source package survives);
 * a sync reloads a package only when its input changed — the scanner record's
 * definition after trust overrides — never because the loader's own stored
 * copy differs, and never because `dist/` was rewritten; syncs and project reloads run one at a
 * time per project; a record-less reload costs exactly one reload at the next
 * sync; only a PROJECT-scope package grants its default roles.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';

const h = vi.hoisted(() => ({
  projectsRoot: '',
  sources: new Map<string, { dir: string; scope: Record<string, string> }>(),
  trust: new Map<string, Record<string, string>>(),
  deletions: [] as Array<{ projectId: string; packageId: string }>,
  updates: [] as Array<{ id: string; patch: unknown }>,
  log: [] as Array<{ level: string; msg: string; meta?: Record<string, unknown> }>,
  core: null as unknown,
  onLog: null as null | ((msg: string, meta?: Record<string, unknown>) => void),
  /** The source-roots provider's change subscribers, its listing calls, and a gate that holds a listing. */
  listeners: new Set<(projectId: string, touched?: { source: string; folder?: number }) => void>(),
  listCalls: [] as string[],
  gate: null as Promise<void> | null,
  /** More source rows per project (a `packages` row, a switched-off source), and projects whose listing throws. */
  extraRows: new Map<string, Array<Record<string, unknown>>>(),
  /** Projects listed WITHOUT the default `packages` source row (a 0.4.2 home before its upgrade step). */
  noDropRow: new Set<string>(),
  failing: new Set<string>(),
  /** A listing held per project until its promise settles. */
  holds: new Map<string, Promise<void>>(),
  /** The native feature set `getNativeFeatures()` answers, and the audit rows written. */
  nativeFeatures: [] as string[],
  audits: [] as Array<Record<string, unknown>>,
}));

function mkLogger(prefix: string): Record<string, unknown> {
  const push = (level: string) => (msg: string, meta?: Record<string, unknown>) => {
    h.log.push({ level, msg: `${prefix}${msg}`, meta });
    h.onLog?.(msg, meta);
  };
  const l: Record<string, unknown> = { debug: () => {}, info: push('info'), warn: push('warn'), error: push('error') };
  l.child = () => l;
  return l;
}

vi.mock('../../host/bootstrap', () => ({
  getRuntime: async () => h.core,
  BUILTIN_PACKAGE_IDS: new Set<string>(),
}));
vi.mock('../../host/builtinFeatures', () => ({ getNativeFeatures: () => [...h.nativeFeatures] }));
vi.mock('../../store/AuditStore', () => ({ writeAuditLog: async (entry: Record<string, unknown>) => { h.audits.push(entry); } }));
vi.mock('../../config/env', () => ({ getEnv: () => ({ projectsRoot: h.projectsRoot }) }));
vi.mock('../../logging/setup', () => ({ getLogger: () => mkLogger('[host] ') }));
vi.mock('../../store/ProjectStore', () => ({
  getProjectById: async (id: string) => ({ id, roles: {}, packageTrust: h.trust.get(id) ?? {} }),
  removeDeletedPackageReferences: async (projectId: string, packageId: string) => {
    h.deletions.push({ projectId, packageId });
    const trust = { ...h.trust.get(projectId) };
    delete trust[packageId];
    h.trust.set(projectId, trust);
  },
  updateProject: async (id: string, producer: (current: unknown) => unknown) => {
    h.updates.push({
      id,
      patch: producer({
        id,
        roles: {
          manager: { agents: 'own', canInvite: false, canManageRoles: false, grantedFeatures: [], priority: 10 },
          member: { agents: 'own', canInvite: false, canManageRoles: false, grantedFeatures: [], priority: 30 },
        },
      }),
    });
  },
}));
vi.mock('../../projects/access', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveProjectAccess: async () => ({ role: 'owner' }),
  canManagePackages: () => true,
}));

import { PackageRegistry } from '@neuralis/package-system';
import type { PackageDefinition, RuntimeLoaderPort, RuntimePackageStatus } from '@neuralis/package-system/contracts';
import { getFsWatchHub } from '@neuralis/package-system/data';
import { ensureProjectPackagesLoaded, onInstalledPackagesChanged, resetProjectPackageActivation, resolveProjectPackageInstance, listAllActivatedPackages } from '../projectPackages';
import { rescanProjectPackages } from '../rescanProjectPackages';
import { getPackageRuntimeManager } from '../PackageRuntimeManager';
import { getProjectPackageScanner, getScannerForDir, ProjectPackageScanner, readPackageFolderManifests } from '../ProjectPackageScanner';
import { toResolvedRecord } from '../packageRecords';
import { packageInstanceId, type InstallRecord } from '@neuralis/package-system/contracts';

const packageInstanceIdFor = (originUri: string, pid: string): string => packageInstanceId({ originUri, projectId: pid, scope: { kind: 'project' } });

/** The loader surface the sync calls, with the real loader's two hazards (see the header). */
class FakeLoader implements RuntimeLoaderPort {
  readonly #loaded = new Map<string, RuntimePackageStatus & { manifestId?: string; ownerProjectId?: string }>();
  readonly #log = mkLogger('[loader] ') as { info: (msg: string, meta?: Record<string, unknown>) => void };

  async load(definition: PackageDefinition, packageRoot?: string, manifestId?: string, ownerProjectId?: string): Promise<void> {
    // The real `load` awaits its file resolution before the duplicate check.
    await new Promise((r) => setTimeout(r, 5));
    if (this.#loaded.has(definition.id)) throw new Error(`Package already loaded: ${definition.id}`);
    // Its OWN copy, mutated: never byte-equal to the definition it was handed.
    const stored: PackageDefinition = { ...definition, lifecycle: {} } as PackageDefinition;
    this.#loaded.set(definition.id, { packageId: definition.id, definition: stored, status: 'loaded', packageRoot, manifestId, ownerProjectId });
    this.#log.info('Package loaded', { packageId: definition.id });
  }

  async reload(definition: PackageDefinition, packageRoot?: string, manifestId?: string, ownerProjectId?: string): Promise<void> {
    const prev = this.#loaded.get(definition.id);
    if (prev) await this.unload(definition.id);
    await this.load(definition, packageRoot, manifestId ?? prev?.manifestId, ownerProjectId ?? prev?.ownerProjectId);
    await this.start(definition.id);
  }

  async unload(packageId: string): Promise<boolean> {
    if (!this.#loaded.delete(packageId)) return false;
    this.#log.info('Package unloaded', { packageId });
    return true;
  }

  async start(packageId: string): Promise<void> {
    const s = this.#loaded.get(packageId);
    if (s) s.started = true;
  }

  getStatus(packageId: string): RuntimePackageStatus | undefined {
    return this.#loaded.get(packageId);
  }

  isLoaded(packageId: string): boolean {
    return this.#loaded.has(packageId);
  }

  listLoaded(): PackageDefinition[] {
    return [...this.#loaded.values()].map((s) => s.definition);
  }

  getPackageApi<T>(): T | undefined {
    return undefined;
  }

  onChange(): () => void {
    return () => {};
  }

  async provisionProjectForAll(): Promise<void> {}
  async deprovisionProjectForAll(): Promise<void> {}
  async revokePrincipalForAll(): Promise<void> {}
}

let loader: FakeLoader;
let tmp = '';

const HELLO_PING = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  title: 'hello_ping',
  type: 'object',
  description: 'Echo a message back.',
  properties: { msg: { type: 'string', description: 'The message to echo.' } },
  required: ['msg'],
  additionalProperties: false,
  'x-neuralis': {
    family: 'hello',
    operation: 'hello.ping',
    transport: 'embedded',
    defaults: {},
    annotations: { readOnlyHint: true, category: 'read' },
  },
};

/** A declarative fixture package with one tool schema. */
async function writePkg(
  dir: string,
  id: string,
  extra: Record<string, unknown> = {},
): Promise<void> {
  await fs.mkdir(path.join(dir, 'tools'), { recursive: true });
  await fs.writeFile(
    path.join(dir, 'package.json'),
    JSON.stringify({
      name: id,
      version: '0.1.0',
      private: true,
      neuralis: {
        id,
        name: id,
        version: '0.1.0',
        description: 'sync fixture',
        ...extra,
      },
    }),
  );
  await fs.writeFile(path.join(dir, 'tools', 'hello_ping.json'), JSON.stringify(HELLO_PING));
}

async function editDescription(pkgDir: string, description: string): Promise<void> {
  const pj = path.join(pkgDir, 'package.json');
  const m = JSON.parse(await fs.readFile(pj, 'utf8')) as { neuralis: { description: string } };
  m.neuralis.description = description;
  await fs.writeFile(pj, JSON.stringify(m));
}

const settle = (ms = 1500) => new Promise((r) => setTimeout(r, ms));

function reloadsOf(spy: { mock: { calls: unknown[][] } }, id: string): number {
  return spy.mock.calls.filter((c) => (c[0] as { id: string }).id === id).length;
}

function projectId(dir: string, pid: string): string {
  return toResolvedRecord(getScannerForDir(dir).listPackages()[0]!, pid, { kind: 'project' }, { directory: dir, uriRoot: dir.endsWith('_packages') ? 'packages://' : 'testpackages://', plane: 'local' }).packageId;
}

beforeAll(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'neuralis-package-sync-'));
  h.projectsRoot = path.join(tmp, 'projects');
  // The installed roots read the install record of THIS home, never the live one.
  vi.stubEnv('NEURALIS_HOME', path.join(tmp, 'home'));
  const registry = new PackageRegistry();
  loader = new FakeLoader();
  h.core = {
    whenReady: async () => undefined,
    getLoader: () => loader,
    getRegistry: () => registry,
    getRuntime: () => ({ invalidate: () => undefined }),
    services: new Map([
      [
        'package-source-roots',
        {
          listPackageSourceRoots: async (pid: string) => {
            h.listCalls.push(pid);
            const src = h.sources.get(pid);
            if (h.gate) await h.gate;
            await h.holds.get(pid);
            if (h.failing.has(pid)) throw new Error('source configs unreadable');
            const extra = h.extraRows.get(pid) ?? [];
            // Every project's `packages` source stores `_packages/` as its one folder (an extra row replaces it).
            const dropRow = {
              slug: 'packages', uriRoot: 'packages://', containerRoot: path.join(h.projectsRoot, pid, '_packages'),
              scope: { kind: 'project' }, packageFolders: [''], enabled: true, kind: 'folder',
            };
            return [
              ...(h.noDropRow.has(pid) || extra.some((row) => row.slug === 'packages') ? [] : [dropRow]),
              ...(src ? [{
                slug: 'testpackages', uriRoot: 'testpackages://', containerRoot: src.dir,
                scope: src.scope, packageFolders: [''], enabled: true, kind: 'folder',
              }] : []),
              ...extra,
            ];
          },
          subscribePackageSourceRoots: (listener: (projectId: string, touched?: { source: string; folder?: number }) => void) => {
            h.listeners.add(listener);
            return () => { h.listeners.delete(listener); };
          },
        },
      ],
    ]),
  };
});

/** What brain-core does after a source-config commit for `pid` (`source`: the source it names). */
function sourceChanged(pid: string, source?: string): void {
  for (const listener of h.listeners) listener(pid, source === undefined ? undefined : { source });
}

/** An installer row of `projectId`'s project scope, or a platform row (null), as the lane hands it on. */
const installRow = (projectId: string | null): Pick<InstallRecord, 'scope' | 'for'> => ({ scope: projectId === null ? { level: 'platform' } : { level: 'project', projectId } });

async function until(predicate: () => boolean, ms = 3000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 10));
  }
}

beforeEach(() => {
  h.updates.length = 0;
  h.onLog = null;
});

afterAll(async () => {
  await getFsWatchHub().closeAll();
  await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
});

describe('a rescan syncs EVERY scanner of the project', () => {
  it('a package-folder source package survives POST /api/packages/rescan, and `scanned` sums all scanners', async () => {
    const pid = 'rs-all';
    const src = path.join(tmp, 'mounts', 'testpackages-rs-all');
    h.sources.set(pid, { dir: src, scope: { kind: 'project' } });
    await writePkg(path.join(h.projectsRoot, pid, '_packages', 'drop-a'), 'drop-a');
    await writePkg(path.join(src, 'hello-r2'), 'hello-r2');
    await ensureProjectPackagesLoaded(pid);
    const helloId = projectId(src, pid);
    expect(loader.isLoaded(helloId)).toBe(true);

    const result = await rescanProjectPackages('u1', pid);
    expect(result.scanned).toBe(2);
    expect(getPackageRuntimeManager().getProjectPackageIds(pid).has(helloId)).toBe(true);
    expect(loader.isLoaded(helloId)).toBe(true);
  });
});

describe('a directory name no instance URI can carry', () => {
  it('is skipped and named while its valid sibling loads in the same sync', async () => {
    const pid = 'bad-name';
    const drops = path.join(h.projectsRoot, pid, '_packages');
    await writePkg(path.join(drops, 'good-a'), 'good-a');
    await writePkg(path.join(drops, 'bad?name'), 'bad-name-pkg');
    await ensureProjectPackagesLoaded(pid);
    const good = packageInstanceIdFor('packages://good-a', pid);
    expect(loader.isLoaded(good)).toBe(true);
    expect(getPackageRuntimeManager().getProjectPackageIds(pid).has(good)).toBe(true);
    expect(listAllActivatedPackages(pid).map((row) => row.packageId)).toEqual([good]);
    expect(h.log.some((row) => row.msg.includes('refused during sync') && row.meta?.packageId === 'bad-name-pkg')).toBe(true);
    const result = await rescanProjectPackages('u1', pid);
    expect(result.scanned).toBe(2);
    expect(result.packageErrors?.map((e) => e.packageId)).toEqual(['bad-name-pkg']);
    expect(loader.isLoaded(good)).toBe(true);
  });
});

describe('a package folder that does not resolve', () => {
  it('is listed by the provider under the id it would load as, with a reason naming no path; its valid sibling loads', async () => {
    const pid = 'refused-reason';
    const drops = path.join(h.projectsRoot, pid, '_packages');
    await writePkg(path.join(drops, 'good-a'), 'good-a');
    await fs.mkdir(path.join(drops, 'broken'), { recursive: true });
    await fs.writeFile(path.join(drops, 'broken', 'package.json'), JSON.stringify({ neuralis: { id: 'invalid://authored' } }));
    await ensureProjectPackagesLoaded(pid);
    const good = packageInstanceIdFor('packages://good-a', pid);
    const broken = packageInstanceIdFor('packages://broken', pid);
    expect(loader.isLoaded(good)).toBe(true);
    expect(loader.isLoaded(broken)).toBe(false);
    const refused = listAllActivatedPackages(pid).filter((row) => row.refused !== undefined);
    expect(refused.map((row) => row.packageId)).toEqual([broken]);
    expect(refused[0]!.refused!.length).toBeGreaterThan(0);
    expect(refused[0]!.refused).not.toContain(h.projectsRoot);
  });
});

describe('a sync reloads only what changed on disk', () => {
  it('an unchanged rescan reloads nothing', async () => {
    const pid = 'unchanged';
    const drops = path.join(h.projectsRoot, pid, '_packages');
    await writePkg(path.join(drops, 'decl-a'), 'decl-a');
    await writePkg(path.join(drops, 'decl-b'), 'decl-b');
    await ensureProjectPackagesLoaded(pid);
    const reload = vi.spyOn(loader, 'reload');
    await rescanProjectPackages('u1', pid);
    expect(reload).not.toHaveBeenCalled();
  });

  it('NO OSCILLATION: sync → fresh scanner records → sync reloads nothing', async () => {
    const pid = 'oscillate';
    await writePkg(path.join(h.projectsRoot, pid, '_packages', 'osc-a'), 'osc-a');
    await ensureProjectPackagesLoaded(pid);
    const scanner = getProjectPackageScanner(path.join(h.projectsRoot, pid));
    const reload = vi.spyOn(loader, 'reload');
    const mgr = getPackageRuntimeManager();
    for (let i = 0; i < 3; i++) {
      await scanner.rescan();
      const records = scanner.listPackages().map((r) => toResolvedRecord(r, pid, { kind: 'project' }, { directory: scanner.packagesDir, uriRoot: scanner.packagesDir.endsWith('_packages') ? 'packages://' : 'testpackages://', plane: 'local' }));
      expect((await mgr.syncProjectPackagesToRuntime(pid, records)).errors).toEqual([]);
    }
    expect(reload).not.toHaveBeenCalled();
  });

  it('a changed manifest reloads exactly once', async () => {
    const pid = 'changed';
    const pkgDir = path.join(h.projectsRoot, pid, '_packages', 'chg-a');
    await writePkg(pkgDir, 'chg-a');
    await ensureProjectPackagesLoaded(pid);
    const id = projectId(path.join(h.projectsRoot, pid, '_packages'), pid);
    const reload = vi.spyOn(loader, 'reload');
    await editDescription(pkgDir, 'changed');
    await rescanProjectPackages('u1', pid);
    await settle();
    await rescanProjectPackages('u1', pid);
    expect(reloadsOf(reload, id)).toBe(1);
  });

  it('a rewritten `dist/` under the same manifest reloads nothing — no code below native is read from it', async () => {
    const pid = 'dist-write';
    const pkgDir = path.join(h.projectsRoot, pid, '_packages', 'dist-s');
    await writePkg(pkgDir, 'dist-s');
    await ensureProjectPackagesLoaded(pid);
    const id = projectId(path.join(h.projectsRoot, pid, '_packages'), pid);
    const reload = vi.spyOn(loader, 'reload');

    await fs.mkdir(path.join(pkgDir, 'dist'), { recursive: true });
    await fs.writeFile(path.join(pkgDir, 'dist', 'routes.json'), '[]');
    await rescanProjectPackages('u1', pid);
    await settle();
    await rescanProjectPackages('u1', pid);
    expect(reloadsOf(reload, id)).toBe(0);
    expect(loader.getStatus(id)?.status).not.toBe('error');
  });

  it('a record-less reload (admin `package.reload`) costs exactly ONE reload at the next sync', async () => {
    const pid = 'recordless';
    await writePkg(path.join(h.projectsRoot, pid, '_packages', 'rl-a'), 'rl-a');
    await ensureProjectPackagesLoaded(pid);
    const id = projectId(path.join(h.projectsRoot, pid, '_packages'), pid);
    await getPackageRuntimeManager().reloadPackage(id);
    const reload = vi.spyOn(loader, 'reload');
    await rescanProjectPackages('u1', pid);
    await rescanProjectPackages('u1', pid);
    expect(reloadsOf(reload, id)).toBe(1);
  });

  it('the trust-escalation guard still refuses a reload that would raise trust', async () => {
    const pid = 'escalate';
    await writePkg(path.join(h.projectsRoot, pid, '_packages', 'esc-a'), 'esc-a');
    await ensureProjectPackagesLoaded(pid);
    const id = projectId(path.join(h.projectsRoot, pid, '_packages'), pid);
    h.trust.set(pid, { [id]: 'trusted' });
    const reload = vi.spyOn(loader, 'reload');
    await rescanProjectPackages('u1', pid);
    expect(reloadsOf(reload, id)).toBe(0);
    expect(loader.getStatus(id)?.definition.access?.trust).toBe('untrusted');
  });
});

describe('syncs and project reloads run one at a time per project', () => {
  it('two full syncs racing on one changed package leave it loaded with no error', async () => {
    const pid = 'race-two';
    const src = path.join(tmp, 'mounts', 'testpackages-race-two');
    h.sources.set(pid, { dir: src, scope: { kind: 'project' } });
    await writePkg(path.join(src, 'hello-r2'), 'hello-r2');
    await ensureProjectPackagesLoaded(pid);
    const scanner = getScannerForDir(src);
    const id = projectId(src, pid);
    await editDescription(path.join(src, 'hello-r2'), 'changed');
    await scanner.scan();
    const records = scanner.listPackages().map((r) => toResolvedRecord(r, pid, { kind: 'project' }, { directory: scanner.packagesDir, uriRoot: scanner.packagesDir.endsWith('_packages') ? 'packages://' : 'testpackages://', plane: 'local' }));
    const mgr = getPackageRuntimeManager();
    const [a, b] = await Promise.all([
      mgr.syncProjectPackagesToRuntime(pid, records),
      mgr.syncProjectPackagesToRuntime(pid, records),
    ]);
    expect([...a.errors, ...b.errors]).toEqual([]);
    expect(loader.isLoaded(id)).toBe(true);
  });

  it('a second sync entering while the first one is mid-reload (after its unload) waits — no "already loaded"', async () => {
    const pid = 'race-mid';
    const src = path.join(tmp, 'mounts', 'testpackages-race-mid');
    h.sources.set(pid, { dir: src, scope: { kind: 'project' } });
    await writePkg(path.join(src, 'hello-r2'), 'hello-r2');
    await ensureProjectPackagesLoaded(pid);
    const scanner = getScannerForDir(src);
    const id = projectId(src, pid);
    await editDescription(path.join(src, 'hello-r2'), 'changed');
    await scanner.scan();
    const records = scanner.listPackages().map((r) => toResolvedRecord(r, pid, { kind: 'project' }, { directory: scanner.packagesDir, uriRoot: scanner.packagesDir.endsWith('_packages') ? 'packages://' : 'testpackages://', plane: 'local' }));
    const mgr = getPackageRuntimeManager();
    let second: ReturnType<typeof mgr.syncProjectPackagesToRuntime> | null = null;
    h.onLog = (msg, meta) => {
      if (msg === 'Package unloaded' && meta?.packageId === id && !second) {
        second = mgr.syncProjectPackagesToRuntime(pid, records);
      }
    };
    const first = await mgr.syncProjectPackagesToRuntime(pid, records);
    expect(second).not.toBeNull();
    const w2 = await (second as unknown as ReturnType<typeof mgr.syncProjectPackagesToRuntime>);
    expect([...first.errors, ...w2.errors]).toEqual([]);
    expect(loader.isLoaded(id)).toBe(true);
  });

  it('a project reload (the trust click) racing a sync of the same id: no error, and the queued sync reloads nothing more', async () => {
    const pid = 'race-build';
    const drops = path.join(h.projectsRoot, pid, '_packages');
    await writePkg(path.join(drops, 'b-pkg'), 'b-pkg');
    await ensureProjectPackagesLoaded(pid);
    const scanner = getProjectPackageScanner(path.join(h.projectsRoot, pid));
    const id = projectId(drops, pid);
    await editDescription(path.join(drops, 'b-pkg'), 'rebuilt');
    await scanner.scan();
    const records = scanner.listPackages().map((r) => toResolvedRecord(r, pid, { kind: 'project' }, { directory: scanner.packagesDir, uriRoot: scanner.packagesDir.endsWith('_packages') ? 'packages://' : 'testpackages://', plane: 'local' }));
    const mgr = getPackageRuntimeManager();
    const reload = vi.spyOn(loader, 'reload');
    let queued: ReturnType<typeof mgr.syncProjectPackagesToRuntime> | null = null;
    h.onLog = (msg, meta) => {
      if (msg === 'Package unloaded' && meta?.packageId === id && !queued) {
        queued = mgr.syncProjectPackagesToRuntime(pid, records);
      }
    };
    await mgr.reloadProjectPackage(pid, id);
    expect(queued).not.toBeNull();
    const after = await (queued as unknown as ReturnType<typeof mgr.syncProjectPackagesToRuntime>);
    expect(after.errors).toEqual([]);
    expect(loader.isLoaded(id)).toBe(true);
    expect(reloadsOf(reload, id)).toBe(1);
  });

  it('a rescan racing a watcher sync leaves the source package loaded', async () => {
    const pid = 'race-watch';
    const src = path.join(tmp, 'mounts', 'testpackages-race-watch');
    h.sources.set(pid, { dir: src, scope: { kind: 'project' } });
    await writePkg(path.join(h.projectsRoot, pid, '_packages', 'drop-a'), 'drop-a');
    await writePkg(path.join(src, 'hello-r2'), 'hello-r2');
    await ensureProjectPackagesLoaded(pid);
    const id = projectId(src, pid);
    await fs.writeFile(path.join(src, 'hello-r2', 'tools', 'touch.txt'), 'x');
    await rescanProjectPackages('u1', pid);
    await settle();
    expect(loader.isLoaded(id)).toBe(true);
  });
});

describe('a source change after activation re-derives the flagged roots', () => {
  it('a flagged source attached after activation loads without clear-cache; unflagging drops it and its listener', async () => {
    const pid = 'late-attach';
    await writePkg(path.join(h.projectsRoot, pid, '_packages', 'drop-a'), 'drop-a');
    await ensureProjectPackagesLoaded(pid);
    const src = path.join(tmp, 'mounts', 'testpackages-late-attach');
    await writePkg(path.join(src, 'late-src'), 'late-src');
    const srcId = packageInstanceIdFor('testpackages://late-src', pid);
    expect(loader.isLoaded(srcId)).toBe(false);

    h.sources.set(pid, { dir: src, scope: { kind: 'project' } });
    sourceChanged(pid);
    await until(() => loader.isLoaded(srcId));
    expect(getPackageRuntimeManager().getProjectPackageIds(pid).has(srcId)).toBe(true);
    expect(getScannerForDir(src).listenerCount).toBe(1);

    h.sources.delete(pid);
    sourceChanged(pid);
    await until(() => !loader.isLoaded(srcId));
    expect(loader.isLoaded(packageInstanceIdFor('packages://drop-a', pid))).toBe(true);
    expect(getScannerForDir(src).listenerCount).toBe(0);
  });

  it('an unchanged flagged set costs one listing and zero scans; a project never activated costs nothing', async () => {
    const pid = 'unchanged-set';
    const src = path.join(tmp, 'mounts', 'testpackages-unchanged-set');
    h.sources.set(pid, { dir: src, scope: { kind: 'project' } });
    await writePkg(path.join(src, 'kept'), 'kept');
    await ensureProjectPackagesLoaded(pid);
    const scans = vi.spyOn(ProjectPackageScanner.prototype, 'scan');
    const listed = h.listCalls.length;
    sourceChanged(pid);
    await until(() => h.listCalls.length === listed + 1);
    await settle(100);
    expect(scans).not.toHaveBeenCalled();
    sourceChanged('never-activated');
    await settle(100);
    expect(h.listCalls.length).toBe(listed + 1);
    scans.mockRestore();
  });

  it('a detected root\'s exclude change is a new scanner that reloads it narrowed; the next unchanged commit re-derives nothing', async () => {
    const pid = 'detected-excludes';
    const src = path.join(tmp, 'mounts', 'detected-excludes');
    for (const name of ['ok', 'credentials']) {
      await fs.mkdir(path.join(src, '.claude', 'skills', name), { recursive: true });
      await fs.writeFile(path.join(src, '.claude', 'skills', name, 'SKILL.md'), `---\nname: gg-${name}\ndescription: ${name}\n---\nBody.\n`);
    }
    const row = (excludeGlobs: string[]): Record<string, unknown> => ({
      slug: 'det', uriRoot: 'det://', containerRoot: src, scope: { kind: 'project' }, plane: 'local', packageFolders: [], enabled: true, kind: 'host',
      detected: { roots: [{ path: '.claude', contributions: 'markdown-only', nested: [], marker: 'marker-dot-dir' }], maxMarkdownBytes: 1_000_000, excludeGlobs },
    });
    const id = packageInstanceIdFor('det://.claude', pid);
    const skills = (): string[] => (loader.getStatus(id)?.definition.skills ?? []).map((f) => f.id ?? '').sort();
    const rederived = (): number => h.log.filter((e) => e.msg.endsWith('Package roots re-derived') && e.meta?.projectId === pid).length;
    h.extraRows.set(pid, [row([])]);
    await ensureProjectPackagesLoaded(pid);
    expect(skills()).toEqual(['gg-credentials', 'gg-ok']);

    h.extraRows.set(pid, [row(['**/credentials/**'])]);
    sourceChanged(pid);
    await until(() => skills().length === 1);
    expect(skills()).toEqual(['gg-ok']);
    expect(rederived()).toBe(1);

    const listed = h.listCalls.length;
    sourceChanged(pid);
    await until(() => h.listCalls.length > listed);
    await settle(100);
    expect(rederived()).toBe(1);
    expect(skills()).toEqual(['gg-ok']);
  });

  it('a commit landing while the project is still activating is applied after the activation', async () => {
    const pid = 'mid-activation';
    await writePkg(path.join(h.projectsRoot, pid, '_packages', 'drop-a'), 'drop-a');
    const src = path.join(tmp, 'mounts', 'testpackages-mid-activation');
    await writePkg(path.join(src, 'late-src'), 'late-src');
    const srcId = packageInstanceIdFor('testpackages://late-src', pid);
    let open!: () => void;
    h.gate = new Promise<void>((resolve) => { open = resolve; });
    const activation = ensureProjectPackagesLoaded(pid);
    await until(() => h.listCalls.includes(pid)); // the activation read the list before the source existed
    h.sources.set(pid, { dir: src, scope: { kind: 'project' } });
    sourceChanged(pid);
    h.gate = null;
    open();
    await activation;
    await until(() => loader.isLoaded(srcId));
  });

  it('a directory shared by two projects opens NO watcher of the host\'s own; each project\'s folder signal re-reads it and reloads that project', async () => {
    const owner = 'shared-owner';
    const guest = 'shared-guest';
    const shared = path.join(h.projectsRoot, owner, '_packages');
    await writePkg(path.join(shared, 'shared-pkg'), 'shared-pkg');
    h.sources.set(guest, { dir: shared, scope: { kind: 'project' } });
    const acquire = vi.spyOn(getFsWatchHub(), 'acquire');
    await ensureProjectPackagesLoaded(owner);
    await ensureProjectPackagesLoaded(guest);
    const ownerId = packageInstanceIdFor('packages://shared-pkg', owner);
    const guestId = packageInstanceIdFor('testpackages://shared-pkg', guest);
    expect(loader.isLoaded(ownerId)).toBe(true);
    expect(loader.isLoaded(guestId)).toBe(true);
    expect(acquire.mock.calls.filter((c) => c[0] === shared)).toHaveLength(0);
    expect(getScannerForDir(shared).listenerCount).toBe(2);
    acquire.mockRestore();

    const reload = vi.spyOn(loader, 'reload');
    await editDescription(path.join(shared, 'shared-pkg'), 'edited on disk');
    // What brain-core's sync watch sends for a change inside a stored package folder.
    for (const listener of h.listeners) listener(owner, { source: 'packages', folder: 0 });
    await until(() => reloadsOf(reload, ownerId) > 0);
    expect(reloadsOf(reload, guestId)).toBe(0);
    for (const listener of h.listeners) listener(guest, { source: 'testpackages', folder: 0 });
    await until(() => reloadsOf(reload, guestId) > 0);
    await until(() => h.log.some((row) => row.msg.endsWith('Package folder re-read') && row.meta?.projectId === guest && typeof row.meta?.rescan_ms === 'number'));
    reload.mockRestore();
  });
});

describe('re-activation after clear-cache', () => {
  it('reloads nothing, and a newly flagged source survives a watch event on an OLD scanner', async () => {
    const pid = 'reactivate';
    const drops = path.join(h.projectsRoot, pid, '_packages');
    await writePkg(path.join(drops, 'drop-a'), 'drop-a');
    await ensureProjectPackagesLoaded(pid);
    const dropId = projectId(drops, pid);
    const reload = vi.spyOn(loader, 'reload');

    // A source flagged after the first activation; clear-cache re-activates.
    const src = path.join(tmp, 'mounts', 'testpackages-reactivate');
    await writePkg(path.join(src, 'late-src'), 'late-src');
    h.sources.set(pid, { dir: src, scope: { kind: 'project' } });
    resetProjectPackageActivation(pid);
    await ensureProjectPackagesLoaded(pid);
    const srcId = projectId(src, pid);
    expect(loader.isLoaded(srcId)).toBe(true);
    expect(reloadsOf(reload, dropId)).toBe(0);

    // The drop-zone scanner's watcher was registered at the FIRST activation.
    await fs.writeFile(path.join(drops, 'drop-a', 'tools', 'touch.txt'), 'x');
    await settle();
    expect(loader.isLoaded(srcId)).toBe(true);
    expect(getPackageRuntimeManager().getProjectPackageIds(pid).has(srcId)).toBe(true);
  });
});

describe('one activation state per process', () => {
  it('a second copy of the module (another server bundle) rescans with the list the first copy re-activated', async () => {
    const pid = 'two-bundles';
    await writePkg(path.join(h.projectsRoot, pid, '_packages', 'drop-a'), 'drop-a');
    vi.resetModules();
    const other = await import('../rescanProjectPackages');
    const otherActivation = await import('../projectPackages');
    // The other bundle activates the project first, before the source exists.
    await otherActivation.ensureProjectPackagesLoaded(pid);

    // Flagged after the first activation; clear-cache re-activates through THIS copy.
    const src = path.join(tmp, 'mounts', 'testpackages-two-bundles');
    await writePkg(path.join(src, 'late-src'), 'late-src');
    h.sources.set(pid, { dir: src, scope: { kind: 'project' } });
    resetProjectPackageActivation(pid);
    await ensureProjectPackagesLoaded(pid);
    const srcId = projectId(src, pid);
    expect(loader.isLoaded(srcId)).toBe(true);

    const result = await other.rescanProjectPackages('u1', pid);
    expect(result.scanned).toBe(2);
    expect(loader.isLoaded(srcId)).toBe(true);
  });
});

describe('default role grants — project scope only', () => {
  const granting = { requires: { providesFeatures: ['g.use'], defaultRoleGrants: { member: ['g.use'] } } };

  it('a USER-scoped source package writes nothing onto the project roles', async () => {
    const pid = 'grant-user';
    const src = path.join(tmp, 'mounts', 'testpackages-grant-user');
    h.sources.set(pid, { dir: src, scope: { kind: 'user', userId: 'u1' } });
    await writePkg(path.join(src, 'g-user'), 'g-user', granting);
    await ensureProjectPackagesLoaded(pid);
    expect(h.updates.filter((u) => u.id === pid)).toEqual([]);
  });

  it('a PROJECT-scoped source package grants its defaults like a drop', async () => {
    const pid = 'grant-project';
    const src = path.join(tmp, 'mounts', 'testpackages-grant-project');
    h.sources.set(pid, { dir: src, scope: { kind: 'project' } });
    await writePkg(path.join(src, 'g-proj'), 'g-proj', granting);
    await ensureProjectPackagesLoaded(pid);
    const writes = h.updates.filter((u) => u.id === pid);
    expect(writes).toHaveLength(1);
    expect(writes[0]!.patch).toMatchObject({ roles: { member: { grantedFeatures: ['g.use'] } } });
  });

  it('a drop granting a NATIVE id is refused at the grant, audited with its package id, and still loads; its own id is granted', async () => {
    const pid = 'grant-native';
    h.nativeFeatures = ['server.unconfined'];
    h.audits.length = 0;
    const drop = path.join(h.projectsRoot, pid, '_packages', 'g-native');
    await writePkg(drop, 'g-native', {
      requires: {
        providesFeatures: ['server.unconfined', 'x.use'],
        defaultRoleGrants: { manager: ['server.unconfined', 'x.use'], member: ['server.unconfined'] },
      },
    });
    await ensureProjectPackagesLoaded(pid);
    const id = projectId(path.join(h.projectsRoot, pid, '_packages'), pid);
    expect(loader.isLoaded(id)).toBe(true);
    const writes = h.updates.filter((u) => u.id === pid);
    expect(writes).toHaveLength(1);
    const roles = (writes[0]!.patch as { roles?: Record<string, { grantedFeatures: string[] }> }).roles;
    expect(roles?.manager.grantedFeatures).toEqual(['x.use']);
    expect(roles?.member.grantedFeatures).toEqual([]);
    expect(h.audits).toEqual([
      expect.objectContaining({
        action: 'package.grant_refused',
        target: `${pid}/${id}`,
        details: expect.objectContaining({ packageId: id, refused: { manager: ['server.unconfined'], member: ['server.unconfined'] } }),
      }),
    ]);
    h.nativeFeatures = [];
  });
});

it('exact source/path instance preserves owning scope and trust; invalid/missing mount is not deletion, reachable child absence is', async () => {
  const pid = 'exact-evidence';
  const source = path.join(tmp, 'mounts', 'exact-evidence');
  const drops = path.join(h.projectsRoot, pid, '_packages');
  const scope = { kind: 'user', userId: 'alice' };
  h.sources.set(pid, { dir: source, scope });
  await writePkg(path.join(drops, 'same-folder'), 'same-name');
  await writePkg(path.join(source, 'same-folder'), 'same-name');
  await ensureProjectPackagesLoaded(pid);
  const localId = 'packages://same-folder?project=exact-evidence&scope=project';
  const sourceId = 'testpackages://same-folder?project=exact-evidence&scope=user&user=alice';
  h.trust.set(pid, { [localId]: 'trusted' });
  expect((await resolveProjectPackageInstance(pid, localId))?.definition.access?.trust).toBe('trusted');
  const resolved = await resolveProjectPackageInstance(pid, sourceId);
  expect(resolved?.definition.access?.trust).toBe('untrusted');
  expect(resolved?.ownerScope).toEqual(scope);
  expect(resolved?.packageRoot).toBe(path.join(source, 'same-folder'));
  expect(await resolveProjectPackageInstance('foreign', sourceId)).toBeNull();
  expect(listAllActivatedPackages(pid).map((record) => record.packageId).sort()).toEqual([localId, sourceId].sort());
  expect(listAllActivatedPackages('foreign')).toEqual([]);
  await getPackageRuntimeManager().reloadProjectPackage(pid, sourceId);
  expect(loader.getStatus(sourceId)?.packageRoot).toBe(path.join(source, 'same-folder'));
  h.trust.set(pid, { [sourceId]: 'trusted' });
  const deletionStart = h.deletions.length;
  await fs.writeFile(path.join(source, 'same-folder', 'package.json'), JSON.stringify({ neuralis: { id: 'bad://authored' } }));
  await rescanProjectPackages('u1', pid);
  expect(loader.isLoaded(sourceId)).toBe(false);
  expect(h.deletions.length).toBe(deletionStart);
  expect(h.trust.get(pid)?.[sourceId]).toBe('trusted');
  await fs.rename(source, `${source}-offline`);
  await rescanProjectPackages('u1', pid);
  expect(h.deletions.length).toBe(deletionStart);
  await fs.rename(`${source}-offline`, source);
  await fs.rm(path.join(source, 'same-folder'), { recursive: true });
  await rescanProjectPackages('u1', pid);
  expect(h.deletions.slice(deletionStart)).toContainEqual({ projectId: pid, packageId: sourceId });
  expect(h.trust.get(pid)?.[sourceId]).toBeUndefined();
  await writePkg(path.join(source, 'same-folder'), 'same-name');
  await rescanProjectPackages('u1', pid);
  expect(loader.getStatus(sourceId)?.definition.access?.trust).toBe('untrusted');
});

describe('the drop zone follows its `packages` source; a switched-off source lists its folders', () => {
  const dropRow = (pid: string, enabled: boolean) => ({
    slug: 'packages', uriRoot: 'packages://', containerRoot: path.join(h.projectsRoot, pid, '_packages'),
    scope: { kind: 'project' }, packageFolders: [''], enabled, kind: 'folder',
  });
  const greyOf = (pid: string) => listAllActivatedPackages(pid).filter((p) => p.sourceDisabled);

  it('(iii) a switched-off `packages` source does not load its folder and lists it under the id it loads as; control: no stored folder → nothing loads', async () => {
    const pid = 'drop-follows';
    await writePkg(path.join(h.projectsRoot, pid, '_packages', 'drop-a'), 'drop-a');
    const dropId = packageInstanceIdFor('packages://drop-a', pid);
    h.extraRows.set(pid, [dropRow(pid, false)]);
    await ensureProjectPackagesLoaded(pid);
    expect(loader.isLoaded(dropId)).toBe(false);
    expect(greyOf(pid)).toEqual([{ packageId: dropId, source: 'local-dir', sourceDisabled: true, sourceSlug: 'packages' }]);
    expect(getProjectPackageScanner(path.join(h.projectsRoot, pid)).listenerCount).toBe(0);

    h.trust.set(pid, { [dropId]: 'trusted' });
    const deletions = h.deletions.length;
    h.extraRows.set(pid, [dropRow(pid, true)]);
    sourceChanged(pid);
    await until(() => loader.isLoaded(dropId)); // the grey row's id IS the loaded id
    expect(greyOf(pid)).toEqual([]);
    expect(getProjectPackageScanner(path.join(h.projectsRoot, pid)).listenerCount).toBe(1);

    // Switching off is not deletion: unloaded, listed again, its trust kept.
    h.extraRows.set(pid, [dropRow(pid, false)]);
    sourceChanged(pid);
    await until(() => !loader.isLoaded(dropId));
    await until(() => greyOf(pid).length === 1);
    expect(h.deletions.length).toBe(deletions);
    expect(h.trust.get(pid)?.[dropId]).toBe('trusted');
    expect(getProjectPackageScanner(path.join(h.projectsRoot, pid)).listenerCount).toBe(0);

    // Paired control: no `packages` row (a 0.4.2 home before the upgrade step) → the host has no drop rule of its own.
    const fresh = 'drop-no-row';
    h.noDropRow.add(fresh);
    await writePkg(path.join(h.projectsRoot, fresh, '_packages', 'drop-a'), 'drop-a');
    await ensureProjectPackagesLoaded(fresh);
    expect(loader.isLoaded(packageInstanceIdFor('packages://drop-a', fresh))).toBe(false);
  });

  it('(i) no source-roots service → nothing loads (no folder is stored anywhere the host could read)', async () => {
    const pid = 'drop-no-service';
    await writePkg(path.join(h.projectsRoot, pid, '_packages', 'drop-a'), 'drop-a');
    const core = h.core as { services: Map<string, unknown> };
    const services = core.services;
    core.services = new Map();
    try {
      await ensureProjectPackagesLoaded(pid);
    } finally {
      core.services = services;
    }
    expect(loader.isLoaded(packageInstanceIdFor('packages://drop-a', pid))).toBe(false);
  });

  it('(ii) an unreadable source list loads nothing and leaves the project unactivated; the retry is spaced, then loads', async () => {
    const pid = 'drop-enum-fails';
    await writePkg(path.join(h.projectsRoot, pid, '_packages', 'drop-a'), 'drop-a');
    const dropId = packageInstanceIdFor('packages://drop-a', pid);
    h.failing.add(pid);
    const t0 = Date.now();
    const now = vi.spyOn(Date, 'now').mockReturnValue(t0);
    try {
      await ensureProjectPackagesLoaded(pid);
      expect(loader.isLoaded(dropId)).toBe(false);
      expect(listAllActivatedPackages(pid)).toEqual([]);
      const asked = h.listCalls.filter((c) => c === pid).length;
      // Every entry point during the outage: no new listing.
      for (let i = 0; i < 14; i++) await ensureProjectPackagesLoaded(pid);
      expect(h.listCalls.filter((c) => c === pid).length).toBe(asked);
      h.failing.delete(pid);
      now.mockReturnValue(t0 + 4_999);
      await ensureProjectPackagesLoaded(pid);
      expect(loader.isLoaded(dropId)).toBe(false);
      now.mockReturnValue(t0 + 5_000);
      await ensureProjectPackagesLoaded(pid);
      expect(h.listCalls.filter((c) => c === pid).length).toBe(asked + 1);
      expect(loader.isLoaded(dropId)).toBe(true);
    } finally {
      now.mockRestore();
    }
  });

  it('a switched-off source\'s folders list from their manifests (no definition, nothing loaded); a source change re-reads them, an unchanged folder mtime does not', async () => {
    const pid = 'grey-folder';
    const src = path.join(tmp, 'mounts', 'off-grey-folder');
    await writePkg(path.join(src, 'grey-a'), 'grey-a');
    const scope = { kind: 'user', userId: 'alice' };
    h.extraRows.set(pid, [{ slug: 'offsrc', uriRoot: 'offsrc://', containerRoot: src, scope, packageFolders: [''], enabled: false, kind: 'folder' }]);
    const loads = vi.spyOn(loader, 'load');
    await ensureProjectPackagesLoaded(pid);
    const greyId = packageInstanceId({ originUri: 'offsrc://grey-a', projectId: pid, scope: scope as never });
    expect(greyOf(pid)).toEqual([{ packageId: greyId, source: 'local-dir', sourceDisabled: true, sourceSlug: 'offsrc' }]);
    expect(loads.mock.calls.some((c) => (c[0] as { id: string }).id === greyId)).toBe(false);
    loads.mockRestore();
    // F37: the folder read is the manifest's name and version — no definition.
    expect(await readPackageFolderManifests(src)).toEqual([{ slug: 'grey-a', packageRoot: path.join(src, 'grey-a'), name: 'grey-a', version: '0.1.0' }]);

    // The SAME id the folder loads under once its source is on.
    const pidOn = 'grey-folder-on';
    h.extraRows.set(pidOn, [{ slug: 'offsrc', uriRoot: 'offsrc://', containerRoot: src, scope, packageFolders: [''], enabled: true, kind: 'folder' }]);
    await ensureProjectPackagesLoaded(pidOn);
    expect(listAllActivatedPackages(pidOn).map((p) => p.packageId)).toContain(packageInstanceId({ originUri: 'offsrc://grey-a', projectId: pidOn, scope: scope as never }));

    // A manifest edit leaves the folder's mtime: a rescan keeps the cached rows, a source change re-reads.
    const { listDisabledPackageRows } = await import('../projectPackages');
    await editName(path.join(src, 'grey-a'), 'Renamed');
    await rescanProjectPackages('u1', pid);
    expect(listDisabledPackageRows(pid).map((r) => r.name)).toEqual(['grey-a']);
    sourceChanged(pid);
    await until(() => listDisabledPackageRows(pid)[0]?.name === 'Renamed');
    // A new folder moves the mtime: the next rescan lists it.
    await writePkg(path.join(src, 'grey-b'), 'grey-b');
    await rescanProjectPackages('u1', pid);
    expect(listDisabledPackageRows(pid).map((r) => r.name).sort()).toEqual(['Renamed', 'grey-b']);
  });
});

async function editName(pkgDir: string, name: string): Promise<void> {
  const pj = path.join(pkgDir, 'package.json');
  const m = JSON.parse(await fs.readFile(pj, 'utf8')) as { neuralis: { name: string } };
  m.neuralis.name = name;
  await fs.writeFile(pj, JSON.stringify(m));
}

describe('an installed-package change answers once every project its rows reach loaded it', () => {
  it('a project row reloads its own project only (paired: the other activated project logs no reload); a platform row is awaited in every activated project; a project never reached has nothing to wait for', async () => {
    const [own, other] = ['installer-own', 'installer-other'];
    await ensureProjectPackagesLoaded(own);
    await ensureProjectPackagesLoaded(other);
    const ownSrc = path.join(tmp, 'mounts', 'testpackages-installer-own');
    const otherSrc = path.join(tmp, 'mounts', 'testpackages-installer-other');
    await writePkg(path.join(ownSrc, 'own-pkg'), 'own-pkg');
    await writePkg(path.join(otherSrc, 'other-pkg'), 'other-pkg');
    h.sources.set(own, { dir: ownSrc, scope: { kind: 'project' } });
    h.sources.set(other, { dir: otherSrc, scope: { kind: 'project' } });
    const reloads = (pid: string): number => h.log.filter((e) => e.msg.endsWith('Installed packages reloaded') && e.meta?.projectId === pid).length;
    const before = { own: reloads(own), other: reloads(other), listed: h.listCalls.filter((p) => p === other).length };
    await expect(onInstalledPackagesChanged([installRow(own)])).resolves.toEqual([]);
    expect(loader.isLoaded(packageInstanceIdFor('testpackages://own-pkg', own))).toBe(true);
    expect(reloads(own)).toBe(before.own + 1);
    // Not reached: no reload, no listing, nothing loaded there.
    expect(reloads(other)).toBe(before.other);
    expect(h.listCalls.filter((p) => p === other).length).toBe(before.listed);
    expect(loader.isLoaded(packageInstanceIdFor('testpackages://other-pkg', other))).toBe(false);
    // A platform row: the promise settles only when the held project has loaded it too.
    let release = (): void => undefined;
    h.holds.set(other, new Promise<void>((resolve) => { release = resolve; }));
    let settled = false;
    const wide = onInstalledPackagesChanged([installRow(null)]).then((failed) => { settled = true; return failed; });
    try {
      await until(() => h.listCalls.filter((p) => p === other).length > before.listed);
      expect(settled).toBe(false);
    } finally {
      release();
      h.holds.delete(other);
    }
    await expect(wide).resolves.toEqual([]);
    expect(loader.isLoaded(packageInstanceIdFor('testpackages://other-pkg', other))).toBe(true);
    await expect(onInstalledPackagesChanged([installRow('installer-never-activated')])).resolves.toEqual([]);
  });

  it('a project still activating is reloaded once its activation ends (its list was read before the row); a failed reload is answered by project, the others load', async () => {
    const [pending, steady] = ['installer-pending', 'installer-steady'];
    await ensureProjectPackagesLoaded(steady);
    const src = path.join(tmp, 'mounts', 'testpackages-installer-pending');
    await writePkg(path.join(src, 'late-pkg'), 'late-pkg');
    let release = (): void => undefined;
    h.holds.set(pending, new Promise<void>((resolve) => { release = resolve; }));
    const activating = ensureProjectPackagesLoaded(pending);
    await until(() => h.listCalls.includes(pending));
    // The row lands after the activation read its (empty) list.
    h.sources.set(pending, { dir: src, scope: { kind: 'project' } });
    const changed = onInstalledPackagesChanged([installRow(pending)]);
    release();
    h.holds.delete(pending);
    await activating;
    await expect(changed).resolves.toEqual([]);
    expect(loader.isLoaded(packageInstanceIdFor('testpackages://late-pkg', pending))).toBe(true);
    // One project's sync throws: it is named, and the approval still answers.
    const sync = getPackageRuntimeManager().syncProjectPackagesToRuntime.bind(getPackageRuntimeManager());
    const spy = vi.spyOn(getPackageRuntimeManager(), 'syncProjectPackagesToRuntime').mockImplementation((projectId, ...rest) => projectId === steady ? Promise.reject(new Error('loader gone')) : sync(projectId, ...rest));
    try {
      await expect(onInstalledPackagesChanged([installRow(null)])).resolves.toEqual([steady]);
      expect(h.log.some((e) => e.msg.endsWith('Installed package reload failed') && e.meta?.projectId === steady)).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it('an installer change reads only the roots diff: a detected root is never re-read there (paired: the source path re-reads it); an added root loads, a moved root reloads, a dropped root unloads, an unchanged list still syncs once', async () => {
    const pid = 'installer-narrow';
    const det = path.join(tmp, 'mounts', 'installer-narrow-det');
    await fs.mkdir(path.join(det, '.claude', 'skills', 'one'), { recursive: true });
    await fs.writeFile(path.join(det, '.claude', 'skills', 'one', 'SKILL.md'), '---\nname: one\ndescription: one\n---\nBody.\n');
    h.extraRows.set(pid, [{
      slug: 'det', uriRoot: 'det://', containerRoot: det, scope: { kind: 'project' }, plane: 'local', packageFolders: [], enabled: true, kind: 'host',
      detected: { roots: [{ path: '.claude', contributions: 'markdown-only', nested: [], marker: 'marker-dot-dir' }], maxMarkdownBytes: 1_000_000, excludeGlobs: [] },
    }]);
    await ensureProjectPackagesLoaded(pid);
    expect(loader.isLoaded(packageInstanceIdFor('det://.claude', pid))).toBe(true);
    const detectedDir = path.join(det, '.claude');
    const scanned = vi.spyOn(ProjectPackageScanner.prototype, 'scan');
    const syncs = vi.spyOn(getPackageRuntimeManager(), 'syncProjectPackagesToRuntime');
    const detectedScans = (): number => scanned.mock.contexts.filter((c) => (c as ProjectPackageScanner).packagesDir === detectedDir).length;
    const pkgId = packageInstanceIdFor('testpackages://inst', pid);
    const description = (): unknown => loader.getStatus(pkgId)?.definition.description;
    try {
      // Added: the new root is scanned and loaded when the call returns; the detected root is not read.
      const v1 = path.join(tmp, 'mounts', 'installer-narrow-v1');
      await writePkg(path.join(v1, 'inst'), 'inst', { description: 'v1' });
      h.sources.set(pid, { dir: v1, scope: { kind: 'project' } });
      await onInstalledPackagesChanged([installRow(pid)]);
      expect(description()).toBe('v1');
      // Moved (an update stores its tree in a new folder): the new root reloads the same instance.
      const v2 = path.join(tmp, 'mounts', 'installer-narrow-v2');
      await writePkg(path.join(v2, 'inst'), 'inst', { description: 'v2' });
      h.sources.set(pid, { dir: v2, scope: { kind: 'project' } });
      await onInstalledPackagesChanged([installRow(pid)]);
      expect(description()).toBe('v2');
      // Unchanged list (a `for` change keeps the store folder): one sync, no scan.
      const ownSyncs = (): number => syncs.mock.calls.filter(([projectId]) => projectId === pid).length;
      const before = { scans: scanned.mock.calls.length, syncs: ownSyncs() };
      await onInstalledPackagesChanged([installRow(pid)]);
      // Only this project's roots are counted: other tests' watchers may still be settling on the shared prototype.
      expect(scanned.mock.contexts.slice(before.scans).map((c) => (c as ProjectPackageScanner).packagesDir).filter((dir) => dir.includes('installer-narrow'))).toEqual([]);
      expect(ownSyncs()).toBe(before.syncs + 1);
      // Dropped: unloaded when the call returns.
      h.sources.delete(pid);
      await onInstalledPackagesChanged([installRow(pid)]);
      expect(loader.isLoaded(pkgId)).toBe(false);
      expect(detectedScans()).toBe(0);
      expect(h.log.filter((e) => e.msg.endsWith('Installed packages reloaded') && e.meta?.projectId === pid).map((e) => Object.keys(e.meta ?? {}).sort())[0])
        .toEqual(expect.arrayContaining(['changed', 'roots_ms', 'installed_ms', 'sources_ms', 'sync_ms', 'total_ms', 'wait_ms']));

      // Paired control: the source path still re-reads the detected root — its own source's signal, or one naming none.
      const listed = h.listCalls.length;
      sourceChanged(pid, 'elsewhere');
      await until(() => h.log.some((e) => e.msg.endsWith('Package roots re-read') && e.meta?.projectId === pid && e.meta?.source === 'elsewhere'));
      expect(h.listCalls.length).toBeGreaterThan(listed);
      expect(detectedScans()).toBe(0);
      sourceChanged(pid, 'det');
      // The re-read logs after its scan ends: wait for the line, not for the scan to start.
      await until(() => h.log.some((e) => e.msg.endsWith('Package roots re-read') && e.meta?.source === 'det'));
      expect(detectedScans()).toBeGreaterThan(0);
      expect(h.log.find((e) => e.msg.endsWith('Package roots re-read') && e.meta?.source === 'det')?.meta).toEqual(expect.objectContaining({ projectId: pid, rescanned: 1, roots_ms: expect.any(Number), rescan_ms: expect.any(Number), sync_ms: expect.any(Number) }));
      const once = detectedScans();
      sourceChanged(pid);
      await until(() => detectedScans() > once);
    } finally {
      scanned.mockRestore();
      syncs.mockRestore();
      h.extraRows.delete(pid);
    }
  });

  it('a source signal re-reads that source\'s detected roots only — never another source\'s, never an installed root', async () => {
    const pid = 'signal-narrow';
    const home = path.join(tmp, 'home');
    // An installed declarative root of this project, in the test home's own record.
    const leaf = 'local/inst-root/1.0.0';
    const tree = path.join(home, 'packages', 'cache', ...leaf.split('/'));
    await fs.mkdir(path.join(tree, 'skills', 'inst'), { recursive: true });
    await fs.writeFile(path.join(tree, 'skills', 'inst', 'SKILL.md'), '---\nname: inst\ndescription: inst\n---\nBody.\n');
    const { packageContentHashOf } = await import('../install/runtimeIntegrity');
    const { originOfSource, serializeInstallRecordFile } = await import('@neuralis/package-system/contracts');
    const { installRecordPath, resolveNeuralisHome } = await import('@neuralis/package-system/paths');
    const { noteInstallRecordChanged } = await import('../installedRoots');
    const source = { source: 'path' as const, path: '/srv/inst-root' };
    const origin = originOfSource(source);
    if (!origin.ok) throw new Error(origin.message);
    const row = { name: 'inst-root', kind: 'declarative' as const, scope: { level: 'project' as const, projectId: pid }, source, origin: origin.origin, dir: `${origin.origin}/inst-root/1.0.0`, contentHash: await packageContentHashOf(tree), state: 'installed' as const, approvedAt: '2026-12-17T00:00:00.000Z', approvedBy: 'u1' };
    expect(resolveNeuralisHome().home).toBe(home);
    const placed = path.join(home, 'packages', 'cache', ...row.dir.split('/'));
    if (placed !== tree) { await fs.mkdir(path.dirname(placed), { recursive: true }); await fs.rename(tree, placed); }
    const serialized = serializeInstallRecordFile({ version: 1, packages: [row] } as never, new Set());
    if (!serialized.ok) throw new Error(JSON.stringify(serialized.problems));
    await fs.mkdir(path.dirname(installRecordPath(resolveNeuralisHome().appRoot)), { recursive: true });
    await fs.writeFile(installRecordPath(resolveNeuralisHome().appRoot), serialized.text!);
    noteInstallRecordChanged();
    // Two detected sources.
    const roots = { a: path.join(tmp, 'mounts', 'signal-a'), b: path.join(tmp, 'mounts', 'signal-b') };
    for (const dir of Object.values(roots)) {
      await fs.mkdir(path.join(dir, '.claude', 'skills', 'one'), { recursive: true });
      await fs.writeFile(path.join(dir, '.claude', 'skills', 'one', 'SKILL.md'), '---\nname: one\ndescription: one\n---\nBody.\n');
    }
    const detectedRow = (slug: string, dir: string) => ({
      slug, uriRoot: `${slug}://`, containerRoot: dir, scope: { kind: 'project' }, plane: 'local', packageFolders: [], enabled: true, kind: 'host',
      detected: { roots: [{ path: '.claude', contributions: 'markdown-only', nested: [], marker: 'marker-dot-dir' }], maxMarkdownBytes: 1_000_000, excludeGlobs: [] },
    });
    h.extraRows.set(pid, [detectedRow('sa', roots.a), detectedRow('sb', roots.b)]);
    try {
      await ensureProjectPackagesLoaded(pid);
      expect(listAllActivatedPackages(pid).some((p) => p.packageId.startsWith('inst-root@'))).toBe(true);
      const scanned = vi.spyOn(ProjectPackageScanner.prototype, 'scan');
      const scansOf = (dir: string): number => scanned.mock.contexts.filter((c) => (c as ProjectPackageScanner).packagesDir === dir).length;
      try {
        sourceChanged(pid, 'sa');
        await until(() => h.log.some((e) => e.msg.endsWith('Package roots re-read') && e.meta?.projectId === pid && e.meta?.source === 'sa'));
        expect([scansOf(path.join(roots.a, '.claude')), scansOf(path.join(roots.b, '.claude')), scansOf(placed)]).toEqual([1, 0, 0]);
        // No slug: every detected root of every source — still never the installed one.
        sourceChanged(pid);
        await until(() => scansOf(path.join(roots.b, '.claude')) > 0);
        expect(scansOf(placed)).toBe(0);
      } finally {
        scanned.mockRestore();
      }
    } finally {
      h.extraRows.delete(pid);
      await fs.rm(installRecordPath(resolveNeuralisHome().appRoot), { force: true });
      noteInstallRecordChanged();
    }
  });
});
