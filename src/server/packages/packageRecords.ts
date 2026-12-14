import { relative, sep } from 'node:path';
import { restrictNativeManifestFields, validateManifest } from '@neuralis/package-system';
import type { PackageDefinition, PackageLoadOptions, PackageReader, ScopeOrigin, SourcePlane, SourceScope } from '@neuralis/package-system/contracts';
import { packageInstanceId } from '@neuralis/package-system/contracts';
import { sanitizePackageId } from '@neuralis/package-system/paths';
import { BUILTIN_PACKAGE_IDS, RUNTIME_INSTALL_DISCOVERY, codeReachOf, isHostedName, runtimeRowOf } from '../host/builtinSlots';
import type { InstalledLink } from './installedRoots';

export type PackageScope = 'builtin' | 'installed' | 'authored' | 'project';

// ---------------------------------------------------------------------------
// Project-level packages (_packages/ directory)
// ---------------------------------------------------------------------------

export type ProjectPackageRecord = {
  /** Directory name under _packages/ */
  slug: string;
  /** definition.id from the package manifest */
  packageId: string;
  /** Fully resolved package definition (manifest + file discovery) */
  definition: PackageDefinition;
  /** Absolute path: {projectRoot}/_packages/{slug}/ */
  packageRoot: string;
  /** When the scanner discovered/refreshed this package */
  discoveredAt: number;
  /** Capped at 'trusted' for project packages — never 'native' */
  trust: 'trusted' | 'untrusted';
  /** A non-local folder's package (a device's, a connector source's): the reader its bytes come through (the loader re-reads with it). */
  reader?: PackageReader;
  /** Its device is offline, or its connector source cannot be read: the package is listed as not available, from its last read. */
  unavailable?: 'device-offline' | 'source-offline';
  /** Loaded `markdown-only` (`PackageLoadOptions.contributions`): its markdown files and its MCP offers (remote, or a stdio command for the adopter's own device; off until adopted), nothing that runs or grants. Absent ⇒ `all`. */
  contributions?: 'markdown-only';
  /** A foreign root the host found or installed (`PackageLoadOptions.foreign`): the loader reads its plugin manifest again, with the same catalogue entry. */
  foreign?: NonNullable<PackageLoadOptions['foreign']>;
  /** A catalogue entry of a source root: one package of several over one folder — its instance id carries `&entry=`. */
  entry?: string;
};

// Squat protection for RETIRED platform ids only — packages that no longer
// load anywhere, so no live set can name them. A live builtin is never listed
// here: the derived `BUILTIN_PACKAGE_IDS` arm below covers every one of them.
const RESERVED_PROJECT_PACKAGE_IDS = new Set([
  '@neuralis/orchestrator',
  '@neuralis/terminal',
]);

/**
 * Whether a host package (`BUILTIN_PACKAGE_IDS` or a hosted name — every caller
 * establishes the membership first) reaches the caller. The image's and the host's own
 * packages, and a runtime row for every project, always do; a runtime code row
 * only where its install scope reaches (`codeReachOf` → `hidden` never does).
 * Without a project, only a row for every project passes. Pass the caller's
 * user and agent: a project-only question (no `userId`) answers for the whole
 * project.
 */
export function hostPackageReaches(
  id: string,
  caller: { projectId?: string; userId?: string; agentId?: string },
): boolean {
  if (!caller.projectId) return !isHostedName(id) && (!RUNTIME_INSTALL_DISCOVERY.installed.has(id) || runtimeRowOf(id) !== undefined);
  return codeReachOf(id, {
    projectId: caller.projectId,
    ...(caller.userId !== undefined ? { userId: caller.userId } : {}),
    ...(caller.agentId !== undefined ? { agentId: caller.agentId } : {}),
  }) !== 'hidden';
}

export function assertProjectPackageIdAllowed(packageId: string): void {
  // Three arms, each deliberate: the retired platform ids (squat protection),
  // the whole `@neuralis/` scope (platform namespace — never squattable from a
  // project drop), and the LIVE deps-discovered builtin set so a project
  // `_packages/` package cannot shadow ANY loaded builtin, `@company/*` included.
  if (
    RESERVED_PROJECT_PACKAGE_IDS.has(packageId) ||
    packageId.startsWith('@neuralis/') ||
    BUILTIN_PACKAGE_IDS.has(packageId)
  ) {
    throw new Error(`Project package id is reserved: ${packageId}`);
  }
}

export function sanitizeProjectPackageDefinition(
  definition: PackageDefinition,
  trust: 'trusted' | 'untrusted' = 'untrusted',
): PackageDefinition {
  assertProjectPackageIdAllowed(definition.id);
  const assigned: PackageDefinition = { ...definition, access: { ...definition.access, trust } };
  // Validated as the loader will see it: the native-only fields this tier
  // drops with a warning are not a reason to refuse the package. The record
  // keeps the authored manifest — the loader strips and warns itself.
  const validation = validateManifest(restrictNativeManifestFields(assigned, trust).definition);
  if (!validation.valid) throw new Error(`Invalid authored package manifest ${JSON.stringify(definition.id)}: ${validation.errors[0]}`);
  return assigned;
}

export function toResolvedRecord(
  r: ProjectPackageRecord,
  projectId: string,
  scope: SourceScope,
  origin?: PackageFolderOrigin & { plane: SourcePlane },
): ResolvedPackageRecord {
  // An installed package's git source is its repository link, at the commit its row is pinned to (the card's "source @ <commit>").
  const link = origin?.link;
  const sanitized = link ? { ...sanitizeProjectPackageDefinition(r.definition, r.trust), repository: link.repository } : sanitizeProjectPackageDefinition(r.definition, r.trust);
  const { originUri, packageId: runtimeId } = packageFolderInstance(r, projectId, scope, origin);
  return {
    packageId: runtimeId,
    manifestId: r.packageId,
    ...(originUri !== undefined ? { originUri } : {}),
    scope: 'project',
    ownerScope: scope,
    ...(origin ? { ownerOrigin: { plane: origin.plane } } : {}),
    ownerProjectId: projectId,
    definition: runtimeId === r.packageId ? sanitized : { ...sanitized, id: runtimeId },
    packageRoot: r.packageRoot,
    sourceRoot: r.packageRoot,
    sourceKind: r.definition.source?.kind ?? 'local-dir',
    ...(link?.commit ? { sourceRef: link.commit } : {}),
    installedAt: r.discoveredAt,
    updatedAt: r.discoveredAt,
    ...(r.reader ? { reader: r.reader } : {}),
    ...(r.unavailable ? { unavailable: r.unavailable } : {}),
    ...(r.contributions ? { contributions: r.contributions } : {}),
    ...(r.foreign ? { foreign: r.foreign } : {}),
  };
}

/** Where a package folder was found: the scanned directory and its root — and, for an installed root, who the package is and `link`, where it came from (`installedLinkOf`). */
export type PackageFolderOrigin = { directory: string; uriRoot: string; installed?: { name: string; origin: string }; link?: InstalledLink };

/**
 * The instance a package folder is loaded as — its source URI and runtime id —
 * from where it sits, the project and the owning scope; never from its
 * manifest. The ONE derivation: a loaded record and a switched-off source's
 * listed folder carry the same id, so per-agent settings keep matching it. An
 * installed root's folder IS its package: the instance is `<name>@<origin>`
 * from the install record, and it has no source URI. A catalogue entry of a
 * source root is one of several packages over one folder: its id adds
 * `&entry=<entry>` (the location stays the folder's).
 */
export function packageFolderInstance(
  folder: Pick<ProjectPackageRecord, 'slug' | 'packageRoot' | 'entry'>,
  projectId: string,
  scope: SourceScope,
  origin?: PackageFolderOrigin,
): { originUri?: string; packageId: string } {
  if (origin?.installed) {
    const packageId = packageInstanceId({ kind: 'installed', ...origin.installed, projectId, scope });
    sanitizePackageId(packageId);
    return { packageId };
  }
  // A catalogue entry's location is the scanned root it was read from; its own folder is only where it loads.
  const rel = folder.entry !== undefined ? '' : origin ? relative(origin.directory, folder.packageRoot).split(sep).join('/') : folder.slug;
  if (rel === '..' || rel.startsWith('../')) throw new Error('Package root escapes its source');
  const originUri = origin ? `${origin.uriRoot}${origin.uriRoot.endsWith('://') || origin.uriRoot.endsWith('/') || !rel ? '' : '/'}${rel}` : `packages://${rel}`;
  const packageId = packageInstanceId({ originUri, projectId, scope, ...(folder.entry ? { entry: folder.entry } : {}) });
  // The instance's data zone must be representable (a leaf over NAME_MAX
  // throws) — refused HERE, where the scanner skips and names the record,
  // never later inside provisioning where it would fail the project's load.
  sanitizePackageId(packageId);
  return { originUri, packageId };
}

export type ResolvedPackageRecord = {
  /** Canonical host-derived instance URI; platform packages retain their authored npm id. */
  packageId: string;
  /** Authored npm name used for display and manifest validation, never mutable trust authority. */
  manifestId: string;
  /** Host-derived source URI, independent of the authored npm name (absent on an installed package: its id names its origin). */
  originUri?: string;
  /** Discovery CLASS (builtin/installed/authored/project) — NOT the owning scope. */
  scope: PackageScope;
  /**
   * Owning SOURCE scope (R2b): the project/user/agent scope of the source that
   * contributed this package. Drives runtime advertise-time scope isolation.
   * Absent ⇒ treated as `{ kind: 'project' }` (builtins, default `_packages/`).
   */
  ownerScope?: SourceScope;
  /**
   * The plane of the source that contributed this package, carried from the
   * source owner's `PackageSourceRoot.plane` — the 4th `canAccessScope`
   * argument (a user-scope DEVICE folder serves its owner alone). Never
   * re-derived from the slug or the root's shape. Absent ⇒ no recorded source.
   */
  ownerOrigin?: ScopeOrigin;
  /**
   * Owning PROJECT id, carried explicitly.
   *
   * It is also the `project` of the instance `packageId`; the value travels on
   * the record and the loader requires the two to agree. The loader needs it because a package's declared
   * `connectors[]` must register into ITS project's partition; without it the
   * loader hardcoded `''`, which is the platform lane, i.e. visible in every
   * project. Absent ⇒ host-assigned builtin (the platform lane is correct).
   */
  ownerProjectId?: string;
  definition: PackageDefinition;
  packageRoot?: string;
  sourceRoot?: string;
  sourceRef?: string;
  sourceKind: string;
  installedAt?: number;
  updatedAt?: number;
  /** A non-local folder's reader (see `ProjectPackageRecord`); `packageRoot` is then a path on that machine. */
  reader?: PackageReader;
  /** See `ProjectPackageRecord`. */
  unavailable?: 'device-offline' | 'source-offline';
  /** See `ProjectPackageRecord`. */
  contributions?: 'markdown-only';
  /** See `ProjectPackageRecord`. */
  foreign?: ProjectPackageRecord['foreign'];
};

export type PackageCatalogMeta = {
  packageId: string;
  scope: PackageScope;
  source: string;
  sourceRef?: string;
  sourceRoot?: string;
  installedAt?: number;
  updatedAt?: number;
};
