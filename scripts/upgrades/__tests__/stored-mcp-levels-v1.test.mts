/**
 * `stored-mcp-levels-v1`: every stored agent MCP row becomes an agent-level
 * row with the caller's own account; a row stored at project or global scope
 * has no counterpart in the new runtime and BLOCKS with a message naming it.
 * Dry run writes nothing; a second apply writes nothing. Temp roots only.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import upgrade from '../stored-mcp-levels-v1.mts';

let ctx: { home: string; appRoot: string; projectsRoot: string; log: (line: string) => void };
const recordPath = (p: string, a: string): string => join(ctx.projectsRoot, p, 'data', 'agent-core', a, `${a}.json`);
function agent(p: string, a: string, servers: unknown[], formatVersion = 3): void {
  mkdirSync(join(recordPath(p, a), '..'), { recursive: true });
  writeFileSync(recordPath(p, a), JSON.stringify({ id: a, formatVersion, config: { mcp: { servers } } }));
}
const read = (p: string, a: string): Record<string, any> => JSON.parse(readFileSync(recordPath(p, a), 'utf8')) as Record<string, any>;

beforeEach(() => {
  const home = mkdtempSync(join(tmpdir(), 'nrs-mcp-levels-'));
  ctx = { home, appRoot: join(home, 'app'), projectsRoot: join(home, 'projects'), log: () => {} };
});
afterEach(() => rmSync(ctx.home, { recursive: true, force: true }));

describe('stored-mcp-levels-v1', () => {
  it('turns user-scope and scope-less rows into agent × own and stamps v4; dry run and a second apply write nothing', async () => {
    agent('p1', 'a1', [{ serverId: 'docs', url: 'https://d.example/mcp', scope: 'user' }, { serverId: 'git', command: 'uvx' }]);
    const before = statSync(recordPath('p1', 'a1')).mtimeMs;
    const plan = await upgrade.dryRun(ctx);
    expect(plan.blockers).toBeUndefined();
    expect(statSync(recordPath('p1', 'a1')).mtimeMs).toBe(before);
    await upgrade.apply(ctx);
    const after = read('p1', 'a1');
    expect(after.formatVersion).toBe(4);
    expect(after.config.mcp.servers).toEqual([
      { serverId: 'docs', url: 'https://d.example/mcp', level: 'agent', account: 'own' },
      { serverId: 'git', command: 'uvx', level: 'agent', account: 'own' },
    ]);
    const stamped = statSync(recordPath('p1', 'a1')).mtimeMs;
    await upgrade.apply(ctx);
    expect(statSync(recordPath('p1', 'a1')).mtimeMs).toBe(stamped);
  });

  it('a project- or global-scope row blocks with a message naming the record and the server; nothing is written', async () => {
    agent('p1', 'a1', [{ serverId: 'team', url: 'https://t.example/mcp', scope: 'project' }]);
    agent('p1', 'a2', [{ serverId: 'docs', url: 'https://d.example/mcp' }]);
    const plan = await upgrade.dryRun(ctx);
    expect(plan.blockers?.lines).toEqual([expect.stringContaining("server 'team' is stored at 'project' scope")]);
    expect(plan.blockers?.remedy).toBeTruthy();
    await expect(upgrade.apply(ctx)).rejects.toThrow(/'team' is stored at 'project' scope/);
    expect(read('p1', 'a2').formatVersion).toBe(3);
  });
});
