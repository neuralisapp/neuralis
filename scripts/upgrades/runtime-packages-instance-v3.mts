/**
 * Offline upgrade `package-instance-v3` (`neuralis/runtime-packages` v1 → v2):
 * an installed declarative package is `<name>@<origin>` from now on, never
 * `installed://<name>`. On a STOPPED app it
 *  - writes the install record v2: every row's `origin` (`originOfSource`, the
 *    retired `origin: 'operator'` dropped — `approvedBy` keeps that fact), each
 *    installed declarative row named by its own tree (the install's name order)
 *    and given its store folder `dir`;
 *  - moves each stored tree `packages/declarative/<name>/<hash8>/<leaf>` to
 *    `packages/cache/<dir>`;
 *  - appends the user/agent installed-zone rule family (agent-core's
 *    `installedZoneDataPathRows`) to every stored `data` source config that
 *    lacks a row of it, after the rows it holds — existing projects get the
 *    zone rule here, never through a baseline-repair version raise;
 *  - re-keys a delegate run's `agent` (its meta and its resumable
 *    descriptor) from the retired dot form `<agent>.installed[.<key>]` to
 *    `<package>:<agent>` when exactly one installed package of the project
 *    carries that agent; any other dot name is kept and named in the log (it
 *    fails closed when resumed). A conversation's stored `delegate` call input
 *    is history and is never rewritten; a source package's dot name is kept
 *    too, counted and named in the log;
 *  - gives each waiting install request written before requests named their
 *    tree's links the empty link report (that build refused every link);
 *  - moves each instance's data folder `data/runtime/installed/<leaf>` to
 *    `data/<name>` and re-keys every stored id of it: agent package overrides
 *    and tool owners, the workflow entry's `packages` overrides (the stored form
 *    of a workflow's `packages_off`) and template provenance, conversation
 *    settings `disabledPackages` and `fileOverrides`, pending and delegate
 *    records, the project's trust, access-feature and grant maps, brain source
 *    config patterns and the platform's log-level keys. Conversation history is
 *    never rewritten.
 *
 * ONE kind is raised, `neuralis/runtime-packages` 1 → 2, and it is the single
 * gate for every store re-keyed here: a home at v1 refuses to boot until this
 * step ran (`dataFormats.test.ts`), and an older build refuses a v2 ledger
 * entry. The agent-core records keep their stored `formatVersion` ON PURPOSE:
 * their field shapes do not change (only an id inside them), a raise would
 * hand every agent-core kind a step this host module would have to own, and
 * the agent-core rewrite this step calls stamps the identity step's own `to`
 * (2) — written back, it would lower an agent record at v5.
 *
 * The dry run refuses by name what the new identity cannot hold: two rows that
 * load as ONE package in one project on one instance scope (one name since the
 * same name now comes from two origins), a row whose source has no origin, a
 * name no install may take, a target holding other bytes.
 *
 * Journal (`app/config/package-instance-migration.json`): the first apply
 * writes the whole plan, the v2 record text included, before it moves
 * anything; a resumed apply runs the journal again — every move is the
 * journaled mover's own resumable copy · verify · promote · unlink, every
 * re-key maps only an old id — and the record is written LAST.
 *
 * The FILE NAME is load-bearing: it sorts after `runtime-packages-1-root.mts`
 * (the chain's first step) and after `package-zone-v1.mts`, whose
 * `runtime/installed/<leaf>` zones are this step's input.
 */

import { lstat, readdir, readFile, rmdir } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import {
  installRowReaches,
  originOfSource,
  packageInstanceId,
  parsePackageInstanceId,
  type InstallRecord,
  type SourceScope,
} from '@neuralis/package-system/contracts';
import { INSTALL_RECORD_FILE_VERSION, serializeInstallRecordFile, type InstallRecordFile } from './frozen/runtime-packages-v2.mts';
import { installRecordPath, packageZoneUriRoot, pluginCacheDir, pluginCacheLeaf, pluginCacheRoot, runtimePackagesRoot, storeVersionSegment } from '@neuralis/package-system/paths';
import { checkpointRelOf, durableReplaceFile, syncDirectory, type OfflineUpgradeContext, type OfflineUpgradeModule, type OfflineUpgradePlan } from '@neuralis/package-system/data';
import {
  enumerateAgentIdentityFiles,
  inspectPackageIdentityZone,
  installedZoneDataPathRows,
  moveZoneWithJournal,
  rewritePackageIdentityRecord,
  rewriteSourceConfigs,
  type PackageIdentityCollision,
} from '@neuralis/agent-core/upgrade';
import { BUILTIN_PACKAGE_IDS, HOST_PACKAGE_ID } from '../../src/server/host/builtinSlots';
import { instanceScopeOf, nameOf, nameRefusal, reservedInstallNames, storeOriginOrRefuse } from '../../src/server/packages/install/installIdentity';
import { RUNTIME_PACKAGES_UPGRADE_STEPS } from '../../src/server/store/dataFormats';
import { logLevelOverrideFiles, rewritePlatformLogLevelOverrides } from './package-zone-v1.mts';

const STEP = RUNTIME_PACKAGES_UPGRADE_STEPS.instance;
const JOURNAL = 'app/config/package-instance-migration.json';
const MOVE_JOURNALS = 'app/config/package-instance-journal';
const OLD_SCHEME = 'installed';
const REMEDY = 'start the previous build and remove (or reinstall from one source) each package named above, put a missing tree back, or move the folder named out of the way — then run this again';
const PROJECT_MAPS = ['packageTrust', 'packageAccessFeature', 'appliedPackageGrants', 'packageGrantFeatures'] as const;

type Json = Record<string, unknown>;
/** One folder move, home-relative; `id` keys the mover's own journal. */
type Move = { id: string; projectId: string; source: string; target: string };
type Journal = { version: 1; renames: Array<[string, string]>; stores: Move[]; zones: Move[]; record?: string };

const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException | null)?.code === 'ENOENT';
const isDir = (path: string): Promise<boolean> => lstat(path).then((s) => s.isDirectory() && !s.isSymbolicLink(), (error) => { if (missing(error)) return false; throw error; });

async function json(path: string): Promise<unknown | undefined> {
  try { return JSON.parse(await readFile(path, 'utf8')) as unknown; } catch (error) { if (missing(error)) return undefined; throw error; }
}

/** The retired v1 instance id of an installed declarative package. */
function v1Id(name: string, projectId: string, scope: SourceScope): string {
  return packageInstanceId({ originUri: `${OLD_SCHEME}://${name}`, projectId, scope });
}

/** The census: the v2 record, the folder moves and the id renames, or what blocks them. Read-only. */
async function census(ctx: OfflineUpgradeContext): Promise<{ journal: Journal; blockers: string[] }> {
  const blockers: string[] = [];
  const journal: Journal = { version: 1, renames: [], stores: [], zones: [] };
  const raw = await json(installRecordPath(ctx.appRoot)) as { version?: unknown; packages?: unknown } | undefined;
  // A record at this step's version or ABOVE it is past this step: a resumed run re-enters here after a later
  // step of the same chain already raised the record (the ledger marks the kind until the last step ends).
  if (raw === undefined || (typeof raw.version === 'number' && raw.version >= INSTALL_RECORD_FILE_VERSION)) return { journal, blockers };
  if (raw.version !== 1 || !Array.isArray(raw.packages)) throw new Error(`${STEP.id}: app/config/packages.lock.json is no version-1 install record`);
  const reserved = reservedInstallNames([...BUILTIN_PACKAGE_IDS, HOST_PACKAGE_ID]);
  const projects = (await readdir(ctx.projectsRoot, { withFileTypes: true }).catch((error) => { if (missing(error)) return []; throw error; }))
    .filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  const rows: InstallRecord[] = [];
  const oldNames: string[] = [];
  for (const old of raw.packages as Json[]) {
    const { origin: _retired, ...row } = old as Json & InstallRecord;
    const label = `${row.name} (${row.scope?.level ?? '?'})`;
    const origin = originOfSource(row.source);
    if (!origin.ok) { blockers.push(`${label} · its source has no origin: ${origin.message}`); continue; }
    const next: InstallRecord = { ...row, origin: origin.origin };
    if (row.kind === 'declarative' && row.state === 'installed' && typeof row.contentHash === 'string') {
      const segments = row.name.split('/');
      const tree = join(runtimePackagesRoot(ctx.home), 'declarative', ...segments, row.contentHash.slice(0, 8), segments[segments.length - 1]!);
      if (!(await isDir(tree))) { blockers.push(`${label} · its stored tree ${relative(ctx.home, tree)} is missing`); continue; }
      next.name = await nameOf(tree, row.source);
      const refusal = nameRefusal(next.name, reserved);
      if (refusal) { blockers.push(`${label} · ${refusal}`); continue; }
      try { storeOriginOrRefuse(row.source, next.name, (_status, _code, message) => new Error(message)); } catch (error) { blockers.push(`${label} · ${(error as Error).message}`); continue; }
      const base = pluginCacheLeaf(next.origin, next.name, storeVersionSegment(row.pin?.version, row.pin?.commit, row.contentHash));
      const held = rows.find((r) => r.dir === base && r.contentHash !== row.contentHash);
      next.dir = held ? `${base}+${row.contentHash.slice(0, 8)}` : base;
      const source = checkpointRelOf(relative(ctx.home, tree));
      const target = checkpointRelOf(relative(ctx.home, pluginCacheDir(ctx.home, next.dir)));
      const sameSource = journal.stores.find((m) => m.source === source);
      if (sameSource && sameSource.target !== target) blockers.push(`${label} · its stored tree ${source} would go to two folders (${sameSource.target}, ${target})`);
      else if (!sameSource) journal.stores.push({ id: `${next.name}@${next.origin}`, projectId: '@store', source, target });
    }
    rows.push(next);
    oldNames.push(row.name);
  }
  // One package per name, per project and instance scope: the two rows are named.
  for (const projectId of projects) {
    const seen = new Map<string, InstallRecord>();
    rows.forEach((row, index) => {
      if (row.kind !== 'declarative' || row.state !== 'installed' || !installRowReaches(row, { projectId })) return;
      const scope = instanceScopeOf(row.scope);
      const key = `${JSON.stringify(scope)} ${row.name}`;
      const first = seen.get(key);
      if (first) { blockers.push(`project ${projectId} · ${row.name} from ${first.origin} (${first.scope.level}) and from ${row.origin} (${row.scope.level}) would load as one package`); return; }
      seen.set(key, row);
      let from: string; let to: string;
      try {
        from = v1Id(oldNames[index]!, projectId, scope);
        to = packageInstanceId({ kind: 'installed', name: row.name, origin: row.origin, projectId, scope });
      } catch { return; } // not a project id (a stray entry of the projects folder)
      if (journal.renames.some(([old]) => old === from)) { blockers.push(`project ${projectId} · ${from} is the old id of two rows`); return; }
      journal.renames.push([from, to]);
    });
  }
  // The data folders the renames move.
  for (const [from, to] of journal.renames) {
    const { projectId } = parsePackageInstanceId(from)!;
    const data = join(ctx.projectsRoot, projectId, 'data');
    const source = join(data, packageZoneUriRoot(from));
    if (!(await isDir(source))) continue;
    const target = join(data, packageZoneUriRoot(to));
    if (await isDir(target) && JSON.stringify(await inspectPackageIdentityZone(target)) !== JSON.stringify(await inspectPackageIdentityZone(source))) {
      blockers.push(`project ${projectId} · ${from} · its data folder target ${relative(ctx.home, target)} already holds other files`);
      continue;
    }
    journal.zones.push({ id: to, projectId, source: checkpointRelOf(relative(ctx.home, source)), target: checkpointRelOf(relative(ctx.home, target)) });
  }
  const file: InstallRecordFile = { version: INSTALL_RECORD_FILE_VERSION, ...(typeof (raw as Json).dependenciesHash === 'string' ? { dependenciesHash: (raw as Json).dependenciesHash as string } : {}), packages: rows };
  const serialized = serializeInstallRecordFile(file, reserved);
  if (!serialized.ok || serialized.text === undefined) {
    for (const p of serialized.ok ? [] : serialized.problems) blockers.push(`${p.name ?? `row ${p.index}`} · the v2 record cannot hold it: ${p.message}`);
  } else journal.record = serialized.text;
  return { journal, blockers };
}

/** An id of a renamed instance → its new id; every other id is kept. */
const mapper = (journal: Journal) => {
  const renames = new Map(journal.renames);
  return (id: string): string => renames.get(id) ?? id;
};

/** A delegate agent named by the retired dot form of an installed package's agent: `<agent>.installed`, `<agent>.installed.<key>`. */
const DOT_AGENT = new RegExp(`^(.+)\\.${OLD_SCHEME}(?:\\.[^.]+)?$`);

/**
 * Per project, each agent name an installed package of the census carries →
 * the `<package>:<agent>` addresses it may mean (one = a re-key; more, or none,
 * leaves the name as it is). An agent is a `agents/*.md` file of the package's
 * stored tree, by its file name or its frontmatter `name`.
 */
async function agentAddresses(ctx: OfflineUpgradeContext, journal: Journal): Promise<Map<string, Map<string, Set<string>>>> {
  const out = new Map<string, Map<string, Set<string>>>();
  for (const [, to] of journal.renames) {
    const instance = parsePackageInstanceId(to);
    if (instance?.kind !== 'installed') continue;
    const names = new Set<string>();
    for (const move of journal.stores.filter((m) => m.id === `${instance.name}@${instance.origin}`)) {
      const tree = await isDir(join(ctx.home, move.target)) ? join(ctx.home, move.target) : join(ctx.home, move.source);
      for (const file of await readdir(join(tree, 'agents')).catch(() => [] as string[])) {
        if (!file.endsWith('.md')) continue;
        names.add(file.slice(0, -3));
        const declared = /^---\r?\n(?:[\s\S]*?\r?\n)?name:\s*["']?([^"'\r\n]+?)["']?\s*\r?\n/.exec(await readFile(join(tree, 'agents', file), 'utf8').catch(() => ''))?.[1];
        if (declared) names.add(declared);
      }
    }
    const project = out.get(instance.projectId) ?? new Map<string, Set<string>>();
    for (const agent of names) project.set(agent, (project.get(agent) ?? new Set<string>()).add(`${instance.name}:${agent}`));
    out.set(instance.projectId, project);
  }
  return out;
}

/** Each census record the renames change, as its new text (formatVersion kept); collisions of different values are blockers; a delegate agent's dot name with no one address is named in `left`. */
async function recordRewrites(ctx: OfflineUpgradeContext, journal: Journal, blockers?: string[], left?: string[]): Promise<Array<{ path: string; text: string }>> {
  if (journal.renames.length === 0) return [];
  const map = mapper(journal);
  const agents = await agentAddresses(ctx, journal);
  // A delegate run's meta and its resumable descriptor name the agent the model asked for; the conversation's own
  // `delegate` call input is history and is never rewritten.
  const rekeyAgent = (projectId: string, file: string, record: Json): void => {
    if (typeof record.agent !== 'string') return;
    const dot = DOT_AGENT.exec(record.agent);
    if (!dot) return;
    const addresses = [...(agents.get(projectId)?.get(dot[1]!) ?? [])];
    if (addresses.length === 1) record.agent = addresses[0];
    else left?.push(`project ${projectId} · ${file} · delegate agent ${record.agent} kept: ${addresses.length === 0 ? 'no installed package carries it' : `it may be ${addresses.sort().join(' or ')}`}`);
  };
  const onCollision = blockers ? (c: PackageIdentityCollision): void => { if (!c.merged) blockers.push(`${c.field} · ${c.keys.join(' + ')} → ${c.target} hold different values`); } : undefined;
  const projects = new Set(journal.renames.map(([from]) => parsePackageInstanceId(from)!.projectId));
  const out: Array<{ path: string; text: string }> = [];
  const keep = (current: Json, next: Json): Json => {
    if (typeof current.formatVersion === 'number') next.formatVersion = current.formatVersion; else delete next.formatVersion;
    return next;
  };
  for (const file of await enumerateAgentIdentityFiles({ home: ctx.home, appRoot: ctx.appRoot, projectsRoot: ctx.projectsRoot })) {
    if (file.kind === 'zone' || !projects.has(file.projectId)) continue;
    const path = join(ctx.home, file.path);
    const raw = await readFile(path, 'utf8');
    if (file.kind === 'pending') {
      const lines = raw.split('\n').filter((line) => line.trim());
      const next = lines.map((line) => JSON.stringify(rewritePackageIdentityRecord('pending', JSON.parse(line), map, onCollision)));
      if (next.some((line, i) => line !== JSON.stringify(JSON.parse(lines[i]!)))) out.push({ path, text: `${next.join('\n')}\n` });
      continue;
    }
    const current = JSON.parse(raw) as Json;
    const next = keep(current, rewritePackageIdentityRecord(file.kind, current, map, onCollision));
    if (file.kind === 'delegate-meta' || file.kind === 'delegate') rekeyAgent(file.projectId, file.path, next);
    if (JSON.stringify(next) !== JSON.stringify(current)) out.push({ path, text: JSON.stringify(next, null, 2) });
  }
  for (const projectId of projects) {
    const path = join(ctx.appRoot, 'projects', `${projectId}.json`);
    const project = await json(path) as Json | undefined;
    if (!project) continue;
    const next: Json = { ...project };
    for (const key of PROJECT_MAPS) {
      const entries = project[key];
      if (!entries || typeof entries !== 'object' || Array.isArray(entries)) continue;
      const rekeyed: Json = {};
      for (const [id, value] of Object.entries(entries as Json)) {
        const target = map(id);
        if (target in rekeyed && JSON.stringify(rekeyed[target]) !== JSON.stringify(value)) blockers?.push(`project ${projectId} · ${key} · two keys → ${target} hold different values`);
        rekeyed[target] = value;
      }
      next[key] = rekeyed;
    }
    if (JSON.stringify(next) !== JSON.stringify(project)) out.push({ path, text: JSON.stringify(next, null, 2) });
  }
  return out;
}

/**
 * Every delegate run's `agent` still in a retired dot form that no installed
 * package re-keys — a source package's agent (`<agent>.<scheme>[.<key>]`) — as
 * one count line and one line per name. Kept as it is: resuming such a run
 * fails closed ("no longer resolvable").
 */
async function keptDotAgents(ctx: OfflineUpgradeContext): Promise<string[]> {
  const kept: string[] = [];
  for (const file of await enumerateAgentIdentityFiles({ home: ctx.home, appRoot: ctx.appRoot, projectsRoot: ctx.projectsRoot })) {
    if (file.kind !== 'delegate-meta' && file.kind !== 'delegate') continue;
    const agent = (await json(join(ctx.home, file.path)) as Json | undefined)?.agent;
    if (typeof agent !== 'string' || !agent.includes('.') || agent.includes(':') || DOT_AGENT.test(agent)) continue;
    kept.push(`project ${file.projectId} · ${file.path} · delegate agent ${agent} kept`);
  }
  if (kept.length === 0) return [];
  return [`delegate runs: ${kept.length} agent name${kept.length === 1 ? '' : 's'} of a source package kept in the old dot form; resuming such a run fails closed ("no longer resolvable")`, ...kept];
}

/**
 * Each waiting install request written before a request named its tree's
 * links, given the empty link report: that build refused every link, so none
 * was copied in or left out.
 */
async function requestLinkFills(ctx: OfflineUpgradeContext): Promise<Array<{ path: string; text: string }>> {
  const root = join(ctx.appRoot, 'package-requests');
  const out: Array<{ path: string; text: string }> = [];
  for (const entry of (await readdir(root, { withFileTypes: true }).catch((error) => { if (missing(error)) return []; throw error; })).filter((e) => e.isDirectory()).sort((x, y) => x.name.localeCompare(y.name))) {
    const path = join(root, entry.name, 'request.json');
    const stored = await json(path) as Json | undefined;
    const summary = stored?.summary as Json | undefined;
    if (!summary || typeof summary !== 'object' || 'links' in summary) continue;
    out.push({ path, text: JSON.stringify({ ...stored, summary: { ...summary, links: { copied: [], leftOut: [] } } }) });
  }
  return out;
}

/** The old zone root → the new one per project (`/`-separated, relative to the project's `data/`). */
function zonePrefixes(journal: Journal): Map<string, Map<string, string>> {
  const byProject = new Map<string, Map<string, string>>();
  for (const [from, to] of journal.renames) {
    const { projectId } = parsePackageInstanceId(from)!;
    if (!byProject.has(projectId)) byProject.set(projectId, new Map());
    byProject.get(projectId)!.set(packageZoneUriRoot(from), packageZoneUriRoot(to));
  }
  return byProject;
}

/**
 * Every stored `data` source config without the user/agent installed-zone
 * rule family gets it APPENDED (agent-core's rows, imported): the rows it
 * already holds — a hand-made widening, `users[]` and `priority` rows
 * included — keep their place and their text; a row already present is never
 * added twice. Returns the configs that change, as their new text.
 */
/** One row's text with its keys sorted, so a stored row matches whatever order its writer used. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v as Json).sort(([x], [y]) => x.localeCompare(y))) : v));
}

async function zoneRuleAppends(ctx: OfflineUpgradeContext): Promise<Array<{ path: string; text: string }>> {
  const family = installedZoneDataPathRows();
  const out: Array<{ path: string; text: string }> = [];
  const root = join(ctx.appRoot, 'config', 'sources');
  for (const project of (await readdir(root, { withFileTypes: true }).catch((error) => { if (missing(error)) return []; throw error; })).filter((e) => e.isDirectory()).map((e) => e.name).sort()) {
    for (const name of (await readdir(join(root, project))).filter((n) => n.endsWith('.json')).sort()) {
      const path = join(root, project, name);
      const config = await json(path) as Json | undefined;
      if (!config || config.source !== 'data') continue;
      const permissions = (config.permissions ?? {}) as Json;
      const paths = Array.isArray(permissions.paths) ? permissions.paths as unknown[] : [];
      const held = new Set(paths.map(canonical));
      const missingRows = family.filter((row) => !held.has(canonical(row)));
      if (missingRows.length === 0) continue;
      out.push({ path, text: JSON.stringify({ ...config, permissions: { ...permissions, paths: [...paths, ...missingRows] } }, null, 2) });
    }
  }
  return out;
}

async function dryRun(ctx: OfflineUpgradeContext): Promise<OfflineUpgradePlan> {
  const resumed = await json(join(ctx.home, JOURNAL)) as Journal | undefined;
  const { journal, blockers } = resumed ? { journal: resumed, blockers: [] as string[] } : await census(ctx);
  const left: string[] = [];
  const rewrites = await recordRewrites(ctx, journal, blockers, left);
  const appends = await zoneRuleAppends(ctx);
  const fills = await requestLinkFills(ctx);
  const home = (path: string): string => checkpointRelOf(relative(ctx.home, path));
  const files = [...new Set([
    'app/config/packages.lock.json', JOURNAL, MOVE_JOURNALS,
    ...journal.stores.flatMap((m) => [m.source, m.target]),
    ...journal.zones.flatMap((m) => [m.source, m.target]),
    ...rewrites.map((r) => home(r.path)),
    ...[...zonePrefixes(journal).keys()].map((p) => `app/config/sources/${p}`),
    ...await logLevelOverrideFiles(ctx),
    ...appends.map((r) => home(r.path)),
    ...fills.map((r) => home(r.path)),
  ])];
  return {
    files,
    summary: [
      `installed packages: ${journal.renames.length} instance id${journal.renames.length === 1 ? '' : 's'} → <name>@<origin>, ${journal.stores.length} stored tree${journal.stores.length === 1 ? '' : 's'} → packages/cache/, ${journal.zones.length} data folder${journal.zones.length === 1 ? '' : 's'} moved, ${rewrites.length} record${rewrites.length === 1 ? '' : 's'} re-keyed${resumed ? ' (resuming)' : ''}`,
      `data sources: ${appends.length} config${appends.length === 1 ? '' : 's'} given the user/agent installed-zone rules`,
      `install requests: ${fills.length} waiting request${fills.length === 1 ? '' : 's'} given the empty link report`,
      ...left,
      ...await keptDotAgents(ctx),
    ],
    blockers: { lines: blockers, remedy: REMEDY },
  };
}

async function apply(ctx: OfflineUpgradeContext): Promise<void> {
  const journalPath = join(ctx.home, JOURNAL);
  let journal = await json(journalPath) as Journal | undefined;
  if (!journal) {
    const planned = await census(ctx);
    if (planned.blockers.length > 0) throw new Error([...planned.blockers, REMEDY].join('\n'));
    journal = planned.journal;
    if (journal.record === undefined) { await finishApply(ctx); return; } // no v1 record: nothing to name (finishApply still runs)
    await durableReplaceFile(journalPath, JSON.stringify(journal));
  }
  const abs = (rel: string): string => join(ctx.home, rel);
  for (const move of [...journal.stores, ...journal.zones]) {
    await moveZoneWithJournal({ sourceDir: abs(move.source), targetDir: abs(move.target), instanceId: move.id, projectId: move.projectId, journalDir: abs(MOVE_JOURNALS), markerPolicy: 'strip' });
  }
  const left: string[] = [];
  for (const { path, text } of await recordRewrites(ctx, journal, undefined, left)) await durableReplaceFile(path, text);
  for (const line of left) ctx.log(`${STEP.id}: ${line} (it answers "no longer resolvable" when resumed)`);
  const prefixes = zonePrefixes(journal);
  for (const [projectId, map] of prefixes) await rewriteSourceConfigs({ home: ctx.home, appRoot: ctx.appRoot, projectsRoot: ctx.projectsRoot }, projectId, map);
  await rewritePlatformLogLevelOverrides(ctx, new Map([...prefixes.values()].flatMap((map) => [...map])));
  const recordPath = installRecordPath(ctx.appRoot);
  if (journal.record !== undefined && await readFile(recordPath, 'utf8').catch(() => undefined) !== journal.record) await durableReplaceFile(recordPath, journal.record);
  // The emptied old parents: `packages/declarative/…` and `data/runtime/installed/`.
  const stop = new Set([runtimePackagesRoot(ctx.home), pluginCacheRoot(ctx.home), ctx.projectsRoot]);
  for (const move of [...journal.stores, ...journal.zones]) {
    for (let dir = dirname(abs(move.source)); !stop.has(dir) && !dir.endsWith(`${join('', 'data')}`); dir = dirname(dir)) {
      try { await rmdir(dir); await syncDirectory(dirname(dir)); } catch { break; } // not empty (or gone): an ancestor holds more
    }
  }
  await finishApply(ctx);
}

/** The steps every apply ends with, a v1 record or none: the zone rules, the waiting requests' link report, the kept dot names logged. */
async function finishApply(ctx: OfflineUpgradeContext): Promise<void> {
  for (const { path, text } of await zoneRuleAppends(ctx)) await durableReplaceFile(path, text);
  for (const { path, text } of await requestLinkFills(ctx)) await durableReplaceFile(path, text);
  for (const line of await keptDotAgents(ctx)) ctx.log(`${STEP.id}: ${line}`);
}

/** The module. */
export default {
  id: STEP.id,
  kinds: [{ kind: 'neuralis/runtime-packages', to: STEP.to }],
  dryRun,
  apply,
} satisfies OfflineUpgradeModule;
