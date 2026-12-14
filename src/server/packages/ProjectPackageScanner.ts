/**
 * Project-level package scanner.
 *
 * Reads one source package folder (the project's `_packages/` is the
 * `packages` source's) for installed, authored, and agent-created packages; a
 * detected package root is scanned root-only. No scanner watches the disk: the
 * source's sync watch signals a change and the host re-reads the folder.
 * Directory listing IS the catalog — no separate `catalog.json` or app-zone storage. Every byte comes
 * through the scanner's ONE `PackageReader`: this disk, or a paired device's
 * folder over its link (nothing of it is copied here).
 */

import { dirname, join } from 'node:path';
import { resolvePackageDefinitionFromRoot } from '@neuralis/agent-core';
import { localPackageReader } from '@neuralis/package-system/data';
import type { MarketplaceEntryOverlay, PackageDefinition, PackageReader, SourceScope } from '@neuralis/package-system/contracts';
import { isPackageDirListing, isUsableManifestContent, MARKETPLACE_FILES, pickMarketplaceFile, readMarketplace } from '@neuralis/package-system/source';
import { assertProjectPackageIdAllowed, sanitizeProjectPackageDefinition, type ProjectPackageRecord } from './packageRecords';
import { BUILTIN_PACKAGE_IDS } from '../host/builtinSlots';

type Logger = {
  info: (msg: string, meta?: Record<string, unknown>) => void;
  warn: (msg: string, meta?: Record<string, unknown>) => void;
  debug?: (msg: string, meta?: Record<string, unknown>) => void;
};

// ---------------------------------------------------------------------------
// Scanner
// ---------------------------------------------------------------------------

/** A package folder the scanner could not resolve: its slug, root and the reason (no path in it). */
/** `twin`: the folder is a built-in's own tree, already loaded — the typed code beside the sentence. */
export type RefusedPackageFolder = { slug: string; packageRoot: string; reason: string; twin?: { code: 'builtin-twin'; twinOf: string } };

/** The source a listing names its manifest-less packages for: its slug, and whether the scanned folder IS the source root. */
/** `installed`: the name an installed root's record row gives — its folder is a version leaf, never a name. */
export type PackageNaming = { source: string; atSourceRoot: boolean; installed?: string };

export class ProjectPackageScanner {
  readonly #packagesDir: string;
  readonly #reader: PackageReader;
  readonly #cache = new Map<string, ProjectPackageRecord>();
  /** Slug → folder name of each cached package without a usable manifest: its name is the source's to give. */
  readonly #derived = new Map<string, string>();
  readonly #logger: Logger;

  #present: Set<string> | null = null;
  #complete = false;
  #missingWithReachableParent = false;
  /** A device folder that is unreachable: the last records stay, listed as not available. */
  #unavailable = false;

  get scanComplete(): boolean { return this.#complete; }
  get missingWithReachableParent(): boolean { return this.#missingWithReachableParent; }
  /** True while this scanner's device is unreachable (never for this disk). */
  get unavailable(): boolean { return this.#unavailable; }

  /** Only a successfully listed source root can prove a child absent. */
  isConfirmedDeleted(packageRoot: string): boolean {
    return this.#present !== null && !this.#present.has(packageRoot);
  }

  #stopAvailability: (() => void) | null = null;
  /** Package folders of the last complete listing that failed to resolve, with the reason. */
  readonly #refused = new Map<string, RefusedPackageFolder>();
  #rescanTimer: NodeJS.Timeout | null = null;
  #rescanPending: Promise<number> | null = null;
  /** The settled-or-running last scan: the next one chains on it. */
  #scanTail: Promise<unknown> = Promise.resolve();
  /** One change listener per project that scans this directory; a re-registration replaces. */
  readonly #listeners = new Map<string, () => void>();

  /**
   * @param packagesDir Absolute root scanned for packages: a source's package
   *   folder, resolved (the source root joined with the folder) — on a
   *   device, its path there.
   * @param reader Where the bytes are (default: this disk).
   * @param rootOnly A detected package root: the folder itself is the one
   *   package, loaded `markdown-only`; its children are never enumerated —
   *   unless it is a SOURCE's root (`true`) holding a catalogue whose entries
   *   resolve inside it: then each such entry is a package, in place of the
   *   folder. An installed root (`'installed'`) is one package whatever it holds.
   * @param entry An installed catalogue entry's own fields (its row's
   *   `marketplace.entry`): the boundary its load draws.
   */
  constructor(packagesDir: string, logger: Logger, reader: PackageReader = localPackageReader, rootOnly: boolean | 'installed' = false, entry?: MarketplaceEntryOverlay) {
    this.#packagesDir = packagesDir;
    this.#logger = logger;
    this.#reader = reader;
    this.#rootOnly = rootOnly !== false;
    this.#installed = rootOnly === 'installed';
    this.#splitsCatalogue = rootOnly === true && !entry;
    this.#entry = entry;
  }

  /** An installed root: never split, and a named root `plugin.json` is its manifest. */
  readonly #installed: boolean;
  readonly #splitsCatalogue: boolean;

  readonly #entry: MarketplaceEntryOverlay | undefined;

  readonly #rootOnly: boolean;

  get rootOnly(): boolean {
    return this.#rootOnly;
  }

  get packagesDir(): string {
    return this.#packagesDir;
  }

  get reader(): PackageReader {
    return this.#reader;
  }

  // ---- Scan ---------------------------------------------------------------

  /**
   * One scan at a time per scanner: a second caller's scan starts when the
   * running one settled. Two at once would share the reader's per-scan state
   * — the second `beginScan()` clears the unreachable mark the first scan's
   * end check reads, and a failed read would commit as a deletion.
   */
  scan(): Promise<number> {
    const run = this.#scanTail.then(() => this.#scanOnce(), () => this.#scanOnce());
    this.#scanTail = run.catch(() => undefined);
    return run;
  }

  async #scanOnce(): Promise<number> {
    this.#present = null;
    this.#complete = false;
    this.#missingWithReachableParent = false;
    const reader = this.#reader;
    reader.beginScan?.();
    // An unreachable non-local folder (a device's, a connector source's) proves
    // nothing absent: its last records stay (listed as not available), and no
    // deletion can be confirmed from here.
    const unreachable = (): number => {
      this.#unavailable = true;
      return this.#cache.size;
    };
    if (reader.available?.() === false) return unreachable();
    let stat: Awaited<ReturnType<PackageReader['stat']>>;
    try {
      stat = await reader.stat(this.#packagesDir);
    } catch {
      if (reader.transport !== 'local') return unreachable();
      stat = null;
    }

    if (!stat?.isDirectory) {
      if (stat === null) {
        try { this.#missingWithReachableParent = (await reader.stat(dirname(this.#packagesDir)))?.isDirectory === true; }
        catch { this.#missingWithReachableParent = false; }
      }
      this.#unavailable = false;
      this.#cache.clear();
      this.#refused.clear();
      return 0;
    }

    let entries: string[];
    let names: string[];
    try {
      entries = (await reader.list(this.#packagesDir)).map((entry) => entry.name);
      names = entries;
    } catch {
      if (reader.transport !== 'local') return unreachable();
      this.#cache.clear();
      this.#refused.clear();
      return 0;
    }

    const present = new Set([this.#packagesDir, ...entries.map((slug) => join(this.#packagesDir, slug))]);
    if (this.#rootOnly) entries = [''];
    else if (isPackageDirListing(entries)) entries.unshift('');
    const seen = new Set<string>();
    // A source root's catalogue draws its packages: one per entry inside it, keyed `\0<entry>`, in place of the root.
    const catalogue = this.#splitsCatalogue ? await this.#catalogueEntries(entries.includes('') ? names : []) : [];
    if (catalogue.length > 0) entries = catalogue.map((e) => `\0${e.name}`);

    // This disk resolves the folders in parallel; a link is asked one folder at a time (a burst is `device_busy`).
    const resolve = async (slug: string): Promise<{ slug: string; record: ProjectPackageRecord | null; skipped?: string; twin?: RefusedPackageFolder['twin']; leaf?: string } | null> => {
      const entry = slug.startsWith('\0') ? catalogue.find((e) => `\0${e.name}` === slug) : undefined;
      if (entry) return { slug, ...(await this.#resolvePackage('', join(this.#packagesDir, ...entry.rel.split('/').filter(Boolean)), entry)) };
      const packageRoot = join(this.#packagesDir, slug);
      if (slug !== '' && !(await isPackageFolder(reader, packageRoot))) return null;
      return { slug, ...(await this.#resolvePackage(slug, packageRoot)) };
    };
    const results: PromiseSettledResult<Awaited<ReturnType<typeof resolve>>>[] = [];
    if (reader.transport === 'local') results.push(...await Promise.allSettled(entries.map(resolve)));
    else for (const slug of entries) results.push(...await Promise.allSettled([resolve(slug)]));

    // A link that dropped mid-scan leaves a partial answer — keep the last one.
    if (reader.available?.() === false) return unreachable();
    this.#unavailable = false;
    this.#present = present;
    this.#complete = results.every((result) => result.status === 'fulfilled');
    let count = 0;
    this.#derived.clear();
    for (const result of results) {
      if (result.status !== 'fulfilled' || !result.value?.record) continue;
      const { slug, record, leaf } = result.value;
      this.#cache.set(slug, record);
      if (leaf !== undefined) this.#derived.set(slug, leaf);
      seen.add(slug);
      count++;
    }

    // A folder that holds a package but did not resolve is kept with its reason
    // (diagnostics name it); the reason never carries the folder's path.
    this.#refused.clear();
    for (let i = 0; i < results.length; i++) {
      const r = results[i];
      if (r.status === 'fulfilled' && r.value?.skipped) {
        this.#refused.set(r.value.slug, { slug: r.value.slug, packageRoot: join(this.#packagesDir, r.value.slug), reason: r.value.skipped, ...(r.value.twin ? { twin: r.value.twin } : {}) });
      } else if (r.status === 'rejected') {
        const slug = entries[i]!;
        const packageRoot = join(this.#packagesDir, slug);
        const raw = r.reason instanceof Error ? r.reason.message : String(r.reason);
        const reason = raw.split(packageRoot).join('<package>').split(this.#packagesDir).join('<folder>');
        this.#refused.set(slug, { slug, packageRoot, reason });
        this.#logger.warn('Failed to resolve project package', { slug, error: String(r.reason) });
      }
    }

    // Remove packages that no longer exist on disk
    for (const key of this.#cache.keys()) {
      if (!seen.has(key)) {
        this.#cache.delete(key);
      }
    }

    if (count > 0) {
      this.#logger.debug?.('Project package scan complete', {
        packagesDir: this.#packagesDir,
        count,
      });
    }

    return count;
  }

  // ---- Debounced rescan ---------------------------------------------------

  rescan(): Promise<number> {
    if (this.#rescanPending) return this.#rescanPending;

    this.#rescanPending = new Promise<number>((resolve) => {
      if (this.#rescanTimer) clearTimeout(this.#rescanTimer);
      this.#rescanTimer = setTimeout(() => {
        this.#rescanTimer = null;
        this.#rescanPending = null;
        resolve(this.scan());
      }, 500);
    });

    return this.#rescanPending;
  }

  // ---- Listeners ----------------------------------------------------------

  /**
   * Register `projectId`'s change listener (a re-registration replaces). The
   * scanner opens no watch: a file change in its folder arrives through the
   * source's sync watch, and the host re-reads the folder. A device folder's
   * reader adds the link's come-and-go — each re-reads the folder (or marks it
   * unreachable) and notifies every listener once.
   */
  addListener(projectId: string, onChange: () => void): void {
    this.#listeners.set(projectId, onChange);
    if (this.#rootOnly || this.#stopAvailability || !this.#reader.onAvailabilityChange) return;
    const notifyAll = (): void => {
      const pending = this.#rescanPending;
      const scanned = this.rescan();
      if (scanned === pending) return;
      scanned.then(() => {
        for (const notify of this.#listeners.values()) notify();
      }).catch((err) => {
        this.#logger.warn('Reachability-triggered rescan failed', { error: String(err) });
      });
    };
    try {
      this.#stopAvailability = this.#reader.onAvailabilityChange(notifyAll);
    } catch (err) {
      this.#logger.warn('Failed to follow the device link of a package folder', { error: String(err) });
    }
  }

  /**
   * Drop `projectId`'s listener. The last one out releases the scanner itself:
   * nobody scans this folder any more, so the registry forgets it, and the
   * next source on it starts from a fresh scanner.
   */
  removeListener(projectId: string): void {
    this.#listeners.delete(projectId);
    if (this.#listeners.size > 0) return;
    this.#stopAvailability?.();
    this.#stopAvailability = null;
    if (this.#rescanTimer) {
      clearTimeout(this.#rescanTimer);
      this.#rescanTimer = null;
    }
    releaseScanner(this);
  }

  get listenerCount(): number {
    return this.#listeners.size;
  }

  // ---- Accessors ----------------------------------------------------------

  /**
   * Drop the in-memory record cache without touching the watcher. Used by the
   * "Clear cache" maintenance op so the next `scan()`/`rescan()` re-reads disk
   * from scratch. `scan()`/`rescan()` already clear `#cache` implicitly; this is
   * the standalone, no-rescan clear.
   */
  clearCache(): void {
    this.#cache.clear();
  }

  /** The folders of the last listing that hold a package which did not resolve. */
  listRefused(): RefusedPackageFolder[] {
    return [...this.#refused.values()];
  }

  /**
   * The cached records. `naming` gives each package without a usable manifest
   * its name for THAT source (a folder is shared by every source that scans
   * it): the folder that is the source root is named after the source, any
   * other after its folder, and a reserved one `<folder>.<source>`; an
   * installed root after its record row.
   */
  listPackages(naming?: PackageNaming): ProjectPackageRecord[] {
    const records = [...this.#cache.values()].map((record) => {
      const leaf = naming ? this.#derived.get(record.slug) : undefined;
      if (leaf === undefined || !naming) return record;
      const name = naming.installed ?? sourceGivenName(record.slug === '' && naming.atSourceRoot ? naming.source : leaf, leaf, naming.source);
      return { ...record, packageId: name, definition: { ...record.definition, id: name, name } };
    });
    if (!this.#unavailable) return records;
    const unavailable = this.#reader.transport === 'connector' ? 'source-offline' as const : 'device-offline' as const;
    return records.map((record) => ({ ...record, unavailable }));
  }

  /** Whether the folder's package is named by its own usable manifest, not given a name by its source. */
  namedByManifest(slug: string): boolean {
    return this.#cache.has(slug) && !this.#derived.has(slug);
  }

  getPackage(slug: string): ProjectPackageRecord | null {
    return this.#cache.get(slug) ?? null;
  }

  getPackageById(packageId: string): ProjectPackageRecord | null {
    for (const record of this.#cache.values()) {
      if (record.packageId === packageId) return record;
    }
    return null;
  }

  // ---- Internal -----------------------------------------------------------

  /**
   * A folder's record, or why it is skipped. A usable manifest names the
   * package; without one (a plain app `package.json`, a `.claude` tree) the
   * name is the source's to give (`listPackages`), so `leaf` is returned and
   * the id checks run on the given name.
   */
  async #resolvePackage(slug: string, packageRoot: string, entry?: CatalogueEntry): Promise<{ record: ProjectPackageRecord | null; skipped?: string; twin?: RefusedPackageFolder['twin']; leaf?: string }> {
    // A catalogue entry is named by the entry; a folder by its usable manifest, else by its source.
    const authored = entry ? entry.name : (await readManifestFields(this.#reader, packageRoot)).id;
    const leaf = slug || folderPackageId(packageRoot);
    const manifestId = authored ?? leaf;

    // DIST1 — `access.trust` is pinned on the SEED, not left for the on-disk
    // manifest to supply. `mergeManifestFromDisk` fills only fields the caller
    // left undefined, so without this pin a project manifest self-declaring
    // `"access": {"trust": "native"}` would reach discovery's trust check
    // and skip the non-native frontmatter sanitize (the rule→docs
    // downgrade) — even though the record is re-forced to untrusted below.
    // Trust is host-assigned; a scanned directory never speaks for itself.
    const seed: PackageDefinition = {
      id: manifestId,
      name: manifestId,
      source: { kind: 'local-dir' },
      access: { trust: 'untrusted' },
      // An entry's fields come from the catalogue file and its files from its folder: the read floor judges both where they are.
      ...(entry ? { catalogue: { file: entry.catalogueFile, folder: entry.rel } } : {}),
    };
    // Every folder this scanner reads is a foreign root the host found (a plugin's manifest fills what `package.json#neuralis` leaves unset).
    const overlay = entry?.overlay ?? this.#entry;
    const foreign = { ...(overlay ? { entry: overlay } : {}), ...(this.#installed ? { installed: true as const } : {}) };

    // DIST1 — metadata-only: project packages are never native, so their
    // dist/src/** route/tool/lifecycle modules are LISTED, never imported.
    // Importing them would run their top-level code in the host process at scan
    // and on every watcher-driven rescan, ahead of any trust gate.
    // A detected root is resolved as it loads (`markdown-only`): its record must not carry the
    // files a wider walk finds, which the loader would keep as inline entries.
    // An entry reads the deeper detected roots it owns (its folder, the component paths it lists); the root's narrowing carves the rest.
    const reader = entry ? this.#reader.admitting?.(catalogueEntryFolders(entry.rel, entry.overlay.fields)) ?? this.#reader : this.#reader;
    const resolved = await resolvePackageDefinitionFromRoot(packageRoot, seed, this.#logger, this.#rootOnly ? 'markdown-only' : 'metadata-only', reader, { foreign });

    const packageId = resolved.definition.id || manifestId;
    // A detected root that is a synced copy of a builtin's own tree is that builtin, already
    // loaded: not a package here. A `_packages/` drop under a builtin id is refused below.
    if (this.#rootOnly && authored !== undefined && BUILTIN_PACKAGE_IDS.has(packageId)) {
      return { record: null, skipped: `Same package as the built-in ${packageId}, which is already loaded`, twin: { code: 'builtin-twin', twinOf: packageId } };
    }
    // Project packages always default to untrusted — trust set via ProjectRecord.packageTrust override
    const trust = 'untrusted' as const;
    // A given name is checked (reserved id, manifest) where the source names it: `toResolvedRecord`.
    if (authored !== undefined) assertProjectPackageIdAllowed(packageId);
    const definition = authored !== undefined
      ? sanitizeProjectPackageDefinition({ ...resolved.definition, id: packageId }, trust)
      : { ...resolved.definition, id: packageId, access: { ...resolved.definition.access, trust } };

    return { ...(authored === undefined ? { leaf } : {}), record: {
      slug,
      packageId,
      definition,
      packageRoot,
      discoveredAt: Date.now(),
      trust,
      ...(reader !== localPackageReader ? { reader } : {}),
      ...(this.#rootOnly ? { contributions: 'markdown-only' as const } : {}),
      foreign,
      ...(entry ? { entry: entry.name } : {}),
    } };
  }

  /**
   * The catalogue entries of this root that resolve inside it (`source: "./"`,
   * `./plugins/x`, a bare folder name) — a git, npm or other remote entry is no
   * folder here. `names`: the root's listing. One read per catalogue file
   * present; empty when there is none. A skill folder no entry names stays
   * unloaded, counted in the log.
   */
  async #catalogueEntries(names: readonly string[]): Promise<CatalogueEntry[]> {
    const files = new Map<string, string>();
    for (const file of MARKETPLACE_FILES) {
      if (!names.includes(file.path.split('/')[0]!)) continue;
      try { files.set(file.path, await this.#reader.readText(join(this.#packagesDir, ...file.path.split('/')))); } catch { /* absent */ }
    }
    const picked = pickMarketplaceFile(files);
    if (!picked) return [];
    const read = readMarketplace(picked.text, { kind: 'path', path: CATALOGUE_ROOT });
    if (!read.ok) return [];
    const out: CatalogueEntry[] = [];
    for (const e of read.marketplace.entries) {
      if (e.source?.source !== 'path' || (e.source.path !== CATALOGUE_ROOT && !e.source.path.startsWith(`${CATALOGUE_ROOT}/`))) continue;
      const rel = e.source.path.slice(CATALOGUE_ROOT.length + 1);
      out.push({ name: e.name, rel, overlay: e.overlay, catalogueFile: picked.path });
    }
    // A `./` entry that keeps the default walk (no `skills` list, or a strict one that adds to it) loads every skill folder.
    const walksDefault = out.some((e) => e.rel === '' && !(e.overlay.strict === false && 'skills' in e.overlay.fields));
    if (out.length > 0 && !walksDefault && names.includes('skills')) {
      const claimed = out.flatMap((e) => (e.rel === '' ? ((e.overlay.fields.skills as unknown[] | undefined) ?? []).map(String) : [`./${e.rel}`]));
      const left = (await this.#reader.list(join(this.#packagesDir, 'skills')).catch(() => []))
        .filter((d) => d.isDirectory && !claimed.some((c) => { const p = c.replace(/^\.\//, '').replace(/\/+$/, ''); return p === 'skills' || p === `skills/${d.name}` || `skills/${d.name}`.startsWith(`${p}/`); }));
      if (left.length > 0) this.#logger.warn('Catalogue entries leave skill folders unloaded', { packagesDir: '<root>', unloaded: left.length });
    }
    return out;
  }
}

/**
 * (pure) The root-relative folders a catalogue entry owns: its own folder (never
 * the root itself) and the component paths it lists (`skills`, `commands`,
 * `agents`, `rules`, relative to its folder). A deeper detected root at or
 * inside one is the entry's to read, and does not load a second time
 * (`withoutCoveredDetectedRoots`).
 */
export function catalogueEntryFolders(folder: string, fields: Readonly<Record<string, unknown>>): string[] {
  const listed = ['skills', 'commands', 'agents', 'rules'].flatMap((key) => {
    const value = fields[key];
    return (Array.isArray(value) ? value : [value]).filter((p): p is string => typeof p === 'string');
  });
  return [folder, ...listed.map((p) => [folder, p].join('/'))]
    .map((p) => p.split('/').filter((part) => part !== '' && part !== '.').join('/'))
    .filter((p) => p !== '' && !p.split('/').includes('..'));
}

/** The synthetic folder a source root's catalogue is read under: an entry inside the root resolves below it. */
const CATALOGUE_ROOT = '/catalogue-root';

/** One catalogue entry inside a source root: its name, its folder and the catalogue file relative to the root, its own fields. */
type CatalogueEntry = { name: string; rel: string; overlay: MarketplaceEntryOverlay; catalogueFile: string };

/** The name a source gives a manifest-less package: `base`, or `<folder>.<source>` when `base` is reserved (still reserved → refused where it loads). */
function sourceGivenName(base: string, leaf: string, source: string): string {
  try {
    assertProjectPackageIdAllowed(base);
    return base;
  } catch {
    return leaf ? `${leaf}.${source}` : base;
  }
}

/** A child folder that holds a package (one of the package markers at its top). */
async function isPackageFolder(reader: PackageReader, packageRoot: string): Promise<boolean> {
  if (!(await reader.stat(packageRoot))?.isDirectory) return false;
  return isPackageDirListing((await reader.list(packageRoot)).map((entry) => entry.name));
}

type ManifestFields = { id?: string; name?: string; version?: string };

/**
 * A package's id, display name and version as its USABLE manifest states them —
 * `package.json` with a `neuralis` block (`neuralis.*` first, then the npm fields), else
 * `neuralis.package.json` — read as text, nothing discovered or imported.
 */
async function readManifestFields(reader: PackageReader, packageRoot: string): Promise<ManifestFields> {
  const text = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);
  try {
    const raw = await reader.readText(join(packageRoot, 'package.json'));
    // A plain app `package.json` (no `neuralis` block) names nothing: the folder is named for where it sits.
    if (!isUsableManifestContent('package.json', raw)) throw new Error('not a package manifest');
    const parsed = JSON.parse(raw) as {
      neuralis?: { id?: unknown; name?: unknown; version?: unknown };
      name?: unknown;
      version?: unknown;
    };
    const id = text(parsed.neuralis?.id) ?? text(parsed.name);
    if (id) return { id, name: text(parsed.neuralis?.name) ?? text(parsed.name) ?? id, version: text(parsed.neuralis?.version) ?? text(parsed.version) };
  } catch { /* no usable package.json */ }
  try {
    const parsed = JSON.parse(await reader.readText(join(packageRoot, 'neuralis.package.json'))) as { id?: unknown; name?: unknown; version?: unknown };
    const id = text(parsed.id);
    if (id) return { id, name: text(parsed.name) ?? id, version: text(parsed.version) };
  } catch { /* no usable neuralis.package.json */ }
  return {};
}

/** One package folder of a root as its manifest names it — never resolved, never loaded. */
/**
 * The scanner's resolver over a tree that is no scanned root yet — an install
 * candidate the host judges before anything of it loads: what it declares
 * (`markdown-only`, as an installed declarative root loads) or the in-process
 * code it would bring (`metadata-only`, nothing imported). The host's one
 * caller of the resolver stays this file.
 */
export function resolveCandidateTree(tree: string, seed: PackageDefinition, mode: 'metadata-only' | 'markdown-only', entry?: MarketplaceEntryOverlay): ReturnType<typeof resolvePackageDefinitionFromRoot> {
  // A declarative candidate is read as it will load: a foreign root (a catalogue entry's boundary too).
  return resolvePackageDefinitionFromRoot(tree, seed, QUIET_LOGGER, mode, localPackageReader, mode === 'markdown-only' ? { foreign: { ...(entry ? { entry } : {}), installed: true } } : {});
}

const QUIET_LOGGER = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined, child: () => QUIET_LOGGER } as never;

export type PackageFolderManifest = { slug: string; packageRoot: string; name: string; version?: string };

/**
 * The package folders under `packagesDir` (the root itself when it IS a
 * package) as their manifests name them: the scanner's own folder test and
 * manifest read, no discovery and no definition — what a switched-off
 * source's folder lists. One listing, then a stat, a listing and at most two
 * manifest reads per child. A missing or unreadable root lists nothing.
 */
export async function readPackageFolderManifests(packagesDir: string, reader: PackageReader = localPackageReader): Promise<PackageFolderManifest[]> {
  let names: string[];
  try {
    names = (await reader.list(packagesDir)).map((entry) => entry.name);
  } catch {
    return [];
  }
  const slugs = isPackageDirListing(names) ? ['', ...names] : names;
  const found = await Promise.all(slugs.map(async (slug): Promise<PackageFolderManifest | null> => {
    const packageRoot = join(packagesDir, slug);
    try {
      if (slug !== '' && !(await isPackageFolder(reader, packageRoot))) return null;
      const fields = await readManifestFields(reader, packageRoot);
      const name = fields.name ?? (slug || folderPackageId(packageRoot));
      return { slug, packageRoot, name, ...(fields.version ? { version: fields.version } : {}) };
    } catch {
      return null;
    }
  }));
  return found.filter((entry): entry is PackageFolderManifest => entry !== null);
}

/**
 * A manifest-less root package's id: its folder's last segment (either
 * separator — a device path may be a Windows one) in the manifest id alphabet,
 * so `.claude` is `claude`. Empty when nothing usable is left; the manifest
 * validator then names the reason.
 */
function folderPackageId(packageRoot: string): string {
  const leaf = packageRoot.split(/[\\/]/).filter(Boolean).pop() ?? '';
  return leaf.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '');
}

// ---------------------------------------------------------------------------
// Singleton registry (one scanner per resolved package dir — A2/MINOR-4)
// ---------------------------------------------------------------------------

const GLOBAL_KEY = '__neuralis_project_package_scanners__' as const;

function getScannerMap(): Map<string, ProjectPackageScanner> {
  const g = globalThis as Record<string, unknown>;
  if (!g[GLOBAL_KEY]) {
    g[GLOBAL_KEY] = new Map<string, ProjectPackageScanner>();
  }
  return g[GLOBAL_KEY] as Map<string, ProjectPackageScanner>;
}

/** The source instance a device-folder scanner serves. */
export type ScannerInstance = { projectId: string; scope: SourceScope; uriRoot: string };

/**
 * Scanner for an arbitrary package directory, keyed by the resolved dir
 * (R2 A2/MINOR-4). Keying by the package dir — not the project root — lets a
 * project hold multiple scanners (default `_packages/` + each
 * source package folder) without one overwriting another. A local folder is
 * shared by every project that scans it (its records' URIs are stamped per
 * entry). A device folder is not: its reader bakes its SOURCE into every URI,
 * so its key carries the reader's identity (a path on a device is not that
 * path on this disk) AND the instance — project, scope, URI root — the
 * records belong to. A local folder read through a narrowing reader (a detected
 * root's excludes) is keyed by that reader too: another exclude set is another scanner.
 */
export function getScannerForDir(packagesDir: string, logger?: Logger, reader?: PackageReader, instance?: ScannerInstance, rootOnly: boolean | 'installed' = false, entry?: MarketplaceEntryOverlay): ProjectPackageScanner {
  const map = getScannerMap();
  const dirKey = reader && reader.transport !== 'local'
    ? [reader.id, instance?.projectId ?? '', JSON.stringify(instance?.scope ?? null), instance?.uriRoot ?? '', packagesDir].join('\0')
    : reader && reader !== localPackageReader ? [reader.id, packagesDir].join('\0') : packagesDir;
  const key = `${rootOnly ? `${dirKey}\0${rootOnly === 'installed' ? 'installed' : 'root'}` : dirKey}${entry ? `\0${JSON.stringify(entry)}` : ''}`;
  const existing = map.get(key);
  if (existing) return existing;

  const fallbackLogger: Logger = logger ?? {
    info: () => {},
    warn: () => {},
  };
  const scanner = new ProjectPackageScanner(packagesDir, fallbackLogger, reader, rootOnly, entry);
  map.set(key, scanner);
  return scanner;
}

/** Forget a scanner nobody listens to (`removeListener`'s last-one-out). */
function releaseScanner(scanner: ProjectPackageScanner): void {
  const map = getScannerMap();
  for (const [key, held] of map) if (held === scanner) map.delete(key);
}

/** Scanner for a project's default `_packages/` drop-zone. */
export function getProjectPackageScanner(projectRoot: string, logger?: Logger): ProjectPackageScanner {
  return getScannerForDir(join(projectRoot, '_packages'), logger);
}
