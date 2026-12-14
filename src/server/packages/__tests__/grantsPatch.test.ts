/**
 * `applyGrantsPatch` / `revokeGrantsPatch` — the two grant computations, pinned
 * as PURE functions of the project record.
 *
 * Why they are pure exports of the grant usecase: their callers are the
 * `#private` writers of the `globalThis` `PackageRuntimeManager` singleton and the
 * boot's builtin grant-change usecase, so the only way to pin the merge-once
 * guard, the floors and — the point of this file — the SEQUENCING is to lift
 * the computations out. They run inside
 * `updateProject`'s producer, which is exactly the "fed the record as it is on
 * disk" shape the sequential rows below model.
 *
 * The pin: three revocations applied IN SEQUENCE, each fed the record the
 * previous one produced, drain every marker. The paired control applies the same
 * three from ONE stale base and leaves 2 of 3 standing — the live-measured
 * residue (`appliedPackageGrants` 6→6 instead of 6→3).
 */

import { describe, expect, it } from 'vitest';
import { BUILTIN_ROLE_PRIORITY } from '@neuralis/package-system/access';
import { canReceivePackageGrant } from '../../projects/access';
import { applyGrantsPatch, nonBuiltinGrantRefusal, revokeGrantsPatch } from '../reconcileBuiltinGrantChanges';
import type { ProjectRecord, RoleDefinition } from '../../store/projectTypes';

function role(over: Partial<RoleDefinition> = {}): RoleDefinition {
  return { agents: 'own', canInvite: false, canManageRoles: false, grantedFeatures: [], priority: 20, ...over };
}

function project(over: Partial<ProjectRecord> = {}): ProjectRecord {
  return {
    id: 'p1',
    name: 'P1',
    ownerId: 'u-owner',
    members: {
      'u-owner': {
        userId: 'u-owner', name: 'O', email: 'o@x.co', role: 'owner',
        position: 'Owner', tier: 1, addedAt: 't',
      },
    },
    roles: {
      owner: role({ agents: '*', canInvite: true, canManageRoles: true, grantedFeatures: ['*'], priority: 1 }),
      admin: role({ agents: '*', canInvite: true, canManageRoles: true, grantedFeatures: [], priority: BUILTIN_ROLE_PRIORITY.admin }),
      member: role(),
    },
    agentOwnership: {},
    limits: { spend: { projectTotal: null, byRole: {}, byUser: {}, byAgent: {} } },
    createdAt: 't',
    updatedAt: 't',
    ...over,
  } as ProjectRecord;
}

/** Apply a `ProjectRecordPatch` the way `updateProject` merges it. */
function merge(p: ProjectRecord, patch: ReturnType<typeof revokeGrantsPatch>): ProjectRecord {
  if (patch === null) return p;
  return {
    ...p,
    roles: patch.roles ?? p.roles,
    appliedPackageGrants: patch.appliedPackageGrants ?? p.appliedPackageGrants,
    packageGrantFeatures: patch.packageGrantFeatures ?? p.packageGrantFeatures,
  };
}

const THREE = { 'pkg-a': '1.0.0', 'pkg-b': '1.0.0', 'pkg-c': '1.0.0' };

/** A project package's id floor over an empty native set — only the `platform.*` arm can refuse. */
const NO_NATIVE = nonBuiltinGrantRefusal(new Set());

describe('revokeGrantsPatch — the sequencing pin', () => {
  it('three revocations applied IN SEQUENCE drain every marker', async () => {
    let p = project({ appliedPackageGrants: { ...THREE } });
    for (const pkg of ['pkg-a', 'pkg-b', 'pkg-c']) {
      p = merge(p, revokeGrantsPatch(p, pkg, new Set<string>()));
    }
    expect(p.appliedPackageGrants).toEqual({});
  });

  it('PAIRED CONTROL: three revocations from ONE stale base leave 2 of 3', async () => {
    const base = project({ appliedPackageGrants: { ...THREE } });
    let p = base;
    for (const pkg of ['pkg-a', 'pkg-b', 'pkg-c']) {
      // Every one computed from `base` — the get→modify→put shape.
      p = merge(p, revokeGrantsPatch(base, pkg, new Set<string>()));
    }
    expect(Object.keys(p.appliedPackageGrants ?? {})).toHaveLength(2);
  });

  it('answers null when there is nothing to write (no marker, no role change)', () => {
    expect(revokeGrantsPatch(project(), 'pkg-a', new Set(['x.feature']))).toBeNull();
  });

  it('strips a revoked feature from a weak role and keeps the rest', () => {
    const p = project({
      roles: {
        owner: role({ agents: '*', canInvite: true, canManageRoles: true, grantedFeatures: ['*'], priority: 1 }),
        member: role({ grantedFeatures: ['pkg.read', 'other.keep'] }),
      },
      appliedPackageGrants: { 'pkg-a': '1.0.0' },
    });
    const patch = revokeGrantsPatch(p, 'pkg-a', new Set(['pkg.read']));
    expect(patch?.roles?.member.grantedFeatures).toEqual(['other.keep']);
    expect(patch?.appliedPackageGrants).toEqual({});
  });

  it('CONTROL: the APEX floor is unchanged — a priority-1 role is never stripped', () => {
    const p = project({
      roles: {
        // A custom apex role carrying an ENUMERATED list: the shape the skip exists for.
        chief: role({ grantedFeatures: ['pkg.read'], priority: 1 }),
        member: role({ grantedFeatures: ['pkg.read'] }),
      },
      appliedPackageGrants: { 'pkg-a': '1.0.0' },
    });
    const patch = revokeGrantsPatch(p, 'pkg-a', new Set(['pkg.read']));
    expect(patch?.roles?.chief.grantedFeatures).toEqual(['pkg.read']);
    expect(patch?.roles?.member.grantedFeatures).toEqual([]);
  });

  it('CONTROL: a wildcard role is never touched', () => {
    const p = project({ appliedPackageGrants: { 'pkg-a': '1.0.0' } });
    const patch = revokeGrantsPatch(p, 'pkg-a', new Set(['*', 'pkg.read']));
    expect(patch?.roles).toBeUndefined(); // no role changed at all
    expect(patch?.appliedPackageGrants).toEqual({});
  });
});

describe('applyGrantsPatch — merge-once and the reinstall path', () => {
  const grants = { member: ['pkg.read'] };
  const provided = new Set(['pkg.read']);

  it('records the provenance marker even when no feature was added', () => {
    const p = project({ roles: { ...project().roles, member: role({ grantedFeatures: ['pkg.read'] }) } });
    const patch = applyGrantsPatch(p, 'pkg-a', '1.0.0', grants, provided, canReceivePackageGrant, NO_NATIVE).patch;
    expect(patch?.roles).toBeUndefined();
    expect(patch?.appliedPackageGrants).toEqual({ 'pkg-a': '1.0.0' });
  });

  it('merge-once: the SAME version answers null (an admin revoke is preserved)', () => {
    const p = project({ appliedPackageGrants: { 'pkg-a': '1.0.0' } });
    expect(applyGrantsPatch(p, 'pkg-a', '1.0.0', grants, provided, canReceivePackageGrant, NO_NATIVE).patch).toBeNull();
  });

  it('a REINSTALL after a revoke re-applies the grants — the marker skip no longer bites', () => {
    // The residue this increment removes: the revoke used to lose its marker
    // deletion to a concurrent writer, and the merge-once guard then skipped the
    // grants on reinstall. Drive it end to end on the record the producer sees.
    let p = project({
      roles: { ...project().roles, member: role({ grantedFeatures: ['pkg.read'] }) },
      appliedPackageGrants: { 'pkg-a': '1.0.0', 'pkg-b': '1.0.0' },
    });
    p = merge(p, revokeGrantsPatch(p, 'pkg-a', new Set(['pkg.read'])));
    expect(p.roles.member.grantedFeatures).toEqual([]);
    expect(p.appliedPackageGrants).toEqual({ 'pkg-b': '1.0.0' });

    const reinstall = applyGrantsPatch(p, 'pkg-a', '1.0.0', grants, provided, canReceivePackageGrant, NO_NATIVE).patch;
    expect(reinstall).not.toBeNull();
    expect(reinstall?.roles?.member.grantedFeatures).toEqual(['pkg.read']);
    expect(reinstall?.appliedPackageGrants).toEqual({ 'pkg-a': '1.0.0', 'pkg-b': '1.0.0' });
  });

  it('CONTROL: the canReceivePackageGrant floor is unchanged — admin and apex get nothing', () => {
    const p = project();
    const patch = applyGrantsPatch(
      p,
      'pkg-a',
      '1.0.0',
      { admin: ['pkg.read'], owner: ['pkg.read'], member: ['pkg.read'] },
      provided,
      canReceivePackageGrant,
      NO_NATIVE,
    ).patch;
    expect(patch?.roles?.admin.grantedFeatures).toEqual([]);
    expect(patch?.roles?.owner.grantedFeatures).toEqual(['*']);
    expect(patch?.roles?.member.grantedFeatures).toEqual(['pkg.read']);
  });

  it('CONTROL: a feature the package does not PROVIDE, and a bare `*`, are never granted', () => {
    const patch = applyGrantsPatch(
      project(),
      'pkg-a',
      '1.0.0',
      { member: ['*', 'not.provided', 'pkg.read'] },
      provided,
      canReceivePackageGrant,
      NO_NATIVE,
    ).patch;
    expect(patch?.roles?.member.grantedFeatures).toEqual(['pkg.read']);
  });
});

describe('applyGrantsPatch — a project package grants only ids it alone owns', () => {
  const id = 'packages://drop?project=p1&scope=project';
  const manager = role({ priority: BUILTIN_ROLE_PRIORITY.manager });
  const withManager = () => project({ roles: { ...project().roles, manager } });
  const refuse = nonBuiltinGrantRefusal(new Set(['server.unconfined', 'files.read']));

  it('a native id is refused and reported per role; the package\'s OWN id is granted', () => {
    const { patch, refused } = applyGrantsPatch(
      withManager(), id, '1', { manager: ['server.unconfined', 'x.use'], member: ['files.read', 'x.use'] },
      new Set(['server.unconfined', 'files.read', 'x.use']), canReceivePackageGrant, refuse,
    );
    expect(patch?.roles?.manager.grantedFeatures).toEqual(['x.use']);
    expect(patch?.roles?.member.grantedFeatures).toEqual(['x.use']);
    expect(refused).toEqual({ manager: ['server.unconfined'], member: ['files.read'] });
    expect(patch?.packageGrantFeatures?.[id]).toEqual({ manager: ['x.use'], member: ['x.use'] });
    expect(patch?.appliedPackageGrants?.[id]).toBe('1');
  });

  it('a `platform.*` id is refused although NO native package declares it', () => {
    const { patch, refused } = applyGrantsPatch(
      withManager(), id, '1', { manager: ['platform.projects', 'x.use'] },
      new Set(['platform.projects', 'x.use']), canReceivePackageGrant, NO_NATIVE,
    );
    expect(patch?.roles?.manager.grantedFeatures).toEqual(['x.use']);
    expect(refused).toEqual({ manager: ['platform.projects'] });
  });

  it('the merge-once guard answers before the refusal: an applied version reports nothing', () => {
    const p = project({ roles: { ...project().roles, manager }, appliedPackageGrants: { [id]: '1' } });
    expect(applyGrantsPatch(p, id, '1', { manager: ['server.unconfined'] }, new Set(['server.unconfined']), canReceivePackageGrant, refuse)).toEqual({ patch: null, refused: {} });
  });

  it('a grant an EARLIER version already wrote is not revoked here, and its provenance claim stays recorded', () => {
    // Offline territory (Golden Rule 7): the new version writes no new grant and never strips the old one.
    const p = project({
      roles: { ...project().roles, manager: role({ priority: BUILTIN_ROLE_PRIORITY.manager, grantedFeatures: ['server.unconfined'] }) },
      appliedPackageGrants: { [id]: '1' },
      packageGrantFeatures: { [id]: { manager: ['server.unconfined'] } },
    });
    const { patch, refused } = applyGrantsPatch(p, id, '2', { manager: ['server.unconfined'] }, new Set(['server.unconfined']), canReceivePackageGrant, refuse);
    expect(patch?.roles).toBeUndefined();
    expect(patch?.packageGrantFeatures?.[id]).toEqual({ manager: ['server.unconfined'] });
    expect(refused).toEqual({ manager: ['server.unconfined'] });
  });
});

 it('instance removal revokes only automatically added provenance, preserving manual and sibling-backed features', () => {
   const id = 'packages://one?project=p&scope=project';
   const p = project({ roles: { member: role({ grantedFeatures: ['manual'] }) } });
   const apply = applyGrantsPatch(p, id, '1', { member: ['manual', 'automatic', 'shared'] }, new Set(['manual', 'automatic', 'shared']), () => true, NO_NATIVE).patch;
   const current = merge(p, apply);
   expect(current.packageGrantFeatures?.[id]?.member).toEqual(['automatic', 'shared']);
   const patch = revokeGrantsPatch(current, id, new Set(['manual', 'automatic']));
   expect(patch?.roles?.member.grantedFeatures).toEqual(['manual', 'shared']);
   expect(patch?.packageGrantFeatures?.[id]).toBeUndefined();
 });

 it('sequential sibling removals retain a package-origin claim until the final provider, excluding a manual grant', () => {
   const a = 'packages://a?project=p&scope=project';
   const b = 'packages://b?project=p&scope=project';
   const base = project({ roles: { member: role({ grantedFeatures: ['manual'] }) } });
   const first = merge(base, applyGrantsPatch(base, a, '1', { member: ['manual', 'shared'] }, new Set(['manual', 'shared']), () => true, NO_NATIVE).patch);
   const both = merge(first, applyGrantsPatch(first, b, '1', { member: ['manual', 'shared'] }, new Set(['manual', 'shared']), () => true, NO_NATIVE).patch);
   expect(both.packageGrantFeatures?.[b]?.member).toEqual(['shared']);
   const withoutA = merge(both, revokeGrantsPatch(both, a, new Set(['shared'])));
   expect(withoutA.roles.member.grantedFeatures).toEqual(['manual', 'shared']);
   const final = revokeGrantsPatch(withoutA, b, new Set(['manual', 'shared']));
   expect(final?.roles?.member.grantedFeatures).toEqual(['manual']);
 });
