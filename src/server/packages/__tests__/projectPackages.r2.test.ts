/**
 * R2b — project/user/agent-aware package consumption (scope-guarding-magpie).
 *
 * Pins the C2/R2b selection (`selectFlaggedPackageRoots`): every package
 * folder of an enabled source this host opens is scanned AND its OWNING scope
 * (project/user/agent) is carried on each returned root. User/agent-scoped
 * sources now LOAD (R2 skipped them) — the per-caller advertise isolation that
 * keeps a user/agent source private is enforced downstream at the snapshot +
 * stream boundary via the carried `ownerScope`, NOT by refusing to load. Also
 * pins the A2 scanner re-key (one scanner per resolved dir, not per project root).
 */
import { describe, it, expect } from 'vitest';
import type { PackageSourceRoot } from '@neuralis/package-system/contracts';
import { selectDisabledPackageFolders, selectFlaggedPackageRoots } from '../projectPackages';
import { getProjectPackageScanner, getScannerForDir } from '../ProjectPackageScanner';

function root(overrides: Partial<PackageSourceRoot>): PackageSourceRoot {
  return {
    slug: 'acme',
    uriRoot: 'acme://',
    containerRoot: '/projects/p1/acme',
    scope: { kind: 'project' },
    plane: 'local',
    packageFolders: [''],
    enabled: true,
    kind: 'folder',
    ...overrides,
  };
}

describe('selectFlaggedPackageRoots — the C2/R2b selection', () => {
  it('selects a project-scope, enabled folder whose whole source is a package folder, with its scope', () => {
    expect(selectFlaggedPackageRoots([root({})])).toEqual([
      { source: 'acme', folder: 0, dir: '/projects/p1/acme', ownerScope: { kind: 'project' }, plane: 'local', uriRoot: 'acme://' },
    ]);
  });

  it('R2b — a user-scoped flagged source is INCLUDED, carrying its user scope', () => {
    const userScoped = root({ slug: 'pkg-alice', scope: { kind: 'user', userId: 'alice' } });
    expect(selectFlaggedPackageRoots([userScoped])).toEqual([
      { source: 'pkg-alice', folder: 0, dir: '/projects/p1/acme', ownerScope: { kind: 'user', userId: 'alice' }, plane: 'local', uriRoot: 'acme://' },
    ]);
  });

  it('R2b — an agent-scoped flagged source is INCLUDED, carrying its agent scope', () => {
    const agentScoped = root({ slug: 'pkg-a1', scope: { kind: 'agent', userId: 'alice', agentId: 'a1' } });
    expect(selectFlaggedPackageRoots([agentScoped])).toEqual([
      { source: 'pkg-a1', folder: 0, dir: '/projects/p1/acme', ownerScope: { kind: 'agent', userId: 'alice', agentId: 'a1' }, plane: 'local', uriRoot: 'acme://' },
    ]);
  });

  it('skips a source with no package folders (deny-by-default)', () => {
    expect(selectFlaggedPackageRoots([root({ packageFolders: [] })])).toEqual([]);
  });

  it('scans each listed package folder under the source root, its uri root following', () => {
    expect(selectFlaggedPackageRoots([root({ packageFolders: ['tools/pkgs', 'skills'] })])).toEqual([
      { source: 'acme', folder: 0, dir: '/projects/p1/acme/tools/pkgs', ownerScope: { kind: 'project' }, plane: 'local', uriRoot: 'acme://tools/pkgs' },
      { source: 'acme', folder: 1, dir: '/projects/p1/acme/skills', ownerScope: { kind: 'project' }, plane: 'local', uriRoot: 'acme://skills' },
    ]);
  });

  // A device folder arrives with the root THIS process opens: brain-core asks
  // agent-core (loopback device, ceiling-checked directory) and passes '' for
  // every other device — the host never opens a remote device's folder.
  it('a device folder this host may open is scanned in place; another device\'s (an empty root) never is', () => {
    expect(selectFlaggedPackageRoots([root({ slug: 'laptop', plane: 'device', containerRoot: '/home/me/work', uriRoot: 'laptop://' })])).toEqual([
      { source: 'laptop', folder: 0, dir: '/home/me/work', ownerScope: { kind: 'project' }, plane: 'device', uriRoot: 'laptop://' },
    ]);
    expect(selectFlaggedPackageRoots([root({ slug: 'remote', containerRoot: '', uriRoot: 'remote://' })])).toEqual([]);
  });

  it('skips a disabled source', () => {
    expect(selectFlaggedPackageRoots([root({ enabled: false })])).toEqual([]);
  });

  it('skips a kind with no folder root (brain-core hands it an empty root)', () => {
    expect(selectFlaggedPackageRoots([root({ kind: 'brain', containerRoot: '' })])).toEqual([]);
  });

  it('the project\'s `packages` source is a stored folder like any other: no slug of its own in the selection', () => {
    expect(selectFlaggedPackageRoots([root({ slug: 'packages', uriRoot: 'packages://', containerRoot: '/projects/p1/_packages' })])).toEqual([
      { source: 'packages', folder: 0, dir: '/projects/p1/_packages', ownerScope: { kind: 'project' }, plane: 'local', uriRoot: 'packages://' },
    ]);
    // Control: the same source without a stored folder loads nothing (deny by default, the upgrade step writes it).
    expect(selectFlaggedPackageRoots([root({ slug: 'packages', packageFolders: [] })])).toEqual([]);
  });

  it('skips a flagged source with an unresolved container root', () => {
    expect(selectFlaggedPackageRoots([root({ containerRoot: '' })])).toEqual([]);
  });

  it('selects multiple flagged sources of mixed scope, dropping only the skips', () => {
    const dirs = selectFlaggedPackageRoots([
      root({ slug: 'a', containerRoot: '/p/a' }),
      root({ slug: 'pkg-alice', scope: { kind: 'user', userId: 'alice' }, containerRoot: '/p/alice' }),
      root({ slug: 'b', containerRoot: '/p/b', enabled: false }),
    ]);
    expect(dirs).toEqual([
      { source: 'a', folder: 0, dir: '/p/a', ownerScope: { kind: 'project' }, plane: 'local', uriRoot: 'acme://' },
      { source: 'pkg-alice', folder: 0, dir: '/p/alice', ownerScope: { kind: 'user', userId: 'alice' }, plane: 'local', uriRoot: 'acme://' },
    ]);
  });
});

describe('selectDisabledPackageFolders — what a switched-off source lists', () => {
  it('lists each package folder of a disabled source on this disk, with its scope and slug; never an enabled one', () => {
    const off = root({ slug: 'mine', enabled: false, scope: { kind: 'user', userId: 'alice' }, packageFolders: ['pkgs', ''] });
    expect(selectDisabledPackageFolders([off, root({ slug: 'on' })])).toEqual([
      { sourceSlug: 'mine', dir: '/projects/p1/acme/pkgs', ownerScope: { kind: 'user', userId: 'alice' }, uriRoot: 'acme://pkgs' },
      { sourceSlug: 'mine', dir: '/projects/p1/acme', ownerScope: { kind: 'user', userId: 'alice' }, uriRoot: 'acme://' },
    ]);
  });

  it('skips a folder with no root here (another device) and a folder that is not source-relative', () => {
    expect(selectDisabledPackageFolders([
      root({ slug: 'remote', enabled: false, containerRoot: '' }),
      root({ slug: 'bad', enabled: false, packageFolders: ['../escape'] }),
    ])).toEqual([]);
  });
});

describe('A2 — scanner registry re-keyed by resolved package dir', () => {
  it('getScannerForDir returns the SAME instance for the same dir, distinct for different dirs', () => {
    const a = getScannerForDir('/projects/p1/acme');
    const b = getScannerForDir('/projects/p1/acme');
    const c = getScannerForDir('/projects/p1/other');
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });

  it('getProjectPackageScanner keys by `<root>/_packages`, distinct from a flagged sibling dir', () => {
    const def = getProjectPackageScanner('/projects/p2');
    const viaDir = getScannerForDir('/projects/p2/_packages');
    const flagged = getScannerForDir('/projects/p2/custom-src');
    expect(def).toBe(viaDir); // same resolved dir ⇒ same scanner (no overwrite)
    expect(def).not.toBe(flagged);
    expect(def.packagesDir).toBe('/projects/p2/_packages');
  });
});
