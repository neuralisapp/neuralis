/**
 * A scoped code row's live half (`applyHostedRow`): a project-level row grants
 * its default role grants there and takes them back on removal, and a removed
 * row's stored config leaves the project record, at every level.
 */

import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { InstallRecord } from '@neuralis/package-system/contracts';

const mocks = vi.hoisted(() => ({
  add: vi.fn(async () => undefined),
  remove: vi.fn(async () => undefined),
  applyPackageGrants: vi.fn(async () => undefined),
  revokePackageGrants: vi.fn(async () => undefined),
  invalidateRuntime: vi.fn(),
  dropPackageRow: vi.fn(async () => undefined),
  setHostedRuntimeRow: vi.fn(),
  tree: '',
}));

vi.mock('../../../host/bootstrap', () => ({ getRuntime: async () => ({ hosted: { add: mocks.add, remove: mocks.remove } }) }));
vi.mock('../../PackageRuntimeManager', () => ({
  getPackageRuntimeManager: () => ({ applyPackageGrants: mocks.applyPackageGrants, revokePackageGrants: mocks.revokePackageGrants, invalidateRuntime: mocks.invalidateRuntime }),
}));
vi.mock('../../../store/ProjectStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../store/ProjectStore')>()),
  getProjectById: async () => ({ id: 'p1', packages: {} }),
  dropPackageRow: mocks.dropPackageRow,
}));
vi.mock('../../../host/builtinSlots', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../host/builtinSlots')>()),
  runtimeRowTree: () => mocks.tree,
  setHostedRuntimeRow: mocks.setHostedRuntimeRow,
}));

import { applyHostedRow, hostedRowId } from '../hostPlatformPackages';

const manifest = {
  id: 'harlow-tools', name: 'Harlow tools', version: '0.1.0',
  requires: { providesFeatures: [{ id: 'harlow.estimate', title: 'Estimate' }], defaultRoleGrants: { member: ['harlow.estimate'] } },
};

function row(level: 'project' | 'user'): InstallRecord {
  return {
    name: 'harlow-tools', kind: 'code', state: 'installed', dir: 'harlow-tools-1',
    scope: level === 'project' ? { level: 'project', projectId: 'p1' } : { level: 'user', projectId: 'p1', userId: 'u1' },
    source: { source: 'npm', spec: 'harlow-tools@0.1.0' }, origin: 'npm', approvedAt: '2026-11-30T00:00:00.000Z', approvedBy: 'u1',
  } as unknown as InstallRecord;
}

beforeEach(() => {
  for (const fn of [mocks.add, mocks.remove, mocks.applyPackageGrants, mocks.revokePackageGrants, mocks.invalidateRuntime, mocks.dropPackageRow, mocks.setHostedRuntimeRow]) fn.mockClear();
  mocks.tree = mkdtempSync(join(tmpdir(), 'hosted-row-'));
  mkdirSync(mocks.tree, { recursive: true });
  writeFileSync(join(mocks.tree, 'package.json'), JSON.stringify({ name: 'harlow-tools', version: '0.1.0', neuralis: manifest }));
});

describe('applyHostedRow — the project record follows the row', () => {
  it('a project-level install grants its roles there; its removal revokes them and drops the row\'s stored config', async () => {
    await applyHostedRow(row('project'), true);
    expect(mocks.add).toHaveBeenCalledTimes(1);
    expect(mocks.applyPackageGrants).toHaveBeenCalledWith('p1', 'harlow-tools', expect.objectContaining({ requires: manifest.requires }));

    await applyHostedRow(row('project'), false);
    expect(mocks.remove).toHaveBeenCalledWith('harlow-tools', 'project:p1');
    expect(mocks.revokePackageGrants).toHaveBeenCalledWith('p1', 'harlow-tools', expect.objectContaining({ id: 'harlow-tools' }));
    expect(mocks.dropPackageRow).toHaveBeenCalledWith('p1', hostedRowId(row('project') as never));
  });

  it('every open workspace hears of it: one runtime invalidation per add and per removal, at every level; a row with no tree says nothing', async () => {
    for (const level of ['project', 'user'] as const) {
      mocks.invalidateRuntime.mockClear();
      await applyHostedRow(row(level), true);
      expect(mocks.invalidateRuntime.mock.calls).toEqual([['package-install', ['harlow-tools']]]);
      await applyHostedRow(row(level), false);
      expect(mocks.invalidateRuntime.mock.calls).toEqual([['package-install', ['harlow-tools']], ['package-uninstall', ['harlow-tools']]]);
    }
    // Paired control: no stored tree, nothing hosted, nothing published.
    mocks.invalidateRuntime.mockClear();
    mocks.tree = '';
    await applyHostedRow(row('project'), true);
    expect(mocks.add).toHaveBeenCalledTimes(2);
    expect(mocks.invalidateRuntime).not.toHaveBeenCalled();
  });

  it('a user-level row grants nothing onto the project\'s roles, and its removal drops only its own row', async () => {
    await applyHostedRow(row('user'), true);
    expect(mocks.applyPackageGrants).not.toHaveBeenCalled();
    await applyHostedRow(row('user'), false);
    expect(mocks.revokePackageGrants).not.toHaveBeenCalled();
    expect(mocks.dropPackageRow).toHaveBeenCalledWith('p1', hostedRowId(row('user') as never));
    expect(hostedRowId(row('user') as never)).not.toBe(hostedRowId(row('project') as never));
  });

  it('a row approved while the host runs reaches the runners with its approval (the frame gate reads it there)', async () => {
    await applyHostedRow({ ...row('user'), installedBy: { via: 'agent', agentId: 'builder' } }, true);
    expect(mocks.add).toHaveBeenCalledWith(expect.objectContaining({ scopeKey: 'user:p1:u1', installedBy: { via: 'agent', agentId: 'builder' } }));
    mocks.add.mockClear();
    await applyHostedRow(row('user'), true);
    expect((mocks.add.mock.calls as unknown as Array<[Record<string, unknown>]>)[0]?.[0]).not.toHaveProperty('installedBy');
  });
});
