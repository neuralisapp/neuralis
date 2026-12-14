/**
 * Community package dispatch helpers: a loaded package's definition and
 * runtime queries, and the package-runtime commands, for the community host.
 * The project's package list is `GET /api/projects/:id/packages` (the shared
 * governance body), not a query here.
 */

import type {
  PackageCommandRequest,
  PackageCommandResponse,
  PackageQueryRequest,
  PackageQueryResponse,
} from '@neuralis/package-system';
import { getPackageRuntimeManager } from './PackageRuntimeManager';
import { hostedCallerLevel, isHostedUnreached } from './packageVisibility';

/**
 * The ONE answer for a package id the registry does not hold — and for one it
 * holds but the caller cannot address (the routes call these for a hidden id),
 * so the two are indistinguishable: same body, no side effect.
 */
export function unheldPackageQuery(packageId: string): PackageQueryResponse {
  return { success: false, error: `Package not found: ${packageId}` };
}

/** {@link unheldPackageQuery} for the command lane: the two fallback operations name the package; any other operation has no handler. */
export function unheldPackageCommand(packageId: string, operation: string): PackageCommandResponse {
  return operation === 'runtime.invalidate' || operation === 'package.reload'
    ? { success: false, error: `Package not found: ${packageId}` }
    : { success: false, error: `No command handler for ${packageId}:${operation}` };
}

export async function handleDefaultCommunityPackageQuery(
  request: PackageQueryRequest,
): Promise<PackageQueryResponse | undefined> {
  // The kernel is reference-only: it answers no query of its own.
  if (request.packageId === '@neuralis/package-system') return undefined;

  const runtimeManager = getPackageRuntimeManager();
  const registry = runtimeManager.getRegistry();
  const runtime = runtimeManager.getRuntime();
  const registered = registry.getPackage(request.packageId);
  if (!registered) return unheldPackageQuery(request.packageId);
  // A hosted name answers at the caller's own level; one no level reaches is not held.
  const level = hostedCallerLevel(request.packageId, request.context, registered);
  if (isHostedUnreached(level)) return unheldPackageQuery(request.packageId);
  const definition = level?.definition ?? registered;

  switch (request.operation) {
    case 'definition.identity':
      return {
        success: true,
        data: {
          id: definition.id,
          name: definition.name,
          version: definition.version,
          description: definition.description,
          authors: definition.authors,
          tags: definition.tags,
        },
      };
    case 'definition.get':
      return { success: true, data: definition };
    case 'runtime.get':
      return {
        success: true,
        data:
          level?.rows.package
          ?? runtime
            .getSnapshot()
            .packages.find((entry) => entry.id === request.packageId) ?? null,
      };
    default:
      return undefined;
  }
}

export async function handleDefaultCommunityPackageCommand(
  request: PackageCommandRequest,
): Promise<PackageCommandResponse | undefined> {
  const runtimeManager = getPackageRuntimeManager();
  const registry = runtimeManager.getRegistry();

  switch (request.operation) {
    case 'runtime.invalidate':
      if (!registry.hasPackage(request.packageId)) return unheldPackageCommand(request.packageId, request.operation);
      runtimeManager.invalidateRuntime('manual', [request.packageId]);
      return {
        success: true,
        data: {
          packageId: request.packageId,
          revision: runtimeManager.getRuntime().getRevision(),
        },
      };
    case 'package.reload':
      if (!registry.hasPackage(request.packageId)) return unheldPackageCommand(request.packageId, request.operation);
      await runtimeManager.reloadPackage(request.packageId);
      return {
        success: true,
        data: {
          packageId: request.packageId,
          revision: runtimeManager.getRuntime().getRevision(),
        },
      };
    default:
      return undefined;
  }
}
