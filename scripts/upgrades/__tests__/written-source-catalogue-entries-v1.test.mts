/**
 * `source-catalogue-entries-v1` on a throwaway home: a source root that holds
 * a catalogue now loads one package per entry, so every stored setting of the
 * folder's old id is copied onto each entry id, the project is stamped v9, a
 * root on a paired device is named in the report, and a second run writes
 * nothing. Never the live home.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { packageInstanceId } from '@neuralis/package-system/contracts';
import { createSourceCatalogueEntriesUpgrade, type CatalogueRoot } from '../written-source-catalogue-entries-v1.mts';

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

function put(path: string, value: unknown): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value, null, 2));
}
const read = (path: string): Record<string, unknown> => JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;

describe('source-catalogue-entries-v1', () => {
  it('copies a folder\'s stored settings onto its five entries, stamps v9, names the device root, and a second run is a no-op', async () => {
    const root = mkdtempSync(join(tmpdir(), 'nrs-entries-step-'));
    roots.push(root);
    const ctx = { home: root, appRoot: join(root, 'app'), projectsRoot: join(root, 'projects'), log: (): void => {} };
    const folder = join(root, 'skills-repo');
    const skill = (name: string): string => `---\nname: ${name}\ndescription: ${name}\n---\n${name}.\n`;
    put(join(folder, '.claude-plugin', 'marketplace.json'), {
      name: 'agent-skills', owner: { name: 'x' },
      plugins: [
        { name: 'docs', source: './', strict: false, skills: ['./skills/docx'] },
        { name: 'art', source: './', strict: false, skills: ['./skills/art'] },
        { name: 'one', source: './plugins/one' }, { name: 'two', source: './plugins/two' }, { name: 'three', source: './plugins/three' },
      ],
    });
    for (const [rel, name] of [['skills/docx', 'docx'], ['skills/art', 'art'], ['plugins/one/skills/a', 'a'], ['plugins/two/skills/b', 'b'], ['plugins/three/skills/c', 'c']]) put(join(folder, rel, 'SKILL.md'), skill(name!));
    const scope = { kind: 'project' as const };
    const old = packageInstanceId({ originUri: 'repo://app', projectId: 'p1', scope });
    const entryIds = ['art', 'docs', 'one', 'three', 'two'].map((entry) => packageInstanceId({ originUri: 'repo://app', projectId: 'p1', scope, entry }));
    put(join(ctx.appRoot, 'projects', 'p1.json'), { id: 'p1', formatVersion: 8, roleGrantVersion: 25, roles: { member: { grantedFeatures: [] } } });
    const core = join(ctx.projectsRoot, 'p1', 'data', 'agent-core');
    put(join(core, 'a1', 'a1.json'), { id: 'a1', formatVersion: 6, config: { packages: { [old]: 'off', other: 'on' }, loading: { [old]: { skills: { docx: 'direct' } } } } });
    put(join(core, 'a1', 'conversations', 'c1', 'meta.json'), { id: 'c1', settings: { packages: { [old]: 'exclude' } } });
    put(join(core, 'a1', 'workflows', 'w1', 'entry.json'), { id: 'w1', packages: { [old]: 'off' } });
    const listRoots = async (): Promise<CatalogueRoot[]> => [
      { dir: folder, uriRoot: 'repo://app', ownerScope: scope, plane: 'local', detected: true },
      { dir: '/on/the/laptop', uriRoot: 'laptop://work', ownerScope: scope, plane: 'device', detected: true, reader: {} as never },
    ];
    const step = createSourceCatalogueEntriesUpgrade(join(root, 'none.yml'), listRoots);

    const plan = await step.dryRun(ctx);
    expect([...plan.files].sort()).toEqual(['app/projects/p1.json', 'projects/p1/data/agent-core/a1/a1.json', 'projects/p1/data/agent-core/a1/conversations/c1/meta.json', 'projects/p1/data/agent-core/a1/workflows/w1/entry.json']);
    expect(plan.summary.join('\n')).toContain('p1 · laptop://work (on a paired device)');
    await step.apply(ctx);

    const agent = read(join(core, 'a1', 'a1.json')) as { config: { packages: Record<string, string>; loading: Record<string, unknown> } };
    expect(agent.config.packages).toEqual({ other: 'on', ...Object.fromEntries(entryIds.map((id) => [id, 'off'])) });
    expect(Object.keys(agent.config.loading).sort()).toEqual([...entryIds].sort());
    expect((read(join(core, 'a1', 'conversations', 'c1', 'meta.json')) as { settings: { packages: Record<string, string> } }).settings.packages).toEqual(Object.fromEntries(entryIds.map((id) => [id, 'exclude'])));
    expect(Object.keys((read(join(core, 'a1', 'workflows', 'w1', 'entry.json')) as { packages: Record<string, string> }).packages).sort()).toEqual([...entryIds].sort());
    expect(read(join(ctx.appRoot, 'projects', 'p1.json')).formatVersion).toBe(9);

    // A second run finds nothing to copy and nothing to stamp.
    expect((await step.dryRun(ctx)).files).toEqual([]);
  });

  it('through the REAL source store: a detected root nobody switched (no `packageRoots`) of a source with no package folders is found by the host\'s own detection and fanned out', async () => {
    const root = mkdtempSync(join(tmpdir(), 'nrs-entries-store-'));
    roots.push(root);
    const ctx = { home: root, appRoot: join(root, 'app'), projectsRoot: join(root, 'projects'), log: (): void => {} };
    const folder = join(root, 'src-tree');
    const skill = (name: string): string => `---\nname: ${name}\ndescription: ${name}\n---\n${name}.\n`;
    put(join(folder, 'kit', '.claude-plugin', 'marketplace.json'), {
      name: 'kit', owner: { name: 'x' },
      plugins: [{ name: 'docs', source: './', strict: false, skills: ['./skills/docx'] }, { name: 'art', source: './', strict: false, skills: ['./skills/art'] }],
    });
    put(join(folder, 'kit', 'skills', 'docx', 'SKILL.md'), skill('docx'));
    put(join(folder, 'kit', 'skills', 'art', 'SKILL.md'), skill('art'));
    // Paired control: the same tree in a drop zone (a source whose package folder is its whole root) stays ONE package.
    const drop = join(root, 'drop');
    put(join(drop, 'kit', '.claude-plugin', 'marketplace.json'), read(join(folder, 'kit', '.claude-plugin', 'marketplace.json')));
    put(join(drop, 'kit', 'skills', 'docx', 'SKILL.md'), skill('docx'));
    put(join(drop, 'kit', 'skills', 'art', 'SKILL.md'), skill('art'));
    // The stored source record as a live home holds it (the shape of a host folder source the UI made): no
    // package folders and no root decision — the root loads by default. The step reads it through the store itself.
    const now = new Date().toISOString();
    put(join(ctx.appRoot, 'config', 'sources', 'p1', 'tree.json'), {
      source: 'tree', scope: { kind: 'project' }, connection: { kind: 'host', config: { root: folder } },
      permissions: { default: { read: true, write: false, exec: false } }, createdAt: now, updatedAt: now, createdBy: 'u1',
      formatVersion: 9,
    });
    put(join(ctx.appRoot, 'config', 'sources', 'p1', 'packages.json'), {
      source: 'packages', scope: { kind: 'project' }, connection: { kind: 'host', config: { root: drop } }, packageFolders: [''],
      permissions: { default: { read: true, write: false, exec: false } }, createdAt: now, updatedAt: now, createdBy: 'u1',
      formatVersion: 9,
    });

    const scope = { kind: 'project' as const };
    const old = packageInstanceId({ originUri: 'tree://kit', projectId: 'p1', scope });
    const entryIds = ['art', 'docs'].map((entry) => packageInstanceId({ originUri: 'tree://kit', projectId: 'p1', scope, entry }));
    put(join(ctx.appRoot, 'projects', 'p1.json'), { id: 'p1', formatVersion: 8, roleGrantVersion: 25, roles: { member: { grantedFeatures: [] } } });
    const core = join(ctx.projectsRoot, 'p1', 'data', 'agent-core');
    const dropped = packageInstanceId({ originUri: 'packages://kit', projectId: 'p1', scope });
    put(join(core, 'a1', 'a1.json'), { id: 'a1', formatVersion: 6, config: { packages: { [old]: 'exclude', [dropped]: 'exclude' } } });
    const step = createSourceCatalogueEntriesUpgrade(join(root, 'none.yml'));
    const plan = await step.dryRun(ctx);
    expect(plan.summary[0]).toContain('catalogue roots: 1 (2 entries)');
    expect(plan.summary.join('\n')).not.toContain('Not read');
    await step.apply(ctx);
    expect((read(join(core, 'a1', 'a1.json')) as { config: { packages: Record<string, string> } }).config.packages).toEqual({ [dropped]: 'exclude', ...Object.fromEntries(entryIds.map((id) => [id, 'exclude'])) });
  });
});
