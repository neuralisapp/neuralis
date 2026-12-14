/**
 * Feature catalog derived from builtin package manifests.
 *
 * Separate from bootstrap.ts to avoid circular imports:
 * bootstrap → ProjectStore → projectTypes → builtinFeatures (no cycle)
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PackageDefinition, PackageRequires } from '@neuralis/package-system/contracts';
import { collectAllFeatures, mergeDefaultRoleGrants } from '@neuralis/package-system';
import { BUILTIN_PACKAGE_IDS, resolveBuiltinRoot } from './builtinSlots';
import { hostPackageReaches } from '../packages/packageRecords';

// ---------------------------------------------------------------------------
// Feature catalog
// ---------------------------------------------------------------------------

function readPackageRequires(packageRoot: string): PackageRequires | undefined {
  try {
    const raw = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf-8'));
    return raw.neuralis?.requires;
  } catch {
    return undefined;
  }
}

let _builtinRequires: (Pick<PackageDefinition, 'id' | 'requires'>)[] | undefined;

function getBuiltinRequires(): Pick<PackageDefinition, 'id' | 'requires'>[] {
  if (!_builtinRequires) {
    _builtinRequires = [...BUILTIN_PACKAGE_IDS].map(id => ({ id, requires: readPackageRequires(resolveBuiltinRoot(id)) }));
  }
  return _builtinRequires;
}

/**
 * All features declared by builtin packages via requires.providesFeatures —
 * every host package, scoped code rows included: this is the id-ownership
 * floor a project drop may not grant, so it never narrows.
 */
export function getNativeFeatures(): string[] {
  return collectAllFeatures(getBuiltinRequires());
}

/**
 * Default role → feature grants a NEW project's roles start with: the host
 * packages that reach every project. A code package installed for some
 * projects grants its roles there alone (`reconcileBuiltinGrantChanges`).
 */
export function getDefaultRoleFeatures(): Record<string, string[]> {
  return mergeDefaultRoleGrants(getBuiltinRequires().filter((pkg) => hostPackageReaches(pkg.id, {})));
}
