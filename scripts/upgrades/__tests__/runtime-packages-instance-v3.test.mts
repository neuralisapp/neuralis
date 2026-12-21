/**
 * `package-instance-v3` on a throwaway home shaped like a 0.4.2 install: a v1
 * record with an installed declarative package (`installed://<name>` ids), its
 * stored tree under `packages/declarative/`, its data folder under
 * `data/runtime/installed/`, and the stores that name it. Never the live home.
 * The app-running refusal is the runner's, before any module runs
 * (`scripts/__tests__/upgrade.test.mts` "refuses while the app runs").
 */

import { afterAll, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { packageInstanceId } from '@neuralis/package-system/contracts';
import { parseInstallRecordFile } from '../frozen/runtime-packages-v2.mts';
import { installedZoneDataPathRows } from '@neuralis/agent-core/upgrade';
import upgrade from '../runtime-packages-instance-v3.mts';

const dirs: string[] = [];
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

const HASH = 'a'.repeat(64);
const OTHER = 'b'.repeat(64);
const at = { approvedAt: '2026-11-24T00:00:00.000Z', approvedBy: 'owner' };
const scope = { kind: 'project' } as const;
const OLD = packageInstanceId({ originUri: 'installed://notes', projectId: 'p1', scope });
const NEW = packageInstanceId({ kind: 'installed', name: 'notes', origin: 'local', projectId: 'p1', scope });

function put(path: string, text: string): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, text);
}

function home(extraRows: unknown[] = []) {
  // The real path: on macOS the temp folder is a symlink, and the step records resolved paths.
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'nrs-instance-v3-')));
  dirs.push(root);
  const appRoot = join(root, 'app');
  const projectsRoot = join(root, 'projects');
  put(join(appRoot, 'config', 'packages.lock.json'), JSON.stringify({ version: 1, packages: [
    { name: '@acme/code', kind: 'code', scope: { level: 'platform' }, source: { source: 'npm', package: '@acme/code' }, origin: 'operator', pin: { version: '1.0.0', integrity: `sha512-${Buffer.alloc(64, 1).toString('base64')}` }, contentHash: OTHER, state: 'image', ...at, approvedBy: 'operator' },
    { name: 'notes', kind: 'declarative', scope: { level: 'project', projectId: 'p1' }, source: { source: 'path', path: '/w/notes' }, contentHash: HASH, state: 'installed', ...at },
    ...extraRows,
  ] }, null, 2));
  put(join(root, 'packages', 'declarative', 'notes', HASH.slice(0, 8), 'notes', '.claude-plugin', 'plugin.json'), '{"name":"Notes"}');
  put(join(root, 'packages', 'declarative', 'notes', HASH.slice(0, 8), 'notes', 'skills', 'n', 'SKILL.md'), 'n');
  put(join(projectsRoot, 'p1', 'data', 'runtime', 'installed', 'notes', 'logs', 'a.log'), 'log');
  put(join(projectsRoot, 'p1', 'data', 'agent-core', 'ag', 'ag.json'), JSON.stringify({ id: 'ag', formatVersion: 5, config: { packages: { overrides: { [OLD]: { enabled: false } } } } }, null, 2));
  put(join(projectsRoot, 'p1', 'data', 'agent-core', 'ag', 'conversations', 'c1', 'meta.json'), JSON.stringify({ id: 'c1', formatVersion: 3, settings: { disabledPackages: [OLD, '@neuralis/brain-core'] } }, null, 2));
  put(join(projectsRoot, 'p1', 'data', 'agent-core', 'ag', 'conversations', 'c1', 'messages.jsonl'), `${JSON.stringify({ text: OLD })}\n`);
  put(join(projectsRoot, 'p1', 'data', 'agent-core', 'ag', 'workflows', 'w1', 'entry.json'), JSON.stringify({ id: 'w1', formatVersion: 2, packages: { overrides: { [OLD]: { enabled: false } } } }, null, 2));
  put(join(appRoot, 'projects', 'p1.json'), JSON.stringify({ id: 'p1', formatVersion: 8, packageTrust: { [OLD]: 'trusted' } }, null, 2));
  put(join(appRoot, 'config', 'sources', 'p1', 'data.json'), JSON.stringify({ slug: 'data', permissions: { paths: [{ pattern: 'data://runtime/installed/notes/**', permissions: { read: false } }] } }, null, 2));
  return { home: root, appRoot, projectsRoot, log: () => {} };
}

function snapshot(root: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else out.set(relative(root, path), readFileSync(path, 'utf8'));
    }
  };
  walk(root);
  return out;
}

const read = (path: string): Record<string, unknown> => JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;

describe('package-instance-v3 — an installed package becomes <name>@<origin>', () => {
  it('raises the runtime package record to v2', () => {
    expect(upgrade.id).toBe('package-instance-v3');
    expect(upgrade.kinds).toEqual([{ kind: 'neuralis/runtime-packages', to: 2 }]);
  });

  it('moves the tree and the data folder, re-keys every store, writes the v2 record last — and a second apply writes nothing', async () => {
    const ctx = home();
    const plan = await upgrade.dryRun(ctx);
    expect(plan.blockers?.lines).toEqual([]);
    expect(plan.files).toEqual(expect.arrayContaining(['app/config/packages.lock.json', 'packages/declarative/notes/aaaaaaaa/notes', 'projects/p1/data/runtime/installed/notes', 'app/projects/p1.json']));
    await upgrade.apply(ctx);

    const record = parseInstallRecordFile(readFileSync(join(ctx.appRoot, 'config', 'packages.lock.json'), 'utf8'), new Set());
    expect(record.ok).toBe(true);
    const rows = record.ok ? record.file.packages : [];
    expect(rows.find((r) => r.name === '@acme/code')).toMatchObject({ origin: 'npm', approvedBy: 'operator' });
    expect(rows.find((r) => r.name === 'notes')).toMatchObject({ origin: 'local', dir: `local/notes/${HASH.slice(0, 12)}` });
    expect(existsSync(join(ctx.home, 'packages', 'cache', 'local', 'notes', HASH.slice(0, 12), 'skills', 'n', 'SKILL.md'))).toBe(true);
    expect(existsSync(join(ctx.home, 'packages', 'declarative'))).toBe(false);
    expect(readFileSync(join(ctx.projectsRoot, 'p1', 'data', 'notes', 'logs', 'a.log'), 'utf8')).toBe('log');
    expect(existsSync(join(ctx.projectsRoot, 'p1', 'data', 'runtime', 'installed'))).toBe(false);

    const agent = read(join(ctx.projectsRoot, 'p1', 'data', 'agent-core', 'ag', 'ag.json'));
    expect(agent).toMatchObject({ formatVersion: 5, config: { packages: { overrides: { [NEW]: { enabled: false } } } } });
    expect(read(join(ctx.projectsRoot, 'p1', 'data', 'agent-core', 'ag', 'conversations', 'c1', 'meta.json'))).toMatchObject({ formatVersion: 3, settings: { disabledPackages: [NEW, '@neuralis/brain-core'] } });
    expect(read(join(ctx.projectsRoot, 'p1', 'data', 'agent-core', 'ag', 'workflows', 'w1', 'entry.json'))).toMatchObject({ packages: { overrides: { [NEW]: { enabled: false } } } });
    expect(read(join(ctx.appRoot, 'projects', 'p1.json'))).toMatchObject({ formatVersion: 8, packageTrust: { [NEW]: 'trusted' } });
    expect((read(join(ctx.appRoot, 'config', 'sources', 'p1', 'data.json')).permissions as { paths: Array<{ pattern: string }> }).paths[0]!.pattern).toBe('data://notes/**');
    // History is never rewritten.
    expect(readFileSync(join(ctx.projectsRoot, 'p1', 'data', 'agent-core', 'ag', 'conversations', 'c1', 'messages.jsonl'), 'utf8')).toContain('installed://notes');

    const before = snapshot(ctx.home);
    await upgrade.apply(ctx);
    expect(snapshot(ctx.home)).toEqual(before);
  });

  it('a resumed run that finds the record a LATER step already raised does nothing here and does not stop', async () => {
    const ctx = home();
    const recordPath = join(ctx.appRoot, 'config', 'packages.lock.json');
    const later = JSON.stringify({ version: 3, packages: [] }, null, 2);
    writeFileSync(recordPath, later);
    const plan = await upgrade.dryRun(ctx);
    expect(plan.blockers?.lines).toEqual([]);
    await upgrade.apply(ctx);
    expect(readFileSync(recordPath, 'utf8')).toBe(later);
    // Paired control: a record below this step's input is still refused by name.
    writeFileSync(recordPath, JSON.stringify({ version: 0, packages: [] }));
    await expect(upgrade.dryRun(ctx)).rejects.toThrow(/no version-1 install record/);
  });

  it('an apply interrupted after its journal resumes from it, to the same home', async () => {
    const done = home();
    await upgrade.apply(done);
    const ctx = home();
    // The crash: the journal is written, the data folder already moved, nothing else.
    const { blockers } = await upgrade.dryRun(ctx).then((plan) => ({ blockers: plan.blockers?.lines }));
    expect(blockers).toEqual([]);
    const journalOf = JSON.parse(readFileSync(join(done.home, 'app', 'config', 'package-instance-migration.json'), 'utf8')) as Record<string, unknown>;
    put(join(ctx.home, 'app', 'config', 'package-instance-migration.json'), JSON.stringify(journalOf));
    rmSync(join(ctx.projectsRoot, 'p1', 'data', 'runtime'), { recursive: true });
    put(join(ctx.projectsRoot, 'p1', 'data', 'notes', 'logs', 'a.log'), 'log');
    // The record source is gone from the census' view (a resumed run reads the journal, never the half-moved disk).
    expect((await upgrade.dryRun(ctx)).summary[0]).toMatch(/resuming/);
    await upgrade.apply(ctx);
    const strip = (m: Map<string, string>) => new Map([...m].filter(([path]) => !path.includes('package-instance-journal')));
    expect(strip(snapshot(ctx.home))).toEqual(strip(snapshot(done.home)));
  });

  it('every stored data source config gets the user/agent zone rules APPENDED after its own rows, a hand-made widening kept in place; a second run adds nothing', async () => {
    const ctx = home();
    const own = [
      { pattern: 'data://*@user:*/**', permissions: { read: true, write: true }, users: ['u-auditor'], override: true },
      { pattern: 'data://reports/**', permissions: { read: true }, priority: 3 },
    ];
    put(join(ctx.appRoot, 'config', 'sources', 'p1', 'store.json'), JSON.stringify({ slug: 'store', source: 'data', permissions: { paths: own } }, null, 2));
    put(join(ctx.appRoot, 'config', 'sources', 'p1', 'repo.json'), JSON.stringify({ slug: 'repo', source: 'git', permissions: { paths: [] } }, null, 2));
    expect((await upgrade.dryRun(ctx)).files).toContain('app/config/sources/p1/store.json');
    await upgrade.apply(ctx);
    const paths = (read(join(ctx.appRoot, 'config', 'sources', 'p1', 'store.json')).permissions as { paths: unknown[] }).paths;
    expect(paths).toEqual([...own, ...installedZoneDataPathRows()]);
    expect((read(join(ctx.appRoot, 'config', 'sources', 'p1', 'repo.json')).permissions as { paths: unknown[] }).paths).toEqual([]);
    const before = snapshot(ctx.home);
    await upgrade.apply(ctx);
    expect(snapshot(ctx.home)).toEqual(before);
    expect((await upgrade.dryRun(ctx)).summary[1]).toBe('data sources: 0 configs given the user/agent installed-zone rules');
  });

  it('a delegate run\'s stored agent: the dot name of an installed package\'s agent becomes `<package>:<agent>`; one two packages carry and a source package\'s are kept and logged; a waiting request gets the empty link report; a second run changes nothing', async () => {
    const TASKS = 'c'.repeat(64);
    const lines: string[] = [];
    const ctx = { ...home([{ name: 'tasks', kind: 'declarative', scope: { level: 'project', projectId: 'p1' }, source: { source: 'path', path: '/w/tasks' }, contentHash: TASKS, state: 'installed', ...at }]), log: (line: string) => { lines.push(line); } };
    const notes = join(ctx.home, 'packages', 'declarative', 'notes', HASH.slice(0, 8), 'notes');
    const tasks = join(ctx.home, 'packages', 'declarative', 'tasks', TASKS.slice(0, 8), 'tasks');
    put(join(tasks, 'skills', 't', 'SKILL.md'), 't');
    put(join(notes, 'agents', 'editor.md'), '---\nname: editor\ndescription: Edits\n---\nEdit.\n');
    put(join(notes, 'agents', 'scribe.md'), '---\nname: scribe\n---\nWrite.\n');
    put(join(tasks, 'agents', 'writer.md'), '---\nname: scribe\n---\nWrite too.\n');
    const run = (id: string) => join(ctx.projectsRoot, 'p1', 'data', 'agent-core', 'ag', 'conversations', 'c1', 'delegates', id);
    put(join(run('r1'), 'meta.json'), JSON.stringify({ runId: 'r1', agent: 'editor.installed', status: 'done' }, null, 2));
    put(join(run('r1'), 'descriptor.json'), JSON.stringify({ agent: 'editor.installed', disabledPackageIds: [OLD] }, null, 2));
    put(join(run('r2'), 'meta.json'), JSON.stringify({ runId: 'r2', agent: 'scribe.installed', status: 'interrupted' }, null, 2));
    put(join(run('r3'), 'meta.json'), JSON.stringify({ runId: 'r3', agent: 'helper.repo.kit', status: 'interrupted' }, null, 2));
    const asked = join(ctx.appRoot, 'package-requests', '11111111-1111-4111-8111-111111111111', 'request.json');
    put(asked, JSON.stringify({ id: '11111111-1111-4111-8111-111111111111', action: 'install', summary: { id: 'kit', version: '1.0.0' } }));
    const history = readFileSync(join(ctx.projectsRoot, 'p1', 'data', 'agent-core', 'ag', 'conversations', 'c1', 'messages.jsonl'), 'utf8');
    const planned = (await upgrade.dryRun(ctx)).summary;
    expect(planned.some((line) => line.includes('delegate agent scribe.installed kept: it may be notes:scribe or tasks:scribe'))).toBe(true);
    expect(planned).toContain('delegate runs: 1 agent name of a source package kept in the old dot form; resuming such a run fails closed ("no longer resolvable")');
    expect(planned).toContain('install requests: 1 waiting request given the empty link report');
    await upgrade.apply(ctx);
    expect(read(join(run('r1'), 'meta.json')).agent).toBe('notes:editor');
    expect(read(join(run('r1'), 'descriptor.json'))).toMatchObject({ agent: 'notes:editor', disabledPackageIds: [NEW] });
    expect(read(join(run('r2'), 'meta.json')).agent).toBe('scribe.installed');
    expect(lines.some((line) => line.includes('delegate agent scribe.installed kept'))).toBe(true);
    // A source package's agent keeps its dot name, counted and named in the log.
    expect(read(join(run('r3'), 'meta.json')).agent).toBe('helper.repo.kit');
    expect(lines.some((line) => line.includes('1 agent name of a source package kept'))).toBe(true);
    expect(lines.some((line) => line.endsWith('delegate agent helper.repo.kit kept'))).toBe(true);
    // A request written before requests named their links gets the empty report.
    expect((read(asked).summary as Record<string, unknown>).links).toEqual({ copied: [], leftOut: [] });
    // The conversation's history is never rewritten.
    expect(readFileSync(join(ctx.projectsRoot, 'p1', 'data', 'agent-core', 'ag', 'conversations', 'c1', 'messages.jsonl'), 'utf8')).toBe(history);
    const before = snapshot(ctx.home);
    await upgrade.apply(ctx);
    expect(snapshot(ctx.home)).toEqual(before);
  });

  it('two rows that load as ONE package in a project are refused by name, and the apply moves nothing', async () => {
    const ctx = home([
      { name: 'notes2', kind: 'declarative', scope: { level: 'platform' }, source: { source: 'path', path: '/other/notes2' }, contentHash: OTHER, state: 'installed', ...at },
    ]);
    // Its tree names itself `notes` (the name order reads a plugin manifest first).
    put(join(ctx.home, 'packages', 'declarative', 'notes2', OTHER.slice(0, 8), 'notes2', '.claude-plugin', 'plugin.json'), '{"name":"notes"}');
    mkdirSync(join(ctx.projectsRoot, 'p1'), { recursive: true });
    const plan = await upgrade.dryRun(ctx);
    expect(plan.blockers?.lines).toEqual(['project p1 · notes from local (project) and from local (platform) would load as one package']);
    const before = snapshot(ctx.home);
    await expect(upgrade.apply(ctx)).rejects.toThrow(/would load as one package/);
    expect(snapshot(ctx.home)).toEqual(before);
  });
});
