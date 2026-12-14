/**
 * `written-role-mcp-manage-v1`: a seeded project's stored admin role gains
 * `mcp.manage` (unless it holds it or `*`), every seeded project is stamped
 * with the new grant revision; no other role changes. Temp roots only.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import upgrade, { MCP_MANAGE_FEATURE } from '../written-role-mcp-manage-v1.mts';
import { HOST_DATA_FORMATS } from '../../../src/server/store/dataFormats';
import { DEFAULT_ROLES } from '../../../src/server/store/projectTypes.ts';

let ctx: { home: string; appRoot: string; projectsRoot: string; log: (line: string) => void };
const path = (id: string): string => join(ctx.appRoot, 'projects', `${id}.json`);
const write = (id: string, record: unknown): void => { mkdirSync(join(ctx.appRoot, 'projects'), { recursive: true }); writeFileSync(path(id), JSON.stringify(record)); };
const read = (id: string): Record<string, any> => JSON.parse(readFileSync(path(id), 'utf8')) as Record<string, any>;
const role = (grantedFeatures: string[]): Record<string, unknown> => ({ grantedFeatures, priority: 80 });

beforeEach(() => {
  const home = mkdtempSync(join(tmpdir(), 'nrs-mcp-manage-'));
  ctx = { home, appRoot: join(home, 'app'), projectsRoot: join(home, 'projects'), log: () => {} };
});
afterEach(() => rmSync(ctx.home, { recursive: true, force: true }));

describe('written-role-mcp-manage-v1', () => {
  it('is the project chain\'s v7 step, and a new project seeds the admin role with mcp.manage', () => {
    expect(HOST_DATA_FORMATS.project.upgrade).toContainEqual({ to: 7, id: 'written-role-mcp-manage-v1' });
    expect(DEFAULT_ROLES.admin!.grantedFeatures).toContain(MCP_MANAGE_FEATURE);
    expect(DEFAULT_ROLES.member!.grantedFeatures).not.toContain(MCP_MANAGE_FEATURE);
  });

  it('the admin role gains mcp.manage once; owner, member and an unseeded record are untouched; a second run writes nothing', async () => {
    write('p1', { id: 'p1', formatVersion: 6, roleGrantVersion: 23, roles: { owner: role(['*']), admin: role(['mcp.connect']), member: role(['mcp.connect']) } });
    write('p2', { id: 'p2', formatVersion: 6 });
    const plan = await upgrade.dryRun(ctx);
    expect(plan.summary[0]).toBe('projects: 1 raised to revision 24, 1 admin role(s) gaining mcp.manage');
    expect(read('p1').roles.admin.grantedFeatures).toEqual(['mcp.connect']);
    await upgrade.apply(ctx);
    const after = read('p1');
    expect(after).toMatchObject({ formatVersion: 7, roleGrantVersion: 24 });
    expect(after.roles.admin.grantedFeatures).toEqual(['mcp.connect', MCP_MANAGE_FEATURE]);
    expect(after.roles.owner.grantedFeatures).toEqual(['*']);
    expect(after.roles.member.grantedFeatures).toEqual(['mcp.connect']);
    expect(read('p2')).toEqual({ id: 'p2', formatVersion: 6 });
    const stamped = statSync(path('p1')).mtimeMs;
    await upgrade.apply(ctx);
    expect(statSync(path('p1')).mtimeMs).toBe(stamped);
  });
});
