/**
 * `WorkspaceHostPort.getPackageSnapshot` / `subscribePackageSnapshot` — the
 * shell's held package snapshot handed to a package UI.
 *
 * The member answers only for the exact (project, agent) scope the snapshot
 * was read for, and it never reads one itself: the shell holds one scope, and
 * a read for a window's foreign scope would replace the one the dock renders.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PackageRuntimeSnapshot } from '@neuralis/package-system/contracts';
import { seedSnapshotCache } from '../runtimeClient';
import { workspaceHostPort } from '../buildWorkspaceHostPort';

const snapshot = (revision: string): PackageRuntimeSnapshot => ({ revision, generatedAt: 0, packages: [] } as unknown as PackageRuntimeSnapshot);

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('getPackageSnapshot', () => {
  it('answers the held object for its own scope only, null for a foreign scope or the unscoped seed, and never reads one', () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    seedSnapshotCache(snapshot('seed'));
    expect(workspaceHostPort.getPackageSnapshot({ projectId: 'p1', agentId: 'a1' })).toBeNull();
    expect(workspaceHostPort.getPackageSnapshot({ projectId: null, agentId: null })).toBeNull();

    const held = snapshot('r1');
    seedSnapshotCache(held, { projectId: 'p1', agentId: 'a1' });
    expect(workspaceHostPort.getPackageSnapshot({ projectId: 'p1', agentId: 'a1' })).toBe(held);
    expect(workspaceHostPort.getPackageSnapshot({ projectId: 'p1', agentId: 'a2' })).toBeNull();
    expect(workspaceHostPort.getPackageSnapshot({ projectId: 'p2', agentId: 'a1' })).toBeNull();

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('notifies on every held change whatever its scope, and stops after unsubscribe', () => {
    const listener = vi.fn();
    const stop = workspaceHostPort.subscribePackageSnapshot(listener);
    seedSnapshotCache(snapshot('r2'), { projectId: 'p1', agentId: 'a1' });
    seedSnapshotCache(snapshot('r3'), { projectId: 'p9', agentId: 'a9' });
    expect(listener).toHaveBeenCalledTimes(2);
    expect(listener.mock.calls.every((call) => call.length === 0)).toBe(true);
    stop();
    seedSnapshotCache(snapshot('r4'), { projectId: 'p1', agentId: 'a1' });
    expect(listener).toHaveBeenCalledTimes(2);
  });
});
