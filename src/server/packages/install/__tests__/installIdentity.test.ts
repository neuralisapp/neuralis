/**
 * Who an installed declarative package is: the name from its own tree in the
 * one order, the origin from the kernel's normalisation of its source.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storeVersionSegment } from '@neuralis/package-system/paths';
import { nameOf, nameRefusal, originOrRefuse, reservedInstallNames, storeOriginOrRefuse } from '../installIdentity';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'nrs-identity-'));
  dirs.push(root);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(root, rel, '..'), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}

const refuse = (status: number, code: string, message: string): Error => Object.assign(new Error(message), { status, code });

describe('the name: the adapter\'s plugin manifest (Antigravity, a root Agent Plugins plugin.json, the vendor ones), then package.json, then the source — lower-cased', () => {
  it('each manifest in turn wins over the ones after it; a bare root plugin.json beside no component is no plugin\'s', async () => {
    const source = { source: 'path' as const, path: '/w/Folder-Name' };
    const all = { '.antigravity-plugin/plugin.json': '{"name":"Anti"}', 'plugin.json': '{"name":"Root","skills":"./skills"}', '.claude-plugin/plugin.json': '{"name":"claude"}', 'gemini-extension.json': '{"name":"gemini"}', 'package.json': '{"name":"pkg"}' };
    expect(await nameOf(tree(all), source)).toBe('anti');
    const { '.antigravity-plugin/plugin.json': _anti, ...rest } = all;
    expect(await nameOf(tree(rest), source)).toBe('root');
    const { 'plugin.json': _root, ...vendor } = rest;
    expect(await nameOf(tree(vendor), source)).toBe('claude');
    expect(await nameOf(tree({ ...vendor, 'plugin.json': '{"name":"grafana"}' }), source)).toBe('claude');
    expect(await nameOf(tree({ 'gemini-extension.json': '{"name":"gemini"}', 'package.json': '{"name":"pkg"}' }), source)).toBe('gemini');
    expect(await nameOf(tree({ 'package.json': '{"name":"@Acme/Pkg"}' }), source)).toBe('@acme/pkg');
    expect(await nameOf(tree({ 'skills/x/SKILL.md': 'x' }), source)).toBe('folder-name');
  });

  it('a tree without a manifest name: its root SKILL.md name, then the folder name the client offered, then an upload\'s folder path; none → the refusal says what to do', async () => {
    const upload = { source: 'upload' as const, filename: 'package.tgz' };
    const skill = tree({ 'SKILL.md': '---\nname: Unas\ndescription: d\n---\nbody', 'scripts/run.sh': 'x' });
    expect(await nameOf(skill, upload, 'picked-folder')).toBe('unas');
    expect(await nameOf(tree({ 'skills/x/SKILL.md': 'x' }), upload, 'My Skills')).toBe('my-skills');
    expect(await nameOf(tree({ 'README.md': 'x' }), { ...upload, from: { label: 'laptop', path: '/home/me/notes-kit', requestedBy: 'u1' } })).toBe('notes-kit');
    const none = await nameOf(tree({ 'README.md': 'x' }), upload);
    expect(none).toBe('');
    expect(nameRefusal(none, new Set())).toBe('This folder names no package: add a "name" to its SKILL.md or plugin.json, or pick the package\'s own folder.');
  });

  it('a GitHub archive is named by its repository, never its ref; a folder named npm is a local package', async () => {
    expect(await nameOf(tree({}), { source: 'archive', url: 'https://codeload.github.com/acme/Marketing-Skills/tar.gz/refs/heads/main' })).toBe('marketing-skills');
    const npmFolder = { source: 'path' as const, path: '/w/npm' };
    expect(await nameOf(tree({}), npmFolder)).toBe('npm');
    expect(originOrRefuse(npmFolder, refuse)).toBe('local');
    expect(() => originOrRefuse({ source: 'archive', url: 'https://intranet/x.tgz' }, refuse)).toThrow(/no dotted host/);
  });

  it('reserved: every given id, each @neuralis builtin\'s data folder, runtime; @neuralis/ and .. are no install names', () => {
    const reserved = reservedInstallNames(['@neuralis/brain-core', 'react']);
    expect([...reserved].sort()).toEqual(['@neuralis/brain-core', 'brain-core', 'react', 'runtime']);
    expect(nameRefusal('brain-core', reserved)).toMatch(/host's own/);
    expect(nameRefusal('@neuralis/x', reserved)).toMatch(/no package name/);
    expect(nameRefusal('a..b', reserved)).toMatch(/no package name/);
    expect(nameRefusal('notes', reserved)).toBeNull();
  });

  it('a store folder: a version with ".." is no folder name (the hash is); an origin longer than a folder name is refused by name', () => {
    const hash = 'c'.repeat(64);
    expect(storeVersionSegment('1.0.0', undefined, hash)).toBe('1.0.0');
    expect(storeVersionSegment('1..0', undefined, hash)).toBe(hash.slice(0, 12));
    const long = { source: 'url' as const, url: `https://example.test/${'a'.repeat(120)}/${'b'.repeat(140)}.git` };
    expect(() => storeOriginOrRefuse(long, 'notes', refuse)).toThrow(/notes cannot be stored: its origin .* makes a folder name of \d+ bytes, and a folder name holds at most 255/);
    expect(storeOriginOrRefuse({ source: 'path', path: '/w/notes' }, 'notes', refuse)).toBe('local');
  });
});
