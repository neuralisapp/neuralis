/**
 * The host's wiring of the runtime package install: the facts the transaction
 * (`platformPackages.ts`) reads from this process, and the one boot step it
 * owns — the peer links (`peerLinks.ts`) before the runtime provider loads.
 * `bootstrap.ts` calls these two functions and nothing else of the install.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { hasFeature } from '@neuralis/package-system/access';
import { detectDocker, resolveNeuralisHome, runtimePackagesRoot } from '@neuralis/package-system/paths';
import { loadPackageValidator } from '@neuralis/package-system';
import { INSTALL_AUDIENCE_MAX, installScopeKey, packageInstanceId, type BuiltinRefusal, type InstallRecord, type RuntimeHostedRow, type InstallAudience, type InstallScope, type PackageDefinition, type PackageDiagnosticsPort, type SessionContext } from '@neuralis/package-system/contracts';
import { resolveMemberSession } from '../../auth/memberSession';
import { resolveAgentAxis, type AgentAxis } from '../../auth/resolveVerifiedAgentScope';
import { PACKAGE_MANAGE_FEATURE } from '../../projects/access';
import { dropPackageRow, getProjectById, isProjectPackageEntry } from '../../store/ProjectStore';
import { findUserByEmail } from '../../store/UserStore';
import { BUILTIN_PACKAGE_IDS, BUILTIN_ROOTS, HOST_PACKAGE_ID, HOST_ROOT, RUNTIME_INSTALL_DISCOVERY, hostDependencyNames, resolveHostDependencyRoot, runtimeRowTree, setHostedRuntimeRow } from '../../host/builtinSlots';
import { checkRuntimeIntegrity } from './runtimeIntegrity';
import { instanceScopeOf } from './installIdentity';
import { SUPERVISOR_ENV } from '../../host/homeLock';
import { getLogger } from '../../logging/setup';
import { bundledNpmCli, createNpmRunner } from './npm';
import { linkSharedPeers, sharedPeers } from './peerLinks';
import { platformLinks } from './stagedTree';
import {
  createPlatformPackages,
  PLATFORM_PACKAGES_APPROVE_FEATURE,
  PLATFORM_PACKAGES_FEATURE,
  PlatformPackageError,
  USER_PACKAGES_FEATURE,
  type PlatformPackageRow,
  type PlatformPackagesPort,
} from './platformPackages';
import type { InstallAuthorize } from './pendingScope';

type Logger = { info: (msg: string, meta?: Record<string, unknown>) => void; warn: (msg: string, meta?: Record<string, unknown>) => void };

/** Why this start's byte check refused a runtime package, by id — what the list names beside `refused`. */
const bootRefusalReasons = new Map<string, string>();

/**
 * Boot step, before the runtime provider imports any package: the discovery
 * facts an operator must see (a shadowed entry, an unreadable record), then,
 * per loadable record row, its peer links (`sharedPeers` over that row's own
 * manifest, linked inside its store folder) and THEN its byte check
 * (`checkRuntimeIntegrity`) — resolvable or not, so a package whose files are
 * gone is refused alone, for that reason; a refused one is returned and its
 * reason kept for the list, the boot goes on without it. The check exempts a
 * peer link only when it points at the host's copy in that same map, so a link
 * the relink could not repair refuses that row.
 */
export function prepareRuntimePackages(
  logger: Logger,
  over: { home?: string; discovery?: Pick<typeof RUNTIME_INSTALL_DISCOVERY, 'rows' | 'shadowed' | 'unreadable'>; link?: typeof linkSharedPeers } = {},
): BuiltinRefusal[] {
  const { rows, shadowed, unreadable } = over.discovery ?? RUNTIME_INSTALL_DISCOVERY;
  const home = over.home ?? resolveNeuralisHome().home;
  const link = over.link ?? linkSharedPeers;
  bootRefusalReasons.clear();
  if (unreadable) logger.warn('the runtime package record is unreadable — no package installed while the host ran is loaded', { record: 'config/packages.lock.json' });
  if (shadowed.length > 0) logger.warn('runtime-installed packages left out — the host ships its own copy', { shadowed });
  const hostCopies = new Set(shadowed);
  // A shadowed row is never loaded, so never refused; its folder is still the record's own, as the approval hashed it.
  const checked = rows.filter((row) => !hostCopies.has(row.name));
  if (checked.length === 0) return [];
  const started = performance.now();
  const inputs = checked.map((row) => {
    const tree = runtimeRowTree(row, home);
    const hostPeers = tree ? sharedPeers(tree, resolveHostDependencyRoot) : new Map<string, string>();
    if (tree) {
      try {
        const { linked, replaced } = link(tree, hostPeers);
        if (linked.length > 0) logger.info('runtime package peers linked to the host\'s copies', { packageId: row.name, linked, replaced });
      } catch (err) {
        logger.warn('runtime package peers could not be linked — the byte check refuses the package while a peer link is not the host\'s copy', { packageId: row.name, error: err instanceof Error ? err.message : String(err) });
      }
    }
    return { name: row.name, tree, contentHash: row.contentHash, hostPeers };
  });
  const refused = checkRuntimeIntegrity(inputs);
  const durationMs = Math.round(performance.now() - started);
  for (const refusal of refused) {
    bootRefusalReasons.set(refusal.name, refusal.reason);
    logger.warn('runtime package refused — its bytes are not the approved ones', { packageId: refusal.name, reason: refusal.reason });
  }
  logger.info('runtime package bytes checked', { packages: checked.length, refused: refused.length, durationMs });
  return refused.map((r) => ({ packageId: r.name, reason: 'load_failed' as const }));
}

/**
 * The scoped code rows a start hands to package runners: each tree's bytes
 * checked against its approved `contentHash` FIRST (the same check as a
 * platform row; a mismatch is refused and logged), then its manifest read as
 * DATA — the host never imports the row's code.
 */
export async function hostedRuntimeRows(
  logger: Logger,
  over: { home?: string; hosted?: readonly InstallRecord[] } = {},
): Promise<RuntimeHostedRow[]> {
  const hosted = over.hosted ?? RUNTIME_INSTALL_DISCOVERY.hosted;
  if (hosted.length === 0) return [];
  const home = over.home ?? resolveNeuralisHome().home;
  const inputs = hosted.map((row) => ({ row, name: row.name, tree: runtimeRowTree(row, home), contentHash: row.contentHash, hostPeers: new Map<string, string>() }));
  const refused = new Set(checkRuntimeIntegrity(inputs).map((r) => {
    logger.warn('scoped runtime package refused — its bytes are not the approved ones', { packageId: r.name, reason: r.reason });
    return r.name;
  }));
  const out: RuntimeHostedRow[] = [];
  for (const { row, tree } of inputs) {
    const hosted = tree && !refused.has(row.name) ? await hostedRowOf(row, tree) : null;
    if (hosted) out.push(hosted);
  }
  return out;
}

/** The manifest of a scoped code row's tree, read as DATA (never imported). */
export function hostedRowManifest(tree: string): PackageDefinition | undefined {
  return (JSON.parse(readFileSync(join(tree, 'package.json'), 'utf-8')) as { neuralis?: PackageDefinition }).neuralis;
}

/** A scoped row's stored id — the key of its `packages` entry in the project record (the kernel's serializer, never by hand). */
export function hostedRowId(row: InstallRecord & { scope: Exclude<InstallScope, { level: 'platform' }> }): string {
  return packageInstanceId({ kind: 'installed', name: row.name, origin: row.origin, projectId: row.scope.projectId, scope: instanceScopeOf(row.scope) });
}

/** A scoped code row as a runner hosts it: its tree, its manifest and its stored config. */
async function hostedRowOf(row: InstallRecord, tree: string): Promise<RuntimeHostedRow | null> {
  const manifest = hostedRowManifest(tree);
  if (!manifest || row.scope.level === 'platform') return null;
  const entry = (await getProjectById(row.scope.projectId))?.packages?.[hostedRowId(row as InstallRecord & { scope: Exclude<InstallScope, { level: 'platform' }> })];
  const config = isProjectPackageEntry(entry) ? entry.config ?? {} : {};
  return { id: row.name, scopeKey: installScopeKey(row.scope), ownerProjectId: row.scope.projectId, root: tree, manifest, config, ...(row.installedBy ? { installedBy: row.installedBy } : {}), ...(row.for ? { for: row.for } : {}) };
}

/**
 * The live half of a scoped code install, update (a config write too) or
 * removal: the reach the host answers, the runtime's runner rows, and the
 * project record. A project-level row grants its `defaultRoleGrants` there
 * (once per version) and takes them back on removal; a removed row's stored
 * config goes with it, so a reinstall starts from the declared defaults.
 */
export async function applyHostedRow(row: InstallRecord, present: boolean): Promise<void> {
  if (row.scope.level === 'platform') return;
  const scoped = row as InstallRecord & { scope: Exclude<InstallScope, { level: 'platform' }> };
  const key = installScopeKey(row.scope);
  const { getRuntime } = await import('../../host/bootstrap');
  const { getPackageRuntimeManager } = await import('../PackageRuntimeManager');
  const runtime = await getRuntime();
  const tree = runtimeRowTree(row);
  if (!present) {
    await runtime.hosted.remove(row.name, key);
    setHostedRuntimeRow(row.name, key, null);
    const manifest = tree ? hostedRowManifest(tree) : undefined;
    if (row.scope.level === 'project' && manifest) await getPackageRuntimeManager().revokePackageGrants(row.scope.projectId, row.name, manifest);
    await dropPackageRow(row.scope.projectId, hostedRowId(scoped));
    getPackageRuntimeManager().invalidateRuntime('package-uninstall', [row.name]);
    return;
  }
  const hosted = tree ? await hostedRowOf(row, tree) : null;
  if (!hosted) return;
  setHostedRuntimeRow(row.name, key, row);
  await runtime.hosted.add(hosted);
  if (row.scope.level === 'project') await getPackageRuntimeManager().applyPackageGrants(row.scope.projectId, row.name, hosted.manifest);
  // Every open workspace refetches its snapshot: the dock shows the app without a reload.
  getPackageRuntimeManager().invalidateRuntime('package-install', [row.name]);
}

/** The configured registry, when it is a URL the install may use: https, or http on loopback; never with credentials. */
export function registryUrlFrom(value: unknown): string {
  const refuse = (): never => {
    throw new PlatformPackageError(409, 'registry_invalid', 'The "Package Registry" setting is not an https URL (or http on this machine) without credentials.');
  };
  if (typeof value !== 'string' || /[\s\\]/.test(value)) return refuse();
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return refuse();
  }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash) return refuse();
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) return refuse();
  return url.toString();
}

type HostManifest = { version?: unknown; dependencies?: Record<string, string> };

function readManifest(path: string): HostManifest {
  try {
    return JSON.parse(readFileSync(path, 'utf-8')) as HostManifest;
  } catch {
    return {};
  }
}

/**
 * Where an image row came from. `operator`: the derived image of an npm install
 * folder lists it under `_operator/` (`operatorInstall`), or the host's own
 * line is not the release pin — a registry line in a source checkout, a local
 * folder or tarball. `core`: an `@neuralis/*` line the release pins to its own
 * version (`release:version` keeps every core line equal to it), a workspace
 * link in the source tree, or the host's own package.
 */
export function imageOrigin(id: string, hostLine: string | undefined, hostVersion: string, operatorIds: ReadonlySet<string>): 'core' | 'operator' {
  if (id === HOST_PACKAGE_ID) return 'core';
  if (operatorIds.has(id)) return 'operator';
  if (id.startsWith('@neuralis/') && hostLine !== undefined && (hostLine === hostVersion || hostLine.startsWith('workspace:'))) return 'core';
  return 'operator';
}

/**
 * The host's own installation as rows, read once: the builtins discovered from
 * its manifest (the runtime record's are listed by the transaction itself),
 * each one's version from its package.json, its origin, and this start's
 * answer — `loaded`, `disabled` by the operator, or `refused`.
 */
function imageRowsOf(
  manifests: readonly PackageDefinition[],
  refused: readonly BuiltinRefusal[],
  loadedIds: () => ReadonlySet<string>,
): () => PlatformPackageRow[] {
  let rows: Array<Omit<PlatformPackageRow, 'status'>> | null = null;
  return () => {
    rows ??= (() => {
      const host = readManifest(join(HOST_ROOT, 'package.json'));
      const lines = host.dependencies ?? {};
      const operatorIds = new Set(Object.keys(readManifest(join(HOST_ROOT, '_operator', 'package.json')).dependencies ?? {}));
      return manifests
        .filter((m) => !RUNTIME_INSTALL_DISCOVERY.installed.has(m.id))
        .map((m) => {
          const root = BUILTIN_ROOTS.get(m.id);
          const version = root ? readManifest(join(root, 'package.json')).version : undefined;
          return {
            id: m.id,
            version: typeof version === 'string' ? version : '',
            slot: 'image' as const,
            origin: imageOrigin(m.id, lines[m.id], typeof host.version === 'string' ? host.version : '', operatorIds),
            optional: m.optional === true,
            links: platformLinks(),
          };
        });
    })();
    const loaded = loadedIds();
    const reasons = new Map(refused.map((r) => [r.packageId, r.reason]));
    return rows.map((row) => ({
      ...row,
      status: reasons.get(row.id) === 'disabled' ? 'disabled' : loaded.has(row.id) ? 'loaded' : 'refused',
    }));
  };
}

/**
 * The ONE rights function of the package install, re-derived FRESH (a route's
 * session may be a stream's frozen snapshot) — the same for a person, an
 * agent's session and the CLI: the feature is the authority. A user's or an
 * agent's own scope: `user.packages` in its project, the scope is the
 * caller's (another user's is nobody's, `'*'` included), and an agent the
 * caller's live session may use (a denied id answers as an unknown one). A
 * project's: `project.packages` in THAT project — the governance flag does not
 * install. A platform code package or every project's: `platform.packages`, and
 * `platform.packages.approve` as well to approve and restart.
 */
export function createInstallAuthorizer(resolve: {
  member: (userId: string, projectId: string) => Promise<SessionContext | null>;
  agent: (session: SessionContext, agentId: string) => Promise<AgentAxis>;
} = { member: resolveMemberSession, agent: resolveAgentAxis }): InstallAuthorize {
  const refuse: (message: string) => never = (message) => { throw new PlatformPackageError(403, 'forbidden', message); };
  return async (caller, need, scope) => {
    if (scope && scope.level !== 'platform') {
      const live = await resolve.member(caller.userId, scope.projectId);
      if (scope.level === 'project') {
        if (!live || !hasFeature(live, PACKAGE_MANAGE_FEATURE)) refuse(`A package for a project needs '${PACKAGE_MANAGE_FEATURE}' in that project.`);
        return;
      }
      const own = live !== null && scope.userId === caller.userId && hasFeature(live, USER_PACKAGES_FEATURE);
      if (!own || (scope.level === 'agent' && !(await resolve.agent(live, scope.agentId).then((a) => !a.denied && a.agentId === scope.agentId)))) refuse(`A package for you or your agent needs '${USER_PACKAGES_FEATURE}', and only in your own scope.`);
      return;
    }
    const live = caller.projectId ? await resolve.member(caller.userId, caller.projectId) : null;
    if (!live || !hasFeature(live, PLATFORM_PACKAGES_FEATURE)) return refuse(`Installing a package for every project needs '${PLATFORM_PACKAGES_FEATURE}'.`);
    if (need === 'approve' && !hasFeature(live, PLATFORM_PACKAGES_APPROVE_FEATURE)) refuse(`Approving a package for every project and restarting the host need '${PLATFORM_PACKAGES_APPROVE_FEATURE}' — ask someone whose role holds it.`);
  };
}

/**
 * The names of an install's `for`, resolved at the ask against the asker's
 * view: a platform row's projects by id (a project this host keeps, not
 * archived); a project row's members by user id or email (an active member of
 * that project) and its agents; a user row's agents — an agent by id, one the
 * asker's live session may use. A name that resolves to nothing refuses the
 * whole ask in the same words whether it is unknown or out of view. Cost: one
 * store read per name, at the ask only (at most `INSTALL_AUDIENCE_MAX`).
 */
export function createAudienceResolver(resolve: {
  member: (userId: string, projectId: string) => Promise<SessionContext | null>;
  agent: (session: SessionContext, agentId: string) => Promise<AgentAxis>;
  project: (projectId: string) => Promise<{ archivedAt?: string | null } | null>;
  userByEmail: (email: string) => Promise<{ id: string } | null>;
} = { member: resolveMemberSession, agent: resolveAgentAxis, project: getProjectById, userByEmail: findUserByEmail }) {
  return async (caller: SessionContext, scope: InstallScope, names: readonly string[]): Promise<InstallAudience> => {
    const unknown = (name: string): never => { throw new PlatformPackageError(422, 'audience_unknown', `"${name}" is not ${scope.level === 'platform' ? 'a project' : scope.level === 'project' ? 'a member or an agent' : 'an agent'} you can name for this ${scope.level} package.`); };
    if (scope.level === 'agent' && names.length > 0) throw new PlatformPackageError(422, 'bad_audience', 'A package for one agent names no audience.');
    if (names.length > INSTALL_AUDIENCE_MAX || names.some((n) => typeof n !== 'string' || n.trim().length === 0 || n.length > 254)) throw new PlatformPackageError(400, 'bad_audience', `--for takes at most ${INSTALL_AUDIENCE_MAX} names.`);
    const projects = new Set<string>(), users = new Set<string>(), agents = new Set<string>();
    const live = scope.level === 'platform' ? null : await resolve.member(caller.userId, scope.projectId);
    for (const name of names.map((n) => n.trim())) {
      if (scope.level === 'platform') {
        const project = await resolve.project(name);
        if (!project || project.archivedAt != null) unknown(name);
        projects.add(name);
        continue;
      }
      if (!live) return unknown(name);
      const userId = scope.level === 'project' ? (name.includes('@') ? (await resolve.userByEmail(name))?.id : name) : undefined;
      if (userId && (await resolve.member(userId, scope.projectId))) { users.add(userId); continue; }
      const agent = await resolve.agent(live, name);
      if (agent.denied || !agent.agentId) unknown(name);
      agents.add(agent.agentId!);
    }
    const list = (set: Set<string>): string[] | undefined => (set.size > 0 ? [...set] : undefined);
    if (scope.level === 'platform') return projects.size > 0 ? { projects: [...projects] } : {};
    return { ...(list(users) ? { users: list(users) } : {}), ...(list(agents) ? { agents: list(agents) } : {}) };
  };
}

export function createHostPlatformPackages(input: {
  appRoot: string;
  builtinManifests: readonly PackageDefinition[];
  /** The builtins this start left out before the runtime booted (`admitBuiltins`). */
  refusedBuiltins: readonly BuiltinRefusal[];
  /** What the runtime loaded (a builtin it refused at load or start is absent). */
  packageDiagnostics: Pick<PackageDiagnosticsPort, 'listDefinitions'>;
  configGet: (key: string) => unknown;
  configKeyOwner: (key: string) => string | undefined;
  runtimeProviderRoot: string;
  audit: (event: { action: string; userId: string; target?: string; details?: Record<string, unknown> }) => void;
}): PlatformPackagesPort {
  const cli = bundledNpmCli();
  let validator: ReturnType<typeof loadPackageValidator> | null = null;
  const number = (key: string): number => {
    const value = input.configGet(key);
    return typeof value === 'number' && Number.isFinite(value) ? value : Number.NaN;
  };
  const loadedIds = (): ReadonlySet<string> => new Set(input.packageDiagnostics.listDefinitions().map((d) => d.id));
  const disabledIds = new Set(input.refusedBuiltins.filter((r) => r.reason === 'disabled').map((r) => r.packageId));
  return createPlatformPackages({
    appRoot: input.appRoot,
    home: resolveNeuralisHome().home,
    projectsRoot: resolveNeuralisHome().projectsRoot,
    activeIds: BUILTIN_PACKAGE_IDS,
    runnersSupported: process.platform === 'linux',
    hosted: { add: (row) => applyHostedRow(row, true), remove: (row) => applyHostedRow(row, false) },
    runtimeInstalledAtBoot: RUNTIME_INSTALL_DISCOVERY.installed,
    bootRecordLines: RUNTIME_INSTALL_DISCOVERY.lines,
    hostLines: hostDependencyNames(),
    imageRows: imageRowsOf(input.builtinManifests, input.refusedBuiltins, loadedIds),
    refusedAtBoot: (id) => (disabledIds.has(id) ? 'disabled' : loadedIds().has(id) ? undefined : 'refused'),
    bootRefusalReason: (id) => bootRefusalReasons.get(id),
    builtinDefinitions: () => input.builtinManifests,
    configKeyOwner: input.configKeyOwner,
    resolveHostPeer: resolveHostDependencyRoot,
    validate: async (root, opts) => {
      validator ??= loadPackageValidator(input.runtimeProviderRoot);
      return (await validator).validate(root, opts);
    },
    registryUrl: () => registryUrlFrom(input.configGet('packageRegistryUrl')),
    timeoutMs: () => number('packageInstallTimeoutMs'),
    uploadLimits: () => ({ maxBytes: number('packageUploadMaxMb') * 1024 * 1024, chunkBytes: number('packageUploadChunkMb') * 1024 * 1024, openPerUser: number('packageUploadOpenMax'), openOnHost: number('packageUploadOpenHostMax'), expiryMs: number('packageUploadExpiryMinutes') * 60_000 }),
    uriMaxBytes: () => number('packageUriMaxMb') * 1024 * 1024,
    fetchMaxBytes: () => number('packageFetchMaxMb') * 1024 * 1024,
    fetchMaxFiles: () => number('packageFetchMaxFiles'),
    // A folder source never comes from the host's own code or data.
    forbiddenRoots: () => [resolveNeuralisHome().home, HOST_ROOT, input.appRoot, runtimePackagesRoot(resolveNeuralisHome().home)],
    npm: cli ? createNpmRunner(cli) : null,
    authorize: createInstallAuthorizer(),
    resolveAudience: createAudienceResolver(),
    scopeCeilings: () => ({ pending: number('packagePendingPerUserMax'), installed: number('packageInstalledPerScopeMax'), installedBytes: number('packageInstalledPerScopeMaxMb') * 1024 * 1024, hostPending: number('packagePendingMax') }),
    audit: input.audit,
    // Loaded at the call: the package engine's module reaches the runtime this one is built for.
    declarativeChanged: (rows) => import('../projectPackages').then((m) => m.onInstalledPackagesChanged(rows)),
    heldInstalledRoots: () => import('../projectPackages').then((m) => m.heldInstalledRoots()),
    log: (message, meta) => getLogger().child('platform-packages').warn(message, meta),
    restartMode: process.env[SUPERVISOR_ENV] !== undefined ? 'supervised' : detectDocker(process.env) ? 'docker' : 'manual',
    // The SIGTERM event itself, as `followSupervisor` raises it: the drain runs first on every OS.
    stopForRestart: () => { process.emit('SIGTERM', 'SIGTERM'); },
  });
}
