/**
 * Offline upgrade `written-role-project-packages-v1`: the package rights by scope.
 * On a stopped app this module:
 *
 *  (i)  renames `packages.manage` to `project.packages` in `neuralis/project`
 *       on EVERY stored role, builtin and custom (order kept, duplicates
 *       dropped, `'*'` untouched), in every `packageGrantFeatures` list and in
 *       every `packageAccessFeature` override, and in
 *       `app/config/builtin-removals.json`;
 *  (ii) gives `user.packages` — a person's and their agents' own declarative
 *       packages — to the stored builtin `admin`, `manager` and `member` roles,
 *       the ones the shipped manifest grants it to. A custom role gains
 *       nothing (an owner grants it), nor does a role holding `'*'` or the id.
 *
 * `neuralis/project` v7 → v8, role-grant revision 25. The dry run names every
 * role that changes and how. A record at format v8 or above is skipped, and
 * so is an unseeded record (setup's empty role map), seeded current on its
 * first read; a second run writes nothing. The file name sorts after
 * `written-role-mcp-manage-v1.mts`, the step before it in the
 * `neuralis/project` chain (file order is chain order). The way back is the
 * checkpoint the command takes.
 */

import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { durableReplaceFile, type OfflineUpgradeContext, type OfflineUpgradeModule, type OfflineUpgradePlan } from '@neuralis/package-system/data';
import { HOST_DATA_FORMATS, PROJECT_UPGRADE_STEPS } from '../../src/server/store/dataFormats';
import { BUILTIN_GRANT_CHANGES_FILE } from '../../src/server/packages/reconcileBuiltinGrantChanges';

const STEP = PROJECT_UPGRADE_STEPS.projectPackages;
/** The role-grant revision THIS step produces (a chained step pins its own). */
const ROLE_GRANT_REVISION = 25;
/** Migration DATA: the renamed id, its new name, the new id and the stored builtin roles that gain it. */
export const OLD_FEATURE = 'packages.manage';
export const NEW_FEATURE = 'project.packages';
export const USER_FEATURE = 'user.packages';
export const GAINING_ROLES: readonly string[] = ['admin', 'manager', 'member'];

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const isStringList = (value: unknown): value is string[] => Array.isArray(value) && value.every((entry) => typeof entry === 'string');

/** One id list with the rename: order kept, a duplicate the rename produced dropped. */
function renamed(list: readonly string[]): { next: string[]; changed: boolean } {
  if (!list.includes(OLD_FEATURE)) return { next: [...list], changed: false };
  const next: string[] = [];
  for (const id of list) {
    const to = id === OLD_FEATURE ? NEW_FEATURE : id;
    if (!next.includes(to)) next.push(to);
  }
  return { next, changed: true };
}

type ProjectRow = { file: string; next: Json; changes: string[] };
type RemovalRow = { file: string; next: Json; changed: number } | null;

async function readJson(path: string): Promise<unknown> {
  return JSON.parse(await readFile(path, 'utf8')) as unknown;
}

async function inspectProjects(ctx: Pick<OfflineUpgradeContext, 'appRoot' | 'home'>): Promise<ProjectRow[]> {
  const dir = join(ctx.appRoot, 'projects');
  let names: string[] = [];
  try {
    names = (await readdir(dir, { withFileTypes: true })).filter((e) => e.isFile() && e.name.endsWith('.json')).map((e) => e.name).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const rows: ProjectRow[] = [];
  for (const name of names) {
    const path = join(dir, name);
    const record = await readJson(path);
    if (!isObject(record)) throw new Error(`${relative(ctx.home, path)} is not a project record`);
    const roles = isObject(record.roles) ? record.roles : {};
    if (record.roleGrantVersion === undefined && Object.keys(roles).length === 0) continue;
    if (typeof record.formatVersion === 'number' && record.formatVersion >= STEP.to) continue;
    const projectId = typeof record.id === 'string' ? record.id : name.slice(0, -'.json'.length);
    const changes: string[] = [];
    const nextRoles: Json = {};
    for (const [role, definition] of Object.entries(roles)) {
      if (!isObject(definition) || !isStringList(definition.grantedFeatures)) {
        nextRoles[role] = definition;
        continue;
      }
      const { next, changed } = renamed(definition.grantedFeatures);
      const said: string[] = changed ? [`${OLD_FEATURE} → ${NEW_FEATURE}`] : [];
      if (GAINING_ROLES.includes(role) && !next.includes('*') && !next.includes(USER_FEATURE)) {
        next.push(USER_FEATURE);
        said.push(`gains ${USER_FEATURE}`);
      }
      if (said.length > 0) changes.push(`${projectId} · role ${role}: ${said.join(', ')}`);
      nextRoles[role] = { ...definition, grantedFeatures: next };
    }
    const next: Json = { ...record, roles: nextRoles, roleGrantVersion: ROLE_GRANT_REVISION, formatVersion: STEP.to };
    if (isObject(record.packageGrantFeatures)) {
      const grants: Json = {};
      for (const [pkg, byRole] of Object.entries(record.packageGrantFeatures)) {
        if (!isObject(byRole)) {
          grants[pkg] = byRole;
          continue;
        }
        const nextByRole: Json = {};
        for (const [role, list] of Object.entries(byRole)) {
          const r = isStringList(list) ? renamed(list) : null;
          if (r?.changed) changes.push(`${projectId} · package ${pkg} grant for ${role}: ${OLD_FEATURE} → ${NEW_FEATURE}`);
          nextByRole[role] = r ? r.next : list;
        }
        grants[pkg] = nextByRole;
      }
      next.packageGrantFeatures = grants;
    }
    if (isObject(record.packageAccessFeature)) {
      const access: Json = {};
      for (const [pkg, feature] of Object.entries(record.packageAccessFeature)) {
        if (feature === OLD_FEATURE) changes.push(`${projectId} · package ${pkg} access feature: ${OLD_FEATURE} → ${NEW_FEATURE}`);
        access[pkg] = feature === OLD_FEATURE ? NEW_FEATURE : feature;
      }
      next.packageAccessFeature = access;
    }
    rows.push({ file: relative(ctx.home, path), next, changes });
  }
  return rows;
}

async function inspectRemovals(ctx: Pick<OfflineUpgradeContext, 'appRoot' | 'home'>): Promise<RemovalRow> {
  const path = join(ctx.appRoot, BUILTIN_GRANT_CHANGES_FILE);
  let record: unknown;
  try {
    record = await readJson(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  if (!isObject(record) || !Array.isArray(record.removals)) return null;
  let changed = 0;
  const removals = record.removals.map((entry: unknown) => {
    if (!isObject(entry) || !isStringList(entry.features)) return entry;
    const r = renamed(entry.features);
    if (r.changed) changed += 1;
    return { ...entry, features: r.next };
  });
  return changed > 0 ? { file: relative(ctx.home, path), next: { ...record, removals }, changed } : null;
}

type Plan = { projects: ProjectRow[]; removals: RemovalRow };

async function plan(ctx: Pick<OfflineUpgradeContext, 'appRoot' | 'home'>): Promise<Plan> {
  return { projects: await inspectProjects(ctx), removals: await inspectRemovals(ctx) };
}

function asPlan(p: Plan): OfflineUpgradePlan {
  return {
    files: [...p.projects.map((row) => row.file), ...(p.removals ? [p.removals.file] : [])],
    summary: [
      `projects: ${p.projects.length} raised to revision ${ROLE_GRANT_REVISION}`,
      ...p.projects.flatMap((row) => row.changes.map((line) => `  ${line}`)),
      `builtin grant changes: ${p.removals ? `${p.removals.changed} entr(ies) renamed in ${p.removals.file}` : 'nothing to rename'}`,
    ],
  };
}

export default {
  id: STEP.id,
  kinds: [{ kind: HOST_DATA_FORMATS.project.kind, to: STEP.to }],
  dryRun: async (ctx) => asPlan(await plan(ctx)),
  async apply(ctx) {
    // Re-read every record: the earlier steps of the chain wrote in between the dry runs and this apply.
    const p = await plan(ctx);
    for (const row of p.projects) await durableReplaceFile(join(ctx.home, row.file), JSON.stringify(row.next, null, 2));
    if (p.removals) await durableReplaceFile(join(ctx.home, p.removals.file), JSON.stringify(p.removals.next, null, 2));
    ctx.log(`${STEP.id}: ${p.projects.length} project(s) raised, ${p.projects.reduce((n, row) => n + row.changes.length, 0)} change(s), ${p.removals ? 1 : 0} grant-change record rewritten`);
  },
} satisfies OfflineUpgradeModule;
