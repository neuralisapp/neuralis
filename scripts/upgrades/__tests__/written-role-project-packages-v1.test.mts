/**
 * `written-role-project-packages-v1`: `packages.manage` becomes
 * `project.packages` in every stored place (every role, custom ones too, the
 * package grant lists, the access overrides, the builtin grant changes), the
 * stored builtin admin, manager and member roles gain `user.packages`, a custom
 * role gains nothing; the dry run names every change; a second run writes
 * nothing. Temp roots only.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import upgrade, { NEW_FEATURE, OLD_FEATURE, USER_FEATURE } from '../written-role-project-packages-v1.mts';
import { HOST_DATA_FORMATS } from '../../../src/server/store/dataFormats';
import { DEFAULT_ROLES } from '../../../src/server/store/projectTypes.ts';
import { ROLE_GRANT_VERSION } from '../../../src/server/store/ProjectStore.ts';
import { BUILTIN_GRANT_CHANGES_FILE } from '../../../src/server/packages/reconcileBuiltinGrantChanges';

let ctx: { home: string; appRoot: string; projectsRoot: string; log: (line: string) => void };
const path = (id: string): string => join(ctx.appRoot, 'projects', `${id}.json`);
const write = (file: string, record: unknown): void => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, JSON.stringify(record)); };
const read = (file: string): Record<string, any> => JSON.parse(readFileSync(file, 'utf8')) as Record<string, any>;
const role = (grantedFeatures: string[]): Record<string, unknown> => ({ grantedFeatures, priority: 40 });

beforeEach(() => {
  const home = mkdtempSync(join(tmpdir(), 'nrs-project-packages-'));
  ctx = { home, appRoot: join(home, 'app'), projectsRoot: join(home, 'projects'), log: () => {} };
});
afterEach(() => rmSync(ctx.home, { recursive: true, force: true }));

describe('written-role-project-packages-v1', () => {
  it('is the project chain\'s last role-grant step, and a new project seeds the shipped grants under the new ids', () => {
    // The step after it (v9, the catalogue entries) changes no role grant.
    expect(HOST_DATA_FORMATS.project.upgrade.slice(-2)).toEqual([{ to: 8, id: 'written-role-project-packages-v1' }, { to: 9, id: 'source-catalogue-entries-v1' }]);
    expect(ROLE_GRANT_VERSION).toBe(25);
    expect(DEFAULT_ROLES.admin!.grantedFeatures).toEqual(expect.arrayContaining([NEW_FEATURE, USER_FEATURE]));
    for (const name of ['manager', 'member']) expect(DEFAULT_ROLES[name]!.grantedFeatures).toContain(USER_FEATURE);
    expect(DEFAULT_ROLES.viewer!.grantedFeatures).not.toContain(USER_FEATURE);
    for (const definition of Object.values(DEFAULT_ROLES)) expect(definition.grantedFeatures).not.toContain(OLD_FEATURE);
  });

  it('renames in every stored place, gives user.packages to the builtin roles only, names each change; a second run writes nothing', async () => {
    write(path('p1'), {
      id: 'p1', formatVersion: 7, roleGrantVersion: 24,
      roles: { owner: role(['*']), admin: role(['project.dashboard', OLD_FEATURE]), manager: role(['project.dashboard']), member: role(['files.read', USER_FEATURE]), viewer: role(['files.read']), ops: role([OLD_FEATURE, NEW_FEATURE, 'files.read']) },
      packageGrantFeatures: { demo: { ops: [OLD_FEATURE] } },
      packageAccessFeature: { demo: OLD_FEATURE, other: 'files.read' },
    });
    write(path('p2'), { id: 'p2', formatVersion: 7 });
    const removals = join(ctx.appRoot, BUILTIN_GRANT_CHANGES_FILE);
    write(removals, { removals: [{ role: 'admin', features: [OLD_FEATURE, 'files.read'] }] });

    const plan = await upgrade.dryRun(ctx);
    expect(plan.summary).toEqual([
      'projects: 1 raised to revision 25',
      `  p1 · role admin: ${OLD_FEATURE} → ${NEW_FEATURE}, gains ${USER_FEATURE}`,
      `  p1 · role manager: gains ${USER_FEATURE}`,
      `  p1 · role ops: ${OLD_FEATURE} → ${NEW_FEATURE}`,
      `  p1 · package demo grant for ops: ${OLD_FEATURE} → ${NEW_FEATURE}`,
      `  p1 · package demo access feature: ${OLD_FEATURE} → ${NEW_FEATURE}`,
      `builtin grant changes: 1 entr(ies) renamed in ${join('app', BUILTIN_GRANT_CHANGES_FILE)}`,
    ]);
    expect(read(path('p1')).roles.admin.grantedFeatures).toEqual(['project.dashboard', OLD_FEATURE]);

    await upgrade.apply(ctx);
    const after = read(path('p1'));
    expect(after).toMatchObject({ formatVersion: 8, roleGrantVersion: 25 });
    expect(after.roles.owner.grantedFeatures).toEqual(['*']);
    expect(after.roles.admin.grantedFeatures).toEqual(['project.dashboard', NEW_FEATURE, USER_FEATURE]);
    expect(after.roles.manager.grantedFeatures).toEqual(['project.dashboard', USER_FEATURE]);
    expect(after.roles.member.grantedFeatures).toEqual(['files.read', USER_FEATURE]);
    expect(after.roles.viewer.grantedFeatures).toEqual(['files.read']);
    // A custom role keeps what it held under the new name, once, and gains nothing.
    expect(after.roles.ops.grantedFeatures).toEqual([NEW_FEATURE, 'files.read']);
    expect(after.packageGrantFeatures).toEqual({ demo: { ops: [NEW_FEATURE] } });
    expect(after.packageAccessFeature).toEqual({ demo: NEW_FEATURE, other: 'files.read' });
    expect(read(removals).removals).toEqual([{ role: 'admin', features: [NEW_FEATURE, 'files.read'] }]);
    expect(read(path('p2'))).toEqual({ id: 'p2', formatVersion: 7 });

    const stamped = statSync(path('p1')).mtimeMs;
    const removalsStamped = statSync(removals).mtimeMs;
    expect((await upgrade.dryRun(ctx)).files).toEqual([]);
    await upgrade.apply(ctx);
    expect(statSync(path('p1')).mtimeMs).toBe(stamped);
    expect(statSync(removals).mtimeMs).toBe(removalsStamped);
  });
});
