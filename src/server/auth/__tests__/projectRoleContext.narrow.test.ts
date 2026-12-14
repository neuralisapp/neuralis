/**
 * A background command's ticket answers to its user's CURRENT role: the stored
 * snapshot only narrows (features ∩, the weaker priority, the narrower agent
 * access, the live priority table), and a user who left the project is denied.
 */
import { describe, expect, it } from 'vitest';
import { narrowToLiveRole, resolveProjectRoleContext } from '../projectRoleContext';

const project = (role: string, grantedFeatures: string[], priority: number, agents: '*' | 'own' | 'view') => ({
  members: { u1: { role } },
  roles: { [role]: { grantedFeatures, priority, agents } },
}) as never;

describe('narrowToLiveRole — a shell ticket never outlives a demotion', () => {
  const snapshot = { grantedFeatures: ['core.agents', 'brain.read', 'brain.write'], priority: 10, agentAccess: '*' as const };

  it('a role narrowed mid-run narrows the next call; PAIRED: a role widened mid-run keeps the snapshot', () => {
    const demoted = narrowToLiveRole(snapshot, resolveProjectRoleContext(project('viewer', ['brain.read'], 30, 'view'), 'u1'));
    expect(demoted).toMatchObject({ role: 'viewer', priority: 30, grantedFeatures: ['brain.read'], agentAccess: 'view', rolePriorities: { viewer: 30 } });
    const promoted = narrowToLiveRole(snapshot, resolveProjectRoleContext(project('owner', ['*'], 1, '*'), 'u1'));
    expect(promoted).toMatchObject({ priority: 10, grantedFeatures: snapshot.grantedFeatures, agentAccess: '*' });
  });

  it('`*` on the snapshot side is the live set; `own` and `view` meet at `view`', () => {
    expect(narrowToLiveRole({ grantedFeatures: ['*'], priority: 1, agentAccess: 'own' }, resolveProjectRoleContext(project('member', ['core.agents'], 20, 'view'), 'u1')))
      .toMatchObject({ grantedFeatures: ['core.agents'], priority: 20, agentAccess: 'view' });
  });

  it('a user who is no longer a member is denied (null)', () => {
    expect(narrowToLiveRole(snapshot, resolveProjectRoleContext({ members: {}, roles: {} } as never, 'u1'))).toBeNull();
    expect(narrowToLiveRole(snapshot, resolveProjectRoleContext(null, 'u1'))).toBeNull();
  });
});
