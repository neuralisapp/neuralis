/**
 * What the install decides about a staged code package before anyone sees it:
 * the operator's allow-list, the registry's provenance attestation, the
 * platform packages a dependency must never duplicate, the judgement of the
 * packed tarball into the summary the approval screen shows, and its
 * dependencies resolved WITHOUT installing. The install transaction
 * (`platformPackages.ts`) hands in the closures it owns; nothing here holds
 * state or writes the record.
 *
 * Cost: `judge` = two `tar` reads, one manifest parse and one manifest
 * validation (in memory, no file read), one record read, one sha512 of the
 * tarball, the allow-list file; `resolveDependencies` = one
 * `npm install --package-lock-only` child, in a host-written folder, when the
 * package has dependencies;
 * `provenanceOf` = one `npm view`.
 */

import { mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { findBuiltinSetConflicts, refuseConfinedTrustClaim, validateContribution, validateManifest } from '@neuralis/package-system';
import { INSTALL_NAME_PATTERN, providedFeatureIds } from '@neuralis/package-system/contracts';
import type { InstallPin, InstallRecord, InstallRecordFile, InstallSource, InstallState, PackageDefinition, PlatformPackageSummary } from '@neuralis/package-system/contracts';
import { packageAllowListPath, packageHookModulePath } from '@neuralis/package-system/paths';
import { assignBuiltinProvenance, HOST_PACKAGE_ID, selectBuiltinPackageIds, type DepManifest } from '../../host/builtinSlots';
import { dependencyManifestOf, isLocalDependencySpec, npmFailureText, sha512Integrity, type NpmRunner } from './npm';
import { declaredPeerNames } from './runtimeIntegrity';
import { platformLinks } from './stagedTree';

export const IMAGE_STATES: ReadonlySet<InstallState> = new Set(['image', 'image-stale', 'image-removed']);

/** A name the host's own installation answers for: one of its dependency lines, or the host's own package. */
export function shippedWithHost(hostLines: ReadonlySet<string>, name: string): boolean {
  return hostLines.has(name) || name === HOST_PACKAGE_ID;
}

/** An allow-list entry admits a scope (`@acme`) or one exact name. */
export function allowListAdmits(entries: readonly string[], name: string): boolean {
  return entries.length === 0 || entries.some((entry) => entry === name || (!entry.includes('/') && entry.startsWith('@') && name.startsWith(`${entry}/`)));
}

/** A tarball's summary as the judge reads it; the caller adds the staged tree's `links` (the judge never sees the tree). */
export type JudgedSummary = Omit<PlatformPackageSummary, 'links'>;

/** A summary with nothing counted — what an ask without judged bytes starts from (a removal, an ask recorded without a fetch, a declarative tree before its counts). */
export const blankSummary = (id: string, version: string, source: InstallSource, pin: InstallPin): PlatformPackageSummary => ({
  id, version, integrity: '', source, pin, routes: [], tools: [], features: [], defaultRoleGrants: {}, configKeys: [], credentials: [], connectors: [], sources: [],
  skills: 0, surfaces: 0, peers: [], dependencies: [], installScripts: [], links: platformLinks(),
});

export type NpmPackManifest = DepManifest & {
  name?: unknown;
  version?: unknown;
  description?: unknown;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  bundleDependencies?: unknown;
  bundledDependencies?: unknown;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
};

/** Reads a tarball's member list and one member's text (`null` when unreadable). */
export type TarballReader = { entries: (tgz: string) => string[] | null; text: (tgz: string, member: string) => string | null };

/** A packed tarball's members, its top folder and that folder's `package.json`; `null` when any of them is unreadable. */
export function tarballManifest(tar: TarballReader, tgz: string): { entries: string[]; top: string; manifest: NpmPackManifest } | null {
  const entries = tar.entries(tgz);
  const top = entries?.[0]?.split('/')[0];
  const text = top ? tar.text(tgz, `${top}/package.json`) : null;
  if (!entries || !top || !text) return null;
  try {
    const manifest = JSON.parse(text) as unknown;
    return typeof manifest === 'object' && manifest !== null && !Array.isArray(manifest) ? { entries, top, manifest: manifest as NpmPackManifest } : null;
  } catch {
    return null;
  }
}

/** The surfaces a manifest block ships, by name: `"<kind> <id>"`, sorted. */
export function surfaceNamesOf(block: Partial<PackageDefinition> | undefined): string[] {
  return (block?.app?.surfaces ?? []).map((s) => `${s.kind} ${s.id}`).sort();
}

/** The install transaction's own pieces the judgement reads through. */
export type PackageJudgeDeps = {
  appRoot: string;
  activeIds: ReadonlySet<string>;
  runtimeInstalledAtBoot: ReadonlySet<string>;
  hostLines: ReadonlySet<string>;
  resolveHostPeer: (name: string) => string;
  builtinDefinitions: () => readonly PackageDefinition[];
  configKeyOwner: (key: string) => string | undefined;
  registryUrl: () => string;
  timeoutMs: () => number;
  log: (message: string, meta: Record<string, unknown>) => void;
  tar: TarballReader;
  readRecord: () => Promise<InstallRecordFile>;
  codeRows: (file: InstallRecordFile) => Map<string, InstallRecord>;
  /** The store folder of every code row of the record (each one package's own tree). */
  codeTrees: (file: InstallRecordFile) => string[];
  installedManifest: (id: string) => Promise<NpmPackManifest | null>;
  requireNpm: () => NpmRunner;
  readJson: <T>(path: string) => Promise<T | null>;
  writeJson: (path: string, value: unknown) => Promise<void>;
  refuse: (status: number, code: string, message: string) => Error;
};

export function createPackageJudge(deps: PackageJudgeDeps): {
  refuseUnlisted: (name: string) => Promise<void>;
  provenanceOf: (npm: NpmRunner, registry: string, cwd: string, id: string, version: string) => Promise<'attested' | 'none'>;
  sharedNames: (candidateId: string, candidatePeers: readonly string[]) => Promise<Set<string>>;
  judge: (tgz: string, source: InstallSource, pin: PlatformPackageSummary['pin'], opts?: { runner?: boolean }) => Promise<{ summary: JudgedSummary; manifest: NpmPackManifest }>;
  resolveDependencies: (dir: string, manifest: NpmPackManifest, summary: JudgedSummary) => Promise<Pick<PlatformPackageSummary, 'dependencies' | 'installScripts'>>;
} {
  const { tar, readRecord, codeRows, codeTrees, installedManifest, requireNpm, readJson, writeJson } = deps;

  /**
   * The operator's allow-list (a JSON array of scopes and exact names, written
   * on the machine — no route or setting writes it), checked before any network
   * step. Missing or empty admits every name; a file that is no such list
   * refuses every install until it is fixed — it was written to restrict.
   */
  const refuseUnlisted = async (name: string): Promise<void> => {
    let text: string;
    try {
      text = await readFile(packageAllowListPath(deps.appRoot), 'utf-8');
    } catch {
      return;
    }
    let entries: unknown;
    try {
      entries = JSON.parse(text);
    } catch {
      entries = null;
    }
    if (!Array.isArray(entries) || !entries.every((e) => typeof e === 'string')) {
      throw deps.refuse(409, 'allow_list_unreadable', `config/package-allow-list.json in the data folder is no JSON list of scopes and package names — fix or delete it before installing.`);
    }
    if (!allowListAdmits(entries as string[], name)) {
      throw deps.refuse(403, 'not_allowed', `${name} is not on this host's allow-list (config/package-allow-list.json in the data folder); the machine's operator adds a scope or the name there.`);
    }
  };

  /** Whether the registry holds an npm provenance attestation for this exact version (one `npm view`); anything else reads as none. */
  const provenanceOf = async (npm: NpmRunner, registry: string, cwd: string, id: string, version: string): Promise<'attested' | 'none'> => {
    const run = await npm(['view', `${id}@${version}`, 'dist', '--json'], { cwd, registry, timeoutMs: deps.timeoutMs() }).catch(() => null);
    if (!run || run.code !== 0) return 'none';
    try {
      const dist = JSON.parse(run.stdout) as { attestations?: { provenance?: unknown } } | null;
      return dist?.attestations?.provenance ? 'attested' : 'none';
    } catch {
      return 'none';
    }
  };

  /**
   * The platform packages a dependency of the candidate must never duplicate:
   * the host's own — its builtins, its `@neuralis/*` lines and every host line a
   * recorded package or the candidate declares as a peer. A package of the
   * record is never one of them: a second runtime package may depend on a
   * first, and an UPDATE's tree is the package, not a copy.
   */
  const sharedNames = async (candidateId: string, candidatePeers: readonly string[]): Promise<Set<string>> => {
    const record = await readRecord();
    const recorded = new Set(codeRows(record).keys());
    const shared = new Set<string>([
      ...[...deps.activeIds].filter((id) => !deps.runtimeInstalledAtBoot.has(id) && !recorded.has(id)),
      ...[...deps.hostLines].filter((n) => n.startsWith('@neuralis/')),
    ]);
    const declared = new Set(candidatePeers);
    for (const peer of declaredPeerNames(codeTrees(record))) declared.add(peer);
    for (const peer of declared) if (deps.hostLines.has(peer)) shared.add(peer);
    shared.delete(candidateId);
    return shared;
  };

  /** Judge a staged tarball and build what the approval screen shows. Throws on every refusal. */
  const judge = async (tgz: string, source: InstallSource, pin: PlatformPackageSummary['pin'], opts?: { runner?: boolean }): Promise<{ summary: JudgedSummary; manifest: NpmPackManifest }> => {
    const read = tarballManifest(tar, tgz);
    if (!read) throw deps.refuse(422, 'not_a_package', 'The package holds no readable package.json.');
    const { entries, top, manifest } = read;
    const id = typeof manifest.name === 'string' ? manifest.name : '';
    const version = typeof manifest.version === 'string' ? manifest.version : '';
    if (!INSTALL_NAME_PATTERN.test(id) || id.length > 214 || !/^[0-9A-Za-z.+-]{1,64}$/.test(version)) throw deps.refuse(422, 'not_a_package', 'The package.json names no valid "name" and "version".');
    if (source.source === 'npm' && id !== source.package) throw deps.refuse(502, 'npm_failed', `npm fetched ${id}, not the asked ${source.package}.`);
    if (selectBuiltinPackageIds({ [id]: version }, () => manifest!).length !== 1) {
      throw deps.refuse(422, 'not_a_package', `${id} carries no "neuralis" block (or is reference-only), so it is no Neuralis package.`);
    }
    // The RAW manifest, before any stamp: `confined` is the host's to assign.
    const claim = refuseConfinedTrustClaim(manifest.neuralis);
    if (claim) throw deps.refuse(422, 'trust_claimed', claim);
    // The approval's validator reads the manifest first, as the runtime stamps it: a block it would refuse is refused at the ask.
    const block = manifest.neuralis as Partial<PackageDefinition>;
    const manifestErrors = validateManifest({ ...block, id, name: id, access: { ...block.access, trust: 'native' } } as PackageDefinition).errors;
    // Its app surfaces too (the whole contribution pass refuses a runner row's `app.calls` its child keeps); a runner row's dock opens only its own widget.
    manifestErrors.push(...validateContribution({ id, name: id, access: { trust: 'native' }, app: { surfaces: block.app?.surfaces } } as PackageDefinition, { runnerRow: opts?.runner === true }).errors);
    if (manifestErrors.length > 0) throw deps.refuse(422, 'refused_by_validator', `The runtime would refuse ${id}: ${manifestErrors.slice(0, 5).join('; ')}`);
    const unbound = unboundHookModules(id, manifest.neuralis as Partial<PackageDefinition>, tar.text(tgz, `${top}/hooks.json`));
    if (unbound.length > 0) throw deps.refuse(422, 'hook_module_unbound', `${id} declares a callback hook whose module binds to no file of its own (${unbound.join(', ')}); write it as ./<file> or ${id}/<file>.`);
    const record = await readRecord();
    const prior = codeRows(record).get(id);
    // An image row's update brings new runtime bytes beside the image's copy (`image-stale`); any other host name is the host's.
    if (shippedWithHost(deps.hostLines, id) && !(prior && IMAGE_STATES.has(prior.state))) {
      throw deps.refuse(409, 'shipped_with_host', `${id} is part of this host's own installation; that copy is the one that loads.`);
    }
    await refuseUnlisted(id);
    const peers = Object.keys(manifest.peerDependencies ?? {}).sort();
    const own = Object.keys(manifest.dependencies ?? {}).sort();
    if (own.includes(id)) {
      throw deps.refuse(422, 'brings_own_peer', `${id} lists itself as its own dependency.`);
    }
    // A shared package as its own dependency is answered first, whatever its spec: the fix is peerDependencies, not a registry line.
    const shared = await sharedNames(id, peers);
    const duplicated = own.filter((d) => shared.has(d));
    if (duplicated.length > 0) {
      throw deps.refuse(422, 'brings_own_peer', `${id} lists ${duplicated.join(', ')} as its own dependency; a platform package is shared — declare it in peerDependencies.`);
    }
    // npm resolves the dependencies in a folder of the host's, never the package's: a spec naming a folder has no meaning there.
    const local = Object.entries({ ...manifest.optionalDependencies, ...manifest.dependencies }).filter(([, spec]) => typeof spec === 'string' && isLocalDependencySpec(spec)).map(([name, spec]) => `${name}@${spec}`).sort();
    if (local.length > 0) throw deps.refuse(422, 'local_dependency', `${id} names a dependency on this machine (${local.join(', ')}); a runtime package takes its dependencies from a registry or a git address, or bundles them.`);
    const missing = peers.filter((p) => manifest!.peerDependenciesMeta?.[p]?.optional !== true).filter((p) => {
      try {
        deps.resolveHostPeer(p);
        return false;
      } catch {
        return true;
      }
    });
    if (missing.length > 0) throw deps.refuse(422, 'peer_unavailable', `${id} needs ${missing.join(', ')}, which this host does not have.`);

    const candidate = assignBuiltinProvenance({ ...block, id, name: id } as PackageDefinition);
    const others = deps.builtinDefinitions().filter((d) => d.id !== id);
    const conflicts = findBuiltinSetConflicts([...others, candidate]).filter((c) => c.packages.includes(id));
    const ownedKeys = (block.configSettings ?? [])
      .map((s) => ({ key: s.key, owner: deps.configKeyOwner(s.key) }))
      .filter((k) => k.owner !== undefined && k.owner !== id && !others.some((d) => d.id === k.owner));
    if (conflicts.length > 0 || ownedKeys.length > 0) {
      const reasons = [...conflicts.map((c) => c.message), ...ownedKeys.map((k) => `config key "${k.key}" belongs to ${k.owner}`)];
      throw deps.refuse(409, 'conflict', `${id} cannot load beside this host's packages: ${reasons.join('; ')}.`);
    }

    const under = (prefix: string, suffix: string): string[] =>
      entries.filter((e) => e.startsWith(`${top}/${prefix}`) && e.endsWith(suffix))
        .map((e) => e.slice(`${top}/${prefix}`.length, -suffix.length))
        .filter((name) => name.length > 0 && !name.includes('/'))
        .sort();
    const replaces = prior ? (prior.state === 'image-pending' || IMAGE_STATES.has(prior.state) ? prior.pin?.version ?? prior.source.source : (await installedManifest(id))?.version) : undefined;
    // npm's own rule: a root `binding.gyp` is an implicit install script.
    const ownScript = ['preinstall', 'install', 'postinstall'].some((k) => typeof (manifest as { scripts?: Record<string, unknown> }).scripts?.[k] === 'string') || (manifest as { gypfile?: unknown }).gypfile === true || entries.includes(`${top}/binding.gyp`);
    const summary: JudgedSummary = {
      id,
      version,
      integrity: await sha512Integrity(tgz),
      source,
      pin,
      ...(typeof replaces === 'string' ? { replaces } : {}),
      ...(typeof manifest.description === 'string' ? { description: manifest.description.slice(0, 300) } : {}),
      routes: under('dist/src/routes/', '.js'),
      tools: under('tools/', '.json'),
      features: providedFeatureIds(block.requires?.providesFeatures).sort(),
      defaultRoleGrants: block.requires?.defaultRoleGrants ?? {},
      configKeys: (block.configSettings ?? []).map((s) => s.key).sort(),
      credentials: (block.credentials ?? []).map((c) => c.id).sort(),
      connectors: (block.connectors ?? []).map((c) => (c as { kind?: string; id?: string }).kind ?? (c as { id?: string }).id ?? '?').sort(),
      sources: (block.sources ?? []).map((s) => (s as { slug?: string }).slug ?? '?').sort(),
      skills: entries.filter((e) => /^[^/]+\/skills\/[^/]+\/SKILL\.md$/.test(e)).length,
      surfaces: block.app?.surfaces?.length ?? 0,
      peers,
      dependencies: own,
      installScripts: ownScript ? [id] : [],
    };
    return { summary, manifest };
  };

  /**
   * Everything npm installs with the package, resolved WITHOUT installing
   * (`npm install --package-lock-only` over the host-written
   * `dependencyManifestOf` — the same project the approval installs): each
   * `name@version`, and the ones npm marks `hasInstallScript`. A package with no
   * dependency asks npm nothing.
   */
  const resolveDependencies = async (dir: string, manifest: NpmPackManifest, summary: JudgedSummary): Promise<Pick<PlatformPackageSummary, 'dependencies' | 'installScripts'>> => {
    const project = dependencyManifestOf(manifest);
    if (project === null) return { dependencies: [], installScripts: summary.installScripts };
    const scratch = join(dir, 'resolve');
    await mkdir(scratch, { recursive: true });
    try {
      await writeJson(join(scratch, 'package.json'), project);
      const run = await requireNpm()(['install', '--package-lock-only'], { cwd: scratch, registry: deps.registryUrl(), timeoutMs: deps.timeoutMs() });
      const lock = run.code === 0 ? await readJson<{ packages?: Record<string, { version?: string; hasInstallScript?: boolean }> }>(join(scratch, 'package-lock.json')) : null;
      if (!lock?.packages) {
        deps.log('npm could not resolve dependencies', { packageId: summary.id, output: npmFailureText(run) });
        throw deps.refuse(502, 'npm_failed', `npm could not resolve what ${summary.id} depends on. The host log has npm's output.`);
      }
      const dependencies = new Set<string>();
      const scripts = new Set(summary.installScripts);
      for (const [path, entry] of Object.entries(lock.packages)) {
        if (path === '') continue;
        const name = path.slice(path.lastIndexOf('node_modules/') + 'node_modules/'.length);
        dependencies.add(`${name}@${entry.version ?? '?'}`);
        if (entry.hasInstallScript) scripts.add(name);
      }
      return { dependencies: [...dependencies].sort(), installScripts: [...scripts].sort() };
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  };

  return { refuseUnlisted, provenanceOf, sharedNames, judge, resolveDependencies };
}

/** The callback hook modules (manifest `hooks` and a `hooks.json`) that bind to no file of the package itself. */
function unboundHookModules(id: string, block: Partial<PackageDefinition>, hooksJson: string | null): string[] {
  let filed: unknown = [];
  try {
    filed = hooksJson ? JSON.parse(hooksJson) : [];
  } catch {
    filed = [];
  }
  const listed = (filed as { hooks?: unknown } | null)?.hooks;
  const hooks = [...(block.hooks ?? []), ...(Array.isArray(listed) ? listed : [])] as Array<{ handler?: { kind?: unknown; module?: unknown } }>;
  return hooks.flatMap((h) => h?.handler?.kind === 'callback' && (typeof h.handler.module !== 'string' || packageHookModulePath(id, h.handler.module) === null) ? [String(h.handler.module)] : []);
}
