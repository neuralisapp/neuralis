/**
 * `refreshAgents` — the narrow agent re-read an `agents` or `project` hub frame
 * and a package's `reloadAgents()` run. Pinned: the list never enters
 * `loading` and the arranged windows stay; the list is REPLACED by what the
 * caller's own read returns (an agent made private or deleted leaves it); the
 * active agent stays while it exists, else the first one is selected with its
 * runtime seeded; a response for a project the user has left is dropped; a
 * failed read keeps the last good list.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceAgentRecord } from '@neuralis/package-system/contracts';

vi.mock('@/api/agents', () => ({ listAgents: vi.fn(async () => []) }));
vi.mock('@/api/projects', () => ({ listProjects: vi.fn(async () => []) }));
import { listAgents } from '@/api/agents';
import { agentRuntimeKey, useWorkspaceStore } from '../workspaceStore';
import type { AgentRuntime } from '../types';

const s = () => useWorkspaceStore.getState();
const agent = (id: string): WorkspaceAgentRecord => ({ id, name: id, userId: 'u1' });
const LAYOUT = { widgets: { openOrder: ['w1'], byId: { w1: { id: 'w1', type: 'notes', title: 'Notes', createdAt: '2026-12-19T00:00:00Z', state: {} } } }, layout: { widgetSplitsById: { w1: 100 } } } as unknown as AgentRuntime;

function seed(activeAgentId: string): void {
  useWorkspaceStore.setState({
    session: { projectId: 'p1', agentId: activeAgentId, workspaceView: 'default' },
    projectStateById: { p1: { lastAgentId: activeAgentId } },
    runtimeByAgentId: { [agentRuntimeKey('p1', 'a')]: LAYOUT, [agentRuntimeKey('p1', 'b')]: LAYOUT },
    agents: { byId: { a: agent('a'), b: agent('b') }, ids: ['a', 'b'], status: 'success', error: null },
  });
}

beforeEach(() => {
  vi.mocked(listAgents).mockReset();
});

describe('refreshAgents', () => {
  it('never enters loading, keeps the active agent and every layout, and reads with the caller\'s own request for this project', async () => {
    seed('a');
    const runtimes = s().runtimeByAgentId;
    let answer!: (agents: WorkspaceAgentRecord[]) => void;
    vi.mocked(listAgents).mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    const pending = s().refreshAgents();
    expect(s().agents.status).toBe('success');
    expect(s().agents.ids).toEqual(['a', 'b']);
    answer([agent('a'), agent('b'), agent('c')]);
    await pending;
    expect(vi.mocked(listAgents)).toHaveBeenCalledWith('p1');
    expect(s().agents.ids).toEqual(['a', 'b', 'c']);
    expect(s().agents.status).toBe('success');
    expect(s().session.agentId).toBe('a');
    expect(s().runtimeByAgentId).toBe(runtimes);
  });

  it('the list is replaced, not merged: an agent the caller no longer reads leaves the dock', async () => {
    seed('a');
    vi.mocked(listAgents).mockResolvedValue([agent('a')]);
    await s().refreshAgents();
    expect(s().agents.ids).toEqual(['a']);
    expect(s().agents.byId.b).toBeUndefined();
  });

  it('the active agent deleted: the first agent is selected, its runtime seeded, the other layouts kept', async () => {
    seed('b');
    vi.mocked(listAgents).mockResolvedValue([agent('a'), agent('c')]);
    await s().refreshAgents();
    expect(s().session.agentId).toBe('a');
    expect(s().projectStateById.p1?.lastAgentId).toBe('a');
    expect(s().runtimeByAgentId[agentRuntimeKey('p1', 'a')]).toBe(LAYOUT);
    expect(s().runtimeByAgentId[agentRuntimeKey('p1', 'b')]).toBe(LAYOUT);
  });

  it('a response for a project the user has left is dropped', async () => {
    seed('a');
    let answer!: (agents: WorkspaceAgentRecord[]) => void;
    vi.mocked(listAgents).mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    const pending = s().refreshAgents();
    useWorkspaceStore.setState((st) => ({ session: { ...st.session, projectId: 'p2' } }));
    answer([agent('x')]);
    await pending;
    expect(s().agents.ids).toEqual(['a', 'b']);
    expect(s().session.agentId).toBe('a');
  });

  it('a failed read keeps the last good list and status', async () => {
    seed('a');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.mocked(listAgents).mockRejectedValue(new TypeError('Failed to fetch'));
    await s().refreshAgents();
    expect(s().agents.ids).toEqual(['a', 'b']);
    expect(s().agents.status).toBe('success');
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});
