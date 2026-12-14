/**
 * Project approvals of a package's `app.calls[]` — the native routes its
 * iframe app may call through the app bridge (`appCall.ts` reads them).
 *
 * An approval stores the list the manager was SHOWN, never whatever the
 * package declares at write time: both writes carry `calls` (the list the row
 * displayed; `[]` when it displayed none), and the reloaded declared list must
 * equal it (`sameAppCalls`, order-insensitive). A list that changed between
 * the listing and the click approves nothing and answers `409 calls_changed`;
 * the manager reviews the new list. The floor, the reach and the audit
 * provenance are the governance module's (`rescanProjectPackages.ts`).
 *
 * A package runner's row is approved per LEVEL: the bare name names its
 * project row, the row's id (`<name>@<origin>?project=…&scope=user|agent…`)
 * a user or agent row, and the approval is stored under that row's id — the
 * key of its config too, so removing the row drops both. Only a row an
 * agent's run approved consults it (`packageAppCall.ts`); a user or agent
 * row is its owner's alone, and a row whose audience leaves the caller out
 * answers like an unknown one.
 */

import { appCallEntryErrors, approvedByPerson, installRowReaches, installScopeKey, pendingAppCalls, sameAppCalls } from '@neuralis/package-system/contracts';
import type { InstallRecord, InstallScope, InviteLinkProvenance, PackageAppCall, SourceScope } from '@neuralis/package-system/contracts';
import { getCommunityPackageRegistry } from './runtime';
import { assertCanManagePackages, auditVia, PackageOpRefusal, reachablePackage, setProjectPackageTrust } from './rescanProjectPackages';
import { hostedRowsIn, hostedRuntimeRow, isHostedName, runtimeRowTree } from '../host/builtinSlots';
import { hostedRowId, hostedRowManifest } from './install/hostPlatformPackages';
import { instanceScopeOf } from './install/installIdentity';
import { setPackageCallApprovals } from '../store/ProjectStore';
import { writeAuditLog } from '../store/AuditStore';

/** The `calls` a write carries: absent = the manager was shown none. */
function shownCalls(value: unknown): PackageAppCall[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((entry) => appCallEntryErrors(entry).length > 0)) {
    throw new PackageOpRefusal(400, 'invalid_calls', '"calls" is the list of {package, methods, path} entries the package row showed.');
  }
  return value as PackageAppCall[];
}

type ScopedRow = InstallRecord & { scope: Exclude<InstallScope, { level: 'platform' }> };

/**
 * The runner row `id` names in this project, as `userId` reaches it: the bare
 * name is the project row, a row id that row; a user or agent row only for
 * its owner, and only where its audience holds them. `undefined`: `id` names
 * no runner package; `null`: no such row for this caller.
 */
function hostedRowFor(projectId: string, userId: string, id: string): ScopedRow | null | undefined {
  const name = isHostedName(id) ? id : hostedNameOf(id);
  if (name === undefined) return undefined;
  const row = hostedRowsIn(name, projectId).find((r) => (name === id ? r.scope.level === 'project' : hostedRowId(r as ScopedRow) === id)) as ScopedRow | undefined;
  if (!row || (row.scope.level !== 'project' && row.scope.userId !== userId)) return null;
  return installRowReaches(row, { projectId, userId, ...(row.scope.level === 'agent' ? { agentId: row.scope.agentId } : {}) }) ? row : null;
}

/** The name a row id (`<name>@<origin>?…`) carries, when the runners host it now. */
function hostedNameOf(id: string): string | undefined {
  const at = id.indexOf('@', 1);
  const name = at > 0 && id.includes('?') ? id.slice(0, at) : '';
  return name && isHostedName(name) ? name : undefined;
}

/** The level's declared `app.calls[]`, read from its stored tree as DATA (the list its frames are judged by). */
function declaredOf(row: ScopedRow): PackageAppCall[] {
  const tree = runtimeRowTree(row);
  return (tree ? hostedRowManifest(tree)?.app?.calls : undefined) ?? [];
}

/**
 * The approval key of hosted `name` at `scopeKey` — its row id — for the
 * frame bridge; `undefined` when no such row runs.
 */
export function hostedApprovalKey(name: string, scopeKey: string): string | undefined {
  const row = hostedRuntimeRow(name, scopeKey);
  return row && row.scope.level !== 'platform' ? hostedRowId(row as ScopedRow) : undefined;
}

/**
 * The levels of hosted `name` whose calls this person approves — an agent's
 * run approved them, so their frames call only what the project approved —
 * each with the id that names it and what still waits. One manifest read per
 * such level.
 */
export function hostedApprovalLevels(
  projectId: string,
  userId: string,
  name: string,
  approvals: Readonly<Record<string, PackageAppCall[]>>,
): Array<{ id: string; ownerScope: SourceScope; pendingCalls: PackageAppCall[] }> {
  return hostedRowsIn(name, projectId).flatMap((candidate) => {
    const id = candidate.scope.level === 'project' ? name : hostedRowId(candidate as ScopedRow);
    const row = hostedRowFor(projectId, userId, id);
    if (!row || approvedByPerson(row.installedBy)) return [];
    return [{ id, ownerScope: instanceScopeOf(row.scope), pendingCalls: pendingAppCalls(declaredOf(row), approvals[hostedRowId(row)]) }];
  });
}

/**
 * Approve `declared` when `shown` is what its row displays now — the whole
 * declared list for a trust click, the not-yet-approved entries
 * (`pendingAppCalls`) for a grown list — under `key`, with its own audit row;
 * else nothing.
 */
async function approveShown(
  userId: string,
  projectId: string,
  key: string,
  declared: PackageAppCall[],
  shown: PackageAppCall[],
  approvedBefore: PackageAppCall[] | null,
  via: InviteLinkProvenance,
): Promise<PackageAppCall[]> {
  if (!sameAppCalls(shown, approvedBefore ? pendingAppCalls(declared, approvedBefore) : declared)) {
    throw new PackageOpRefusal(409, 'calls_changed', 'The package\'s call list changed since it was shown; review it again.');
  }
  if (declared.length === 0) return [];
  if (!await setPackageCallApprovals(projectId, key, declared)) throw new Error('Failed to persist call approvals');
  await writeAuditLog({
    userId,
    action: 'package.calls.approve',
    target: `${projectId}/${key}`,
    details: { packageId: key, calls: declared.length, ...auditVia(via) },
  });
  return declared;
}

/**
 * Set a package's trust (`setProjectPackageTrust`) and, when it is now
 * trusted, approve the list the manager was shown. The trust is set either
 * way: a changed list leaves the package trusted with the approvals it had,
 * so its row asks for a review, and the write answers `409 calls_changed`.
 * Any other trust clears the package's approvals, so a later trust starts
 * from none. A runner row's trust is the host's: `null` or `untrusted` clears
 * that level's approvals (the revoke), `trusted` is refused.
 */
export async function setProjectPackageTrustWithCalls(
  userId: string,
  projectId: string,
  packageId: string,
  trust: unknown,
  calls: unknown,
  via: InviteLinkProvenance,
): Promise<{ trust: 'trusted' | 'untrusted' | null; reloadFailed?: true }> {
  const shown = shownCalls(calls);
  const hosted = hostedRowFor(projectId, userId, packageId);
  if (hosted !== undefined) {
    await assertCanManagePackages(userId, projectId);
    if (!hosted) throw new PackageOpRefusal(404, 'package_not_found', `Package "${packageId}" not found in this project.`);
    if (trust !== null && trust !== 'untrusted') throw new PackageOpRefusal(400, 'native_trust_locked', 'A package runner\'s trust cannot change; null or "untrusted" clears its approved calls.');
    const key = hostedRowId(hosted);
    if (!await setPackageCallApprovals(projectId, key, null)) throw new Error('Failed to clear call approvals');
    await writeAuditLog({ userId, action: 'package.trust.change', target: `${projectId}/${key}`, details: { trust, packageId: key, ...auditVia(via) } });
    return { trust };
  }
  const result = await setProjectPackageTrust(userId, projectId, packageId, trust, via);
  if (result.trust !== 'trusted') {
    if (!await setPackageCallApprovals(projectId, packageId, null)) throw new Error('Failed to clear call approvals');
  } else if (!result.reloadFailed) {
    await approveShown(userId, projectId, packageId, getCommunityPackageRegistry().getPackage(packageId)?.app?.calls ?? [], shown, null, via);
  }
  return result;
}

/**
 * Approve a trusted package's list after it grew past what the trust click
 * approved — exactly the list the manager was shown. Same floor and reach as
 * a trust change. A runner row's level is approved from its own declared
 * list, under its row id.
 */
export async function approveProjectPackageCalls(
  userId: string,
  projectId: string,
  packageId: string,
  calls: unknown,
  via: InviteLinkProvenance,
): Promise<{ approved: PackageAppCall[] }> {
  const access = await assertCanManagePackages(userId, projectId);
  const shown = shownCalls(calls);
  const hosted = hostedRowFor(projectId, userId, packageId);
  if (hosted === null) throw new PackageOpRefusal(404, 'package_not_found', `Package "${packageId}" not found in this project.`);
  if (hosted) {
    const key = hostedRowId(hosted);
    return { approved: await approveShown(userId, projectId, key, declaredOf(hosted), shown, access.project.packageCallApprovals?.[key] ?? [], via) };
  }
  const record = await reachablePackage(access, projectId, packageId);
  const trust = record.definition.access?.trust;
  if (trust === 'native') throw new PackageOpRefusal(400, 'native_trust_locked', 'A native package declares no app calls.');
  if (trust !== 'trusted') throw new PackageOpRefusal(400, 'package_not_trusted', 'Only a trusted package\'s app calls can be approved.');
  const approvedBefore = access.project.packageCallApprovals?.[record.packageId] ?? [];
  const declared = getCommunityPackageRegistry().getPackage(record.packageId)?.app?.calls ?? [];
  return { approved: await approveShown(userId, projectId, record.packageId, declared, shown, approvedBefore, via) };
}
