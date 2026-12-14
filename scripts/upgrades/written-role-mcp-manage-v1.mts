/**
 * Offline upgrade `written-role-mcp-manage-v1`: the stored `admin` role of
 * every project gains `mcp.manage` — managing the MCP servers a whole project
 * (or everyone using an agent) shares, and their shared sign-in. The shipped
 * admin role holds it by its enumerated default grant; `owner` holds it
 * through `'*'`; no other role gains it (an owner grants it). `neuralis/project`
 * v6 → v7, role-grant revision 24.
 *
 * A record at format v7 or above is skipped, and so is an unseeded record
 * (setup's empty role map), seeded current on its first read. A role that
 * holds `'*'` or the id already is left as it is, so a second run writes
 * nothing. The file name sorts after `written-role-features-v1.mts`, the step
 * before it in the `neuralis/project` chain. The way back is the checkpoint
 * the command takes.
 */

import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { durableReplaceFile, type OfflineUpgradeContext, type OfflineUpgradeModule, type OfflineUpgradePlan } from '@neuralis/package-system/data';
import { HOST_DATA_FORMATS, PROJECT_UPGRADE_STEPS } from '../../src/server/store/dataFormats';

const STEP = PROJECT_UPGRADE_STEPS.mcpManage;
/** The role-grant revision THIS step produces (a chained step pins its own). */
const ROLE_GRANT_REVISION = 24;
/** Migration DATA: the feature, and the one stored role that gains it by name. */
export const MCP_MANAGE_FEATURE = 'mcp.manage';
export const GAINING_ROLE = 'admin';

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
type ProjectRow = { file: string; next: Json; gained: boolean };

async function plan(ctx: Pick<OfflineUpgradeContext, 'appRoot' | 'home'>): Promise<ProjectRow[]> {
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
    const record = JSON.parse(await readFile(path, 'utf8')) as unknown;
    if (!isObject(record)) throw new Error(`${relative(ctx.home, path)} is not a project record`);
    const roles = isObject(record.roles) ? record.roles : {};
    if (record.roleGrantVersion === undefined && Object.keys(roles).length === 0) continue;
    if (typeof record.formatVersion === 'number' && record.formatVersion >= STEP.to) continue;
    const nextRoles: Json = { ...roles };
    let gained = false;
    const definition = roles[GAINING_ROLE];
    if (isObject(definition)) {
      const features = Array.isArray(definition.grantedFeatures) ? definition.grantedFeatures : [];
      if (!features.includes('*') && !features.includes(MCP_MANAGE_FEATURE)) {
        nextRoles[GAINING_ROLE] = { ...definition, grantedFeatures: [...features, MCP_MANAGE_FEATURE] };
        gained = true;
      }
    }
    rows.push({
      file: relative(ctx.home, path),
      next: { ...record, roles: nextRoles, roleGrantVersion: ROLE_GRANT_REVISION, formatVersion: STEP.to },
      gained,
    });
  }
  return rows;
}

function asPlan(rows: ProjectRow[]): OfflineUpgradePlan {
  return {
    files: rows.map((row) => row.file),
    summary: [`projects: ${rows.length} raised to revision ${ROLE_GRANT_REVISION}, ${rows.filter((row) => row.gained).length} admin role(s) gaining ${MCP_MANAGE_FEATURE}`],
  };
}

export default {
  id: STEP.id,
  kinds: [{ kind: HOST_DATA_FORMATS.project.kind, to: STEP.to }],
  dryRun: async (ctx) => asPlan(await plan(ctx)),
  async apply(ctx) {
    const rows = await plan(ctx);
    for (const row of rows) await durableReplaceFile(join(ctx.home, row.file), JSON.stringify(row.next, null, 2));
    ctx.log(`${STEP.id}: ${rows.length} project(s) raised, ${rows.filter((row) => row.gained).length} admin role(s) gained ${MCP_MANAGE_FEATURE}`);
  },
} satisfies OfflineUpgradeModule;
