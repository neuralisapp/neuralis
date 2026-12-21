/**
 * The installed declarative packages as roots of the ONE package engine: the
 * install record names each one's stored tree and its scope, and this module
 * turns the rows whose scope reaches a project into the same root shape a
 * source's detected package folder has (the folder IS the package, loaded
 * `markdown-only` and untrusted by the scanner). No loader, scanner or
 * watcher of its own: `projectPackages.ts` re-derives its roots through it.
 *
 * A stored tree loads only when its bytes hash to the row's `contentHash`; a
 * tree edited by hand or gone answers a refusal by name and is not a root —
 * and so does a row whose name is one the host reserves (a builtin's id or
 * data folder, `runtime`): its data folder would be the builtin's. The root
 * carries the row's name and origin, so the instance it loads as is
 * `<name>@<origin>?project=…` (`packageFolderInstance`) — and, for a git
 * source, its repository link at the row's commit (`installedLinkOf`).
 *
 * A row's `for` narrows it: a platform row's `projects` at root selection (the
 * row is a root only there), a project or user row's members and agents in
 * `canReachPackageOwner`, read from the same held rows — the root stays one.
 *
 * Cost: the record is parsed once per process and held until the installer
 * writes it (`noteInstallRecordChanged`); each stored tree is hashed in full once per process
 * (one directory walk and its bytes — ≈ 1 ms for a 50-file plugin; the approval that placed it counts)
 * and again on a rescan — every other re-derivation stats its folder (one `Set` entry per tree, ≈ 100 B)
 * and parses its git source's address once. Roots are
 * derived at a project's activation and on a source or install change; per
 * request only `canReachPackageOwner` runs: one map lookup by name over the
 * held rows (the first call after an install write re-reads the record).
 */

import { readFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { canAccessScope, installRowReaches, parseInstallRecordFile, parsePackageInstanceId, sourceRepositoryLink, type InstallRecord, type MarketplaceEntryOverlay, type ScopeAccessContext, type ScopeOrigin, type SourceScope } from '@neuralis/package-system/contracts';
import { installRecordPath, pluginCacheDir, resolveNeuralisHome } from '@neuralis/package-system/paths';
import { forgetResourceOwners } from '@neuralis/package-system/policies';
import { instanceScopeOf } from './install/installIdentity';
import { packageContentHashOf } from './install/runtimeIntegrity';
import type { ResolvedPackageRecord } from './packageRecords';

/** Who an installed root's package is: the row's name and origin. */
export type InstalledIdentity = { name: string; origin: string };

/** The key an installed root is held and compared by (`<name>@<origin>`) — never parsed back. */
export function installedRootHead(name: string, origin: string): string {
  return `${name}@${origin}`;
}

/** Where an installed package came from, as its card links it: its git source's web address and the commit the row is pinned at. */
export type InstalledLink = { repository: string; commit?: string };

/** (pure) A row's {@link InstalledLink} — none for a source that is no git repository (npm, a folder, an archive, an upload). */
export function installedLinkOf(row: Pick<InstallRecord, 'source' | 'pin'>): InstalledLink | undefined {
  const repository = sourceRepositoryLink(row.source);
  return repository ? { repository, ...(row.pin?.commit ? { commit: row.pin.commit } : {}) } : undefined;
}

/** One installed root, in the shape `projectPackages.ts` scans (a detected root on this disk). */
/** `entry`: a catalogue row's entry fields (`marketplace.entry`) — the boundary its scan and load draw; `link`: {@link installedLinkOf}. */
export type InstalledRoot = { source: 'installed'; dir: string; ownerScope: SourceScope; plane: 'local'; uriRoot: string; installed: InstalledIdentity; detected: true; entry?: MarketplaceEntryOverlay; link?: InstalledLink };

/** Whether a row's stored tree may load: its folder, or why not. */
export type StoredTreeVerdict = { ok: true; dir: string } | { ok: false; reason: string };

/** A row's verdict from the hash its folder has now (null: the folder is gone). */
function judgedTree(dir: string, approved: string, actual: string | null): StoredTreeVerdict {
  if (actual === null) return { ok: false, reason: 'the bytes are missing' };
  return actual === approved ? { ok: true, dir } : { ok: false, reason: 'its files are not the approved ones' };
}

/**
 * The stored tree when its bytes are the approved ones; otherwise the refusal, by name. The hash is
 * streamed: every caller sits on a request path (the package list, the root derivation behind an
 * approval or a rescan), and a large stored tree must not hold the event loop.
 *
 * A tree is hashed in full once per process: a match is remembered by (folder, content hash), and the
 * next verdict on that pair only asks whether the folder is still there. `fresh` (a rescan) hashes it
 * again; a mismatch forgets the pair. The memory lives here alone, never in `packageContentHashOf`
 * (the start check of code rows hashes every byte at each start).
 */
export async function storedTreeVerdictOf(home: string, row: Pick<InstallRecord, 'dir' | 'contentHash'>, fresh = false): Promise<StoredTreeVerdict> {
  if (!row.contentHash || !row.dir) return { ok: false, reason: 'the record names no stored tree' };
  const dir = pluginCacheDir(home, row.dir);
  const key = verifiedKey(dir, row.contentHash);
  const known = verifiedTrees();
  if (!fresh && known.has(key)) {
    if (await stat(dir).then((s) => s.isDirectory(), () => false)) return { ok: true, dir };
    known.delete(key);
    return { ok: false, reason: 'the bytes are missing' };
  }
  const verdict = judgedTree(dir, row.contentHash, await packageContentHashOf(dir).catch(() => null));
  if (verdict.ok) known.add(key);
  else known.delete(key);
  return verdict;
}

// ONE set per process, like the record below: an approval in one server bundle seeds what a derive in another reads.
const VERIFIED_KEY = Symbol.for('@neuralis/neuralis/installed-roots/verified/v1');
function verifiedTrees(): Set<string> {
  return ((globalThis as Record<symbol, unknown>)[VERIFIED_KEY] ??= new Set<string>()) as Set<string>;
}
const verifiedKey = (dir: string, contentHash: string): string => `${dir}\0${contentHash}`;

/** An approval placed `dir` and hashed it back to `contentHash` in full: its next verdict needs no hash. */
export function noteVerifiedTree(home: string, dir: string, contentHash: string): void {
  verifiedTrees().add(verifiedKey(pluginCacheDir(home, dir), contentHash));
}

/** A store folder no row names any more: whatever was verified there is forgotten with it. */
export function forgetVerifiedTree(home: string, dir: string): void {
  const prefix = `${pluginCacheDir(home, dir)}\0`;
  for (const key of verifiedTrees()) if (key.startsWith(prefix)) verifiedTrees().delete(key);
}

/** The owner scope the engine isolates a row's instance by: the project's for a platform or project row, else that person's or agent's. */
const ownerScopeOf = (row: InstallRecord): SourceScope => instanceScopeOf(row.scope);

/**
 * (pure) The declarative rows that reach `projectId`, each with the owner
 * scope the engine isolates it by: a platform row is every project's (or the
 * projects its `for` names), a project row its project's, a user or agent row
 * that person's or agent's inside its project. Code rows are never roots here.
 */
export function selectInstalledRows(rows: readonly InstallRecord[], projectId: string): Array<{ row: InstallRecord; ownerScope: SourceScope }> {
  return rows.filter((row) => row.kind === 'declarative' && row.state === 'installed' && installRowReaches(row, { projectId })).map((row) => ({ row, ownerScope: ownerScopeOf(row) }));
}

// ONE copy per process: the server bundles each evaluate this module, and the
// approval that clears the copy runs in one of them while a later source change
// re-derives in another — a per-bundle copy kept the boot rows there and
// dropped every package installed since.
const CACHE_KEY = Symbol.for('@neuralis/neuralis/installed-roots/record/v2');
/** `appRoot` outlives a write: the record the engine derives from, which the visibility check re-reads. */
type CacheSlot = { appRoot?: string; cached: { appRoot: string; rows: InstallRecord[]; byName: Map<string, InstallRecord[]> } | null };
function slot(): CacheSlot {
  return ((globalThis as Record<symbol, unknown>)[CACHE_KEY] ??= { cached: null }) as CacheSlot;
}

/** The installer wrote the record: the next derivation reads it again, and no zone owner a removed row granted survives. */
export function noteInstallRecordChanged(): void {
  slot().cached = null;
  forgetResourceOwners();
}

/** The record's declarative rows (cached); an absent or unreadable record has none. */
function declarativeRows(appRoot: string): InstallRecord[] {
  return heldRecord(appRoot).rows;
}

function heldRecord(appRoot: string): NonNullable<CacheSlot['cached']> {
  const held = slot().cached;
  slot().appRoot = appRoot;
  if (held?.appRoot === appRoot) return held;
  let text: string | null = null;
  try {
    text = readFileSync(installRecordPath(appRoot), 'utf-8');
  } catch {
    text = null;
  }
  const parsed = parseInstallRecordFile(text, new Set());
  const rows = parsed.ok ? parsed.file.packages.filter((r) => r.kind === 'declarative') : [];
  const byName = new Map<string, InstallRecord[]>();
  for (const row of rows) byName.set(row.name, [...(byName.get(row.name) ?? []), row]);
  return (slot().cached = { appRoot, rows, byName });
}

/**
 * The project's installed roots whose bytes are the approved ones and whose
 * name the host does not reserve (`reserved`: `reservedInstallNames`); `refused`
 * gets the others, by name. `fresh`: every tree hashed again ({@link storedTreeVerdictOf}).
 */
export async function installedPackageRoots(
  projectId: string,
  reserved: ReadonlySet<string>,
  refused: (name: string, reason: string) => void = () => undefined,
  roots: { home: string; appRoot: string } = resolveNeuralisHome(),
  fresh = false,
): Promise<InstalledRoot[]> {
  const out: InstalledRoot[] = [];
  for (const { row, ownerScope } of selectInstalledRows(declarativeRows(roots.appRoot), projectId)) {
    if (reserved.has(row.name)) {
      refused(row.name, 'its name is one the host reserves for its own packages and their data folders');
      continue;
    }
    const verdict = await storedTreeVerdictOf(roots.home, row, fresh);
    if (!verdict.ok) {
      refused(row.name, verdict.reason);
      continue;
    }
    const installed = { name: row.name, origin: row.origin };
    const link = installedLinkOf(row);
    out.push({ source: 'installed', dir: verdict.dir, ownerScope, plane: 'local', uriRoot: installedRootHead(row.name, row.origin), installed, detected: true, ...(row.marketplace?.entry ? { entry: row.marketplace.entry } : {}), ...(link ? { link } : {}) });
  }
  return out;
}

/** The held record's declarative rows — none in a process that never derived an installed root (no record is read here). */
export function heldInstallRows(): readonly InstallRecord[] {
  const appRoot = slot().appRoot;
  return appRoot ? heldRecord(appRoot).rows : [];
}

/**
 * (pure) The source-found packages an installed one replaces in `projectId`,
 * each with the installed name: a markdown-only source record named by its own
 * manifest (`ownName`) whose manifest id is an installed instance's, when
 * every live row behind that instance reaches every session of the project — a
 * platform row reaching it, or a project row naming no members or agents. A
 * user or agent row, or a row with an audience, replaces nothing: the others
 * would lose the package. Cost: one pass over the records and the rows per sync.
 */
export function installedTwins<R extends Pick<ResolvedPackageRecord, 'packageId' | 'manifestId' | 'ownerScope' | 'contributions'>>(
  records: readonly R[],
  rows: readonly InstallRecord[],
  projectId: string,
  ownName: (record: R) => boolean,
): Map<R, string> {
  const installedName = (record: R): string | undefined => {
    const instance = parsePackageInstanceId(record.packageId);
    return instance?.kind === 'installed' ? instance.name : undefined;
  };
  const everyone = (row: InstallRecord): boolean => {
    const f = (row.for ?? {}) as { users?: string[]; agents?: string[] };
    return row.scope.level === 'platform' || (row.scope.level === 'project' && !f.users?.length && !f.agents?.length);
  };
  const winners = new Map<string, string>();
  for (const record of records) {
    const name = installedName(record);
    if (name === undefined || record.ownerScope?.kind !== 'project') continue;
    const behind = rows.filter((row) => row.name === name && row.state === 'installed' && ownerScopeOf(row).kind === 'project' && installRowReaches(row, { projectId }));
    if (behind.length > 0 && behind.every(everyone)) winners.set(record.manifestId, name);
  }
  const twins = new Map<R, string>();
  for (const record of records) {
    const name = winners.get(record.manifestId);
    if (name !== undefined && record.contributions === 'markdown-only' && installedName(record) === undefined && ownName(record)) twins.set(record, name);
  }
  return twins;
}

/**
 * The owner-scope read/write check for a loaded package instance — the one
 * every visibility site calls. A SOURCE's package keeps the source rule
 * (`canAccessScope`: own scope, or another's through `files.readOthers` /
 * `files.writeOthers`). An INSTALLED package is its record row's alone: the
 * scope matches the caller's identity exactly, and no cross-scope grant —
 * `'*'` included — reaches another person's or agent's install; then the
 * row's `for` narrows it to the members and agents it names. Every row behind
 * the instance (a platform and a project row of one name share it) must admit
 * the caller, and an instance with no live row behind it (removed, or narrowed
 * away from the project while the engine still holds it) reaches nobody. A
 * process that never derived an installed root holds no record and no such
 * instance: the scope check above is the whole answer there.
 */
export function canReachPackageOwner(packageId: string, scope: SourceScope, ctx: ScopeAccessContext, mode: 'read' | 'write', origin?: ScopeOrigin): boolean {
  const instance = parsePackageInstanceId(packageId);
  if (instance?.kind !== 'installed') return canAccessScope(scope, ctx, mode, origin);
  if (!canAccessScope(scope, { ...ctx, grantedFeatures: [] }, mode, origin)) return false;
  const appRoot = slot().appRoot;
  if (!appRoot) return true;
  const key = JSON.stringify(instance.scope);
  const behind = (heldRecord(appRoot).byName.get(instance.name) ?? [])
    .filter((row) => row.state === 'installed' && row.origin === instance.origin && installRowReaches(row, { projectId: instance.projectId }) && JSON.stringify(ownerScopeOf(row)) === key);
  return behind.length > 0 && behind.every((row) => installRowReaches(row, { projectId: instance.projectId, userId: ctx.userId, ...(ctx.agentId ? { agentId: ctx.agentId } : {}) }));
}
