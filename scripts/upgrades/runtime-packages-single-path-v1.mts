/**
 * Offline upgrade `runtime-packages-single-path-v1`: every installed package
 * gets ONE path — its own store folder `<home>/packages/cache/<dir>`, code and
 * declarative alike. Record v2 → v3:
 *
 * - each code row's tree leaves the shared npm folder
 *   (`<home>/packages/node_modules/<name>`, its dependencies nested inside it)
 *   for `cache/<origin>/<name>/<version>/`, and the row gets that `dir`;
 *   a `linked` row too — its tree is the APPROVED packed copy, moved and
 *   checked against its `contentHash`, never re-staged from the source folder;
 * - a dependency the shared folder HOISTED (0.4.2 installed hoisted: a row's
 *   dependency sits at `packages/node_modules/<dep>`, not inside its tree) is
 *   carried into the row's own `node_modules` — every one the OLD
 *   `package-lock.json` resolves for it, transitively, offline, the approved
 *   bytes (`dependenciesHash` checked first); one two rows share goes into
 *   both; the row's `contentHash` is then the hash of the carried tree;
 * - a row with no tree there (`image`, `image-pending`, `image-removed`) keeps
 *   its state: the next `neuralis rebuild` carries it, as before;
 * - `dependenciesHash` goes, and so do the shared folder's
 *   `package.json`, `package-lock.json`, `tarballs/` and `node_modules/`
 *   (what is left of it: the peer links every start derived, npm's own files,
 *   and any package no row needs — named by the dry run).
 *
 * The record is read as RAW JSON (never through the host's parser, which reads
 * only v3). Blocks, before anything moves: a code row whose tree is missing or
 * no longer hashes to its `contentHash`, a row without an origin or a hash, a
 * target folder that holds other bytes, hoisted dependencies to carry whose
 * `dependenciesHash` does not verify (or a shared folder with packages but no
 * lock saying whose), a carried dependency the row already holds a different
 * copy of. Journaled (`JOURNAL`): the first apply writes the planned moves and
 * the new record before it moves anything; a resumed apply finishes them (a
 * tree without carries is renamed — a move whose target already holds it is
 * done; a tree with carries is COPIED with them into a staging folder and
 * renamed into place, its new hash written to the journal). A home without a
 * record, or with a v3 one, passes and writes nothing but the leftover shared
 * folder's removal.
 *
 * On a home that still keeps its packages in `app/packages` (every release up
 * to 0.4.2), `runtime-packages-1-root` writes the v2 record earlier in the
 * same run, so the dry run plans from that step's own rows (`census` +
 * `recordRows`) and runs every check above on the `app/packages` tree — all
 * but the hash, which the first step takes from the moved tree when it
 * applies, and this step checks then.
 *
 * Cost: one read of each tree and of every carried dependency (the hash), one
 * copy of each carried tree; no network, no npm.
 */

import { cp, lstat, mkdir, readdir, readFile, readlink, rename, rm, symlink } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { serializeInstallRecordFile, type InstallRecord } from '@neuralis/package-system/contracts';
import { installRecordPath, pluginCacheDir, pluginCacheLeaf, runtimePackagesRoot, storeVersionSegment } from '@neuralis/package-system/paths';
import { durableReplaceFile, syncDirectory, type OfflineUpgradeContext, type OfflineUpgradeModule, type OfflineUpgradePlan } from '@neuralis/package-system/data';
import { BUILTIN_PACKAGE_IDS, HOST_PACKAGE_ID } from '../../src/server/host/builtinSlots';
import { reservedInstallNames } from '../../src/server/packages/install/installIdentity';
// The hash a v2 row was approved with (the frozen v2 formula; v3 hashes a peer-less tree the same way).
import { dependenciesHashOf, packageContentHash } from './frozen/runtime-packages-v2.mts';
import { census as firstStepCensus, recordRows } from './runtime-packages-1-root.mts';
import { RUNTIME_PACKAGES_UPGRADE_STEPS } from '../../src/server/store/dataFormats';

const STEP = RUNTIME_PACKAGES_UPGRADE_STEPS.singlePath;
const JOURNAL = 'app/config/runtime-packages-single-path.json';
/** What the shared npm folder held besides the trees, home-relative. */
const SHARED = ['packages/package.json', 'packages/package-lock.json', 'packages/tarballs', 'packages/node_modules'] as const;
const REMEDY = 'start the previous build and reinstall (or remove) each package named above, or move the folder named out of the way — then run this again';

type Json = Record<string, unknown>;
/** Where a carried tree is assembled before it is renamed into place. */
const STAGING = 'packages/cache/.single-path';
/** One tree move, home-relative; `carries` = the hoisted dependencies copied into its `node_modules` (`contentHash` = the carried tree's, once it is in place). */
type Move = { name: string; source: string; target: string; carries?: string[]; contentHash?: string };
type Journal = { version: 1; moves: Move[]; record: string };
type LockEntry = { link?: boolean; dependencies?: Record<string, string>; optionalDependencies?: Record<string, string> };

const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException | null)?.code === 'ENOENT';
const exists = (path: string): Promise<boolean> => lstat(path).then(() => true, (error) => { if (missing(error)) return false; throw error; });

async function json(path: string): Promise<unknown | undefined> {
  try { return JSON.parse(await readFile(path, 'utf8')) as unknown; } catch (error) { if (missing(error)) return undefined; throw error; }
}

function hashOr(path: string): string | null {
  try { return packageContentHash(path); } catch { return null; }
}

/** The lock path a package at `from` reaches `name` through, by Node's walk up the `node_modules` folders; undefined when the lock has none. */
function resolveInLock(lock: Readonly<Record<string, LockEntry>>, from: string, name: string): string | undefined {
  for (let base = from; ; base = base.lastIndexOf('/node_modules/') >= 0 ? base.slice(0, base.lastIndexOf('/node_modules/')) : '') {
    const candidate = base === '' ? `node_modules/${name}` : `${base}/node_modules/${name}`;
    if (lock[candidate] !== undefined) return candidate;
    if (base === '') return undefined;
  }
}

/**
 * The hoisted top-level packages row `name` reaches (transitively) outside its own tree, by the old lock: what it
 * needs carried into `<tree>/node_modules`. A link (a peer the start derived) is never carried; a carried package
 * the row already holds its own copy of at the same place is a clash.
 */
function carriesOf(lock: Readonly<Record<string, LockEntry>>, name: string): { carries: string[]; clashes: string[] } {
  const own = `node_modules/${name}`;
  const top = (path: string): string => path.split('/node_modules/')[0]!.slice('node_modules/'.length);
  const carries = new Set<string>();
  const clashes = new Set<string>();
  const seen = new Set<string>([own]);
  const queue = [own];
  while (queue.length > 0) {
    const from = queue.shift()!;
    const entry = lock[from];
    for (const dep of Object.keys({ ...entry?.dependencies, ...entry?.optionalDependencies })) {
      const at = resolveInLock(lock, from, dep);
      if (at === undefined || seen.has(at) || lock[at]!.link === true) continue;
      seen.add(at);
      queue.push(at);
      if (at === own || at.startsWith(`${own}/`)) continue;
      const carried = top(at);
      if (carried === name) continue;
      if (lock[`${own}/node_modules/${carried}`] !== undefined) clashes.add(carried);
      else carries.add(carried);
    }
  }
  return { carries: [...carries].sort(), clashes: [...clashes].sort() };
}

/** The shared folder's top-level entries that are packages (no peer link, no npm file), sorted. */
async function sharedPackages(packagesDir: string): Promise<string[]> {
  const nodeModules = join(packagesDir, 'node_modules');
  const names: string[] = [];
  const list = async (dir: string): Promise<string[]> => readdir(dir).catch((error) => { if (missing(error)) return [] as string[]; throw error; });
  for (const entry of await list(nodeModules)) {
    if (entry.startsWith('.')) continue;
    const children = entry.startsWith('@') ? (await list(join(nodeModules, entry))).map((c) => `${entry}/${c}`) : [entry];
    for (const child of children) if (!(await lstat(join(nodeModules, child))).isSymbolicLink()) names.push(child);
  }
  return names.sort();
}

/** Whether the shared folder's dependencies are the approved ones: the frozen v2 hash, the host-peer links left out as the host computed it, or hashed as links as the first step did. */
async function sharedDependenciesVerify(packagesDir: string, rowNames: readonly string[], recorded: unknown): Promise<boolean> {
  if (typeof recorded !== 'string') return false;
  const nodeModules = join(packagesDir, 'node_modules');
  const links = new Map<string, string>();
  for (const entry of await readdir(nodeModules).catch(() => [] as string[])) {
    const children = entry.startsWith('@') ? (await readdir(join(nodeModules, entry)).catch(() => [] as string[])).map((c) => `${entry}/${c}`) : [entry];
    for (const child of children) {
      const path = join(nodeModules, child);
      if ((await lstat(path).catch(() => null))?.isSymbolicLink()) links.set(child, resolve(dirname(path), await readlink(path)));
    }
  }
  return dependenciesHashOf(packagesDir, rowNames, links).hash === recorded || dependenciesHashOf(packagesDir, rowNames, new Map()).hash === recorded;
}

/** A census: the moves, the v3 record, the rows left for the next rebuild and the shared packages no row needs — or what blocks them; `sharedRoot`: the home-relative folder that holds the npm files now. */
type Census = { journal: Journal | null; left: string[]; unneeded: string[]; blockers: string[]; earlier?: true; sharedRoot?: string };

/** The first step's bind blocker is its own line: this step's plan never repeats it. */
const NOT_IN_CONTAINER = { inContainer: () => false, mountinfo: () => '' };

/**
 * The plan of a home whose record `runtime-packages-1-root` writes in this same run: its rows, each tree and
 * the old lock read where they are now (`app/packages`; a resumed first step has moved some to `packages`), every
 * check of the census below but the hash. Nothing when the first step blocks (it names why) or has nothing to move.
 */
async function censusFromAppPackages(ctx: OfflineUpgradeContext): Promise<Census> {
  const none: Census = { journal: null, left: [], unneeded: [], blockers: [] };
  const first = firstStepCensus(ctx, NOT_IN_CONTAINER);
  if (first.blockers.length > 0 || first.files.length === 0) return none;
  const appDir = join(ctx.appRoot, 'packages');
  const where = async (rel: string): Promise<string | undefined> => {
    for (const root of [appDir, runtimePackagesRoot(ctx.home)]) if (await exists(join(root, rel))) return join(root, rel);
    return undefined;
  };
  const lockPath = await where('package-lock.json');
  const lockFile = lockPath ? await json(lockPath) as { packages?: Record<string, LockEntry> } | undefined : undefined;
  const lock = lockFile?.packages ?? {};
  const placeholder = '0'.repeat(64);
  const rows = recordRows(first.rows, new Date(0).toISOString(), () => placeholder);
  const blockers: string[] = [];
  const moves: Move[] = [];
  const carried = new Set<string>();
  for (const row of rows) {
    if (typeof row.origin !== 'string') { blockers.push(`${row.name} · the record names no origin for it`); continue; }
    const label = `${row.name}@${row.origin}`;
    const tree = await where(join('node_modules', row.name));
    if (!tree) { blockers.push(`${label} · its files are missing (app/packages/node_modules/${row.name})`); continue; }
    const manifest = await json(join(tree, 'package.json')) as { version?: unknown } | undefined;
    const version = typeof manifest?.version === 'string' ? manifest.version : undefined;
    // A tree with no usable version or commit is named by its hash: only then is it read.
    const segment = storeVersionSegment(version, row.pin?.commit, placeholder);
    const dir = pluginCacheLeaf(row.origin, row.name, segment === placeholder.slice(0, 12) ? storeVersionSegment(undefined, undefined, hashOr(tree) ?? placeholder) : segment);
    const target = `packages/cache/${dir}`;
    const { carries, clashes } = carriesOf(lock, row.name);
    for (const clash of clashes) blockers.push(`${label} · it needs the shared ${clash} and holds a different copy of it in its own folder (${relative(ctx.home, tree)}/node_modules/${clash})`);
    if (await exists(pluginCacheDir(ctx.home, dir)) && (carries.length > 0 || hashOr(pluginCacheDir(ctx.home, dir)) !== hashOr(tree))) { blockers.push(`${label} · ${target} already holds other files`); continue; }
    for (const name of carries) carried.add(name);
    row.dir = dir;
    moves.push({ name: label, source: `packages/node_modules/${row.name}`, target, ...(carries.length > 0 ? { carries } : {}) });
  }
  const rowNames = rows.map((row) => row.name);
  const shared = (await sharedPackages(appDir)).filter((name) => !rowNames.includes(name));
  const unneeded = shared.filter((name) => !carried.has(name));
  if (shared.length > 0 && lockFile === undefined) blockers.push(`app/packages/node_modules · holds ${shared.join(', ')}, and no app/packages/package-lock.json says which package needs them`);
  const sharedRoot = relative(ctx.home, appDir);
  if (blockers.length > 0) return { ...none, unneeded, blockers, sharedRoot };
  const serialized = serializeInstallRecordFile({ version: 3, packages: rows }, reservedInstallNames([...BUILTIN_PACKAGE_IDS, HOST_PACKAGE_ID]));
  if (!serialized.ok) return { ...none, unneeded, blockers: serialized.problems.map((p) => `row ${p.index} · ${p.message}`), sharedRoot };
  return { journal: { version: 1, moves, record: serialized.text ?? '' }, left: [], unneeded, blockers: [], sharedRoot };
}

/** The census of the record on disk. Read-only. */
async function census(ctx: OfflineUpgradeContext, phase: 'plan' | 'apply' = 'apply'): Promise<Census> {
  const raw = await json(installRecordPath(ctx.appRoot)) as { version?: unknown; dependenciesHash?: unknown; packages?: unknown } | undefined;
  if (raw === undefined && phase === 'plan') return censusFromAppPackages(ctx);
  if (raw === undefined || raw.version === 3) return { journal: null, left: [], unneeded: [], blockers: [] };
  // Every pending step plans against the disk as it is BEFORE the first one applies: a version-1 record is
  // the one `package-instance-v3` raises to 2 earlier in the same run, and this step counts it when it applies.
  if (phase === 'plan' && raw.version === 1 && Array.isArray(raw.packages)) return { journal: null, left: [], unneeded: [], blockers: [], earlier: true };
  if (raw.version !== 2 || !Array.isArray(raw.packages)) throw new Error(`${STEP.id}: app/config/packages.lock.json is no version-2 install record`);
  const blockers: string[] = [];
  const left: string[] = [];
  const moves: Move[] = [];
  const rows: InstallRecord[] = [];
  const packagesDir = runtimePackagesRoot(ctx.home);
  const lockFile = await json(join(packagesDir, 'package-lock.json')) as { packages?: Record<string, LockEntry> } | undefined;
  const lock = lockFile?.packages ?? {};
  const rowNames = (raw.packages as Json[]).filter((r) => r.kind === 'code').map((r) => String(r.name));
  const carried = new Set<string>();
  for (const old of raw.packages as Json[]) {
    const row = { ...old } as InstallRecord;
    rows.push(row);
    if (row.kind !== 'code') continue;
    const source = `packages/node_modules/${row.name}`;
    const label = typeof row.origin === 'string' ? `${row.name}@${row.origin}` : row.name;
    const hasTree = await exists(join(ctx.home, source));
    if (!hasTree) {
      if (row.state === 'installed' || row.state === 'linked') blockers.push(`${label} · its files are missing (${source})`);
      else left.push(`${row.name}, ${row.state}`);
      continue;
    }
    if (typeof row.origin !== 'string' || typeof row.contentHash !== 'string') { blockers.push(`${label} · the record names no origin or no hash for it`); continue; }
    if (hashOr(join(ctx.home, source)) !== row.contentHash) { blockers.push(`${label} · its files changed since it was approved (${source})`); continue; }
    const manifest = await json(join(ctx.home, source, 'package.json')) as { version?: unknown } | undefined;
    const version = typeof manifest?.version === 'string' ? manifest.version : undefined;
    const dir = pluginCacheLeaf(row.origin, row.name, storeVersionSegment(version, row.pin?.commit, row.contentHash));
    const target = `packages/cache/${dir}`;
    const { carries, clashes } = carriesOf(lock, row.name);
    for (const clash of clashes) blockers.push(`${label} · it needs the shared ${clash} and holds a different copy of it in its own folder (${source}/node_modules/${clash})`);
    const held = await exists(pluginCacheDir(ctx.home, dir));
    // A carried tree is a new tree: no folder may hold it yet.
    if (held && (carries.length > 0 || hashOr(pluginCacheDir(ctx.home, dir)) !== row.contentHash)) { blockers.push(`${label} · ${target} already holds other files`); continue; }
    for (const name of carries) carried.add(name);
    row.dir = dir;
    moves.push({ name: label, source, target, ...(carries.length > 0 ? { carries } : {}) });
  }
  const shared = (await sharedPackages(packagesDir)).filter((name) => !rowNames.includes(name));
  const unneeded = shared.filter((name) => !carried.has(name));
  if (carried.size > 0 && !(await sharedDependenciesVerify(packagesDir, rowNames, raw.dependenciesHash))) {
    blockers.push(`packages/node_modules · the shared dependencies ${[...carried].sort().join(', ')} are no longer the approved ones (the record's dependenciesHash)`);
  }
  if (shared.length > 0 && lockFile === undefined) blockers.push(`packages/node_modules · holds ${shared.join(', ')}, and no packages/package-lock.json says which package needs them`);
  // The v3 record is judged only when every tree has its folder (a blocked row has none yet).
  if (blockers.length > 0) return { journal: null, left, unneeded, blockers };
  const serialized = serializeInstallRecordFile({ version: 3, packages: rows }, reservedInstallNames([...BUILTIN_PACKAGE_IDS, HOST_PACKAGE_ID]));
  if (!serialized.ok) return { journal: null, left, unneeded, blockers: serialized.problems.map((p) => `row ${p.index} · ${p.message}`) };
  return { journal: { version: 1, moves, record: serialized.text ?? '' }, left, unneeded, blockers };
}

/** The shared folder's npm files still present under `root` (home-relative; `packages` once the first step moved them), named by their `packages/…` path. */
async function sharedLeft(ctx: OfflineUpgradeContext, root: string): Promise<string[]> {
  const out: string[] = [];
  for (const rel of SHARED) if (await exists(join(ctx.home, root, rel.slice('packages/'.length)))) out.push(rel);
  return out;
}

async function tarballCount(ctx: OfflineUpgradeContext, root: string): Promise<number> {
  return (await readdir(join(ctx.home, root, 'tarballs')).catch((error) => { if (missing(error)) return []; throw error; })).length;
}

async function dryRun(ctx: OfflineUpgradeContext): Promise<OfflineUpgradePlan> {
  const resumed = await json(join(ctx.home, JOURNAL)) as Journal | undefined;
  const { journal, left, unneeded, blockers, earlier, sharedRoot = 'packages' } = resumed ? { journal: resumed, left: [] as string[], unneeded: [] as string[], blockers: [] as string[], earlier: undefined, sharedRoot: undefined } : await census(ctx, 'plan');
  const shared = await sharedLeft(ctx, sharedRoot);
  const moves = journal?.moves ?? [];
  const files = [...new Set(['app/config/packages.lock.json', JOURNAL, ...SHARED, ...moves.map((m) => m.target)])];
  const tarballs = await tarballCount(ctx, sharedRoot);
  const codeRows = new Set(moves.map((m) => m.source.slice('packages/node_modules/'.length)));
  const names = shared.map((rel) => rel.endsWith('.json') ? rel.slice('packages/'.length) : rel.endsWith('tarballs') ? `tarballs/ (${tarballs} file${tarballs === 1 ? '' : 's'})` : 'node_modules/');
  // Planned from the first step's rows (`app/packages`): no record holds a hash yet, so each tree is named by its target.
  const fromFirstStep = sharedRoot !== 'packages';
  const count = `${moves.length} move${moves.length === 1 ? '' : 's'}`;
  return {
    files,
    summary: earlier ? ['the install record is still version 1: package-instance-v3 raises it first in this run, and this step counts its code packages when it applies'] : [
      fromFirstStep
        ? `code packages: ${count} to packages/cache once runtime-packages-1-root has recorded them (each hash is checked when this step applies)`
        : `code packages: ${count} to packages/cache${moves.length > 0 ? ` (${moves.map((m) => m.name).join(', ')} — the approved copies, hash-checked)` : ''}${resumed ? ' (resuming)' : ''}`,
      ...(fromFirstStep ? moves.map((m) => `runtime packages: ${m.name} → ${m.target}`) : []),
      ...moves.filter((m) => m.carries).map((m) => `${m.name} takes its shared dependencies along: ${m.carries!.join(', ')}`),
      // A carried code row is a second copy of it: two module instances once both run.
      ...moves.flatMap((m) => (m.carries ?? []).filter((c) => codeRows.has(c)).map((c) => `${m.name} takes the code package ${c} along as its own copy — ${c} then runs twice, once from its own folder`)),
      ...(left.length > 0 ? [`${left.length} image row${left.length === 1 ? '' : 's'} left for the next rebuild (${left.join('; ')})`] : []),
      ...(unneeded.length > 0 ? [`no row needs ${unneeded.join(', ')} in packages/node_modules — removed with it`] : []),
      shared.length > 0
        ? `removes packages/${names.join(', ')}`
        : 'the shared npm folder is gone already',
    ],
    blockers: { lines: blockers, remedy: REMEDY },
  };
}

/**
 * The shared `.bin` links into a carried package, copied as links (`../<name>/…` resolves the same from the row's own
 * `node_modules/.bin`): a script calling a dependency's command keeps it. A link the row's tree already holds wins.
 */
async function carryBinLinks(sharedBin: string, ownBin: string, carries: readonly string[]): Promise<void> {
  const entries = await readdir(sharedBin).catch((error) => { if (missing(error)) return [] as string[]; throw error; });
  for (const entry of entries) {
    const from = join(sharedBin, entry);
    if (!(await lstat(from)).isSymbolicLink()) continue;
    const target = await readlink(from);
    if (!carries.some((name) => target.startsWith(`../${name}/`))) continue;
    await mkdir(ownBin, { recursive: true });
    await symlink(target, join(ownBin, entry)).catch((error) => { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; });
  }
}

/** The journal's v3 record with each carried row's new `contentHash`. */
function carriedRecord(journal: Journal): string {
  const carried = journal.moves.filter((m) => m.carries);
  if (carried.length === 0) return journal.record;
  const file = JSON.parse(journal.record) as { version: 3; packages: InstallRecord[] };
  for (const move of carried) {
    const row = file.packages.find((r) => r.dir !== undefined && `packages/cache/${r.dir}` === move.target);
    if (!row || move.contentHash === undefined) throw new Error(`${STEP.id}: the journal names ${move.target}, and no row or no hash goes with it`);
    row.contentHash = move.contentHash;
  }
  const serialized = serializeInstallRecordFile(file, reservedInstallNames([...BUILTIN_PACKAGE_IDS, HOST_PACKAGE_ID]));
  if (!serialized.ok) throw new Error(`${STEP.id}: ${serialized.problems.map((p) => `row ${p.index} · ${p.message}`).join('; ')}`);
  return serialized.text ?? '';
}

async function apply(ctx: OfflineUpgradeContext): Promise<void> {
  const journalPath = join(ctx.home, JOURNAL);
  let journal = await json(journalPath) as Journal | undefined;
  if (!journal) {
    const planned = await census(ctx);
    if (planned.blockers.length > 0) throw new Error([...planned.blockers, REMEDY].join('\n'));
    if (planned.journal) {
      journal = planned.journal;
      await durableReplaceFile(journalPath, JSON.stringify(journal));
    }
  }
  if (journal) {
    // Carried trees first: they COPY from the shared folder, which may hold another row's tree a rename below moves away.
    for (const move of [...journal.moves.filter((m) => m.carries), ...journal.moves.filter((m) => !m.carries)]) {
      const source = join(ctx.home, move.source);
      const target = join(ctx.home, move.target);
      if (move.carries) {
        if (move.contentHash !== undefined && await exists(target)) continue;
        // A target without a journalled hash came from the rename below (atomic), so it is complete.
        if (!(await exists(target))) {
          const staging = join(ctx.home, STAGING, String(journal.moves.indexOf(move)));
          await rm(staging, { recursive: true, force: true });
          await mkdir(dirname(staging), { recursive: true });
          await cp(source, staging, { recursive: true, verbatimSymlinks: true });
          for (const name of move.carries) await cp(join(runtimePackagesRoot(ctx.home), 'node_modules', name), join(staging, 'node_modules', name), { recursive: true, verbatimSymlinks: true });
          await carryBinLinks(join(runtimePackagesRoot(ctx.home), 'node_modules', '.bin'), join(staging, 'node_modules', '.bin'), move.carries);
          await mkdir(dirname(target), { recursive: true });
          await rename(staging, target);
          await syncDirectory(dirname(target));
        }
        move.contentHash = packageContentHash(target);
        await durableReplaceFile(journalPath, JSON.stringify(journal));
        continue;
      }
      const [from, to] = [await exists(source), await exists(target)];
      if (!from && to) continue; // moved by the interrupted run
      if (from && to) throw new Error(`${STEP.id}: ${move.target} and ${move.source} both exist — move the folder named out of the way, then run this again`);
      if (!from) throw new Error(`${STEP.id}: ${move.source} is gone and ${move.target} was never written`);
      await mkdir(dirname(target), { recursive: true });
      await rename(source, target);
      await syncDirectory(dirname(target));
    }
    const record = carriedRecord(journal);
    const recordPath = installRecordPath(ctx.appRoot);
    if (await readFile(recordPath, 'utf8').catch(() => undefined) !== record) await durableReplaceFile(recordPath, record);
  }
  await rm(join(ctx.home, STAGING), { recursive: true, force: true });
  // The record is v3 and every tree is in its store folder: the shared folder holds nothing a row names.
  for (const rel of SHARED) await rm(join(ctx.home, rel), { recursive: true, force: true });
  await syncDirectory(runtimePackagesRoot(ctx.home)).catch((error) => { if (!missing(error)) throw error; });
  await rm(journalPath, { force: true });
}

/** The module. */
export default {
  id: STEP.id,
  kinds: [{ kind: 'neuralis/runtime-packages', to: STEP.to }],
  dryRun,
  apply,
} satisfies OfflineUpgradeModule;
