/**
 * A scoped package's settings at one level, valued per row in the PROJECT
 * record (`packages.<row id>.config`) — not in the package's data zone, which
 * the package could write itself. A code package's are its declared
 * `configSettings[]` keys; a plugin's (a declarative row) are what it asks its
 * user for (`rowAsks`), the non-secret ones, by the plugin's own key. The
 * writer is the level's right: a project row needs `canManagePackages`
 * (fresh), a user or agent row is its owner's alone. A code row's write
 * restarts the level's runner on its next call; a plugin's value is read when
 * a text is activated or a server adopted. `readPackageRowConfig` is the
 * reader an agent's loader asks, for the row that reaches the caller.
 */

import {
  installRowReaches, installScopeKey, parsePackageInstanceId,
  type InstallRecord, type InstallScope, type InviteLinkProvenance, type PackageConfigSetting, type PackageConfigTarget, type PackageConfigView, type PackageRowConfig,
} from '@neuralis/package-system/contracts';
import { asksToConfigSettings, isSubstitutableValue } from '@neuralis/package-system/source';
import { resolveNeuralisHome } from '@neuralis/package-system/paths';
import { hostedRuntimeRow, runtimeRowTree } from '../../host/builtinSlots';
import { resolveProjectAccess } from '../../projects/access';
import { writeAuditLog } from '../../store/AuditStore';
import { ConfigPatchError, validateConfigValue } from '../../store/PlatformConfigStore';
import { getProjectById, isProjectPackageEntry, setPackageRowConfig } from '../../store/ProjectStore';
import { heldInstallRows } from '../installedRoots';
import { rowAsks } from '../install/declarativePackages';
import { applyHostedRow, hostedRowId, hostedRowManifest } from '../install/hostPlatformPackages';
import { assertCanManagePackages, auditVia, PackageManageForbiddenError } from '../rescanProjectPackages';

/** A refusal every door maps by its own `status` and `code` (duck-typed across the package boundary). */
export class PackageConfigRefusal extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409, readonly code: string, message: string) {
    super(message);
    this.name = 'PackageConfigRefusal';
  }
}

const NOT_MANAGER = new PackageConfigRefusal(403, 'package_manage_forbidden', 'Forbidden: package management permission required');

type ScopedRow = InstallRecord & { scope: Exclude<InstallScope, { level: 'platform' }> };

/** The answer a plugin's settings get where no row holds them: a platform install, a source package. */
export function configUnavailable(name: string): PackageConfigRefusal {
  return new PackageConfigRefusal(409, 'config_unavailable', `the values of ${name} cannot be set at this level — install it at project, user or agent level`);
}

/** A plugin's settings write answer: a server adopted before it keeps the value it was adopted with. */
export const ADOPTED_KEEP_VALUE = 'Adopted servers keep the value they were adopted with — adopt again to apply.';

/** The declarative row of `name` at exactly this scope. */
function declarativeRow(name: string, scope: InstallScope): ScopedRow | undefined {
  const key = installScopeKey(scope);
  return heldInstallRows().find((r) => r.name === name && r.scope.level !== 'platform' && installScopeKey(r.scope) === key) as ScopedRow | undefined;
}

/** The row a target names, after the level's right: project → manager; user / agent → the row's owner, a member. */
async function targetRow(userId: string, projectId: string, target: PackageConfigTarget): Promise<ScopedRow> {
  let scope: InstallScope;
  if (target.level === 'project') {
    await assertCanManagePackages(userId, projectId).catch((err: unknown) => {
      throw err instanceof PackageManageForbiddenError ? NOT_MANAGER : err;
    });
    scope = { level: 'project', projectId };
  } else {
    if (target.userId !== undefined && target.userId !== userId) {
      throw new PackageConfigRefusal(403, 'package_config_owner_only', "Only the row's owner sets the config of a user or agent package.");
    }
    if (!(await resolveProjectAccess(userId, projectId))) throw NOT_MANAGER;
    if (target.level === 'agent' && !target.agentId) throw new PackageConfigRefusal(400, 'agent_required', 'Name the agent of an agent package.');
    scope = target.level === 'user' ? { level: 'user', projectId, userId } : { level: 'agent', projectId, userId, agentId: target.agentId! };
  }
  const row = hostedRuntimeRow(target.packageId, installScopeKey(scope));
  if (row && row.scope.level !== 'platform') return row as ScopedRow;
  const plugin = declarativeRow(target.packageId, scope);
  if (plugin) return plugin;
  // A plugin installed for every project has no row to hold its values.
  if (heldInstallRows().some((r) => r.name === target.packageId && r.scope.level === 'platform')) throw configUnavailable(target.packageId);
  throw new PackageConfigRefusal(404, 'package_not_found', `No package "${target.packageId}" at this ${target.level} level.`);
}

/** A row's settings: a code package's declared keys, a plugin's derived from what it asks for (never a platform key). */
async function settingsOf(row: ScopedRow): Promise<PackageConfigSetting[]> {
  if (row.kind === 'declarative') return asksToConfigSettings(await rowAsks(resolveNeuralisHome().home, row));
  const tree = runtimeRowTree(row);
  return (tree ? hostedRowManifest(tree)?.configSettings : undefined) ?? [];
}

/** The value floor of a plugin's value (it replaces a `${…}` reference): every string of it, one line, ≤ 2048 characters, no `${`. */
function passesFloor(row: ScopedRow, value: unknown): boolean {
  if (row.kind !== 'declarative') return true;
  const strings = Array.isArray(value) ? value : [value];
  return strings.every((v) => typeof v !== 'string' || isSubstitutableValue(v));
}

async function storedOf(projectId: string, row: ScopedRow): Promise<Record<string, unknown>> {
  const entry = (await getProjectById(projectId))?.packages?.[hostedRowId(row)];
  return isProjectPackageEntry(entry) ? entry.config ?? {} : {};
}

/** A stored value still fits the key's CURRENT declaration (an update may have narrowed it): else it counts as not set. */
function fitsDeclaration(setting: PackageConfigSetting, value: unknown): boolean {
  try {
    validateConfigValue(setting.key, setting, value);
    return true;
  } catch {
    return false;
  }
}

async function viewOf(projectId: string, row: ScopedRow, notice?: string): Promise<PackageConfigView> {
  const settings = await settingsOf(row);
  const stored = await storedOf(projectId, row);
  return {
    rowId: hostedRowId(row),
    ...(notice ? { notice } : {}),
    settings: settings.map((s) => ({
      key: s.key, label: s.label, type: s.type, ...(s.description ? { description: s.description } : {}),
      ...(Object.hasOwn(s, 'default') ? { default: s.default } : {}),
      ...(Object.hasOwn(stored, s.key) ? { value: stored[s.key] } : {}), set: Object.hasOwn(stored, s.key) && fitsDeclaration(s, stored[s.key]) && passesFloor(row, stored[s.key]),
      ...(s.required ? { required: true as const } : {}), ...(s.options ? { options: [...s.options] } : {}), ...(s.multiple ? { multiple: true as const } : {}),
      ...(s.format ? { format: s.format } : {}), ...(s.min !== undefined ? { min: s.min } : {}), ...(s.max !== undefined ? { max: s.max } : {}),
      ...(s.editable === false ? { editable: false } : {}),
    })),
  };
}

export async function getPackageConfig(userId: string, projectId: string, target: PackageConfigTarget): Promise<PackageConfigView> {
  return viewOf(projectId, await targetRow(userId, projectId, target));
}

export async function setPackageConfig(userId: string, projectId: string, target: PackageConfigTarget, key: string, value: unknown, via: InviteLinkProvenance): Promise<PackageConfigView> {
  const row = await targetRow(userId, projectId, target);
  const setting = (await settingsOf(row)).find((s) => Object.hasOwn(s, 'key') && s.key === key);
  if (!setting) throw new PackageConfigRefusal(400, 'unknown_key', `"${key}" is not a config key ${target.packageId} declares.`);
  if (setting.editable === false) throw new PackageConfigRefusal(400, 'read_only', `Config key ${key} is read-only.`);
  let stored: unknown = null;
  try {
    if (value !== null) stored = validateConfigValue(key, setting, value);
  } catch (err) {
    if (err instanceof ConfigPatchError) throw new PackageConfigRefusal(400, err.code, err.message);
    throw err;
  }
  if (stored !== null && !passesFloor(row, stored)) {
    throw new PackageConfigRefusal(400, 'invalid_value', `Config key ${key}: a value is one line of at most 2048 characters, without "\${" or control characters.`);
  }
  if (!(await setPackageRowConfig(projectId, hostedRowId(row), key, stored))) throw new Error('Failed to persist the package config');
  await writeAuditLog({ userId, action: 'config.write', target: `${projectId}/${target.packageId}`, details: { packageId: target.packageId, level: target.level, key, ...auditVia(via) } });
  if (row.kind === 'declarative') return viewOf(projectId, row, ADOPTED_KEEP_VALUE);
  await applyHostedRow(row, true);
  return viewOf(projectId, row);
}

/** The row behind a loaded package id that reaches the caller: an installed plugin's own row (its id names it), else a code package's narrowest — agent, user, project. */
function rowForCaller(caller: { userId: string; projectId: string; agentId?: string }, packageId: string): ScopedRow | null {
  const coordinates = parsePackageInstanceId(packageId);
  if (coordinates) {
    if (coordinates.kind !== 'installed' || coordinates.projectId !== caller.projectId) return null;
    const s = coordinates.scope;
    const scope: InstallScope = s.kind === 'user' ? { level: 'user', projectId: caller.projectId, userId: s.userId }
      : s.kind === 'agent' ? { level: 'agent', projectId: caller.projectId, userId: s.userId, agentId: s.agentId }
      : { level: 'project', projectId: caller.projectId };
    const hosted = hostedRuntimeRow(coordinates.name, installScopeKey(scope));
    const row = declarativeRow(coordinates.name, scope) ?? (hosted && hosted.scope.level !== 'platform' ? hosted as ScopedRow : undefined);
    return row && row.origin === coordinates.origin && installRowReaches(row, caller) ? row : null;
  }
  const scopes: InstallScope[] = [
    ...(caller.agentId ? [{ level: 'agent' as const, projectId: caller.projectId, userId: caller.userId, agentId: caller.agentId }] : []),
    { level: 'user', projectId: caller.projectId, userId: caller.userId },
    { level: 'project', projectId: caller.projectId },
  ];
  for (const scope of scopes) {
    const row = hostedRuntimeRow(packageId, installScopeKey(scope));
    if (row && row.scope.level !== 'platform' && installRowReaches(row, caller)) return row as ScopedRow;
  }
  return null;
}

/**
 * The values a loaded package's texts and offers are filled in with, for the
 * row that reaches this caller: every set value that fits its declaration (and,
 * for a plugin, the value floor), every default, and the NAMES of its secret
 * asks — never a secret. `null`: no row of the caller's holds them (another
 * member's, another agent's or project's row, a platform install, a source package).
 */
export async function readPackageRowConfig(caller: { userId: string; projectId: string; agentId?: string }, packageId: string): Promise<PackageRowConfig | null> {
  const row = rowForCaller(caller, packageId);
  if (!row) return null;
  const settings = await settingsOf(row);
  const stored = await storedOf(caller.projectId, row);
  const values: Record<string, unknown> = {};
  const defaults: Record<string, unknown> = {};
  for (const s of settings) {
    if (Object.hasOwn(stored, s.key) && fitsDeclaration(s, stored[s.key]) && passesFloor(row, stored[s.key])) values[s.key] = stored[s.key];
    if (Object.hasOwn(s, 'default')) defaults[s.key] = s.default;
  }
  const secretKeys = row.kind === 'declarative' ? (await rowAsks(resolveNeuralisHome().home, row)).filter((a) => a.secret).map((a) => a.key) : [];
  return { values, defaults, secretKeys };
}
