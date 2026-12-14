/**
 * Shared builtin package constants and utilities.
 *
 * Zero-runtime-dependency module (only node:fs/path/module) to avoid circular
 * imports. bootstrap.ts, builtinFeatures.ts, packageRecords.ts and the runtime
 * package install (`packages/install/`) import from here.
 *
 * Discovery model (W6 golden-sparking-seal, generalized by crystalline-lagoon):
 *   - The host's own `neuralis/package.json#dependencies` is the source of
 *     truth AND the authorization boundary: only whoever controls the deploy
 *     config / image build (admin / core team) can put a package there.
 *   - A dep is a builtin iff its own `package.json` carries a `neuralis`
 *     manifest block (scope-agnostic — `@neuralis/*` and `@company/*` alike;
 *     a plain npm dep like `zod` has no block and is auto-skipped) and is not
 *     reference-only (explicit set below, or `neuralis.referenceOnly: true`).
 *   - Roots resolve through Node's standard module resolution
 *     (`require.resolve('<id>/package.json')`) — the ONE discovery path, from
 *     the host root (and, for the record's rows below, from their bytes' root).
 *     Monorepo dev resolves pnpm workspace symlinks; the image holds every
 *     package (any scope, any source) as a real `node_modules/<id>` directory.
 *   - The platform's runtime install record (`<appRoot>/config/packages.lock.json`,
 *     which `neuralis package install` writes — the same admin trust act,
 *     taken by a person through the host's install transaction) adds its
 *     `installed`/`linked` code rows to that set, resolved from their bytes in
 *     `<home>/packages` (npm's `package.json` there is never read: a hand-written
 *     line adds nothing). A row the host's own dependencies name is left out — the
 *     image's copy wins (`shadowed`). Read once per process: active from the next start.
 *   - The host itself is the third arm (`HOST_PACKAGE_ID`, markdown-only).
 *   - `NEURALIS_BUILTINS` overrides the discovered list with FULL package ids
 *     (`@neuralis/agent-core`; the host's own package always stays in it).
 */

import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { installRowReaches, installScopeKey, parseInstallRecordFile, type CodeReach, type CodeReachResolver, type InstallRecord, type PackageDefinition, type PackageLoadOptions, type RuntimeLoaderPort } from '@neuralis/package-system/contracts';
import { hostTreeRoot, installRecordPath, pluginCacheDir, resolveNeuralisHome } from '@neuralis/package-system/paths';

/**
 * The host root holding the LIVE package.json (deps = the builtin
 * authorization surface; the image build adds a line for every recorded
 * package it builds in).
 *
 * The host package that holds this file (`<root>/src/server/host/`), so an
 * operator verb reads the code that runs, whatever folder it was typed in.
 * The one exception is the BUILT server in `_runtime/` (the image's Dockerfile
 * CMD, `neuralis up`): the standalone flatten moved its chunks, so Turbopack's
 * `import.meta.url` there names a file that is not on disk, and
 * `_runtime/package.json` is only a build-time COPY inside the anon volume —
 * reading it would make the dependency lines the image build adds
 * invisible. That server anchors one level up, at the real
 * `/neuralis/package.json` (`hostTreeRoot`).
 */
export function resolveHostRoot(cwd: string, moduleFile: string): string {
  const runtimeParent = hostTreeRoot(cwd);
  return runtimeParent !== cwd ? runtimeParent : resolve(dirname(moduleFile), '..', '..', '..');
}

export const HOST_ROOT = resolveHostRoot(process.cwd(), fileURLToPath(import.meta.url));

// Module resolution anchored at the host root: the resolver walks
// <hostRoot>/node_modules/<id>/ — identical for monorepo dev (pnpm workspace
// symlinks) and the image (real directories).
const require_ = createRequire(join(HOST_ROOT, 'package.json'));

function resolveDepPackageJsonPath(name: string): string {
  return require_.resolve(`${name}/package.json`);
}

/**
 * Reference / documentation-only packages that may appear as deps so authors
 * can read them, but must NEVER auto-load.
 *
 * LOAD-BEARING (R2): exclusion runs BEFORE the host's native
 * trust-overwrite in bootstrap.ts, and that ORDER is the whole point. The
 * `examples/*` trees are VALID manifests — they pass every validator; the only
 * thing keeping them out of the runtime is their own `neuralis.referenceOnly`
 * flag. A manifest field is author-controlled, so a tree that LOSES that flag
 * (an edit, a bad merge, a fork someone adds to the deps) would be promoted to
 * `native` and loaded in-process. This set is the defence-in-depth that
 * does not depend on the package telling the truth about itself. Do not remove
 * it as "redundant" with the `referenceOnly` signal — redundancy is the feature.
 */
const REFERENCE_ONLY_PACKAGE_IDS = new Set<string>([
  '@neuralis/package-system',
  '@neuralis/example-builtin',
  '@example/project-package',
]);

interface HostPackageJson {
  dependencies?: Record<string, string>;
}

/** The slice of a dep's package.json the discovery signal reads. */
export interface DepManifest {
  neuralis?: { referenceOnly?: boolean } & Record<string, unknown>;
}

/**
 * Pure discovery core — selects builtin package ids from a deps map.
 *
 * Exclusion order (R2, load-bearing): reference-only set → manifest
 * unreadable → no `neuralis` block → `neuralis.referenceOnly` opt-out.
 * Only ids that pass EVERY exclusion may later receive the host-assigned
 * `native` trust in bootstrap.ts.
 */
export function selectBuiltinPackageIds(
  deps: Record<string, string>,
  readDepManifest: (name: string) => DepManifest | undefined,
): string[] {
  const ids: string[] = [];
  for (const name of Object.keys(deps)) {
    if (REFERENCE_ONLY_PACKAGE_IDS.has(name)) continue;
    const manifest = readDepManifest(name);
    const block = manifest?.neuralis;
    if (!block || typeof block !== 'object') continue;
    if (block.referenceOnly === true) continue;
    ids.push(name);
  }
  return ids.sort();
}

/**
 * The dependency lines discovery reads from the manifest at `HOST_ROOT`.
 *
 * The host's own manifest is read as it is. An npm install folder — a manifest
 * that DEPENDS on the host package `neuralis` — is where an operator command
 * runs on that channel; its builtins are what the image it runs carries: the
 * host package's own lines plus the folder's other lines, the union the derived
 * image's manifest holds (`operatorInstall` in `scripts/build/build-workspace.mjs`).
 * Without it the operator CLI would see only the folder's lines and no
 * `@neuralis/*` builtin at all.
 */
export function builtinDependencyLines(
  manifest: HostPackageJson,
  readHostPackage: () => HostPackageJson,
): Record<string, string> {
  const { neuralis: hostSpec, ...lines } = manifest.dependencies ?? {};
  if (typeof hostSpec !== 'string') return manifest.dependencies ?? {};
  return { ...(readHostPackage().dependencies ?? {}), ...lines };
}

function hostDependencyLines(): Record<string, string> {
  // Read the host's LIVE package.json directly (HOST_ROOT — not
  // `__dirname`-relative: the dist output is bundled into chunked .js files
  // by Next.js, so `__dirname` points somewhere inside .next/server/).
  const hostPkgPath = join(HOST_ROOT, 'package.json');
  const hostPkg = JSON.parse(readFileSync(hostPkgPath, 'utf-8')) as HostPackageJson;
  return builtinDependencyLines(hostPkg, () => JSON.parse(readFileSync(resolveDepPackageJsonPath('neuralis'), 'utf-8')) as HostPackageJson);
}

// ---------------------------------------------------------------------------
// The runtime install record (`<appRoot>/config/packages.lock.json`) and its bytes (`<home>/packages/cache/<dir>`)
// ---------------------------------------------------------------------------

// The same home resolver `getEnv()` reads, so the record is the one the
// install transaction writes.
const HOME = resolveNeuralisHome();

/** Whether a row reaches every caller: a platform row for every project. */
function reachesEveryone(row: InstallRecord): boolean {
  return row.scope.level === 'platform' && !(row.for as { projects?: string[] } | undefined)?.projects?.length;
}

/**
 * A code row a start may load in the host: a platform row of any audience
 * (`for` narrows it to its projects through `codeReachOf`, which every route,
 * hide-list and fan-out reads), `installed` or `linked` (every other state has
 * no bytes to load). A project, user or agent row never loads in the host.
 */
export function isLoadableRuntimeRow(row: InstallRecord): boolean {
  return row.kind === 'code' && row.scope.level === 'platform' && (row.state === 'installed' || row.state === 'linked');
}

/**
 * The record as this start reads it: the loadable rows, each in its own store
 * folder (`dir`). An absent file is an empty record; a file that fails the
 * kernel's rules is `unreadable` and contributes nothing — never partly read.
 */
export function readRuntimeRecord(path: string = installRecordPath(HOME.appRoot)): { rows: InstallRecord[]; hosted: InstallRecord[]; unreadable: boolean } {
  let text: string | null = null;
  try {
    text = readFileSync(path, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return { rows: [], hosted: [], unreadable: true };
  }
  const parsed = parseInstallRecordFile(text, new Set());
  if (!parsed.ok) return { rows: [], hosted: [], unreadable: true };
  return { rows: parsed.file.packages.filter(isLoadableRuntimeRow), hosted: parsed.file.packages.filter(isHostedRuntimeRow), unreadable: false };
}

/**
 * The scoped code rows (project, user, agent level) a start hands to package
 * runners — never to a host slot: their code is imported only inside the
 * level's confined runner.
 */
export function isHostedRuntimeRow(row: InstallRecord): boolean {
  return row.kind === 'code' && row.scope.level !== 'platform' && row.state === 'installed';
}

/** A record row's store folder: `<home>/packages/cache/<dir>` (an installed code row always names one). */
export function runtimeRowTree(row: Pick<InstallRecord, 'dir'>, home: string = HOME.home): string | undefined {
  return row.dir ? pluginCacheDir(home, row.dir) : undefined;
}

/**
 * The host's own package: `HOST_ROOT` itself, under the host's package name —
 * never a dependency line, never resolved through `require`. Its tree is the
 * server's own code, so it loads markdown only (`BUILTIN_LOAD_OPTIONS`).
 */
export const HOST_PACKAGE_ID = 'neuralis';

/** What discovery found: every builtin's root, which came from the record, and which record entries the host's own lines shadow. */
export type BuiltinDiscovery = {
  roots: ReadonlyMap<string, string>;
  runtimeInstalled: ReadonlySet<string>;
  shadowed: readonly string[];
};

/**
 * Pure discovery over both manifests and the host's own root. Each runs the
 * SAME exclusion order (`selectBuiltinPackageIds`), resolved from its own root;
 * a record line whose name the host's lines carry, or the host's own name, is
 * never read (the image's copy wins). An id whose `package.json` path cannot be
 * resolved has no root and is no builtin.
 */
export function discoverBuiltinRoots(input: {
  hostRoot: string;
  hostLines: Record<string, string>;
  recordLines: Record<string, string>;
  resolveHost: (name: string) => string;
  resolveRecord: (name: string) => string;
  readManifest: (packageJsonPath: string) => DepManifest | undefined;
}): BuiltinDiscovery {
  const roots = new Map<string, string>();
  // A dep that is not installed, or whose `exports` map does not expose
  // `./package.json`, cannot be a Neuralis package (the authoring spec requires
  // a resolvable package.json), so skipping it is safe.
  const reader = (resolve: (name: string) => string) => (name: string): DepManifest | undefined => {
    try {
      return input.readManifest(resolve(name));
    } catch {
      return undefined;
    }
  };
  for (const id of selectBuiltinPackageIds(input.hostLines, reader(input.resolveHost))) roots.set(id, dirname(input.resolveHost(id)));
  const host = reader(() => join(input.hostRoot, 'package.json'));
  if (selectBuiltinPackageIds({ [HOST_PACKAGE_ID]: '' }, host).length === 1) roots.set(HOST_PACKAGE_ID, input.hostRoot);
  const hostNamed = (name: string): boolean => name in input.hostLines || name === HOST_PACKAGE_ID;
  const shadowed = Object.keys(input.recordLines).filter(hostNamed).sort();
  const own = Object.fromEntries(Object.entries(input.recordLines).filter(([name]) => !hostNamed(name)));
  const runtimeInstalled = new Set<string>();
  for (const id of selectBuiltinPackageIds(own, reader(input.resolveRecord))) {
    roots.set(id, dirname(input.resolveRecord(id)));
    runtimeInstalled.add(id);
  }
  return { roots, runtimeInstalled, shadowed };
}

const _envOverride = process.env.NEURALIS_BUILTINS?.split(',').map(s => s.trim()).filter(Boolean);
const _record = readRuntimeRecord();
// A row's line is its content hash: what `list` compares to tell a start's copy from an approved new one.
const _recordLines = Object.fromEntries(_record.rows.map((row) => [row.name, row.contentHash ?? '']));
const _recordTrees = new Map(_record.rows.flatMap((row) => { const tree = runtimeRowTree(row); return tree ? [[row.name, tree] as const] : []; }));
const _discovery = discoverBuiltinRoots({
  hostRoot: HOST_ROOT,
  hostLines: hostDependencyLines(),
  recordLines: _recordLines,
  resolveHost: resolveDepPackageJsonPath,
  resolveRecord: (name) => {
    const tree = _recordTrees.get(name);
    if (tree === undefined) throw new Error(`${name} names no store folder`);
    return join(tree, 'package.json');
  },
  readManifest: (path) => JSON.parse(readFileSync(path, 'utf-8')) as DepManifest,
});

/** Full package ids of every discovered builtin (scope-agnostic): the host's lines, its own package, the record's. */
export const BUILTIN_PACKAGE_IDS: ReadonlySet<string> = new Set(
  _envOverride && _envOverride.length > 0
    ? [..._envOverride, ...(_discovery.roots.has(HOST_PACKAGE_ID) ? [HOST_PACKAGE_ID] : [])]
    : [..._discovery.roots.keys()].sort(),
);

/**
 * The record as this process read it: its loadable rows, each row's line (its
 * content hash), the builtins discovered from it,
 * the entries the host shadows, and whether it was unreadable.
 */
export const RUNTIME_INSTALL_DISCOVERY: Readonly<{
  rows: readonly InstallRecord[];
  /** The scoped code rows this start hands to package runners. */
  hosted: readonly InstallRecord[];
  lines: Readonly<Record<string, string>>;
  installed: ReadonlySet<string>;
  shadowed: readonly string[];
  unreadable: boolean;
}> = {
  rows: _record.rows,
  hosted: _record.hosted,
  lines: _recordLines,
  installed: _discovery.runtimeInstalled,
  shadowed: _discovery.shadowed,
  unreadable: _record.unreadable,
};

type CodeReachCaller = Parameters<CodeReachResolver>[1];

/**
 * The scoped code rows the package runners host NOW, by name: the boot read,
 * then every install, update and removal while the host runs. A hosted name
 * always has its rows here, so its reach is the rows' scope — never `exempt`.
 * ONE table per process on `globalThis`: the install that writes it and the
 * routes that read it sit in different bundles, each with its own copy of this
 * module (a module-level map would leave every route on the boot read).
 */
const hostedRowsByName: Map<string, InstallRecord[]> = ((globalThis as Record<string, unknown>)['__neuralis_hosted_rows_by_name__'] ??= (() => {
  const seed = new Map<string, InstallRecord[]>();
  for (const row of RUNTIME_INSTALL_DISCOVERY.hosted) seed.set(row.name, [...(seed.get(row.name) ?? []), row]);
  return seed;
})()) as Map<string, InstallRecord[]>;

/** Record a hosted row (install / update) or drop one (`null`): what `codeReachOf` answers for scoped code. */
export function setHostedRuntimeRow(name: string, scopeKey: string, row: InstallRecord | null): void {
  const rest = (hostedRowsByName.get(name) ?? []).filter((r) => installScopeKey(r.scope) !== scopeKey);
  const next = row ? [...rest, row] : rest;
  if (next.length > 0) hostedRowsByName.set(name, next);
  else hostedRowsByName.delete(name);
}

/** The rows of hosted `name` in this project, one per level. */
export function hostedRowsIn(name: string, projectId: string): InstallRecord[] {
  return (hostedRowsByName.get(name) ?? []).filter((row) => row.scope.level !== 'platform' && row.scope.projectId === projectId);
}

/**
 * The names the package runners host now. A hosted name is a host package
 * like a builtin — never a project's — and its reach is its rows' scope, so
 * every visibility ladder judges it by `codeReachOf` (never `exempt`).
 */
export function hostedNames(): readonly string[] {
  return [...hostedRowsByName.keys()];
}

/** Is `id` a name the package runners host now? */
export function isHostedName(id: string): boolean {
  return hostedRowsByName.has(id);
}

/** The hosted row of `name` at exactly this level, as the runners host it now. */
export function hostedRuntimeRow(name: string, scopeKey: string): InstallRecord | undefined {
  return hostedRowsByName.get(name)?.find((r) => installScopeKey(r.scope) === scopeKey);
}

/** The rows this start loaded `id` from — none when the image's copy wins or no row names it; a hosted name's scoped rows. */
function runtimeRowsOf(id: string): InstallRecord[] {
  const hosted = hostedRowsByName.get(id);
  if (hosted) return hosted;
  return RUNTIME_INSTALL_DISCOVERY.installed.has(id) ? RUNTIME_INSTALL_DISCOVERY.rows.filter((row) => row.name === id) : [];
}

/** `CodeReach` over one name's runtime rows: no row, or one for every project, is `exempt`; else `reaches` when any row reaches the caller, otherwise `hidden`. */
export function codeReachOfRows(rows: readonly InstallRecord[], caller: CodeReachCaller): CodeReach {
  if (rows.length === 0 || rows.some(reachesEveryone)) return 'exempt';
  return rows.some((row) => installRowReaches(row, caller)) ? 'reaches' : 'hidden';
}

/** How a loaded package reaches `caller`, from the record this process read (the runtime provider's `codeReach`). */
export const codeReachOf: CodeReachResolver = (id, caller) => codeReachOfRows(runtimeRowsOf(id), caller);

/** The runtime row `id` loaded from that reaches `caller`; without a caller, the one that reaches every project. */
export function runtimeRowOf(id: string, caller?: CodeReachCaller): InstallRecord | undefined {
  return runtimeRowsOf(id).find((row) => (caller ? installRowReaches(row, caller) : reachesEveryone(row)));
}

/** Every dependency name the host's own manifest carries (an image copy wins over the record by name). */
export function hostDependencyNames(): ReadonlySet<string> {
  return new Set(Object.keys(hostDependencyLines()));
}

/** The root of one of the host's own dependencies (a peer the record links to); throws when the host has none. */
export function resolveHostDependencyRoot(name: string): string {
  return dirname(resolveDepPackageJsonPath(name));
}

// ---------------------------------------------------------------------------
// Builtin root resolution + host-assigned trust
// ---------------------------------------------------------------------------

/** A builtin's root: discovery's answer, else (an env-override id) the host root's resolver. */
export function resolveBuiltinRoot(packageId: string): string {
  return _discovery.roots.get(packageId) ?? dirname(resolveDepPackageJsonPath(packageId));
}

/** Every builtin's root, by id (the runtime provider's `packageRoots`). */
export const BUILTIN_ROOTS: ReadonlyMap<string, string> = new Map([...BUILTIN_PACKAGE_IDS].map((id) => [id, resolveBuiltinRoot(id)]));

/**
 * How a builtin loads when not `'all'` (the runtime provider's
 * `builtinLoadOptions`): the host's own package, markdown only — nothing of
 * the server's tree is imported, registered or granted.
 */
export const BUILTIN_LOAD_OPTIONS: ReadonlyMap<string, Pick<PackageLoadOptions, 'contributions'>> = new Map(
  BUILTIN_PACKAGE_IDS.has(HOST_PACKAGE_ID) ? [[HOST_PACKAGE_ID, { contributions: 'markdown-only' }]] : [],
);

/**
 * ⛔ Fail closed after boot: a builtin `BUILTIN_LOAD_OPTIONS` names that the
 * runtime loaded in another mode (a provider, or a stale build of one, that
 * ignored `builtinLoadOptions`) is unloaded — its contributions and its read
 * root go with it. Returns the ids it unloaded.
 */
export async function enforceBuiltinLoadModes(
  loader: Pick<RuntimeLoaderPort, 'getStatus' | 'unload'>,
  modes: ReadonlyMap<string, Pick<PackageLoadOptions, 'contributions'>>,
  logger: { error: (msg: string, meta?: Record<string, unknown>) => void },
): Promise<string[]> {
  const unloaded: string[] = [];
  for (const [id, wanted] of modes) {
    const status = loader.getStatus(id);
    if (!status || (status.loadOptions?.contributions ?? 'all') === (wanted.contributions ?? 'all')) continue;
    await loader.unload(id);
    unloaded.push(id);
    logger.error('builtin unloaded — the runtime did not load it the way the host named', { packageId: id, wanted: wanted.contributions ?? 'all', loaded: status.loadOptions?.contributions ?? 'all' });
  }
  return unloaded;
}

/**
 * Every builtin as its RAW manifest (`package.json#neuralis`), id set from the
 * discovered dep name and trust stamped by SOURCE (`assignBuiltinProvenance`). The
 * runtime provider resolves each one's files from its root; the host needs the
 * manifest alone — `provides`, `configSettings[]` and `credentials[]` are
 * manifest fields. An unreadable manifest fails the boot: every id here already
 * passed discovery, which read the same file.
 */
export async function readBuiltinManifests(roots: ReadonlyMap<string, string> = BUILTIN_ROOTS): Promise<PackageDefinition[]> {
  return Promise.all(
    [...roots].map(async ([id, root]) => {
      const raw = await readFile(join(root, 'package.json'), 'utf-8');
      const manifest = (JSON.parse(raw) as { neuralis?: Partial<PackageDefinition> }).neuralis;
      if (!manifest) throw new Error(`builtin "${id}" has no neuralis manifest block`);
      // A builtin is NAMED by its package id (`@neuralis/admin`): every surface
      // that lists packages shows builtins under one uniform name. The manifest
      // `name` is a label for project/installed packages only.
      return assignBuiltinProvenance({ ...manifest, id, name: id } as PackageDefinition);
    }),
  );
}

/**
 * Host-assigned PROVENANCE for a builtin of either install slot (the host's
 * `package.json#dependencies` and the runtime install record): being listed
 * there is the admin trust act, so the host stamps BOTH halves of the code-import
 * gate (`isHostOwnedBuiltin` in agent-core's loader) — `source.kind: 'neuralis'`
 * and `access.trust: 'native'` — overwriting whatever the manifest says.
 * A manifest neither needs nor can claim either: one forgetting them must not
 * load as a partial `untrusted-node` package, one declaring them is ignored.
 * MUST only be called on ids that passed the discovery exclusions (R2 ordering
 * — never on reference-only / blockless packages).
 */
export function assignBuiltinProvenance(definition: PackageDefinition): PackageDefinition {
  return {
    ...definition,
    source: { kind: 'neuralis' },
    access: { ...definition.access, trust: 'native' },
  };
}
