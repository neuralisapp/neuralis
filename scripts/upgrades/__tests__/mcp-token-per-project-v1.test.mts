/**
 * `mcp-token-per-project-v1`: a member's own MCP credential stored under the
 * plain server id moves to the own stem of the ONE agent row it belongs to
 * (per project, per agent); one with no row or several rows has no reader
 * left and is deleted (the member signs in again); the dry run writes nothing, a second apply writes nothing,
 * an unreadable record blocks. Never the live home: every root is a temp dir.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import upgrade from '../mcp-token-per-project-v1.mts';
import { CredentialStore, userScope } from '../../../src/server/store/CredentialStore';
import { HOST_DATA_FORMATS } from '../../../src/server/store/dataFormats';

let home: string;
let ctx: { home: string; appRoot: string; projectsRoot: string; log: (line: string) => void };
let store: CredentialStore;

function project(id: string, members: string[]): void {
  mkdirSync(join(ctx.appRoot, 'projects'), { recursive: true });
  writeFileSync(join(ctx.appRoot, 'projects', `${id}.json`), JSON.stringify({ id, members: Object.fromEntries(members.map((m) => [m, { userId: m }])) }));
}
function agent(projectId: string, agentId: string, servers: Array<Record<string, unknown>>): void {
  const dir = join(ctx.projectsRoot, projectId, 'data', 'agent-core', agentId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${agentId}.json`), JSON.stringify({ id: agentId, config: { mcp: { servers } } }));
}
/** The ledger's credential kind at `version` (the dry run counts the binding step's same-run writes only below 3). */
function ledger(version: number): void {
  mkdirSync(join(ctx.appRoot, 'config'), { recursive: true });
  writeFileSync(join(ctx.appRoot, 'config', 'data-formats.json'), JSON.stringify({ 'neuralis/credential': { version, raisedAt: '2026-11-20T00:00:00.000Z' } }));
}
function snapshot(): string {
  const root = join(ctx.appRoot, 'credentials');
  const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [`${join(dir, e.name)}@${statSync(join(dir, e.name)).mtimeMs}`]));
  return walk(root).sort().join('\n');
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'nrs-mcp-token-per-project-'));
  ctx = { home, appRoot: join(home, 'app'), projectsRoot: join(home, 'projects'), log: () => {} };
  store = new CredentialStore(ctx.appRoot, join(ctx.appRoot, 'config'));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe('mcp-token-per-project-v1', () => {
  it('is the credential chain\'s v4 step', () => {
    expect(HOST_DATA_FORMATS.credential.upgrade.at(-1)).toEqual({ to: 4, id: 'mcp-token-per-project-v1' });
    expect(upgrade.kinds).toEqual([{ kind: 'neuralis/credential', to: 4 }]);
  });

  it('nothing stored ⇒ nothing to do', async () => {
    await expect(upgrade.dryRun(ctx)).resolves.toMatchObject({ files: [], summary: ['own mcp credentials: none stored'] });
    await upgrade.apply(ctx);
  });

  it('moves a grant to the one own agent row; a no-row or two-row secret is deleted; dry run and a second apply write nothing', async () => {
    project('p1', ['alice', 'bob']);
    project('p2', ['bob']);
    agent('p1', 'a1', [{ serverId: 'docs', url: 'https://docs.example.com/mcp' }, { serverId: 'wiki', url: 'https://wiki.example.com/mcp' }]);
    agent('p2', 'a2', [{ serverId: 'wiki', url: 'https://wiki.example.com/mcp', level: 'agent', account: 'own' }]);
    agent('p2', 'a3', [{ serverId: 'shared', url: 'https://s.example.com/mcp', level: 'agent', account: 'shared' }]);
    await store.write(userScope('alice'), 'mcp.docs.accessToken', 'tok-a');
    await store.write(userScope('alice'), 'mcp.docs.resource', 'https://docs.example.com/mcp');
    await store.write(userScope('bob'), 'mcp.wiki.accessToken', 'tok-b');      // p1/a1 and p2/a2: two rows → deleted
    await store.write(userScope('bob'), 'mcp.shared.accessToken', 'tok-s');    // a shared row holds no own grant
    await store.write(userScope('alice'), 'mcp.docs.env.API_KEY', 'env');      // an env secret is not this step's

    // Paired control — a home still at credential v2: the binding step writes bob's two missing bindings
    // earlier in the same run, and the plan counts them (the wiki one beside its two-row grant, the shared one with no own row).
    ledger(2);
    expect((await upgrade.dryRun(ctx)).summary[0]).toBe('own mcp credentials: 2 moved to the one agent row they belong to, 2 with no such row and 2 with several deleted (4 unread secrets; their users sign in again)');
    ledger(3);
    const before = snapshot();
    const plan = await upgrade.dryRun(ctx);
    expect(snapshot()).toBe(before);
    expect(plan.blockers).toBeUndefined();
    expect(plan.summary[0]).toBe('own mcp credentials: 2 moved to the one agent row they belong to, 1 with no such row and 1 with several deleted (2 unread secrets; their users sign in again)');
    expect(await store.read(userScope('bob'), 'mcp.wiki.accessToken')).toBe('tok-b'); // the dry run deleted nothing

    await upgrade.apply(ctx);
    expect(await store.read(userScope('alice'), 'mcp.docs.own.p1.a.a1.accessToken')).toBe('tok-a');
    expect(await store.read(userScope('alice'), 'mcp.docs.own.p1.a.a1.resource')).toBe('https://docs.example.com/mcp');
    expect(await store.read(userScope('alice'), 'mcp.docs.accessToken')).toBeUndefined();
    expect(await store.read(userScope('alice'), 'mcp.docs.env.API_KEY')).toBe('env');
    expect(await store.read(userScope('bob'), 'mcp.wiki.accessToken')).toBeUndefined();
    expect(await store.read(userScope('bob'), 'mcp.shared.accessToken')).toBeUndefined();

    const applied = snapshot();
    await upgrade.apply(ctx);
    expect(snapshot()).toBe(applied);
    expect((await upgrade.dryRun(ctx)).files).toEqual([]);
  });

  it('an unreadable agent record blocks with a remedy, and apply writes nothing', async () => {
    project('p1', ['alice']);
    const dir = join(ctx.projectsRoot, 'p1', 'data', 'agent-core', 'a1');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'a1.json'), '{not json');
    await store.write(userScope('alice'), 'mcp.docs.accessToken', 'tok-a');
    const plan = await upgrade.dryRun(ctx);
    expect(plan.blockers?.lines[0]).toContain('not a readable JSON record');
    await expect(upgrade.apply(ctx)).rejects.toThrow(/not a readable JSON record/);
    expect(await store.read(userScope('alice'), 'mcp.docs.accessToken')).toBe('tok-a');
  });
});
