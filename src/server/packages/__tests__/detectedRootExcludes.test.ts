/**
 * A detected root LOADS the files its source's detector inventoried: the
 * source's sync excludes (`PackageSourceRoot.detected.excludeGlobs`) narrow the
 * bytes the scanner AND the loader read. Runs the host chain
 * (`selectFlaggedPackageRoots` → `getScannerForDir` → `toResolvedRecord` →
 * `PackageRuntimeManager`) into agent-core's REAL `PackageLoader`: a test over
 * the scanner alone passes while the loader re-reads the disk.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { PackageRegistry, PackageRuntime } from '@neuralis/package-system';
import { deriveReadHidden, planReadFloor } from '@neuralis/package-system/access';
import { WebtopConnector } from '@neuralis/machine-core';
import type { ConnectorPort, PackageSourceRoot } from '@neuralis/package-system/contracts';
import { connectorPackageReader } from '@neuralis/package-system/data';
import { detectPackageRoots, layoutNodesFromPaths } from '@neuralis/package-system/source';
import { PackageLoader } from '@neuralis/agent-core';

const h = vi.hoisted(() => ({ core: null as unknown }));
vi.mock('../../host/bootstrap', () => ({ getRuntime: async () => h.core, BUILTIN_PACKAGE_IDS: new Set(['@neuralis/brain-core']) }));
vi.mock('../../host/builtinSlots', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../host/builtinSlots')>()),
  BUILTIN_PACKAGE_IDS: new Set(['@neuralis/brain-core']),
}));
vi.mock('../../host/builtinFeatures', () => ({ getNativeFeatures: () => [] }));
vi.mock('../../store/AuditStore', () => ({ writeAuditLog: async () => {} }));
vi.mock('../../store/ProjectStore', () => ({
  getProjectById: async (id: string) => ({ id, roles: {}, packageTrust: {} }),
  removeDeletedPackageReferences: async () => {},
  updateProject: async () => {},
}));

import { selectFlaggedPackageRoots } from '../projectPackages';
import { getScannerForDir } from '../ProjectPackageScanner';
import { toResolvedRecord } from '../packageRecords';
import { getPackageRuntimeManager } from '../PackageRuntimeManager';
import { YARDSTICK, connectorPort } from './connectorPort';

let dir = '';
const logger = { debug: () => {}, info: () => {}, error: () => {}, warn: () => {}, child: () => logger } as never;
/** The shipped defaults' two names plus a source's own glob. */
const EXCLUDES = ['**/build/**', '**/credentials/**', '**/logs/**'];

const FILES: Record<string, string> = {
  'team/.claude/skills/build/SKILL.md': '---\nname: ggbuild-skill\ndescription: b\n---\nbody\n',
  'team/.claude/skills/credentials/SKILL.md': '---\nname: ggcred-skill\ndescription: c\n---\nbody\n',
  'team/.claude/skills/ok/SKILL.md': '---\nname: ggok\ndescription: ok\n---\nbody\n',
  'team/.claude/skills/ok/logs/note.md': 'a log note\n',
  'copy/package.json': JSON.stringify({ name: '@neuralis/brain-core', version: '1.0.0', neuralis: { id: '@neuralis/brain-core', name: 'Brain' } }),
  'copy/skills/a/SKILL.md': '---\nname: brain-a\ndescription: a\n---\nbody\n',
};

function source(rootPath: string, excludeGlobs: string[]): PackageSourceRoot {
  return {
    slug: 'repo', uriRoot: 'repo://', containerRoot: dir, scope: { kind: 'project' }, plane: 'local',
    packageFolders: [], enabled: true, kind: 'host',
    detected: { roots: [{ path: rootPath, contributions: 'markdown-only', nested: [], marker: 'marker-dot-dir' }], maxMarkdownBytes: 1_000_000, excludeGlobs },
  };
}

/** One project's detected root, scanned and loaded the way the host does it; what the REAL loader registered. */
// ONE loader for the file: the runtime manager is a process singleton that keeps the first core it saw.
const home = path.join(os.tmpdir(), `detected-excludes-home-${process.pid}`);
const registry = new PackageRegistry();
const loader = new PackageLoader(
  { projectRoot: path.join(home, 'project'), projectsRoot: path.join(home, 'projects'), appRoot: path.join(home, 'app'), hostId: 'neuralis', logger },
  registry,
);
h.core = { whenReady: async () => {}, getLoader: () => loader, getRegistry: () => ({}), getRuntime: () => ({ invalidate: () => {} }) };

async function load(projectId: string, rootPath: string, excludeGlobs: string[]) {
  const [root] = selectFlaggedPackageRoots([source(rootPath, excludeGlobs)]);
  const scanner = getScannerForDir(root!.dir, logger, root!.reader, { projectId, scope: root!.ownerScope, uriRoot: root!.uriRoot }, root!.detected === true);
  await scanner.scan();
  const records = scanner.listPackages().map((r) => toResolvedRecord(r, projectId, root!.ownerScope, { directory: scanner.packagesDir, uriRoot: root!.uriRoot, plane: root!.plane }));
  await getPackageRuntimeManager().syncProjectPackagesToRuntime(projectId, records);
  const loaded = records.map((r) => loader.getStatus(r.packageId)?.definition).filter((d) => d !== undefined);
  return {
    scanner,
    manifestIds: records.map((r) => r.manifestId),
    skills: loaded.flatMap((d) => d.skills ?? []).map((s) => s.id ?? '').sort(),
    okFiles: loaded.flatMap((d) => d.skills ?? []).find((s) => s.id === 'ggok')?.files ?? [],
  };
}

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'detected-excludes-'));
  for (const [rel, body] of Object.entries(FILES)) {
    await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
    await fs.writeFile(path.join(dir, rel), body);
  }
});
afterEach(async () => {
  await getPackageRuntimeManager().syncProjectPackagesToRuntime('p-x', []);
  await getPackageRuntimeManager().syncProjectPackagesToRuntime('p-none', []);
  await getPackageRuntimeManager().syncProjectPackagesToRuntime('p-copy', []);
  await getPackageRuntimeManager().syncProjectPackagesToRuntime('p-box', []);
  await getPackageRuntimeManager().syncProjectPackagesToRuntime('p-desk', []);
  await fs.rm(dir, { recursive: true, force: true });
});
afterAll(async () => { await fs.rm(home, { recursive: true, force: true }); });

describe('row 18(b) — a detected root loads under its source excludes', () => {
  it('an excluded skill folder and an excluded bundle file are not in the loaded package (paired: no excludes ⇒ both there)', async () => {
    const narrowed = await load('p-x', 'team/.claude', EXCLUDES);
    expect(narrowed.skills).toEqual(['ggok']);
    expect(narrowed.okFiles).toEqual(['SKILL.md']);

    const control = await load('p-none', 'team/.claude', []);
    // `build` stays out without excludes too: the markdown-only walk skips it by name.
    expect(control.skills).toEqual(['ggcred-skill', 'ggok']);
    expect(control.okFiles).toEqual(['SKILL.md', 'logs/note.md']);
  });

  it('another exclude set is another scanner; the same set is the same one', async () => {
    const a = (await load('p-x', 'team/.claude', EXCLUDES)).scanner;
    expect((await load('p-x', 'team/.claude', EXCLUDES)).scanner).toBe(a);
    expect((await load('p-x', 'team/.claude', [...EXCLUDES, '.claude/**'])).scanner).not.toBe(a);
  });

  it('an exclude that hides a builtin copy\'s `package.json` never loads it under the builtin id (paired: visible ⇒ skipped as that builtin)', async () => {
    expect((await load('p-copy', 'copy', [])).manifestIds).toEqual([]);
    const hidden = await load('p-copy', 'copy', ['**/package.json']);
    expect(hidden.manifestIds).toEqual(['copy']);
    expect(hidden.manifestIds).not.toContain('@neuralis/brain-core');
    expect(hidden.skills).toEqual(['brain-a']);
  });
});

describe('a stopped connector source at the next tick: its detected root stays, Not available', () => {
  it('enumeration row → selection → the same scanner → records → the REAL loader: partial / source-offline with zero connector calls; a start loads it again', async () => {
    const port = connectorPort(YARDSTICK);
    const box: PackageSourceRoot = {
      slug: 'box', uriRoot: 'box://', containerRoot: '', scope: { kind: 'project' }, plane: 'connector', packageFolders: [], enabled: true, kind: 'webtop',
      detected: { roots: [{ path: 'config/.claude', contributions: 'markdown-only', nested: [], marker: 'marker-dot-dir' }], maxMarkdownBytes: 1_000_000, excludeGlobs: EXCLUDES },
      reader: { openReader: (folder) => connectorPackageReader(port as unknown as ConnectorPort, { source: 'box', folder, kind: 'webtop' }) },
    };
    // One tick as the host runs it: a fresh enumeration, a fresh selection, the keyed scanner.
    const tick = async () => {
      const [root] = selectFlaggedPackageRoots([box]);
      const scanner = getScannerForDir(root!.dir, logger, root!.reader, { projectId: 'p-box', scope: root!.ownerScope, uriRoot: root!.uriRoot }, true);
      await scanner.scan();
      const records = scanner.listPackages().map((r) => toResolvedRecord(r, 'p-box', root!.ownerScope, { directory: scanner.packagesDir, uriRoot: root!.uriRoot, plane: root!.plane }));
      await getPackageRuntimeManager().syncProjectPackagesToRuntime('p-box', records);
      return records.map((r) => loader.getStatus(r.packageId));
    };
    const [running] = await tick();
    expect(running?.status).toBe('loaded');
    expect((running?.definition.skills ?? []).map((skill) => skill.id)).toEqual(['probe']);

    port.state.running = false;
    port.calls.length = 0;
    const [stopped] = await tick();
    expect(port.calls).toEqual([]);
    expect(stopped?.packageId).toBe(running?.packageId);
    expect(stopped?.status).toBe('partial');
    expect(stopped?.reason).toBe('source-offline');
    expect(stopped?.definition.skills ?? []).toEqual([]);

    port.state.running = true;
    const [back] = await tick();
    expect(back?.status).toBe('loaded');
    expect((back?.definition.skills ?? []).map((skill) => skill.id)).toEqual(['probe']);
  });
});

describe('the REAL webtop connector, ready → stopped → ready: the stopped desktop\'s root is listed Not available', () => {
  it('same packageId, partial / source-offline, 0 sidecar calls after the stop, and the read floor keeps it for a reader of the root (paired: no read ⇒ hidden)', async () => {
    const files: Record<string, string> = {
      'config/.claude/skills/probe/SKILL.md': '---\nname: probe\ndescription: a probe\n---\nbody\n',
    };
    const calls: string[] = [];
    const dirs = (): Set<string> => {
      const out = new Set<string>(['']);
      for (const f of Object.keys(files)) for (let i = f.lastIndexOf('/'); i > 0; i = f.lastIndexOf('/', i - 1)) out.add(f.slice(0, i));
      return out;
    };
    // The sidecar's `/fs` client as the connector sees it: `machine://<path>` uris.
    const fsClient = {
      list: async (uri: string) => {
        calls.push(`list ${uri}`);
        const dir = uri.slice('machine://'.length).replace(/\/+$/, '');
        const names = new Map<string, boolean>();
        for (const p of [...Object.keys(files), ...dirs()]) {
          if (p === '' || !(dir === '' || p.startsWith(`${dir}/`))) continue;
          const name = (dir === '' ? p : p.slice(dir.length + 1)).split('/')[0]!;
          names.set(name, dirs().has(dir === '' ? name : `${dir}/${name}`));
        }
        return [...names].map(([name, isDirectory]) => {
          const rel = dir === '' ? name : `${dir}/${name}`;
          return { uri: `machine://${rel}`, name, isDirectory, ...(isDirectory ? {} : { size: files[rel]!.length }) };
        });
      },
      read: async (uri: string) => {
        calls.push(`read ${uri}`);
        const body = files[uri.slice('machine://'.length)] ?? '';
        return { text: '', size: Buffer.byteLength(body), bytes: Buffer.from(body).toString('base64') };
      },
    };
    const desktop = { ready: true };
    const state = {
      sessionManager: { getReadySession: (projectId: string, source: string) => (desktop.ready && projectId === 'p-desk' && source === 'desk' ? { key: 'p-desk__desk', source, status: 'ready' } : null) },
      driverRegistry: { get: () => ({ fsClient }), drop: async () => {} },
    };
    const connector = new WebtopConnector('desk', 'p-desk', () => state as never);
    const desk: PackageSourceRoot = {
      slug: 'desk', uriRoot: 'desk://', containerRoot: '', scope: { kind: 'project' }, plane: 'connector', packageFolders: [], enabled: true, kind: 'webtop',
      detected: { roots: [{ path: 'config/.claude', contributions: 'markdown-only', nested: [], marker: 'marker-dot-dir' }], maxMarkdownBytes: 1_000_000, excludeGlobs: EXCLUDES },
      reader: { openReader: (folder) => connectorPackageReader(connector as unknown as ConnectorPort, { source: 'desk', folder, kind: 'webtop' }) },
    };
    const tick = async () => {
      const [root] = selectFlaggedPackageRoots([desk]);
      const scanner = getScannerForDir(root!.dir, logger, root!.reader, { projectId: 'p-desk', scope: root!.ownerScope, uriRoot: root!.uriRoot }, true);
      await scanner.scan();
      const records = scanner.listPackages().map((r) => toResolvedRecord(r, 'p-desk', root!.ownerScope, { directory: scanner.packagesDir, uriRoot: root!.uriRoot, plane: root!.plane }));
      await getPackageRuntimeManager().syncProjectPackagesToRuntime('p-desk', records);
      return { records, statuses: records.map((r) => loader.getStatus(r.packageId)) };
    };
    // The read floor over the runtime snapshot, for a caller who reads every asked uri — and for one who reads none.
    const floor = (readsRoot: boolean) => {
      const plan = planReadFloor(new PackageRuntime(registry).getSnapshot(), { projectId: 'p-desk', agentId: '' });
      return deriveReadHidden(plan, new Set(readsRoot ? plan.uris : [])).hiddenPackageIds;
    };

    const running = await tick();
    expect(running.statuses[0]?.status).toBe('loaded');
    expect((running.statuses[0]?.definition.skills ?? []).map((s) => s.id)).toEqual(['probe']);
    const id = running.records[0]!.packageId;
    expect(floor(true).has(id)).toBe(false);

    desktop.ready = false;
    calls.length = 0;
    const stopped = await tick();
    process.stdout.write(`[stopped record] ${JSON.stringify({ packageId: stopped.records[0]?.packageId, unavailable: stopped.records[0]?.unavailable, status: stopped.statuses[0]?.status, reason: stopped.statuses[0]?.reason, skills: stopped.statuses[0]?.definition.skills?.length ?? 0, hiddenForReader: floor(true).has(id) })}\n`);
    expect(calls).toEqual([]);
    expect(stopped.records.map((r) => r.packageId)).toEqual([id]);
    expect(stopped.records[0]?.unavailable).toBe('source-offline');
    expect(stopped.statuses[0]?.status).toBe('partial');
    expect(stopped.statuses[0]?.reason).toBe('source-offline');
    // The listings (runtime snapshot, host list, diagnostics, Admin) all drop what this floor hides.
    expect(floor(true).has(id)).toBe(false);
    expect(floor(false).has(id)).toBe(true);

    desktop.ready = true;
    const back = await tick();
    expect(back.statuses[0]?.status).toBe('loaded');
    expect((back.statuses[0]?.definition.skills ?? []).map((s) => s.id)).toEqual(['probe']);
  });
});

describe('the nearest root holds a file: a detected root loads none of a deeper root\'s files, at the source root only its own', () => {
  const md = (id: string): string => `---\nname: ${id}\ndescription: ${id}\n---\nbody\n`;
  const TREE: Record<string, string> = {
    'CLAUDE.md': 'Project notes.\n', 'skills/top/SKILL.md': md('nx-top'), 'docs/guide.md': md('nx-guide'), 'stray/AGENTS.md': 'Stray notes.\n',
    'kit/skills/k/SKILL.md': md('nx-k'), 'kit/.claude/skills/d/SKILL.md': md('nx-d'), '.claude/skills/c/SKILL.md': md('nx-c'),
  };
  const EXTRA = {
    'source-root': {},
    'bare-skill': { 'SKILL.md': md('nx-root'), 'scripts/run.sh': 'echo run\n' },
    manifest: { 'package.json': JSON.stringify({ name: 'nest-kit', version: '1.0.0', neuralis: {} }) },
  } as const;
  let src = '';
  /** The bundle files the source root's own `SKILL.md` loaded with, from the last `loadRoots`. */
  let bundle: string[] = [];
  afterEach(async () => {
    await getPackageRuntimeManager().syncProjectPackagesToRuntime('p-nest', []);
    if (src) await fs.rm(src, { recursive: true, force: true });
  });

  async function tree(files: Record<string, string>): Promise<string[]> {
    src = await fs.mkdtemp(path.join(os.tmpdir(), 'nearest-root-'));
    for (const [rel, body] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(src, rel)), { recursive: true });
      await fs.writeFile(path.join(src, rel), body);
    }
    return Object.keys(files);
  }

  /** Every `on` root of the detector's own answer over `paths`, loaded the way the host does; the contribution names per root path. */
  async function loadRoots(paths: string[], on: (dir: string) => boolean, narrow = true): Promise<Map<string, string[]>> {
    const { roots } = detectPackageRoots(layoutNodesFromPaths(paths, (p) => p === 'package.json'));
    const rows = roots.map((r) => r.dir);
    const detected = roots.filter((r) => on(r.dir)).map((r) => ({
      path: r.dir, contributions: 'markdown-only' as const, marker: r.reason,
      nested: narrow ? rows.filter((o) => o !== r.dir && (r.dir === '' || o.startsWith(`${r.dir}/`))) : [],
      ...(narrow ? {} : { marker: 'manifest' as const }),
    }));
    const source: PackageSourceRoot = {
      slug: 'nest', uriRoot: 'nest://', containerRoot: src, scope: { kind: 'project' }, plane: 'local',
      packageFolders: [], enabled: true, kind: 'host', detected: { roots: detected, maxMarkdownBytes: 1_000_000, excludeGlobs: [] },
    };
    const records = [];
    for (const root of selectFlaggedPackageRoots([source])) {
      const scanner = getScannerForDir(root.dir, logger, root.reader, { projectId: 'p-nest', scope: root.ownerScope, uriRoot: root.uriRoot }, true);
      await scanner.scan();
      for (const r of scanner.listPackages({ source: 'nest', atSourceRoot: root.uriRoot.endsWith('://') })) {
        records.push(toResolvedRecord(r, 'p-nest', root.ownerScope, { directory: scanner.packagesDir, uriRoot: root.uriRoot, plane: root.plane }));
      }
    }
    await getPackageRuntimeManager().syncProjectPackagesToRuntime('p-nest', records);
    const out = new Map<string, string[]>();
    bundle = [];
    for (const record of records) {
      const d = loader.getStatus(record.packageId)?.definition;
      bundle.push(...(d?.skills?.find((s) => s.id === 'nx-root')?.files ?? []));
      const names = [d?.skills, d?.instructions, d?.rules, d?.agents, d?.docs].flatMap((list) => (list ?? []).map((item: { id?: string }) => item.id ?? ''));
      out.set(record.originUri!.slice('nest://'.length), names.sort());
    }
    return out;
  }

  /** The detector's assignment per root, in contribution names (the loader's id for a file). */
  function assigned(paths: string[], names: Map<string, string[]>, on: (dir: string) => boolean): Map<string, string[]> {
    const { assignments } = detectPackageRoots(layoutNodesFromPaths(paths, (p) => p === 'package.json'));
    const idOf = new Map(Object.entries(TREE).concat(Object.entries(EXTRA['bare-skill'])).flatMap(([p, body]) => {
      const m = /name: (\S+)/.exec(body);
      return m ? [[p, m[1]!] as const] : [];
    }));
    const all = [...names.values()].flat();
    const out = new Map<string, string[]>();
    for (const [file, dir] of assignments) {
      if (!on(dir)) continue;
      const id = idOf.get(file) ?? all.find((n) => n.toLowerCase().includes(path.basename(file, '.md').toLowerCase())) ?? `?${file}`;
      out.set(dir, [...(out.get(dir) ?? []), id].sort());
    }
    return out;
  }

  for (const marker of ['source-root', 'bare-skill', 'manifest'] as const) {
    it(`parity (${marker} at the source root): the names each root loads are the detector's assignment to it; paired: unnarrowed, the source root loads more`, async () => {
      const paths = await tree({ ...TREE, ...EXTRA[marker] });
      const every = (): boolean => true;
      const loaded = await loadRoots(paths, every);
      expect(loaded).toEqual(assigned(paths, loaded, every));
      const wide = await loadRoots(paths, every, false);
      expect(wide.get('')!.length).toBeGreaterThan(loaded.get('')!.length);
      expect(wide).not.toEqual(assigned(paths, wide, every));
      if (marker === 'bare-skill') expect((await loadRoots(paths, every), bundle)).toContain('scripts/run.sh');
    });
  }

  it('a deeper root that is off loads nowhere; switched on, it loads under its own root only', async () => {
    const paths = await tree(TREE);
    const off = await loadRoots(paths, (dir) => dir !== 'kit/.claude');
    expect([...off.values()].flat()).not.toContain('nx-d');
    expect(off.get('kit')).toEqual(['nx-k']);
    const on = await loadRoots(paths, () => true);
    expect(on.get('kit/.claude')).toEqual(['nx-d']);
    expect(on.get('kit')).toEqual(['nx-k']);
  });
});
