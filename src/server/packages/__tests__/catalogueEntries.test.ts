/**
 * A detected source root that holds a catalogue loads one package per entry
 * inside it, in place of the folder: each entry's id is the folder's with
 * `&entry=`, its definition is drawn by the entry (a `skills` subset, its own
 * folder), and a skill folder no entry names stays unloaded, counted in the log.
 * (That the loader resolves the same definition from the record's `foreign`
 * option is agent-core's `markdownOnlyLoad` test — the host never imports it.)
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { localPackageReader } from '@neuralis/package-system/data';
import { packageInstanceId, parsePackageInstanceId, type PackageRuntimeSnapshot } from '@neuralis/package-system/contracts';
import { applyReadFloor, deriveReadHidden, planReadFloor, type ReadFloorSnapshot } from '@neuralis/package-system/access';
import { ProjectPackageScanner } from '../ProjectPackageScanner';
import { packageFolderInstance, toResolvedRecord } from '../packageRecords';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'nrs-catalogue-root-'));
  dirs.push(root);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(root, rel, '..'), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}

const skill = (name: string): string => `---\nname: ${name}\ndescription: ${name}\n---\n${name}.\n`;
const quiet = { info: (): void => {}, warn: (): void => {} };

describe('a source root with a catalogue — its entries in place of the folder', () => {
  it('five entries are five packages with five ids over one location; a skill no entry names is counted', async () => {
    const warns: Array<Record<string, unknown> | undefined> = [];
    const root = tree({
      '.claude-plugin/marketplace.json': JSON.stringify({
        name: 'anthropic-agent-skills', owner: { name: 'x' },
        plugins: [
          { name: 'document-skills', source: './', strict: false, skills: ['./skills/docx', './skills/pdf'] },
          { name: 'example-skills', source: './', strict: false, skills: ['./skills/art'] },
          { name: 'one', source: './plugins/one' },
          { name: 'two', source: './plugins/two' },
          { name: 'remote', source: { source: 'github', repo: 'acme/remote' } },
          { name: 'three', source: './plugins/three' },
        ],
      }),
      'skills/docx/SKILL.md': skill('docx'), 'skills/pdf/SKILL.md': skill('pdf'), 'skills/art/SKILL.md': skill('art'), 'skills/stray/SKILL.md': skill('stray'),
      'plugins/one/skills/a/SKILL.md': skill('a'), 'plugins/two/skills/b/SKILL.md': skill('b'), 'plugins/three/skills/c/SKILL.md': skill('c'),
    });
    const scanner = new ProjectPackageScanner(root, { info: () => {}, warn: (_msg, meta) => { warns.push(meta); } }, localPackageReader, true);
    await scanner.scan();
    const records = scanner.listPackages();
    expect(records.map((r) => r.entry).sort()).toEqual(['document-skills', 'example-skills', 'one', 'three', 'two']);
    const origin = { directory: root, uriRoot: 'repo://app', plane: 'local' as const };
    const ids = records.map((r) => toResolvedRecord(r, 'p1', { kind: 'project' }, origin).packageId);
    expect(new Set(ids).size).toBe(5);
    for (const id of ids) expect(parsePackageInstanceId(id)).toMatchObject({ kind: 'source', originUri: 'repo://app' });
    expect(ids).toContain(packageInstanceId({ originUri: 'repo://app', projectId: 'p1', scope: { kind: 'project' }, entry: 'document-skills' }));
    // The folder's own id (what an older build stored) is the one the offline step fans out.
    expect(packageFolderInstance({ slug: '', packageRoot: root }, 'p1', { kind: 'project' }, origin).packageId).toBe(packageInstanceId({ originUri: 'repo://app', projectId: 'p1', scope: { kind: 'project' } }));
    const byEntry = new Map(records.map((r) => [r.entry, r]));
    expect((byEntry.get('document-skills')!.definition.skills ?? []).map((s) => s.id).sort()).toEqual(['docx', 'pdf']);
    expect((byEntry.get('one')!.definition.skills ?? []).map((s) => s.id)).toEqual(['a']);
    expect(warns).toContainEqual(expect.objectContaining({ unloaded: 1 }));
    // Each record carries the entry the loader resolves it by.
    for (const record of records) expect(record.foreign).toMatchObject({ entry: { fields: { name: record.entry } } });
  });

  it('an INSTALLED root holding a catalogue file stays ONE package: only a source\'s root is split', async () => {
    const files = {
      '.claude-plugin/marketplace.json': JSON.stringify({ name: 'agent-skills', owner: { name: 'x' }, plugins: [{ name: 'document-skills', source: './', strict: false, skills: ['./skills/docx'] }, { name: 'example-skills', source: './', strict: false, skills: ['./skills/art'] }] }),
      'skills/docx/SKILL.md': skill('docx'), 'skills/art/SKILL.md': skill('art'),
    };
    const installed = new ProjectPackageScanner(tree(files), quiet, localPackageReader, 'installed');
    await installed.scan();
    const records = installed.listPackages();
    expect(records.map((r) => r.entry)).toEqual([undefined]);
    expect((records[0]!.definition.skills ?? []).map((s) => s.id).sort()).toEqual(['art', 'docx']);
    // Paired control: the same tree as a source's detected root splits.
    const source = new ProjectPackageScanner(tree(files), quiet, localPackageReader, true);
    await source.scan();
    expect(source.listPackages().map((r) => r.entry).sort()).toEqual(['document-skills', 'example-skills']);
  });

  it('an installed root takes its description from a named root plugin.json; the same tree as a source root does not', async () => {
    const files = { 'plugin.json': JSON.stringify({ name: 'conductor', description: 'Conductor Agent Skills' }), 'skills/plan/SKILL.md': skill('plan') };
    const installed = new ProjectPackageScanner(tree(files), quiet, localPackageReader, 'installed');
    await installed.scan();
    expect(installed.listPackages()[0]!.definition.description).toBe('Conductor Agent Skills');
    const source = new ProjectPackageScanner(tree(files), quiet, localPackageReader, true);
    await source.scan();
    expect(source.listPackages()[0]!.definition.description).not.toBe('Conductor Agent Skills');
  });

  it('the read floor judges an entry\'s files under the folder it loads from and its catalogue-drawn fields on the catalogue file', async () => {
    const root = tree({
      '.claude-plugin/marketplace.json': JSON.stringify({
        name: 'acme', owner: { name: 'x' },
        plugins: [
          { name: 'pdf', source: './skills/pdf', description: 'PDF tools', mcpServers: { docs: { type: 'http', url: 'https://docs.example.com/mcp' } } },
          { name: 'sub', source: './plugins/sub', description: 'Sub tools' },
          { name: 'top', source: './', strict: false, description: 'Top tools', skills: ['./skills/root'] },
        ],
      }),
      'skills/pdf/SKILL.md': skill('pdf'), 'skills/root/SKILL.md': skill('root'),
      'plugins/sub/skills/a/SKILL.md': skill('a'), 'plugins/sub/.mcp.json': JSON.stringify({ mcpServers: { context7: { type: 'http', url: 'https://mcp.context7.com/mcp' } } }),
    });
    const scanner = new ProjectPackageScanner(root, quiet, localPackageReader, true);
    await scanner.scan();
    const origin = { directory: root, uriRoot: 'repo://app', plane: 'local' as const };
    const defs = scanner.listPackages().map((r) => ({ ...r.definition, id: toResolvedRecord(r, 'p1', { kind: 'project' }, origin).packageId, entry: r.entry! }));
    const snapshot = {
      packages: defs.map((d) => ({ id: d.id, name: d.name, description: d.description, manifestFile: d.manifestFile, catalogue: d.catalogue })),
      skills: defs.flatMap((d) => (d.skills ?? []).map((f) => ({ ...f, packageId: d.id, category: 'skill' }))),
      connectors: defs.flatMap((d) => (d.connectors ?? []).map((c) => ({ ...c, packageId: d.id }))),
      instructions: [], rules: [], agents: [], docs: [], commands: [], tools: [], surfaces: [], workflows: [], team: [],
    } as unknown as ReadFloorSnapshot & Pick<PackageRuntimeSnapshot, 'packages'>;
    const plan = planReadFloor(snapshot, { projectId: 'p1', agentId: '' });
    const pdf = plan.packages.find((p) => p.packageId === defs.find((d) => d.entry === 'pdf')!.id)!;
    expect([pdf.manifest.uri, ...pdf.manifestFiles.map((m) => m.uri), ...pdf.entries.filter((e) => !e.bundleOf).map((e) => e.uri)])
      .toEqual(['repo://app/skills/pdf/package.json', 'repo://app/.claude-plugin/marketplace.json', 'repo://app/skills/pdf/SKILL.md']);
    const shown = (denied: string) => {
      const view = applyReadFloor(snapshot, deriveReadHidden(plan, new Set(plan.uris.filter((u) => !u.startsWith(denied)))));
      const of = (entry: string) => {
        const id = defs.find((d) => d.entry === entry)!.id;
        return [view.packages.find((p) => p.id === id)?.description, view.skills.filter((f) => f.packageId === id).map((f) => f.id), view.connectors.filter((c) => c.packageId === id).map((c) => c.id)];
      };
      return { pdf: of('pdf'), sub: of('sub'), top: of('top') };
    };
    // Denied the entry's folder: its skill, its catalogue-drawn description and its inline offer are gone; the others stay.
    expect(shown('repo://app/skills/pdf/')).toEqual({ pdf: [undefined, [], []], sub: ['Sub tools', ['a'], ['context7']], top: ['Top tools', ['root'], []] });
    // Denied the catalogue file: every entry loses what it drew from it, files and file-borne offers stay.
    expect(shown('repo://app/.claude-plugin/marketplace.json')).toEqual({ pdf: [undefined, ['pdf'], []], sub: [undefined, ['a'], ['context7']], top: [undefined, ['root'], []] });
    // Controls: a sub-entry's own `.mcp.json` follows that file under the entry's folder; a `./` entry is judged at the root, unchanged.
    expect(shown('repo://app/plugins/sub/.mcp.json')).toEqual({ pdf: ['PDF tools', ['pdf'], ['docs']], sub: ['Sub tools', ['a'], []], top: ['Top tools', ['root'], []] });
    // (Its one skill denied, nothing of `top` is left to read: the package is hidden whole.)
    expect(shown('repo://app/skills/root/')).toEqual({ pdf: ['PDF tools', ['pdf'], ['docs']], sub: ['Sub tools', ['a'], ['context7']], top: [undefined, [], []] });
  });

  it('control: the same root without a catalogue is one package, keyed by its folder', async () => {
    const root = tree({ 'skills/docx/SKILL.md': skill('docx') });
    const scanner = new ProjectPackageScanner(root, quiet, localPackageReader, true);
    await scanner.scan();
    expect(scanner.listPackages().map((r) => r.entry)).toEqual([undefined]);
  });
});
