/**
 * Per-project package activation.
 *
 * Lazily scans and loads each project's packages — every package folder of an
 * enabled source (`_packages/` is the `packages` source's) — when first
 * accessed, and lists the package folders of its switched-off sources without
 * loading them. Multiple projects can be active simultaneously — each gets its
 * own scanners, and their packages are tracked separately in the runtime. No
 * scanner watches the disk: the source's sync watch signals a change.
 */

import { installRowReaches, isPackageFolderPath, packageInstanceId, parsePackageInstanceId } from '@neuralis/package-system/contracts';
import { excludingPackageReader, localPackageReader } from '@neuralis/package-system/data';
import { packageFileUri } from '@neuralis/package-system/access';
import { join } from 'node:path';
import { getLogger } from '../logging/setup';
import { stat } from 'node:fs/promises';
import { catalogueEntryFolders, getScannerForDir, readPackageFolderManifests, type PackageFolderManifest, type ProjectPackageScanner } from './ProjectPackageScanner';
import { getPackageRuntimeManager, type PackageLoadError } from './PackageRuntimeManager';
import { packageFolderInstance, toResolvedRecord } from './packageRecords';
import { heldInstallRows, installedPackageRoots, installedRootHead, installedTwins, type InstalledIdentity, type InstalledLink } from './installedRoots';
import { reservedInstallNames } from './install/installIdentity';
import { BUILTIN_PACKAGE_IDS } from '../host/builtinSlots';
import { getProjectById } from '../store/ProjectStore';
import { getRuntime } from '../host/bootstrap';
import type { InstallRecord, InstalledPackageInfo, MarketplaceEntryOverlay, PackageReader, PackageRootTwinCode, SourcePlane, SourceScope, PackageSourceRoot, PackageSourceRoots } from '@neuralis/package-system/contracts';

type Logger = ReturnType<ReturnType<typeof getLogger>['child']>;

/**
 * A scanner paired with the owning SOURCE scope of the directory it scans
 * (R2b): a source's package folder carries that source's own
 * project/user/agent scope (the project's `_packages/` is the `packages`
 * source's). The scope is stamped onto every record so the runtime can
 * isolate advertise. `source` + `folder` (the `packageFolders` index; absent
 * for a detected root) name it for the source's change signal.
 */
type ScannerEntry = { source: string; folder?: number; rootPath?: string; scanner: ProjectPackageScanner; ownerScope: SourceScope; plane: SourcePlane; uriRoot: string; device?: string; installed?: InstalledIdentity; link?: InstalledLink };
/**
 * A folder to scan; `reader` present ⇒ a device folder read over its link (`dir` is its path there, `device` its id). `plane` is the source's own.
 * `detected` ⇒ a detected package root (`rootPath` its source-relative path): the folder IS the package, loaded `markdown-only`.
 * `installed` ⇒ an installed package's stored tree (`installedRoots.ts`): who the package is, from its record row — and `link`, where it came from.
 */
type FlaggedRoot = { source: string; folder?: number; dir: string; ownerScope: SourceScope; plane: SourcePlane; uriRoot: string; reader?: PackageReader; device?: string; detected?: true; rootPath?: string; installed?: InstalledIdentity; entry?: MarketplaceEntryOverlay; link?: InstalledLink };
/** A package folder of a switched-OFF source on this disk: listed from its manifests, never scanned or loaded. */
type DisabledFolder = { sourceSlug: string; dir: string; ownerScope: SourceScope; uriRoot: string };
/** One enumeration of the project's package roots: what loads, and what is listed only. */
type PackageRoots = { roots: FlaggedRoot[]; disabled: DisabledFolder[] };
/** A listed package folder of a switched-OFF source, under the instance id it loads as when the source is on. */
export type DisabledPackageRow = { packageId: string; sourceSlug: string; name: string; version?: string; originUri: string; ownerScope: SourceScope };

/** After an enumeration failure, the next activation attempt of that project waits this long. */
const ENUMERATION_RETRY_MS = 5_000;

type ActivationState = {
  /** Projects scanned + synced + listening for their sources' change signal. */
  activated: Set<string>;
  /** In-flight activations, so concurrent callers share one. */
  pending: Map<string, Promise<void>>;
  /**
   * All package scanners per activated project (each source's package
   * folders and `on` detected roots), each paired with its owning source scope. The source of truth for re-collecting records on any sync and
   * for the installed-packages overview.
   */
  scanners: Map<string, ScannerEntry[]>;
  /** Per-project chain, so two source changes never re-derive one list concurrently. */
  rederiving: Map<string, Promise<boolean>>;
  /** The source-roots provider the change subscription is armed on (once per runtime). */
  subscribedTo: { roots: PackageSourceRoots; unsubscribe: () => void } | null;
  /** When a project's activation last found its sources unreadable — the retry is spaced from it. */
  failedAt: Map<string, number>;
  /** When a project's unreadable connector-source scanners were last re-read — spaced like `failedAt`. */
  recoveredAt: Map<string, number>;
  /** Per project: the listed package folders of its switched-off sources. */
  disabledRows: Map<string, DisabledPackageRow[]>;
  /** Per project, per disabled folder: its manifests at the folder's last mtime. Dropped on a source change. */
  disabledManifests: Map<string, Map<string, { mtimeMs: number; manifests: PackageFolderManifest[] }>>;
  /** Per project: the detected roots its last sync refused as a package already loaded (`packageRootTwins`). */
  rootTwins: Map<string, ReadonlyMap<string, PackageRootTwin>>;
};

const GLOBAL_KEY = '__neuralis_project_package_activation__' as const;

// ONE copy per process, like the runtime manager and the scanner map: the
// server bundles each evaluate this module, and a per-bundle list would let one
// route's sync unload the packages another route's list loaded.
function activationState(): ActivationState {
  const g = globalThis as Record<string, unknown>;
  if (!g[GLOBAL_KEY]) {
    g[GLOBAL_KEY] = {
      activated: new Set(), pending: new Map(), scanners: new Map(), rederiving: new Map(), subscribedTo: null,
      failedAt: new Map(), recoveredAt: new Map(), disabledRows: new Map(), disabledManifests: new Map(), rootTwins: new Map(),
    } satisfies ActivationState;
  }
  return g[GLOBAL_KEY] as ActivationState;
}

/**
 * Ensure a project's packages are scanned, loaded into the runtime, and
 * re-read on their sources' change signal. Idempotent — subsequent calls are instant no-ops. A
 * project whose sources could not be read is not activated; the next attempt
 * runs at the first call {@link ENUMERATION_RETRY_MS} after the failure.
 */
export async function ensureProjectPackagesLoaded(projectId: string): Promise<void> {
  const state = activationState();
  if (state.activated.has(projectId)) {
    rereadUnreadableRoots(projectId);
    return;
  }
  const failedAt = state.failedAt.get(projectId);
  if (failedAt !== undefined && Date.now() - failedAt < ENUMERATION_RETRY_MS) return;

  // Deduplicate concurrent calls for the same project
  const pending = state.pending.get(projectId);
  if (pending) return pending;

  const promise = activateProject(projectId);
  state.pending.set(projectId, promise);

  try {
    await promise;
  } finally {
    state.pending.delete(projectId);
  }
}

async function activateProject(projectId: string): Promise<void> {
  const logger = getLogger().child('project-packages');
  const state = activationState();

  // Every package folder of an enabled source this process opens, each
  // carrying its source's OWN project/user/agent scope. The packages LOAD
  // here; the per-caller advertise isolation (only the owning user/agent sees
  // them) is enforced downstream at the snapshot + stream boundary via the
  // stamped `ownerScope`. Unreadable sources load nothing and leave the
  // project unactivated.
  const plan = await listPackageRoots(projectId, logger);
  if (plan === null) {
    state.failedAt.set(projectId, Date.now());
    return;
  }
  state.failedAt.delete(projectId);
  const entries = plan.roots.map((root) => entryFor(projectId, root, logger));

  // A re-activation (after clear-cache) drops this project's listener from a
  // scanner the new list no longer holds.
  const previous = activationState().scanners.get(projectId) ?? [];
  activationState().scanners.set(projectId, entries);
  await releaseDropped(projectId, previous, entries);

  // Initial scan of every scanner, then ONE combined sync (the runtime manager
  // unloads packages no longer present, so all records must arrive together).
  await Promise.all(entries.map((e) => e.scanner.scan()));
  await syncFromScanners(projectId, entries, logger, { invalidate: true });
  await refreshDisabledRows(projectId, plan.disabled);

  for (const entry of entries) listenEntry(projectId, entry, logger);

  activationState().activated.add(projectId);
}

/**
 * A connector source's detected root left unreadable by a failed listing or
 * read while its runtime runs is re-read on the next call here, at most once
 * per {@link ENUMERATION_RETRY_MS} per project — no timer. A stopped
 * runtime's root is re-read too (its reader's `available()` also carries the
 * failure mark a scan clears, so it cannot tell the two apart before one),
 * and that scan asks the connector nothing; its start re-reads it through the
 * roots signal anyway. The mirror holds as well: a root this path loaded
 * whose runtime has stopped since is re-read here once — the sources' own
 * probe never saw that run, so it has no stop to signal — and turns not
 * available. Never drop that arm for the probe's signal alone.
 */
function rereadUnreadableRoots(projectId: string): void {
  const state = activationState();
  const last = state.recoveredAt.get(projectId);
  if (last !== undefined && Date.now() - last < ENUMERATION_RETRY_MS) return;
  const stuck = (state.scanners.get(projectId) ?? [])
    .filter((e) => e.scanner.rootOnly && e.scanner.reader.transport === 'connector' && (e.scanner.unavailable || e.scanner.reader.available?.() === false))
    .map((e) => ({ scanner: e.scanner, was: e.scanner.unavailable }));
  if (stuck.length === 0) return;
  state.recoveredAt.set(projectId, Date.now());
  const logger = getLogger().child('project-packages');
  void (async () => {
    await Promise.all(stuck.map((e) => e.scanner.scan()));
    if (stuck.some((e) => e.scanner.unavailable !== e.was)) await syncFromScanners(projectId, state.scanners.get(projectId) ?? [], logger);
  })().catch((err) => logger.warn('Unreadable package source re-read failed', { projectId, error: String(err) }));
}

/** The scanner entry of a root — one scanner per resolved dir (a device folder: per instance). */
function entryFor(projectId: string, root: FlaggedRoot, logger: Logger): ScannerEntry {
  const scanner = getScannerForDir(root.dir, logger, root.reader, { projectId, scope: root.ownerScope, uriRoot: root.uriRoot }, root.installed ? 'installed' : root.detected === true, root.entry);
  return { source: root.source, ...(root.folder !== undefined ? { folder: root.folder } : {}), ...(root.rootPath !== undefined ? { rootPath: root.rootPath } : {}), scanner, ownerScope: root.ownerScope, plane: root.plane, uriRoot: root.uriRoot, ...(root.device ? { device: root.device } : {}), ...(root.installed ? { installed: root.installed } : {}), ...(root.link ? { link: root.link } : {}) };
}

/**
 * A scanner's own re-read (a device folder's link came or went) re-collects
 * records from ALL of the project's scanners (the scanner has already
 * rescanned itself before this fires). The list is read AT FIRE TIME, so a
 * source added since never has its packages unloaded by a sync from an older list.
 */
function listenEntry(projectId: string, { scanner }: ScannerEntry, logger: Logger): void {
  scanner.addListener(projectId, () => {
    const entries = activationState().scanners.get(projectId);
    if (!entries) return;
    syncFromScanners(projectId, entries, logger).catch((err) =>
      logger.warn('Reachability-triggered package sync failed', { projectId, error: String(err) }),
    );
  });
}

async function releaseDropped(projectId: string, previous: readonly ScannerEntry[], next: readonly ScannerEntry[]): Promise<void> {
  const kept = new Set(next.map((e) => e.scanner));
  for (const scanner of new Set(previous.map((e) => e.scanner))) {
    if (!kept.has(scanner)) scanner.removeListener(projectId);
  }
}

const rootKey = (root: Pick<FlaggedRoot, 'source' | 'folder' | 'dir' | 'ownerScope' | 'plane' | 'uriRoot' | 'reader' | 'detected'>): string =>
  JSON.stringify([root.source, root.folder ?? null, root.dir, root.ownerScope, root.plane, root.uriRoot, root.reader?.id ?? 'local', root.detected === true]);

/** Where one re-derive spent its time (filled as it runs): its turn behind the project's previous one, the roots listing and diff (`installed_ms`: the installed trees' verdicts, `sources_ms`: the sources' listing), the added roots' scan. */
type RederiveTimes = { wait_ms?: number; roots_ms?: number; installed_ms?: number; sources_ms?: number; rescan_ms?: number; added?: number; dropped?: number };

/**
 * Re-derive an activated project's package roots and apply only the
 * difference: a new root is scanned and listened to, a removed or switched-off
 * one loses this project's listener. An unchanged set touches no disk beyond the one listing and the
 * listed folders' mtimes. Returns whether the scanner list changed; the caller syncs.
 * `fresh`: every installed tree is hashed again (the rescan).
 */
function rederiveFlaggedRoots(projectId: string, logger: Logger, times?: RederiveTimes, fresh = false): Promise<boolean> {
  const state = activationState();
  const started = performance.now();
  const since = (from: number): number => Math.round(performance.now() - from);
  // The previous run's own caller receives its rejection; this one only waits its turn.
  const turn = (state.rederiving.get(projectId) ?? Promise.resolve(false)).then(() => undefined, () => undefined);
  const run = turn.then(async () => {
    if (times) times.wait_ms = since(started);
    const listed = performance.now();
    const current = state.scanners.get(projectId);
    if (!current) return false;
    const desired = await listPackageRoots(projectId, logger, times, fresh);
    if (desired === null) return false; // an unreadable inventory never drops a loaded source
    await refreshDisabledRows(projectId, desired.disabled);
    const held = new Map(current.map((e) => [rootKey({ ...e, dir: e.scanner.packagesDir, reader: e.scanner.reader, ...(e.scanner.rootOnly ? { detected: true as const } : {}) }), e]));
    const wanted = new Map(desired.roots.map((root) => [rootKey(root), root]));
    if (times) times.roots_ms = since(listed);
    if (held.size === wanted.size && [...wanted.keys()].every((key) => held.has(key))) return false;
    const next: ScannerEntry[] = [...wanted].map(([key, root]) => held.get(key) ?? entryFor(projectId, root, logger));
    const added = next.filter((e) => !current.includes(e));
    state.scanners.set(projectId, next);
    const scanned = performance.now();
    await Promise.all(added.map((e) => e.scanner.scan()));
    if (times) { times.rescan_ms = since(scanned); times.added = added.length; times.dropped = current.filter((e) => !next.includes(e)).length; }
    for (const entry of added) listenEntry(projectId, entry, logger);
    await releaseDropped(projectId, current, next);
    logger.info('Package roots re-derived', { projectId, added: added.length, dropped: current.filter((e) => !next.includes(e)).length });
    return true;
  });
  state.rederiving.set(projectId, run);
  const settle = (): void => { if (state.rederiving.get(projectId) === run) state.rederiving.delete(projectId); };
  void run.then(settle, settle);
  return run;
}

/**
 * A source signal for `projectId`. Only an activated or activating project is
 * reconciled (a later first activation reads the fresh list); an activating
 * one is awaited first, so a commit landing mid-activation is applied on top
 * of the list the activation read. `touched` with a `folder` names one stored
 * package folder whose files changed: only its scanner re-reads, then ONE sync
 * (`rescan_ms` is that re-read); without one it names the source whose roots
 * or config moved (`rederiveRoots`).
 */
function onSourceRootsChanged(projectId: string, logger: Logger, touched?: { source: string; folder?: number }): void {
  const state = activationState();
  if (!state.activated.has(projectId) && !state.pending.has(projectId)) return;
  const folder = touched?.folder;
  if (touched && folder !== undefined) {
    void (async () => {
      await ensureProjectPackagesLoaded(projectId);
      const entries = (state.scanners.get(projectId) ?? []).filter((e) => e.source === touched.source && e.folder === folder);
      if (entries.length === 0) return;
      const started = performance.now();
      await Promise.all(entries.map((e) => e.scanner.scan()));
      const rescanMs = Math.round(performance.now() - started);
      await syncFromScanners(projectId, state.scanners.get(projectId) ?? [], logger);
      logger.info('Package folder re-read', { projectId, source: touched.source, rescan_ms: rescanMs, sync_ms: Math.round(performance.now() - started) - rescanMs });
    })().catch((err) => logger.warn('Folder-triggered package sync failed', { projectId, error: String(err) }));
    return;
  }
  void rederiveRoots(projectId, logger, touched?.source).catch((err) => logger.warn('Source-triggered package sync failed', { projectId, error: String(err) }));
}

/**
 * A roots change for an activated or activating project: re-derive the flagged roots, re-read the detected roots of
 * `source` (every source's when none is named), and sync when either moved. An installed root is never re-read here:
 * its folder is immutable per content hash, and an install change arrives on the installer path. One info line names
 * where the time went.
 */
async function rederiveRoots(projectId: string, logger: Logger, source?: string): Promise<void> {
  const state = activationState();
  const started = performance.now();
  state.disabledManifests.delete(projectId);
  await ensureProjectPackagesLoaded(projectId);
  const changed = await rederiveFlaggedRoots(projectId, logger);
  const rooted = performance.now();
  // A layout change inside a detected root arrives as a roots change.
  const detected = (state.scanners.get(projectId) ?? []).filter((e) => e.scanner.rootOnly && !e.installed && (source === undefined || e.source === source));
  await Promise.all(detected.map((e) => e.scanner.scan()));
  const scanned = performance.now();
  if (changed || detected.length > 0) {
    await syncFromScanners(projectId, state.scanners.get(projectId) ?? [], logger);
  }
  const since = (from: number, to = performance.now()): number => Math.round(to - from);
  logger.info('Package roots re-read', { projectId, source: source ?? null, rescanned: detected.length, roots_ms: since(started, rooted), rescan_ms: since(rooted, scanned), sync_ms: since(scanned) });
}

/** What the engine holds of the installed roots: the activated projects, and `<projectId> <name>@<origin>` for each installed root a scanner loaded a package from. */
export function heldInstalledRoots(): { activated: string[]; held: Set<string> } {
  const state = activationState();
  const held = new Set<string>();
  for (const [projectId, entries] of state.scanners) {
    for (const entry of entries) if (entry.installed && entry.scanner.listPackages().length > 0) held.add(`${projectId} ${installedRootHead(entry.installed.name, entry.installed.origin)}`);
  }
  // A project still activating has no scanner list yet: it is not judged.
  return { activated: [...state.activated].filter((projectId) => state.scanners.has(projectId)), held };
}

/**
 * An installer row changed for an activated project: the roots diff (an added
 * root is scanned there, a dropped one released) and ONE sync — the sync also
 * applies what a row changes without moving its root (its `for` audience keeps
 * the store folder). No other root is re-read: an installed root's folder is
 * immutable per content hash, and a source's own layout change arrives on the
 * source path. One info line names where the time went.
 */
async function reloadInstalledRoots(projectId: string, logger: Logger): Promise<void> {
  const started = performance.now();
  const times: RederiveTimes = {};
  await ensureProjectPackagesLoaded(projectId);
  const changed = await rederiveFlaggedRoots(projectId, logger, times);
  const synced = performance.now();
  await syncFromScanners(projectId, activationState().scanners.get(projectId) ?? [], logger);
  const syncMs = Math.round(performance.now() - synced);
  logger.info('Installed packages reloaded', { projectId, changed, ...times, sync_ms: syncMs, total_ms: Math.round(performance.now() - started) });
}

/**
 * The installer changed declarative rows (`rows`: the row before and the row
 * after — a removal names only the one before): each activated or activating
 * project one of them reaches (`installRowReaches`) reloads its installed roots
 * (`reloadInstalledRoots`), all at once, and the promise settles when every one
 * has. It answers the projects whose reload failed; a project the rows do not
 * reach is not touched, and one not activated loads them when it is.
 */
export async function onInstalledPackagesChanged(rows: ReadonlyArray<Pick<InstallRecord, 'scope' | 'for'>>): Promise<string[]> {
  const logger = getLogger().child('project-packages');
  const state = activationState();
  const reached = [...new Set([...state.activated, ...state.pending.keys()])].filter((projectId) => rows.some((row) => installRowReaches(row, { projectId })));
  const settled = await Promise.allSettled(reached.map((projectId) => reloadInstalledRoots(projectId, logger)));
  const failed: string[] = [];
  settled.forEach((outcome, i) => {
    if (outcome.status === 'fulfilled') return;
    failed.push(reached[i]!);
    logger.warn('Installed package reload failed', { projectId: reached[i], error: String(outcome.reason) });
  });
  return failed;
}

/** Arm the provider's change subscription once per runtime, at its first use. */
function armSourceRootsSubscription(roots: PackageSourceRoots, logger: Logger): void {
  const state = activationState();
  if (state.subscribedTo?.roots === roots) return;
  state.subscribedTo?.unsubscribe();
  state.subscribedTo = { roots, unsubscribe: roots.subscribePackageSourceRoots((projectId, touched) => onSourceRootsChanged(projectId, logger, touched)) };
}

/**
 * C2/R2b (pure) — select the folders to scan from brain-core's enumerated
 * package-source candidates, each paired with the source's OWNING scope. A
 * folder is scanned iff its source lists it in `packageFolders` or hands it
 * over as an `on` detected root (`detected.roots` — root-only; each entry
 * re-checked here with the kernel's `isPackageFolderPath` before it is joined
 * onto a root), is enabled, has a root THIS process opens (`containerRoot`: an
 * in-process folder, or a device folder on this machine's own disk that
 * brain-core and agent-core judged loadable) OR a `device` reader (another
 * device's folder, or any device's from inside a container — read over its
 * link, one reader per package folder). User/agent-scoped sources
 * ARE included (R2b): they load, and their packages carry the source's scope so
 * advertise-time isolation can hide them from other callers. Loading is never
 * execution: a package from any non-native root keeps only its declarative
 * contributions (the loader's DISCOVERY-IS-NOT-EXECUTION demote).
 * Deny-by-default on every OTHER axis; logs each skip when a logger is supplied.
 *
 * Exported for the floor-gate test (proves the scope is carried through, and the
 * advertise isolation — not the LOAD — is what keeps a user-scoped source private).
 */
export function selectFlaggedPackageRoots(
  roots: PackageSourceRoot[],
  logger?: Logger,
): FlaggedRoot[] {
  const selected: FlaggedRoot[] = [];
  for (const r of roots) {
    // A stored folder loads `all`; each `on` detected root loads `markdown-only` (a same-instance one once, `all` — `resolveScannerRecords`).
    const folders: { path: string; index?: number; detected?: NonNullable<PackageSourceRoot['detected']>['roots'][number] }[] = [...r.packageFolders.map((path, index) => ({ path, index })), ...(r.detected?.roots ?? []).map((root) => ({ path: root.path, detected: root }))];
    if (folders.length === 0) continue;
    if (!r.enabled) {
      logger?.debug?.('Skipping disabled package source', { slug: r.slug });
      continue;
    }
    if (!r.containerRoot && !r.reader) {
      logger?.debug?.('Skipping package source with no root this host can read', { slug: r.slug, kind: r.kind });
      continue;
    }
    for (const { path: folder, index, detected } of folders) {
      if (!isPackageFolderPath(folder)) {
        logger?.warn('Skipping a package folder that is not source-relative', { slug: r.slug });
        continue;
      }
      const uriRoot = folder ? `${r.uriRoot}${folder}` : r.uriRoot;
      const mode = { source: r.slug, ...(index !== undefined ? { folder: index } : {}), ...(detected ? { detected: true as const, rootPath: folder } : {}) };
      // A detected root loads what its source's detector inventoried and assigned to it: the sync
      // excludes, every deeper root's folder (a catalogue entry re-admits the ones it owns — the scanner), and at
      // the source root only what the root holds.
      const narrowed = (reader: PackageReader, root: string): PackageReader =>
        detected && r.detected ? excludingPackageReader(reader, { root, prefix: folder, excludeGlobs: r.detected.excludeGlobs, nested: detected.nested, rootMarker: detected.marker }) : reader;
      if (r.containerRoot) {
        const dir = folder ? join(r.containerRoot, ...folder.split('/')) : r.containerRoot;
        const reader = narrowed(localPackageReader, dir);
        selected.push({ dir, ownerScope: r.scope, plane: r.plane, uriRoot, ...(reader !== localPackageReader ? { reader } : {}), ...mode });
        continue;
      }
      if (!r.reader) continue;
      try {
        const opened = r.reader.openReader(folder);
        selected.push({ dir: opened.root, ownerScope: r.scope, plane: r.plane, uriRoot, reader: narrowed(opened.reader, opened.root), ...(r.reader.device ? { device: r.reader.device } : {}), ...mode });
      } catch (error) {
        logger?.warn('Skipping a package folder whose reader cannot be opened', { slug: r.slug, error: error instanceof Error ? error.message : String(error) });
      }
    }
  }
  return selected;
}

/**
 * (pure) The package folders of switched-OFF sources this process reads on
 * its own disk — listed, never loaded. A device folder of a switched-off
 * source has no reader, so it lists nothing.
 */
export function selectDisabledPackageFolders(roots: PackageSourceRoot[]): DisabledFolder[] {
  const folders: DisabledFolder[] = [];
  for (const r of roots) {
    if (r.enabled || !r.containerRoot) continue;
    for (const folder of r.packageFolders) {
      if (!isPackageFolderPath(folder)) continue;
      folders.push({
        sourceSlug: r.slug,
        dir: folder ? join(r.containerRoot, ...folder.split('/')) : r.containerRoot,
        ownerScope: r.scope,
        uriRoot: folder ? `${r.uriRoot}${folder}` : r.uriRoot,
      });
    }
  }
  return folders;
}

/**
 * The project's package roots from brain-core's enumerated package sources,
 * arming the change subscription on first use. The project's `_packages/` is
 * the `packages` source's package folder like any other. No source-roots
 * service (a host without a source provider) loads no project package. An
 * enumeration failure answers `null` — the caller loads nothing new.
 * `times` gets the two halves' durations; `fresh` hashes every installed tree again.
 */
async function listPackageRoots(projectId: string, logger: Logger, times?: RederiveTimes, fresh = false): Promise<PackageRoots | null> {
  try {
    const runtime = await getRuntime();
    await runtime.whenReady();
    const started = performance.now();
    // The installed declarative packages whose scope reaches this project, their bytes checked (`installedRoots.ts`).
    const installed = await installedPackageRoots(projectId, reservedInstallNames(BUILTIN_PACKAGE_IDS), (name, reason) => logger.warn('Installed package refused', { projectId, name, reason }), undefined, fresh);
    const listed = performance.now();
    if (times) times.installed_ms = Math.round(listed - started);
    const sourceRoots = runtime.services.get('package-source-roots');
    if (!sourceRoots) {
      logger.debug?.('package-source-roots unavailable — no project package roots', { projectId });
      return { roots: installed, disabled: [] };
    }
    armSourceRootsSubscription(sourceRoots, logger);
    const rows = await sourceRoots.listPackageSourceRoots(projectId);
    if (times) times.sources_ms = Math.round(performance.now() - listed);
    const flagged = selectFlaggedPackageRoots(rows, logger);
    if (flagged.length > 0) logger.debug?.('Flagged package sources active', { projectId, count: flagged.length });
    return { roots: [...flagged, ...installed], disabled: selectDisabledPackageFolders(rows) };
  } catch (err) {
    logger.warn('Failed to enumerate flagged package sources', { projectId, error: String(err) });
    return null;
  }
}

/**
 * Re-list the switched-off folders' packages. A folder whose mtime has not
 * moved reuses its last manifests (a source change drops them all); a missing
 * folder lists nothing. A folder that cannot form an instance id is skipped,
 * like the scanner skips it.
 */
async function refreshDisabledRows(projectId: string, folders: readonly DisabledFolder[]): Promise<void> {
  const state = activationState();
  const previous = state.disabledManifests.get(projectId);
  const cache = new Map<string, { mtimeMs: number; manifests: PackageFolderManifest[] }>();
  const rows: DisabledPackageRow[] = [];
  for (const folder of folders) {
    const mtimeMs = await stat(folder.dir).then((s) => s.mtimeMs, () => null);
    if (mtimeMs === null) continue;
    const key = rootKey({ source: folder.sourceSlug, dir: folder.dir, ownerScope: folder.ownerScope, plane: 'local', uriRoot: folder.uriRoot });
    const held = previous?.get(key);
    const manifests = held?.mtimeMs === mtimeMs ? held.manifests : await readPackageFolderManifests(folder.dir);
    cache.set(key, { mtimeMs, manifests });
    for (const manifest of manifests) {
      try {
        const { packageId, originUri } = packageFolderInstance(manifest, projectId, folder.ownerScope, { directory: folder.dir, uriRoot: folder.uriRoot });
        if (originUri === undefined) continue; // a source's folder always has one
        rows.push({ packageId, sourceSlug: folder.sourceSlug, name: manifest.name, ...(manifest.version ? { version: manifest.version } : {}), originUri, ownerScope: folder.ownerScope });
      } catch { /* a folder name no instance URI can carry — the scanner skips it too */ }
    }
  }
  state.disabledManifests.set(projectId, cache);
  state.disabledRows.set(projectId, rows);
}

/**
 * The listed package folders of the project's switched-off sources (no disk
 * read). The host's own listing shows a row only where the caller's session
 * reads the source at source level and the folder's manifest on the path axis
 * (`loadVisibleDisabledPackageIds`).
 */
export function listDisabledPackageRows(projectId: string): readonly DisabledPackageRow[] {
  return activationState().disabledRows.get(projectId) ?? [];
}

/**
 * Re-derive the package roots, then re-read EVERY scanner of a project from
 * disk and run ONE combined sync — the rescan route's path. A rescan of one
 * scanner alone would hand the sync an incomplete desired set, and its unload
 * pass would drop every package another scanner owns. Activates the project
 * first. `scanned` sums all scanners.
 */
export async function resyncProjectPackages(
  projectId: string,
): Promise<{ scanned: number; errors: PackageLoadError[] }> {
  await ensureProjectPackagesLoaded(projectId);
  const logger = getLogger().child('project-packages');
  await rederiveFlaggedRoots(projectId, logger, undefined, true);
  const entries = activationState().scanners.get(projectId);
  // An empty list would unload every package of the project — never sync one.
  if (!entries) throw new Error(`Project packages are not activated: ${projectId}`);
  const counts = await Promise.all(entries.map((e) => e.scanner.rescan()));
  const errors = await syncFromScanners(projectId, entries, logger);
  return { scanned: counts.reduce((sum, n) => sum + n, 0), errors };
}

/** Collect records from all of a project's scanners and run ONE combined sync. */
async function syncFromScanners(
  projectId: string,
  entries: ScannerEntry[],
  logger: Logger,
  options?: { invalidate?: boolean },
): Promise<PackageLoadError[]> {
  // Stamp the OWNING source scope (R2b) onto each record so the runtime
  // manager can isolate advertise per caller and derive the canonical instance ID.
  // `toResolvedRecord` sets `ownerScope` and the canonical `packageId` from the
  // per-scanner origin and scope.
  const resolved = resolveScannerRecords(projectId, entries);
  activationState().rootTwins.set(projectId, resolved.twins);
  const records = await applyTrustOverrides(projectId, resolved.records);
  const sync = await getPackageRuntimeManager().syncProjectPackagesToRuntime(projectId, records, { ...options, confirmedDeleted: await confirmedDeletedInstances(projectId, entries) });
  const errors = [...resolved.skipped, ...sync.errors];
  if (records.length > 0) {
    logger.info('Project packages synced', { projectId, count: records.length });
  }
  // Surface a refused load/reload (cross-scope collision, within-sync duplicate id)
  // that the watch/activation path would otherwise drop silently.
  for (const e of errors) {
    logger.warn('Project package refused during sync', { projectId, packageId: e.packageId, error: e.error });
  }
  return errors;
}

/**
 * Clear a project's package caches WITHOUT re-scanning ("Clear cache" op):
 * drop the activation flag so the next `ensureProjectPackagesLoaded` re-activates
 * (re-scan + re-sync from disk), and clear each known scanner's record cache. The
 * existing scanner singletons are left in place — a later re-activation
 * reuses the same dir-keyed scanner instances (`getScannerForDir`); their
 * listeners are keyed by project, so re-registering replaces this project's
 * listener rather than adding a second one. Caller is responsible for invalidating the runtime snapshot.
 */
export function resetProjectPackageActivation(projectId: string): void {
  activationState().activated.delete(projectId);
  activationState().disabledManifests.delete(projectId);
  const entries = activationState().scanners.get(projectId);
  if (entries) {
    for (const { scanner } of entries) scanner.clearCache();
  }
}

/**
 * Return installed package metadata for the requested activated project.
 * The runtime's `installedPackagesProvider` (the packages overview API).
 */
export function listAllActivatedPackages(projectId?: string): InstalledPackageInfo[] {
  if (!projectId) return [];
  const resolved = resolveScannerRecords(projectId, activationState().scanners.get(projectId) ?? []);
  const loaded: InstalledPackageInfo[] = resolved.records.map((record) => ({
    packageId: record.packageId, source: record.sourceKind, ...(record.sourceRef ? { sourceRef: record.sourceRef } : {}),
    installedAt: record.installedAt, updatedAt: record.updatedAt, sourceRoot: record.packageRoot,
  }));
  // A switched-off source's folders: never loaded, listed under the id they load as.
  const listed = listDisabledPackageRows(projectId).map((row): InstalledPackageInfo => ({
    packageId: row.packageId, source: 'local-dir', sourceDisabled: true, sourceSlug: row.sourceSlug,
  }));
  return [...loaded, ...resolved.refused, ...listed];
}

/**
 * Every scanner record stamped with its instance identity. A record that
 * cannot form one (a directory name no instance URI may carry — `?`, `#`, `\`,
 * a control character) is skipped and named, never allowed to fail the
 * project's other packages. A folder whose package did not resolve, or whose
 * manifest fails validation, is `refused`: listed under its instance id with
 * the reason, never loaded (a folder no instance id can name stays a log line);
 * so is a source's copy of an installed package that every session of the
 * project gets (`installedTwins`), named after the installed one. `twins` keys
 * each detected root refused as a built-in's or an installed package's copy
 * `<source>\0<rootPath>` (`packageRootTwins`). Exported for the test that
 * pins the twin keys to the refused records.
 */
export function resolveScannerRecords(projectId: string, entries: readonly ScannerEntry[]): { records: import('./packageRecords').ResolvedPackageRecord[]; skipped: PackageLoadError[]; refused: InstalledPackageInfo[]; twins: Map<string, PackageRootTwin> } {
  const records: import('./packageRecords').ResolvedPackageRecord[] = [];
  const skipped: PackageLoadError[] = [];
  const refused: InstalledPackageInfo[] = [];
  const twins = new Map<string, PackageRootTwin>();
  // The manifest-named records, each with its source's slug; a detected root's with its root key.
  const ownName = new Map<import('./packageRecords').ResolvedPackageRecord, string>();
  const rootOf = new Map<import('./packageRecords').ResolvedPackageRecord, string>();
  for (const entry of entries) {
    const key = entry.rootPath !== undefined ? rootTwinKey(entry.source, entry.rootPath) : undefined;
    const origin = { directory: entry.scanner.packagesDir, uriRoot: entry.uriRoot, plane: entry.plane, ...(entry.installed ? { installed: entry.installed } : {}), ...(entry.link ? { link: entry.link } : {}) };
    const refuse = (folder: { slug: string; packageRoot: string }, reason: string): void => {
      let packageId: string;
      try {
        packageId = packageFolderInstance(folder, projectId, entry.ownerScope, origin).packageId;
      } catch {
        return; // its id is refused too — `skipped` / the scanner's warn line already name it
      }
      refused.push({ packageId, source: 'local-dir', sourceSlug: entry.source, refused: reason });
    };
    for (const folder of entry.scanner.listRefused()) {
      refuse(folder, folder.reason);
      if (folder.twin && key !== undefined) twins.set(key, folder.twin);
    }
    // A shared folder's manifest-less package is named for THIS source; a `<source>://` root is the source's own root.
    for (const record of entry.scanner.listPackages({ source: entry.source, atSourceRoot: entry.uriRoot.endsWith('://'), ...(entry.installed ? { installed: entry.installed.name } : {}) })) {
      try {
        const resolved = toResolvedRecord(record, projectId, entry.ownerScope, origin);
        records.push(resolved);
        if (entry.scanner.namedByManifest(record.slug)) ownName.set(resolved, entry.source);
        if (key !== undefined) rootOf.set(resolved, key);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        skipped.push({ packageId: record.packageId, error: reason });
        refuse(record, reason.split(record.packageRoot).join('<package>'));
      }
    }
  }
  // A source copy of an installed package every session here gets is that package, already loaded.
  const installed = installedTwins(records, heldInstallRows(), projectId, (r) => ownName.has(r));
  for (const [record, name] of installed) {
    refused.push({ packageId: record.packageId, source: 'local-dir', sourceSlug: ownName.get(record)!, refused: `Same package as the installed ${name}, which is already loaded` });
    const key = rootOf.get(record);
    if (key !== undefined) twins.set(key, { code: 'installed-twin', twinOf: name });
  }
  return { records: withoutCoveredDetectedRoots(records.filter((r) => !installed.has(r))), skipped, refused, twins };
}

type PackageRootTwin = { code: PackageRootTwinCode; twinOf: string };
const rootTwinKey = (source: string, rootPath: string): string => `${source}\0${rootPath}`;

/**
 * The host's `packageRootTwins` port: the detected roots the project's last
 * package sync refused as the built-in or installed package already loaded,
 * keyed `<source>\0<rootPath>` — the loader's outcome, read, never recomputed.
 */
export function packageRootTwins(projectId: string): ReadonlyMap<string, PackageRootTwin> {
  return activationState().rootTwins.get(projectId) ?? new Map();
}

/**
 * (pure) A detected root that a package loaded `all` already covers — the same
 * instance, or a folder inside it — is that package's: it never loads a second
 * time, and the `all` record stays. So is one a catalogue entry reads (its
 * folder, a component path it lists — `catalogueEntryFolders`). Cost: detected
 * × covering prefix tests per sync.
 */
export function withoutCoveredDetectedRoots<R extends Pick<import('./packageRecords').ResolvedPackageRecord, 'originUri' | 'contributions' | 'definition' | 'foreign'>>(records: R[]): R[] {
  const covering = records.flatMap((r) => {
    if (!r.originUri) return [];
    if (r.contributions !== 'markdown-only') return [r.originUri];
    const owned = r.definition.catalogue && r.foreign?.entry ? catalogueEntryFolders(r.definition.catalogue.folder, r.foreign.entry.fields) : [];
    return owned.map((folder) => packageFileUri(r.originUri!, folder));
  });
  const covered = (uri: string | undefined): boolean => uri !== undefined && covering.some((root) => uri === root || uri.startsWith(root.endsWith('/') ? root : `${root}/`));
  return records.filter((r) => r.contributions !== 'markdown-only' || !covered(r.originUri));
}

/**
 * The paired device an activated package's origin lives on — the id of the
 * device folder whose scanner contributed it — or undefined (this server).
 * Read from the activation state, no disk read; an offline device's package
 * still names its device.
 */
export function packageOriginDevice(projectId: string, originUri: string): string | undefined {
  return deviceOfOrigin(activationState().scanners.get(projectId) ?? [], originUri);
}

/** The device of the scanner whose root holds `originUri` (a segment boundary, never a bare prefix). */
export function deviceOfOrigin(entries: readonly { uriRoot: string; device?: string }[], originUri: string): string | undefined {
  for (const entry of entries) {
    if (!entry.device) continue;
    const base = entry.uriRoot;
    const under = base.endsWith('://') || base.endsWith('/') ? originUri.startsWith(base) : originUri === base || originUri.startsWith(`${base}/`);
    if (under) return entry.device;
  }
  return undefined;
}

/** Match against host-stamped records from every owning scanner, never a caller path. */
export async function resolveProjectPackageInstance(projectId: string, packageId: string): Promise<import('./packageRecords').ResolvedPackageRecord | null> {
  const coordinates = parsePackageInstanceId(packageId);
  if (!coordinates || coordinates.projectId !== projectId) return null;
  await ensureProjectPackagesLoaded(projectId);
  const entries = activationState().scanners.get(projectId) ?? [];
  await Promise.all(entries.map((entry) => entry.scanner.scan()));
  const record = resolveScannerRecords(projectId, entries).records.find((candidate) => candidate.packageId === packageId);
  return record ? (await applyTrustOverrides(projectId, [record]))[0] : null;
}

async function confirmedDeletedInstances(projectId: string, entries: ScannerEntry[]): Promise<string[]> {
  const project = await getProjectById(projectId);
  const candidates = new Set([...getPackageRuntimeManager().getProjectPackageIds(projectId),
    ...Object.keys(project?.packageTrust ?? {}), ...Object.keys(project?.packageAccessFeature ?? {}), ...Object.keys(project?.appliedPackageGrants ?? {}), ...Object.keys(project?.packageGrantFeatures ?? {})]);
  return [...candidates].filter((id) => {
    const coordinates = parsePackageInstanceId(id);
    // An installed package's root is its record row: it goes with the row, never by a deleted folder.
    if (coordinates?.kind !== 'source' || coordinates.projectId !== projectId) return false;
    return entries.some((entry) => {
      const prefix = entry.uriRoot.endsWith('://') ? entry.uriRoot : `${entry.uriRoot.replace(/\/$/, '')}/`;
      if (!coordinates.originUri.startsWith(prefix)) return false;
      const rel = coordinates.originUri.slice(prefix.length);
      if (rel.includes('/')) return false;
      const root = join(entry.scanner.packagesDir, rel);
      return packageInstanceId({ originUri: coordinates.originUri, projectId, scope: entry.ownerScope }) === id && entry.scanner.isConfirmedDeleted(root);
    });
  });
}

/**
 * Apply trust overrides from ProjectRecord to resolved package records.
 * EXPORTED as the ONE copy (the project reload path uses it too): a path that
 * skipped it silently downgraded an admin-trusted drop to `untrusted` in the
 * running runtime (measured live 2026-08-15) — every path that hands records to
 * the runtime manager MUST route through here.
 */
export async function applyTrustOverrides(
  projectId: string,
  records: import('./packageRecords').ResolvedPackageRecord[],
): Promise<import('./packageRecords').ResolvedPackageRecord[]> {
  const project = await getProjectById(projectId);
  const trustOverrides = project?.packageTrust ?? {};

  return records.map((r) => {
    // Mutable trust is confined to this exact source/path/scope instance.
    const override = trustOverrides[r.packageId];
    // A host-assigned `native` or `confined` row is locked: a stored pin never re-stamps it.
    const locked = r.definition.access?.trust === 'native' || r.definition.access?.trust === 'confined';
    if (override === 'trusted' && !locked) {
      return {
        ...r,
        definition: {
          ...r.definition,
          access: { ...r.definition.access, trust: 'trusted' as const },
        },
      };
    }
    return r;
  });
}
