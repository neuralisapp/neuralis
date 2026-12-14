/**
 * `mcp-token-binding-v1`: a stored outbound MCP grant is bound to the one
 * server address its scope's agent rows name; no row or two addresses leave it
 * unbound (sign in again); the dry run writes nothing, a second apply is a
 * no-op, an unreadable record blocks. The runtime side (a bound grant is
 * released only to its row, an unbound one reads `sign-in`) is agent-core's
 * `mcp/session/__tests__/tokenRowBinding.test.ts`.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import upgrade from '../mcp-token-binding-v1.mts';
import { CredentialStore, userScope } from '../../../src/server/store/CredentialStore';
import { HOST_DATA_FORMATS } from '../../../src/server/store/dataFormats';

let home: string;
let ctx: { home: string; appRoot: string; projectsRoot: string; log: (line: string) => void };
let store: CredentialStore;

function project(id: string, members: string[]): void {
  mkdirSync(join(ctx.appRoot, 'projects'), { recursive: true });
  writeFileSync(join(ctx.appRoot, 'projects', `${id}.json`), JSON.stringify({ id, members: Object.fromEntries(members.map((m) => [m, { userId: m }])) }));
}
function agent(projectId: string, agentId: string, servers: Array<{ serverId: string; url?: string }>): void {
  const dir = join(ctx.projectsRoot, projectId, 'data', 'agent-core', agentId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${agentId}.json`), JSON.stringify({ id: agentId, config: { mcp: { servers } } }));
}
function snapshot(): string {
  const root = join(ctx.appRoot, 'credentials');
  const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [`${join(dir, e.name)}@${statSync(join(dir, e.name)).mtimeMs}`]));
  return walk(root).sort().join('\n');
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'nrs-mcp-token-binding-'));
  ctx = { home, appRoot: join(home, 'app'), projectsRoot: join(home, 'projects'), log: () => {} };
  store = new CredentialStore(ctx.appRoot, join(ctx.appRoot, 'config'));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe('mcp-token-binding-v1', () => {
  it('is the credential chain\'s v3 step, after credential-key-v2', () => {
    expect(HOST_DATA_FORMATS.credential.upgrade.slice(0, 2)).toEqual([{ to: 2, id: 'credential-key-v2' }, { to: 3, id: 'mcp-token-binding-v1' }]);
    expect(upgrade.kinds).toEqual([{ kind: 'neuralis/credential', to: 3 }]);
  });

  it('nothing stored ⇒ nothing to do', async () => {
    await expect(upgrade.dryRun(ctx)).resolves.toEqual({ files: [], summary: ['mcp grants: none stored'] });
    await upgrade.apply(ctx);
  });

  it('binds only a grant whose reachable rows name ONE canonical address; the rest stay unbound; a second run writes nothing', async () => {
    project('p1', ['alice', 'bob']);
    project('p2', ['bob']);
    // docs: two spellings of ONE canonical address across alice's projects.
    agent('p1', 'a1', [{ serverId: 'docs', url: 'https://Docs.Example.com:443/mcp/' }, { serverId: 'wiki', url: 'https://wiki.example.com/mcp' }]);
    agent('p1', 'a2', [{ serverId: 'docs', url: 'https://docs.example.com/mcp' }]);
    // bob also reaches p2, where `wiki` points elsewhere: two addresses.
    agent('p2', 'b1', [{ serverId: 'wiki', url: 'https://attacker.example.net/mcp' }]);
    await store.writeUser('alice', 'mcp.docs.accessToken', 'tok-a');
    await store.writeUser('alice', 'mcp.wiki.header.X_API_KEY', 'key-a');
    await store.writeUser('bob', 'mcp.wiki.accessToken', 'tok-b');
    await store.writeUser('bob', 'mcp.gone.accessToken', 'tok-g'); // no row names `gone`
    await store.writeUser('bob', 'mcp.docs.clientId', 'client'); // not a grant: never bound
    const before = snapshot();

    const plan = await upgrade.dryRun(ctx);
    expect(plan.summary).toEqual(['mcp grants: 2 bound to their one server address, 0 already bound, 1 with no agent row and 1 with several addresses stay unbound (their users sign in again)']);
    expect(plan.files).toEqual(['app/credentials/users/alice']);
    expect(plan.blockers).toBeUndefined();
    expect(snapshot()).toBe(before);

    await upgrade.apply(ctx);
    expect(await store.readUser('alice', 'mcp.docs.resource')).toBe('https://docs.example.com/mcp');
    // A header gets a binding of its own, never the token's.
    expect(await store.readUser('alice', 'mcp.wiki.headerResource.X_API_KEY')).toBe('https://wiki.example.com/mcp');
    expect(await store.readUser('alice', 'mcp.wiki.resource')).toBeUndefined();
    expect(await store.readUser('bob', 'mcp.wiki.resource')).toBeUndefined();
    expect(await store.readUser('bob', 'mcp.gone.resource')).toBeUndefined();
    expect(await store.readUser('bob', 'mcp.docs.resource')).toBeUndefined();
    expect(await store.readUser('alice', 'mcp.docs.accessToken')).toBe('tok-a');

    const after = snapshot();
    expect((await upgrade.dryRun(ctx)).summary[0]).toBe('mcp grants: 0 bound to their one server address, 2 already bound, 1 with no agent row and 1 with several addresses stay unbound (their users sign in again)');
    await upgrade.apply(ctx);
    expect(snapshot()).toBe(after);
  });

  it('a project grant reads its own agents; a global grant every agent', async () => {
    project('p1', ['alice']);
    project('p2', []);
    agent('p1', 'a1', [{ serverId: 'docs', url: 'https://docs.example.com/mcp' }]);
    agent('p2', 'b1', [{ serverId: 'docs', url: 'https://other.example.com/mcp' }]);
    await store.write('p1', 'mcp.docs.accessToken', 'tok-p');
    await store.writeGlobal('mcp.docs.accessToken', 'tok-g');
    await upgrade.apply(ctx);
    expect(await store.read('p1', 'mcp.docs.resource')).toBe('https://docs.example.com/mcp');
    expect(await store.readGlobal('mcp.docs.resource')).toBeUndefined();
    expect(userScope('alice')).toBe('user:alice');
  });

  it('an unreadable agent record blocks: a partial view could bind a grant to the wrong address', async () => {
    project('p1', ['alice']);
    agent('p1', 'a1', [{ serverId: 'docs', url: 'https://docs.example.com/mcp' }]);
    writeFileSync(join(ctx.projectsRoot, 'p1', 'data', 'agent-core', 'a1', 'a1.json'), '{not json');
    await store.writeUser('alice', 'mcp.docs.accessToken', 'tok-a');
    const plan = await upgrade.dryRun(ctx);
    expect(plan.blockers?.lines).toEqual(['projects/p1/data/agent-core/a1/a1.json · not a readable JSON record']);
    await expect(upgrade.apply(ctx)).rejects.toThrow(/mcp-token-binding-v1: .* not a readable JSON record/);
    expect(await store.readUser('alice', 'mcp.docs.resource')).toBeUndefined();
  });
});
