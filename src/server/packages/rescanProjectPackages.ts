/**
 * Shared host-side project-package governance — the SINGLE source of truth for
 * rescanning a project's packages, clearing its package caches, listing its
 * packages, pinning a package's trust and attaching a package's access feature.
 *
 * Two doors call each body:
 *   1. The host Next routes (cookie session): `POST /api/packages/rescan` and
 *      `/api/projects/:id/packages[/:package/{trust,access-feature}]`.
 *   2. The admin package's `hostPorts.packageMaintenance` methods — its
 *      dashboard buttons, the `manage-cache-and-rescan` skill, an agent's
 *      session and the CLI reach them through the admin routes.
 *
 * The FLOOR is `canManagePackages`, re-derived FRESH from the project store on
 * every call (never the ticket's cached `grantedFeatures`) — so every door
 * enforces IDENTICALLY (deny-by-default). A package the caller cannot reach at
 * write strength is refused exactly like an absent one (404, no existence
 * oracle). projectId resolution is each entrypoint's OWN concern; this module
 * keys on a plain `(userId, projectId)`.
 */

import { collectAllFeatures, frontmatterText } from '@neuralis/package-system';
import { parsePackageInstanceId, pendingAppCalls } from '@neuralis/package-system/contracts';
import { canReachPackageOwner } from './installedRoots';
import type { InviteLinkProvenance, PackageTrust, ProjectPackageRow } from '@neuralis/package-system/contracts';
import { getPackageRuntimeManager, type PackageLoadError } from './PackageRuntimeManager';
import {
  ensureProjectPackagesLoaded,
  listAllActivatedPackages,
  listDisabledPackageRows,
  packageOriginDevice,
  resetProjectPackageActivation,
  resolveProjectPackageInstance,
  resyncProjectPackages,
} from './projectPackages';
import { getCommunityPackageRegistry, getCommunityPackageRuntime } from './runtime';
import { loadReadHiddenView, loadVisibleDisabledPackageIds } from './packageReadFloor';
import { applyReadFloor, isManifestReadHidden } from '@neuralis/package-system/access';
import { BUILTIN_PACKAGE_IDS, hostedNames, isHostedName } from '../host/builtinSlots';
import { hostPackageReaches } from './packageRecords';
import { hostedCallerLevel, isHostedUnreached } from './packageVisibility';
import { getLogger } from '../logging/setup';
import { setPackageAccessFeature as storeAccessFeature, setPackageTrust as storeTrust } from '../store/ProjectStore';
import { writeAuditLog } from '../store/AuditStore';
import { canManagePackages, resolveProjectAccess, type ProjectAccessContext } from '../projects/access';

/** The kernel's identifier length (manifest ids, credential ids, surface ids). */
const SHOWN_TEXT_MAX = 128;

/** A manifest field nobody validated, as one capped line (`undefined` when empty). */
function shownManifestText(value: string | undefined): string | undefined {
  return frontmatterText(value)?.slice(0, SHOWN_TEXT_MAX);
}

/** Result of a successful {@link rescanProjectPackages} call (keystone-lattice parity). */
export type PackageRescanResult = {
  scanned: number;
  /** Per-package load failures (a bad `x-neuralis`, etc.) — surfaced, never silently dropped. */
  packageErrors?: PackageLoadError[];
};

/**
 * Thrown when the caller fails the FRESH `canManagePackages` floor. Carries a
 * stable `code` so both the host Next route (`instanceof`) and the admin package
 * route (duck-typed `code`, since admin cannot import host code) map it to 403.
 */
export class PackageManageForbiddenError extends Error {
  readonly code = 'package_manage_forbidden';
  constructor(message = 'Forbidden: package management permission required') {
    super(message);
    this.name = 'PackageManageForbiddenError';
  }
}

/**
 * Any other refusal of a package operation: a stable `code` and the HTTP
 * `status` each door answers with (a 404 for a package the caller cannot
 * reach, a 400 for a value the operation does not take).
 */
export class PackageOpRefusal extends Error {
  constructor(readonly status: 400 | 404 | 409, readonly code: string, message: string) {
    super(message);
    this.name = 'PackageOpRefusal';
  }
}

/** Re-derive `canManagePackages` FRESH from the project store (FIX-2 floor). */
export async function assertCanManagePackages(userId: string, projectId: string): Promise<ProjectAccessContext> {
  const access = await resolveProjectAccess(userId, projectId);
  if (!access || !canManagePackages(access)) {
    throw new PackageManageForbiddenError();
  }
  return access;
}

/** The call's provenance on an audit row — never an authority. */
export function auditVia(via: InviteLinkProvenance): Record<string, string> {
  if (via.interactive) return { via: 'person' };
  if (via.agentId) return { via: 'agent', agentId: via.agentId };
  return { via: via.agentRun ? 'agent' : 'cli' };
}

/**
 * A project package the caller may change: resolved from the host-stamped
 * records (never a caller path), and refused like an absent one when its
 * owning scope is out of the caller's WRITE reach.
 */
export async function reachablePackage(access: ProjectAccessContext, projectId: string, packageId: string) {
  const record = await resolveProjectPackageInstance(projectId, packageId);
  if (!record?.packageRoot || !canReachPackageOwner(record.packageId, record.ownerScope ?? { kind: 'project' }, access.session, 'write', record.ownerOrigin)) {
    throw new PackageOpRefusal(404, 'package_not_found', `Package "${packageId}" not found in this project.`);
  }
  return record;
}

/**
 * Rescan EVERY package scanner of a project — the `_packages/` drop-zone and
 * each source package folder — and re-sync the result into the runtime
 * (`resyncProjectPackages`, which also applies the trust overrides). Eager:
 * re-reads disk immediately. Returns `{ scanned, packageErrors? }`, `scanned`
 * summed over all scanners. Throws {@link PackageManageForbiddenError} on
 * access denial.
 */
export async function rescanProjectPackages(userId: string, projectId: string): Promise<PackageRescanResult> {
  await assertCanManagePackages(userId, projectId);
  const { scanned, errors } = await resyncProjectPackages(projectId);
  return {
    scanned,
    ...(errors.length > 0 ? { packageErrors: errors } : {}),
  };
}

/**
 * Clear a single project's in-memory package caches WITHOUT a disk reload — a
 * REAL, lighter, LAZY counterpart to {@link rescanProjectPackages}: it drops the
 * project's activation flag + each scanner's record cache (so the NEXT package
 * access re-scans disk from scratch) and invalidates the runtime snapshot (so the
 * next snapshot read recomputes). Distinct from rescan, which re-scans eagerly
 * right now. Throws {@link PackageManageForbiddenError} on access denial.
 */
export async function clearProjectPackageCaches(userId: string, projectId: string): Promise<void> {
  await assertCanManagePackages(userId, projectId);

  const manager = getPackageRuntimeManager();
  await manager.ensureInitialized();
  const affected = [...manager.getProjectPackageIds(projectId)];

  // Drop activation + scanner record caches → next access re-reads disk lazily.
  resetProjectPackageActivation(projectId);
  // Drop the runtime snapshot → next snapshot read recomputes from the registry.
  manager.invalidateRuntime('manual', affected.length > 0 ? affected : undefined);
}

/**
 * Every package of the project the caller's scope may READ — the `_packages/`
 * drop zone, each source package folder and the native packages (whose only
 * per-project setting is the access feature) — from what is loaded now: the
 * scanner records and the runtime's host-stamped definitions, no disk read.
 * A switched-off source's package folders list as `source-disabled` rows
 * (manifest name and version) for a caller who reads that source.
 */
export async function listProjectPackageRows(userId: string, projectId: string): Promise<ProjectPackageRow[]> {
  const access = await assertCanManagePackages(userId, projectId);
  await ensureProjectPackagesLoaded(projectId);
  const manager = getPackageRuntimeManager();
  const registry = getCommunityPackageRegistry();
  const loader = manager.getLoader();
  const trustOverrides = access.project.packageTrust ?? {};
  const featureOverrides = access.project.packageAccessFeature ?? {};
  const callApprovals = access.project.packageCallApprovals ?? {};
  const rows: ProjectPackageRow[] = [];
  // The read floor: a source package the caller cannot read is absent; one
  // whose `package.json` they cannot read lists under its folder name only.
  const readHidden = await loadReadHiddenView(access.session, projectId);
  const shownName = new Map<string, string>();
  if (readHidden.hiddenFileKeys.size > 0) {
    for (const pkg of applyReadFloor(getCommunityPackageRuntime().getSnapshot(), readHidden).packages) {
      if (isManifestReadHidden(readHidden, pkg.id)) shownName.set(pkg.id, pkg.name);
    }
  }
  const row = (id: string, trust: PackageTrust, slot: ProjectPackageRow['slot'], origin: string): ProjectPackageRow | null => {
    const registered = registry.getPackage(id);
    if (!registered) return null;
    // A hosted name lists the caller's own level: its version, description and gate; one no level reaches is no row.
    const level = hostedCallerLevel(id, { projectId, userId: access.session.userId, agentId: access.session.agentId }, registered);
    if (isHostedUnreached(level)) return null;
    const definition = level?.definition ?? registered;
    const status = loader.getStatus(id);
    const override = featureOverrides[id];
    const folderName = shownName.get(id);
    const manifestFeature = folderName ? undefined : definition.requires?.accessFeature;
    return {
      id,
      name: folderName ?? (definition.name || id),
      ...(definition.displayName && !folderName ? { displayName: definition.displayName } : {}),
      ...(definition.version && !folderName ? { version: definition.version } : {}),
      ...(definition.description && !folderName ? { description: definition.description } : {}),
      slot,
      origin,
      trust,
      ...(trustOverrides[id] ? { trustOverride: trustOverrides[id] } : {}),
      ...(definition.runtime?.type && !folderName ? { runtime: definition.runtime.type } : {}),
      status: !status ? 'loading' : status.status === 'partial' ? 'partial' : status.status === 'error' ? 'error' : 'loaded',
      ...(status?.status === 'partial' ? { partialReason: status.reason ?? 'runtime-unavailable' } : {}),
      ownerScope: manager.getPackageOwnerScope(projectId, id) ?? { kind: 'project' },
      ...(override ? { accessFeature: { feature: override, source: 'override' as const } } : manifestFeature ? { accessFeature: { feature: manifestFeature, source: 'manifest' as const } } : {}),
      // A runner row's waiting calls are its level's (below).
      ...(folderName || trust === 'confined' ? {} : trust === 'trusted'
        ? { pendingCalls: pendingAppCalls(definition.app?.calls, callApprovals[id]) }
        // Below trusted the load stripped the list: its declared one is what trusting approves.
        : status?.declaredAppCalls ? { pendingCalls: status.declaredAppCalls } : {}),
    };
  };
  for (const info of listAllActivatedPackages(projectId)) {
    if (info.sourceDisabled) continue; // listed below, behind the source's own read
    const ownerScope = manager.getPackageOwnerScope(projectId, info.packageId) ?? { kind: 'project' as const };
    // A member's or another agent's package is absent, never marked, for a caller outside that scope.
    if (!canReachPackageOwner(info.packageId, ownerScope, access.session, 'read', manager.getPackageOwnerOrigin(projectId, info.packageId))) continue;
    if (readHidden.hiddenPackageIds.has(info.packageId)) continue;
    // A source's package names its source URI; an installed one is the managed copy (`native`), named by the origin it was installed from.
    const instance = parsePackageInstanceId(info.packageId);
    const sourceUri = instance?.kind === 'source' ? instance.originUri : undefined;
    const origin = instance?.kind === 'installed' ? instance.origin : sourceUri ?? info.packageId;
    const definition = registry.getPackage(info.packageId);
    const built = row(info.packageId, definition?.access?.trust === 'trusted' ? 'trusted' : 'untrusted', instance?.kind === 'installed' ? 'native' : sourceUri?.startsWith('packages://') ? 'project' : 'source', origin);
    if (!built) continue;
    const device = sourceUri !== undefined && built.slot === 'source' ? packageOriginDevice(projectId, sourceUri) : undefined;
    if (device) built.device = device;
    if (sourceUri !== undefined && built.slot === 'source' && manager.getPackageOwnerOrigin(projectId, info.packageId)?.plane === 'connector') built.connectorSource = sourceUri.slice(0, sourceUri.indexOf('://'));
    const grants = ownerScope.kind === 'project' && !shownName.has(info.packageId) ? definition?.requires?.defaultRoleGrants : undefined;
    rows.push(grants && Object.keys(grants).length > 0 ? { ...built, defaultRoleGrants: grants } : built);
  }
  // A switched-off source's folders: shown only where this session reads the
  // source at source level AND the folder's manifest on the path axis —
  // brain-core's answers, never the row's scope (fail closed).
  const listed = listDisabledPackageRows(projectId);
  const visible = await loadVisibleDisabledPackageIds(access.session, projectId, listed);
  for (const pkg of listed) {
    if (!visible.has(pkg.packageId)) continue;
    const override = trustOverrides[pkg.packageId];
    // An unloaded manifest's own words: one line, capped like an identifier.
    const version = shownManifestText(pkg.version);
    rows.push({
      id: pkg.packageId,
      name: shownManifestText(pkg.name) ?? pkg.packageId,
      ...(version ? { version } : {}),
      slot: pkg.originUri.startsWith('packages://') ? 'project' : 'source',
      origin: pkg.originUri,
      trust: override ?? 'untrusted',
      ...(override ? { trustOverride: override } : {}),
      status: 'source-disabled',
      ownerScope: pkg.ownerScope,
    });
  }
  for (const id of BUILTIN_PACKAGE_IDS) {
    // A host package whose code rows do not reach this caller is not listed —
    // another member's own row stays theirs.
    if (!hostPackageReaches(id, { projectId, userId: access.session.userId, agentId: access.session.agentId })) continue;
    const built = row(id, 'native', 'native', id);
    if (built) rows.push(built);
  }
  // A code package of a project, user or agent, where its rows reach this caller;
  // a level an agent's run approved lists what its frames still wait for, under the id that approves it.
  const { hostedApprovalLevels } = await import('./packageCallApprovals');
  for (const id of hostedNames()) {
    const built = row(id, 'confined', 'native', id);
    if (!built) continue;
    const levels = hostedApprovalLevels(projectId, access.session.userId, id, callApprovals);
    const project = levels.find((level) => level.id === id);
    if (hostPackageReaches(id, { projectId, userId: access.session.userId, agentId: access.session.agentId })) rows.push(project ? { ...built, pendingCalls: project.pendingCalls } : built);
    for (const level of levels) if (level !== project) rows.push({ ...built, ...level });
  }
  return rows;
}

/**
 * Pin a project package's trust (`trusted` / `untrusted`) or clear the pin
 * (`null`), then reload it so the runtime runs it at the new level. The pin
 * lives in the platform zone (`ProjectRecord.packageTrust`), out of any
 * agent's `fs_write` reach.
 */
export async function setProjectPackageTrust(
  userId: string,
  projectId: string,
  packageId: string,
  trust: unknown,
  via: InviteLinkProvenance,
): Promise<{ trust: 'trusted' | 'untrusted' | null; reloadFailed?: true }> {
  const access = await assertCanManagePackages(userId, projectId);
  if (trust !== 'trusted' && trust !== 'untrusted' && trust !== null) {
    throw new PackageOpRefusal(400, 'invalid_trust', 'Trust is "trusted", "untrusted" or null (clear the pin).');
  }
  const record = await reachablePackage(access, projectId, packageId);
  // `confined` is stamped by the host on a runner-hosted row; a project pin
  // must never restamp it. Read wide until the kernel names the class.
  const stamped: string | undefined = record.definition.access?.trust;
  if (stamped === 'native' || stamped === 'confined') {
    throw new PackageOpRefusal(400, 'native_trust_locked', 'A native or confined package\'s trust cannot change.');
  }
  if (!await storeTrust(projectId, record.packageId, trust)) throw new Error('Failed to persist trust');
  await writeAuditLog({
    userId,
    action: 'package.trust.change',
    target: `${projectId}/${record.packageId}`,
    details: { trust, packageId: record.packageId, ...auditVia(via) },
  });
  try {
    await getPackageRuntimeManager().reloadProjectPackage(projectId, record.packageId);
    return { trust };
  } catch (err) {
    getLogger().child('package-trust').warn('Package reload after trust change failed', {
      projectId, packageId: record.packageId, error: err instanceof Error ? err.message : String(err),
    });
    return { trust, reloadFailed: true };
  }
}

/**
 * Attach a feature a caller needs to see a package (restrict-only — it never
 * grants access), or clear it (`null` / empty). Keyed by the exact runtime id
 * both readers use, so it applies with no reload. The package must exist and
 * sit in the caller's write reach: a native package of this host, or a
 * project package of a scope the caller may change. A set names a grantable
 * feature (one some package declares, or an override already in use).
 */
export async function setProjectPackageAccessFeature(
  userId: string,
  projectId: string,
  packageId: string,
  featureId: unknown,
  via: InviteLinkProvenance,
): Promise<{ featureId: string | null }> {
  const access = await assertCanManagePackages(userId, projectId);
  if (featureId !== null && typeof featureId !== 'string') {
    throw new PackageOpRefusal(400, 'invalid_feature', 'The feature is a non-empty string, or null to clear it.');
  }
  const feature = typeof featureId === 'string' && featureId.trim().length > 0 ? featureId.trim() : null;
  if (!BUILTIN_PACKAGE_IDS.has(packageId) && !isHostedName(packageId)) await reachablePackage(access, projectId, packageId);
  else if (!hostPackageReaches(packageId, { projectId, userId: access.session.userId, agentId: access.session.agentId })) {
    // The same answer as a package this project does not have.
    throw new PackageOpRefusal(404, 'package_not_found', `Package "${packageId}" not found in this project.`);
  }
  if (feature !== null) {
    const grantable = new Set(collectAllFeatures(getCommunityPackageRegistry().listPackages()));
    for (const existing of Object.values(access.project.packageAccessFeature ?? {})) grantable.add(existing);
    if (!grantable.has(feature)) {
      throw new PackageOpRefusal(400, 'unknown_feature', `Unknown feature id: ${feature}. Declare it (providesFeatures / accessFeature) or pick an existing feature.`);
    }
  }
  if (!await storeAccessFeature(projectId, packageId, feature)) throw new Error('Failed to persist the access feature');
  await writeAuditLog({
    userId,
    action: 'package.access_feature.change',
    target: `${projectId}/${packageId}`,
    details: { featureId: feature, packageId, ...auditVia(via) },
  });
  return { featureId: feature };
}
