/**
 * A builtin the operator ADDS or REMOVES after projects exist moves their role
 * grants with it — and the pure grant computations every package grant rides.
 *
 * An approved `neuralis package install|remove` of a code package changes
 * what the host loads in-process (the trust act) and records the change in `<appRoot>/config/builtin-removals.json`
 * (`builtinGrantChangesRecord.ts`, written by the operator CLI and by the
 * runtime install transaction, read once per boot), which holds two lists:
 *
 * - `removals[]` — written BEFORE the package leaves the image: which of its
 *   provided features its manifest grants roles by default (`defaultRoleGrants`).
 *   At the next boot the manifest is gone, so the record is the only place the
 *   set survives. For every record whose package is still absent, each
 *   project's roles lose exactly the recorded features no builtin or loaded
 *   package still provides — through `revokeGrantsPatch`, the same computation a
 *   project package's uninstall runs (an apex role is never stripped, the
 *   `appliedPackageGrants` marker is cleared). A record whose package is back in
 *   the deps is dropped unapplied: re-adding it is the operator's later word.
 * - `additions[]` — `{ packageId, addedAt }`. Manifest `defaultRoleGrants` of a
 *   builtin otherwise reach a project only at its CREATION; an added builtin's
 *   grants are applied to every project it reaches (archived included) ONCE, read off the
 *   manifest the boot already holds, through `applyGrantsPatch` with the builtin
 *   floor (`canReceiveBuiltinGrant`) and the merge-once marker. An addition
 *   whose package is NOT a builtin at this boot (an approval recorded it for the
 *   image build, the image is not rebuilt yet) is KEPT and applied at the first
 *   boot that has it; only an approved removal of that package clears it.
 *
 * Data, config values and credentials stay on removal: they are user data, and
 * the removal request's summary names them (`stays`).
 *
 * Cost: two reads per boot (the removal proof before the runtime boots, the
 * reconcile after) of a file bounded by the pending install/remove count — ENOENT
 * when none; one project list and one producer write per project per applied record, once.
 */

import { parsePackageInstanceId } from '@neuralis/package-system/contracts';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { BUILTIN_GRANT_CHANGES_FILE, parseGrantChangeRecords, type BuiltinAdditionRecord } from './builtinGrantChangesRecord';
import { join } from 'node:path';
import { providedFeatureIds } from '@neuralis/package-system';
import type { PackageDefinition } from '@neuralis/package-system/contracts';
import { BUILTIN_ROLE_PRIORITY, isPlatformTierFeature, rolePriority } from '@neuralis/package-system/access';
import { canReceiveBuiltinGrant } from '../projects/access';
import { hostPackageReaches } from './packageRecords';
import type { ProjectRecordPatch } from '../store/ProjectStore';
import type { ProjectRecord, RoleDefinition } from '../store/projectTypes';

/**
 * The id-ownership floor of a NON-builtin grant: a project package may grant
 * only feature ids it alone owns. Refused: every id a native package provides
 * or gates on (`nativeFeatures` = `getNativeFeatures()` — the host's builtins
 * and the operator-installed packages, `providesFeatures` and `accessFeature`
 * alike), and every `platform.*` id, whoever declares it. Restrict-only: it
 * refuses a WRITE onto a role and decides no access (`hasFeature` stays the one
 * access predicate). The package itself still loads — only the grant fails.
 */
export function nonBuiltinGrantRefusal(nativeFeatures: ReadonlySet<string>): (featureId: string) => boolean {
  return (featureId) => nativeFeatures.has(featureId) || isPlatformTierFeature(featureId);
}

/** What one apply computes: the patch for `updateProject`, and per role the ids the origin's refusal held back. */
export type GrantsApplyResult = { patch: ProjectRecordPatch | null; refused: Record<string, string[]> };

/**
 * The grant-APPLY computation, as a pure function of the project record.
 *
 * Pure on purpose: it runs INSIDE `updateProject`'s producer, so it must see the
 * record as it is on disk at write time, and being pure is what lets the
 * merge-once + floor rules be pinned without the `globalThis` manager singleton.
 *
 * `canReceive` is the floor of the grant's ORIGIN — `canReceivePackageGrant` for
 * a project package (never `admin` or stronger), `canReceiveBuiltinGrant` for a
 * host-assigned builtin (never apex) — and `refuseFeature` its id floor —
 * `nonBuiltinGrantRefusal` for a project package, nothing for a builtin. Both
 * required, so no caller inherits a floor it did not choose. A refused id is
 * reported per role and never written; a claim an EARLIER version of the same
 * package already recorded on it stays recorded (provenance, not a grant).
 *
 * `patch` is `null` when this package version's grants are already recorded (the
 * merge-once guard, which preserves an admin's manual revoke). Otherwise the
 * provenance marker is ALWAYS part of the patch — even when no feature was
 * added — so the guard fires on the next boot.
 */
export function applyGrantsPatch(
  project: ProjectRecord,
  packageId: string,
  version: string,
  grants: Record<string, string[]>,
  providedFeatures: ReadonlySet<string>,
  canReceive: (roleName: string, role: RoleDefinition) => boolean,
  refuseFeature: (featureId: string) => boolean,
): GrantsApplyResult {
  const refused: Record<string, string[]> = {};
  if (project.appliedPackageGrants?.[packageId] === version) return { patch: null, refused };

  let updated = false;
  const added: Record<string, string[]> = {};
  const roles = { ...project.roles };
  for (const [roleName, features] of Object.entries(grants)) {
    const role = roles[roleName];
    if (!role || !canReceive(roleName, role)) continue;
    const existing = new Set(role.grantedFeatures);
    const packageOrigin = new Set(Object.values(project.packageGrantFeatures ?? {}).flatMap((claims) => claims[roleName] ?? []));
    let roleChanged = false;
    for (const feature of features) {
      if (feature === '*' || !providedFeatures.has(feature)) continue;
      if (refuseFeature(feature)) {
        (refused[roleName] ??= []).push(feature);
        if (project.packageGrantFeatures?.[packageId]?.[roleName]?.includes(feature)) (added[roleName] ??= []).push(feature);
        continue;
      }
      if (existing.has(feature) && packageOrigin.has(feature)) (added[roleName] ??= []).push(feature);
      if (!existing.has(feature)) {
        existing.add(feature);
        (added[roleName] ??= []).push(feature);
        roleChanged = true;
      }
    }
    if (roleChanged) {
      roles[roleName] = { ...role, grantedFeatures: [...existing] };
      updated = true;
    }
  }

  return {
    patch: {
      ...(updated ? { roles } : {}),
      appliedPackageGrants: { ...project.appliedPackageGrants, [packageId]: version },
      ...(parsePackageInstanceId(packageId) ? { packageGrantFeatures: { ...project.packageGrantFeatures, [packageId]: added } } : {}),
    },
    refused,
  };
}

/**
 * The grant-REVOKE computation, as a pure function of the project record.
 *
 * `revoke` is the already-resolved set of features no OTHER loaded package
 * still provides — loader state, so it stays outside. Returns `null` when there
 * is nothing to write (no role lost a feature AND there was no marker), which
 * is what keeps an uninstall of an already-clean package from touching the
 * record at all.
 */
export function revokeGrantsPatch(
  project: ProjectRecord,
  packageId: string,
  revoke: ReadonlySet<string>,
): ProjectRecordPatch | null {
  let updated = false;
  const roles = { ...project.roles };
  for (const [roleName, role] of Object.entries(roles)) {
    if (role.grantedFeatures.includes('*')) continue;
    // S1 — never strip an APEX role. This is the one uninstall-triggered
    // writer that reaches `roles.grantedFeatures` without the role-map write
    // floor (it runs as the system, from a package lifecycle, not a caller),
    // and the S1 heal deliberately repairs only the seeded owner key — so an
    // apex role carrying an ENUMERATED list could be emptied here with no
    // path back. Keyed on resolved PRIORITY, mirroring the migration's own
    // apex skip (P4), so it is name-free and covers a custom priority-1 role.
    if (rolePriority(roleName, role.priority) <= BUILTIN_ROLE_PRIORITY.owner) continue;
    const owned = parsePackageInstanceId(packageId) ? new Set(project.packageGrantFeatures?.[packageId]?.[roleName] ?? []) : revoke;
    const siblingClaims = new Set(Object.entries(project.packageGrantFeatures ?? {}).filter(([id]) => id !== packageId).flatMap(([, claims]) => claims[roleName] ?? []));
    const next = role.grantedFeatures.filter((f) => !(revoke.has(f) && owned.has(f) && !siblingClaims.has(f)));
    if (next.length !== role.grantedFeatures.length) {
      roles[roleName] = { ...role, grantedFeatures: next };
      updated = true;
    }
  }

  const appliedPackageGrants = { ...project.appliedPackageGrants };
  const hadMarker = packageId in appliedPackageGrants;
  delete appliedPackageGrants[packageId];

  const packageGrantFeatures = { ...project.packageGrantFeatures };
  const hadFeatures = packageId in packageGrantFeatures;
  delete packageGrantFeatures[packageId];
  if (!updated && !hadMarker && !hadFeatures) return null;
  return { ...(updated ? { roles } : {}), appliedPackageGrants, ...(hadFeatures ? { packageGrantFeatures } : {}) };
}

export { BUILTIN_GRANT_CHANGES_FILE };
export type { BuiltinAdditionRecord, BuiltinRemovalRecord } from './builtinGrantChangesRecord';

type Deps = {
  appRoot: string;
  /** The builtin ids discovered at THIS boot. */
  builtinIds: ReadonlySet<string>;
  /**
   * Every definition whose features count as still provided: each builtin
   * discovered at this boot (a refused one included — it is still a
   * dependency) and every package the loader holds. An addition's grants are
   * read off the first entry with its id (the builtin's manifest).
   */
  providers: readonly Pick<PackageDefinition, 'id' | 'version' | 'requires'>[];
  listProjectIds: () => Promise<string[]>;
  /**
   * Whether the added package reaches a project (`hostPackageReaches`): a code
   * package installed for some projects grants its roles in those alone.
   * Defaults to the host's own answer; a test injects its own.
   */
  reaches?: (packageId: string, projectId: string) => boolean;
  updateProject: (id: string, producer: (current: ProjectRecord) => ProjectRecordPatch | null) => Promise<unknown>;
  logger: { info: (msg: string, meta?: Record<string, unknown>) => void; warn: (msg: string, meta?: Record<string, unknown>) => void };
};

/**
 * The removal PROOF the runtime prunes per-agent overrides by: the ids of the
 * `removals[]` records this boot applies (package still absent from the deps).
 * Read before the runtime boots, because `reconcileBuiltinGrantChanges` drops
 * the record after it applies it. No record, or an unreadable one, proves nothing.
 */
export async function readBuiltinRemovalProof(appRoot: string, builtinIds: ReadonlySet<string>): Promise<string[]> {
  let text: string;
  try {
    text = await readFile(join(appRoot, BUILTIN_GRANT_CHANGES_FILE), 'utf-8');
  } catch {
    return [];
  }
  try {
    return [...new Set(parseGrantChangeRecords(text).removals.map((r) => r.packageId).filter((id) => !builtinIds.has(id)))];
  } catch {
    return [];
  }
}

export async function reconcileBuiltinGrantChanges(deps: Deps): Promise<void> {
  const reaches = deps.reaches ?? ((packageId: string, projectId: string) => hostPackageReaches(packageId, { projectId }));
  const file = join(deps.appRoot, BUILTIN_GRANT_CHANGES_FILE);
  let records: ReturnType<typeof parseGrantChangeRecords>;
  try {
    records = parseGrantChangeRecords(await readFile(file, 'utf-8'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    deps.logger.warn('builtin grant-change record unreadable — no grant moved', {
      error: err instanceof Error ? err.message : String(err),
    });
    return;
  }
  const { removals, additions } = records;

  const stillProvided = new Set<string>();
  for (const def of deps.providers) for (const f of providedFeatureIds(def.requires?.providesFeatures)) stillProvided.add(f);

  const needsProjects =
    removals.some((r) => !deps.builtinIds.has(r.packageId)) || additions.some((a) => deps.builtinIds.has(a.packageId));
  const projectIds = needsProjects ? await deps.listProjectIds() : [];

  for (const record of removals) {
    if (deps.builtinIds.has(record.packageId)) {
      deps.logger.info('builtin removal record dropped — the package is a dependency again', { packageId: record.packageId });
      continue;
    }
    const revoke = new Set(record.features.filter((f) => !stillProvided.has(f)));
    for (const projectId of projectIds) {
      await deps.updateProject(projectId, (current) => revokeGrantsPatch(current, record.packageId, revoke));
    }
    deps.logger.info('removed builtin: role grants revoked', {
      packageId: record.packageId,
      revoked: [...revoke],
      keptBecauseStillProvided: record.features.filter((f) => stillProvided.has(f)),
      projects: projectIds.length,
    });
  }

  const pending: BuiltinAdditionRecord[] = [];
  for (const record of additions) {
    if (!deps.builtinIds.has(record.packageId)) {
      pending.push(record);
      deps.logger.info('builtin addition record kept — the package is not in this image yet', { packageId: record.packageId });
      continue;
    }
    // A builtin's `id` is its dep name, stamped by `readBuiltinManifests` (bootstrap.ts).
    const manifest = deps.providers.find((def) => def.id === record.packageId);
    const grants = manifest?.requires?.defaultRoleGrants ?? {};
    const provided = new Set(providedFeatureIds(manifest?.requires?.providesFeatures));
    const version = manifest?.version ?? '0.0.0';
    const reached = projectIds.filter((projectId) => reaches(record.packageId, projectId));
    if (Object.keys(grants).length > 0) {
      for (const projectId of reached) {
        // A host-assigned builtin owns its ids: no id refusal on this origin.
        await deps.updateProject(projectId, (current) =>
          applyGrantsPatch(current, record.packageId, version, grants, provided, canReceiveBuiltinGrant, () => false).patch,
        );
      }
    }
    deps.logger.info('added builtin: default role grants applied', {
      packageId: record.packageId,
      roles: Object.keys(grants),
      projects: Object.keys(grants).length > 0 ? reached.length : 0,
    });
  }

  // Nothing applied ⇒ the file stays byte-for-byte. Otherwise the survivors
  // (pending additions) are written back, or the file goes. A crash before
  // this replays the applied records at the next boot, which is harmless: a
  // revocation already applied computes no patch, and an applied addition
  // meets its own marker.
  if (pending.length > 0 && pending.length === removals.length + additions.length) return;
  if (pending.length === 0) {
    await rm(file, { force: true });
    return;
  }
  const text = `${JSON.stringify({ removals: [], additions: pending }, null, 2)}\n`;
  await writeFile(`${file}.tmp`, text, 'utf-8');
  await rename(`${file}.tmp`, file);
}
