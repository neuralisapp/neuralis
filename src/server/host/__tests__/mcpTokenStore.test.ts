/**
 * The host's MCP token port: each scope kind reaches exactly its own store
 * method (an agent address never touches the global tier), and every read is
 * booked to the ACTUAL caller — a shared account's read leaves an audit row
 * naming who read it.
 */
import { describe, expect, it, vi } from 'vitest';
import type { McpCredentialScopeRef } from '@neuralis/package-system/contracts';
import { createMcpTokenStore, type McpCredentialStoreSlice } from '../mcpTokenStore';

function harness() {
  const values = new Map<string, string>();
  const key = (...parts: string[]) => parts.join('|');
  const calls: string[] = [];
  const track = <A extends unknown[], R>(name: string, fn: (...args: A) => R) => (...args: A): R => { calls.push(name); return fn(...args); };
  const store: McpCredentialStoreSlice = {
    readUser: track('readUser', async (u, id) => values.get(key('u', u, id))),
    read: track('read', async (p, id) => values.get(key('p', p, id))),
    readAgent: track('readAgent', async (p, a, id) => values.get(key('a', p, a, id))),
    readGlobal: track('readGlobal', async (id) => values.get(key('g', id))),
    writeUser: track('writeUser', async (u, id, v) => { values.set(key('u', u, id), v); }),
    write: track('write', async (p, id, v) => { values.set(key('p', p, id), v); }),
    writeAgent: track('writeAgent', async (p, a, id, v) => { values.set(key('a', p, a, id), v); }),
    writeGlobal: track('writeGlobal', async (id, v) => { values.set(key('g', id), v); }),
    deleteUser: track('deleteUser', async (u, id) => values.delete(key('u', u, id))),
    delete: track('delete', async (p, id) => values.delete(key('p', p, id))),
    deleteAgent: track('deleteAgent', async (p, a, id) => values.delete(key('a', p, a, id))),
    deleteGlobal: track('deleteGlobal', async (id) => values.delete(key('g', id))),
  };
  const gated: Array<{ id: string; scopeKey: string; userId?: string }> = [];
  const audits: Array<{ action: string; userId: string; target?: string; details?: Record<string, unknown> }> = [];
  const port = createMcpTokenStore({
    store: () => store,
    gatedCredentialRead: vi.fn(async (id, attribution, resolve) => { gated.push({ id, ...attribution }); return resolve(); }),
    onAuditEvent: (event) => audits.push(event),
  });
  return { port, calls, gated, audits };
}

describe('createMcpTokenStore', () => {
  const agent: McpCredentialScopeRef = { kind: 'agent', projectId: 'p1', agentId: 'ag1' };

  it('an agent address reaches the agent tier on every operation, never the global one', async () => {
    const { port, calls } = harness();
    await port.writeScoped(agent, 'mcp.gmail.accessToken', 'tok', 'owner');
    expect(await port.readScoped(agent, 'mcp.gmail.accessToken', { userId: 'member' })).toBe('tok');
    expect(await port.readScopedMany(agent, ['mcp.gmail.accessToken', 'mcp.gmail.resource'], { userId: 'member' })).toEqual(['tok', undefined]);
    expect(await port.deleteScoped(agent, 'mcp.gmail.accessToken', 'owner')).toBe(true);
    expect(calls).toEqual(['writeAgent', 'readAgent', 'readAgent', 'readAgent', 'deleteAgent']);
    expect(calls.some((name) => name.endsWith('Global'))).toBe(false);
  });

  it('two agents and two projects are separate addresses', async () => {
    const { port } = harness();
    await port.writeScoped(agent, 'mcp.gmail.accessToken', 'a1', 'owner');
    await port.writeScoped({ kind: 'project', projectId: 'p1' }, 'mcp.gmail.accessToken', 'p1', 'owner');
    const actor = { userId: 'member' };
    expect(await port.readScoped({ kind: 'agent', projectId: 'p1', agentId: 'ag2' }, 'mcp.gmail.accessToken', actor)).toBeUndefined();
    expect(await port.readScoped({ kind: 'agent', projectId: 'p2', agentId: 'ag1' }, 'mcp.gmail.accessToken', actor)).toBeUndefined();
    expect(await port.readScoped({ kind: 'project', projectId: 'p2' }, 'mcp.gmail.accessToken', actor)).toBeUndefined();
    expect(await port.readScoped({ kind: 'project', projectId: 'p1' }, 'mcp.gmail.accessToken', actor)).toBe('p1');
  });

  it('a shared read is booked to the actual caller — two members, two actors — and audited as shared', async () => {
    const { port, gated, audits } = harness();
    const project: McpCredentialScopeRef = { kind: 'project', projectId: 'p1' };
    await port.writeScoped(project, 'mcp.gmail.accessToken', 'shared', 'admin');
    await port.readScoped(project, 'mcp.gmail.accessToken', { userId: 'alice' });
    await port.readScopedMany(project, ['mcp.gmail.accessToken', 'mcp.gmail.expiresAt'], { userId: 'bob' });
    expect(gated.map((row) => [row.userId, row.scopeKey])).toEqual([['alice', 'projects/p1'], ['bob', 'projects/p1']]);
    const reads = audits.filter((event) => event.action === 'mcp.credential_read');
    expect(reads.map((event) => [event.userId, event.details])).toEqual([
      ['alice', { scope: 'projects/p1', account: 'shared' }],
      ['bob', { scope: 'projects/p1', account: 'shared' }],
    ]);
  });

  it('an own-account read is gated for its caller and leaves no read audit row', async () => {
    const { port, gated, audits } = harness();
    const own: McpCredentialScopeRef = { kind: 'user', userId: 'alice' };
    await port.writeScoped(own, 'mcp.gmail.own.p1.u.accessToken', 'mine', 'alice');
    expect(await port.readScoped(own, 'mcp.gmail.own.p1.u.accessToken', { userId: 'alice' })).toBe('mine');
    expect(gated).toEqual([{ id: 'mcp.gmail.own.p1.u.accessToken', scopeKey: 'users/alice', userId: 'alice' }]);
    expect(audits.some((event) => event.action === 'mcp.credential_read')).toBe(false);
  });

  it('a listing PEEK of a shared account books no use and no audit row, and releases no secret value; the real resolve does both', async () => {
    const { port, gated, audits } = harness();
    const project: McpCredentialScopeRef = { kind: 'project', projectId: 'p1' };
    await port.writeScoped(project, 'mcp.gmail.accessToken', 'shared-token', 'admin');
    await port.writeScoped(project, 'mcp.gmail.resource', 'https://gmail.example/mcp', 'admin');
    audits.length = 0;
    expect(await port.peekScoped(project, ['mcp.gmail.accessToken', 'mcp.gmail.resource', 'mcp.gmail.refreshToken'], { userId: 'alice' }))
      .toEqual([{ stored: true }, { stored: true, bookkeeping: 'https://gmail.example/mcp' }, { stored: false }]);
    expect(gated).toEqual([]);
    expect(audits).toEqual([]);
    // PAIRED SIDE — the stream's resolve of the same account: one use, one audit row naming the caller.
    await port.readScopedMany(project, ['mcp.gmail.accessToken', 'mcp.gmail.resource'], { userId: 'alice' });
    expect(gated).toHaveLength(1);
    expect(audits.filter((event) => event.action === 'mcp.credential_read').map((event) => event.userId)).toEqual(['alice']);
  });

  it('a peek refuses a non-MCP id like every other operation', async () => {
    const { port } = harness();
    await expect(port.peekScoped(agent, ['llm.openai'], { userId: 'u' })).rejects.toMatchObject({ code: 'credential_id_not_allowed' });
  });

  it('refuses a non-MCP id and a secret riding the bookkeeping lane', async () => {
    const { port } = harness();
    await expect(port.readScoped(agent, 'llm.openai', { userId: 'u' })).rejects.toMatchObject({ code: 'credential_id_not_allowed' });
    await expect(port.readScopedMany(agent, ['mcp.gmail.accessToken', 'mcp.gmail.refreshToken'], { userId: 'u' }))
      .rejects.toMatchObject({ code: 'credential_id_not_allowed' });
  });
});
