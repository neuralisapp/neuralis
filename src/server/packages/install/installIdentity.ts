/**
 * Who an installed declarative package is: its NAME, read from its own tree,
 * and its ORIGIN, the kernel's one normalisation of its source
 * (`originOfSource`) — together its identity, `<name>@<origin>`. And the rules
 * that keep ONE name per scope level: a second source for a name a scope
 * already holds is refused by name, never written over; a project install
 * meets a platform row of the name that reaches the project, and a platform
 * install meets a project row of it, because both load as the project's
 * instance with one data folder (`data/<name>`).
 *
 * The name, in this order (one name per package): the plugin manifest the
 * kernel's adapter picks (`readForeignRoot`: `.antigravity-plugin`, a root
 * Agent Plugins `plugin.json`, `.claude-plugin`, `.codex-plugin`,
 * `.cursor-plugin`, `gemini-extension.json`), then `package.json` —
 * lower-cased; else a root `SKILL.md`'s frontmatter `name` (a lone Agent Skill
 * folder is named by it), the folder name the asker's client offered (a
 * browser upload), the source's last segment (an upload's folder path) —
 * lower-cased and slugged; what is still no package name is refused by name.
 * A catalogue entry's package is named by the entry (`declarativePackages.ts`),
 * its origin is the catalogue (`originOfRow`).
 *
 * Reserved names: the host's own and its builtins' ids, every builtin's data
 * folder (`agent-core` for `@neuralis/agent-core`) and `runtime` — an
 * installed name is its data folder's name. Checked at the ask, at the
 * approval and at every root derivation (`installedRoots.ts`).
 *
 * The store folder a row's tree lives in (`storeDirFor`) and its removal once
 * no row names it (`removeStoreFolder`).
 *
 * Cost: pure, except `nameOf` (one root listing, ≤ 11 small JSON reads and one `SKILL.md` read), `dataFolderVerdict`
 * (one `stat` per project the scope reaches, one `readdir` of the projects
 * folder for a platform scope), `storeDirFor` (one tree hash of an existing
 * folder) and `removeStoreFolder` (one `rm`, one `rmdir` per emptied parent).
 */

import { cp, mkdir, readdir, readFile, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { installRowReaches, isDeclarativeInstallName, originOfRow, packageInstanceId, sameSourceDescriptor } from '@neuralis/package-system/contracts';
import { frontmatterText, parseFrontmatter, readForeignRoot } from '@neuralis/package-system/source';
import type { InstallMarketplace, InstallRecord, InstallScope, InstallSource, SourceScope } from '@neuralis/package-system/contracts';
import { pluginCacheDir, pluginCacheLeaf, pluginCacheRoot, resolveProjectDataRoot, sanitizePackageId, storeVersionSegment } from '@neuralis/package-system/paths';
import { packageContentHashOf } from './runtimeIntegrity';

/** The first segment of every zone that is no builtin's — never an installed name. */
const RUNTIME_ZONE = 'runtime';

export type IdentityRefusal = (status: number, code: string, message: string) => Error;

async function manifestName(path: string): Promise<string | undefined> {
  try {
    const value = JSON.parse(await readFile(path, 'utf-8')) as { name?: unknown } | null;
    return value && typeof value.name === 'string' && value.name.length > 0 ? value.name : undefined;
  } catch {
    return undefined;
  }
}

/** A root `SKILL.md`'s frontmatter `name`, or `undefined`. */
async function skillName(tree: string): Promise<string | undefined> {
  try {
    return frontmatterText(parseFrontmatter(await readFile(join(tree, 'SKILL.md'), 'utf-8')).frontmatter.name);
  } catch {
    return undefined;
  }
}

/** A source's own last segment as a name: a GitHub archive by its repository, never its ref; an upload by the folder it was packed from. */
function sourceLeaf(source: InstallSource): string {
  const from = source.source === 'github' ? source.repo : source.source === 'path' ? source.path : source.source === 'uri' ? source.uri : source.source === 'upload' ? source.from?.path ?? '' : 'url' in source ? (source as { url: string }).url : '';
  const repo = /^https:\/\/(?:codeload\.)?github\.com\/[^/]+\/([^/]+)\/(?:archive|zip|tar\.gz)\//i.exec(from)?.[1];
  if (repo) return repo;
  return (source.source === 'git-subdir' ? source.path : from).replace(/\.(?:git|tgz|zip|tar\.gz)$/i, '').split(/[\\/]/).filter(Boolean).pop() ?? '';
}

const slug = (text: string): string => text.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '');

/** The package's name, lower-cased; a name from anywhere but a manifest is slugged first. `offered`: the folder name the asker's client sent. Not validated here. */
export async function nameOf(tree: string, source: InstallSource, offered?: string): Promise<string> {
  const plugin = await readForeignRoot({
    names: async () => new Set(await readdir(tree).catch(() => [] as string[])),
    read: (rel) => readFile(join(tree, ...rel.split('/')), 'utf-8').catch(() => null),
  }, { installed: true });
  const declared = plugin.fields.name ?? await manifestName(join(tree, 'package.json'));
  if (declared !== undefined) return declared.toLowerCase();
  for (const name of [await skillName(tree), offered, sourceLeaf(source)]) {
    const slugged = name === undefined ? '' : slug(name);
    if (slugged) return slugged;
  }
  return '';
}

/** The names no declarative package takes: the given ids, each `@neuralis/*` builtin's data folder, and `runtime`. */
export function reservedInstallNames(ids: Iterable<string>): Set<string> {
  const reserved = new Set<string>([RUNTIME_ZONE]);
  for (const id of ids) {
    reserved.add(id);
    if (id.startsWith('@neuralis/')) reserved.add(id.slice('@neuralis/'.length));
  }
  return reserved;
}

/** Why `name` is no installable declarative name here, by name — or `null`. */
export function nameRefusal(name: string, reserved: ReadonlySet<string>): string | null {
  if (!name) return 'This folder names no package: add a "name" to its SKILL.md or plugin.json, or pick the package\'s own folder.';
  if (!isDeclarativeInstallName(name)) return `"${name}" is no package name an install can take (a lower-case package name, never in the @neuralis/ scope and never with "..").`;
  if (reserved.has(name)) return `"${name}" is the name of one of the host's own packages or data folders.`;
  return null;
}

/** The origin of a row — its catalogue's name, else its source's — or the refusal (a git host without a dot, an address without a repository path). */
export function originOrRefuse(source: InstallSource, refuse: IdentityRefusal, marketplace?: InstallMarketplace): string {
  const origin = originOfRow({ source, ...(marketplace ? { marketplace } : {}) });
  if (!origin.ok) throw refuse(422, origin.code, origin.message);
  return origin.origin;
}

/** A folder name's limit on every supported filesystem (NAME_MAX). */
const NAME_MAX_BYTES = 255;

/**
 * The origin of a declarative package's source, refused also when its store
 * folder (`pluginCacheLeaf`: the origin as ONE segment, then the name's) would
 * hold a segment longer than a folder name may be — named, never shortened.
 */
export function storeOriginOrRefuse(source: InstallSource, name: string, refuse: IdentityRefusal, marketplace?: InstallMarketplace): string {
  const origin = originOrRefuse(source, refuse, marketplace);
  const long = pluginCacheLeaf(origin, name, '').split('/').find((segment) => Buffer.byteLength(segment) > NAME_MAX_BYTES);
  if (long !== undefined) throw refuse(422, 'origin_too_long', `${name} cannot be stored: its origin ${origin} makes a folder name of ${Buffer.byteLength(long)} bytes, and a folder name holds at most ${NAME_MAX_BYTES}.`);
  return origin;
}

/** The origin of an install the one-name rule lets go — `storeOriginOrRefuse`, then `oneNameRefusal` as 409 `name_taken`; the ask checks, and the approval again (the record may have changed). */
export function identityOrRefuse(rows: readonly InstallRecord[], install: { name: string; source: InstallSource; scope: InstallScope; for?: InstallRecord['for']; marketplace?: InstallMarketplace }, visibleProject: string | undefined, refuse: IdentityRefusal): string {
  const { marketplace, ...row } = install;
  const origin = storeOriginOrRefuse(install.source, install.name, refuse, marketplace);
  const taken = oneNameRefusal(rows, { ...row, origin }, visibleProject);
  if (taken) throw refuse(409, 'name_taken', taken);
  return origin;
}

/**
 * The store folder an approved tree goes to: `<origin>/<name>/<version>`, or
 * `+<hash8>` on it when that folder (compared lower-cased, as a
 * case-insensitive filesystem would) holds other bytes — another scope's
 * row, or the row's own update without a version change.
 */
export async function storeDirFor(home: string, rows: readonly InstallRecord[], install: { name: string; origin: string; version: string; commit: string | undefined; contentHash: string }, hashOf: (dir: string) => Promise<string> = packageContentHashOf): Promise<string> {
  const { contentHash } = install;
  const base = pluginCacheLeaf(install.origin, install.name, storeVersionSegment(install.version || undefined, install.commit, contentHash));
  const other = rows.some((r) => r.dir?.toLowerCase() === base.toLowerCase() && r.contentHash !== contentHash);
  const onDisk = await hashOf(pluginCacheDir(home, base)).catch(() => null);
  return other || (onDisk !== null && onDisk !== contentHash) ? `${base}+${contentHash.slice(0, 8)}` : base;
}

/** Remove a store folder, and each parent it emptied (its name, scope and origin folders) up to the store root. */
/**
 * The staged tree copied into its store folder unless that folder already holds the same content (another row's):
 * `true` when this call placed it. A folder holding other files, or a copy that does not hash back, is refused.
 * `hashOf` is the row's own proof (a code tree's leaves its host peer links out).
 */
export async function placeStoreTree(home: string, dir: string, staged: string, contentHash: string, refuse: (why: string) => Error, hashOf: (dir: string) => Promise<string> = packageContentHashOf): Promise<boolean> {
  const target = pluginCacheDir(home, dir);
  const kept = await hashOf(target).catch(() => null);
  if (kept === contentHash) return false;
  if (kept !== null) throw refuse(': its store folder holds other files');
  await rm(target, { recursive: true, force: true });
  await mkdir(join(target, '..'), { recursive: true });
  await cp(staged, target, { recursive: true, verbatimSymlinks: true });
  if (await hashOf(target) === contentHash) return true;
  await rm(target, { recursive: true, force: true });
  throw refuse(' intact');
}

/** A notice when a store folder no row names will not go: the record already applied, so the operation stands (the folder is named in the server log only). */
export async function sweepStoreFolder(home: string, dir: string, log: (message: string, meta: Record<string, unknown>) => void): Promise<string | undefined> {
  return removeStoreFolder(home, dir).then(() => undefined, (err: unknown) => {
    log('An installed package\'s stored files could not be deleted', { dir, error: err instanceof Error ? err.message : String(err) });
    return 'Applied — some of its stored files could not be deleted on the server; an administrator removes them.';
  });
}

export async function removeStoreFolder(home: string, dir: string): Promise<void> {
  const folder = pluginCacheDir(home, dir);
  await rm(folder, { recursive: true, force: true });
  const root = pluginCacheRoot(home);
  for (let up = join(folder, '..'); up.startsWith(root + sep); up = join(up, '..')) {
    if (!(await rmdir(up).then(() => true, () => false))) break;
  }
}

/** The project-instance scope a row loads as (a platform or project row: the project's own). */
export function instanceScopeOf(scope: InstallScope): SourceScope {
  if (scope.level === 'user') return { kind: 'user', userId: scope.userId };
  if (scope.level === 'agent') return { kind: 'agent', userId: scope.userId, agentId: scope.agentId };
  return { kind: 'project' };
}

const scopeWord = (scope: InstallScope): string => (scope.level === 'platform' ? 'every project' : `this ${scope.level}`);

/**
 * (pure) The one-name rule for an install of `name` from `source` into
 * `scope`: `null` when it may go (a new name, or the row's own update from the
 * same source), else the 409 `name_taken` sentence — both origins named; the
 * projects of a clashing project row (those the platform row would reach) are
 * counted, and named only where the asker works (`visibleProject`).
 */
export function oneNameRefusal(
  rows: readonly InstallRecord[],
  install: { name: string; source: InstallSource; origin: string; scope: InstallScope; for?: InstallRecord['for'] },
  visibleProject: string | undefined,
): string | null {
  const { name, scope } = install;
  const declarative = rows.filter((r) => r.kind === 'declarative' && r.name === name);
  const same = declarative.find((r) => sameKey(r.scope, scope));
  if (same && !sameSourceDescriptor(same.source, install.source)) {
    return `${name} is already installed for ${scopeWord(scope)} from ${same.origin}; this request comes from ${install.origin}. Remove the first, or install this one for yourself (--scope user).`;
  }
  if (scope.level === 'project') {
    const platform = declarative.find((r) => r.scope.level === 'platform' && r.state === 'installed' && installRowReaches(r, { projectId: scope.projectId }));
    if (platform) {
      const id = packageInstanceId({ kind: 'installed', name, origin: platform.origin, projectId: scope.projectId, scope: { kind: 'project' } });
      return `${name} already loads in this project as ${id}, installed for every project from ${platform.origin}; one name is one package here.`;
    }
  }
  if (scope.level === 'platform') {
    // Only the projects this row would load in (`for.projects` narrows it).
    const projects = [...new Set(declarative.filter((r) => r.scope.level === 'project' && r.state === 'installed').map((r) => (r.scope as { projectId: string }).projectId))]
      .filter((projectId) => installRowReaches({ scope, ...(install.for ? { for: install.for } : {}) }, { projectId })).sort();
    if (projects.length > 0) {
      const named = projects.filter((p) => p === visibleProject);
      const others = projects.length - named.length;
      const where = [...named.map((p) => `project ${p}`), ...(others > 0 ? [`${others} ${named.length > 0 ? 'other ' : ''}project${others === 1 ? '' : 's'}`] : [])].join(' and ');
      return `${name} is already installed for ${where}; a package for every project would load beside it under one name. Remove it there first.`;
    }
  }
  return null;
}

function sameKey(a: InstallScope, b: InstallScope): boolean {
  return JSON.stringify(instanceKey(a)) === JSON.stringify(instanceKey(b));
}

function instanceKey(s: InstallScope): unknown[] {
  return s.level === 'platform' ? ['platform'] : s.level === 'project' ? ['project', s.projectId] : s.level === 'user' ? ['user', s.projectId, s.userId] : ['agent', s.projectId, s.userId, s.agentId];
}

/** What an install finds at its data folders: the projects whose folder a former install of the name left (kept, now this one's), or the refusal. */
export type DataFolderVerdict = { ok: true; kept: string[] } | { ok: false; message: string };

/** An instance of `name@origin` in `scope`, narrowed by `for`. */
type InstanceAt = { name: string; origin: string; scope: InstallScope; for?: InstallRecord['for'] };

const isDir = (path: string): Promise<boolean> => stat(path).then((s) => s.isDirectory(), () => false);

/** The running id of the instance `name@origin` in every project its scope reaches, and the data folder it owns there (`zone` relative to the project's `data/`). */
export async function instancesOf(projectsRoot: string, install: InstanceAt): Promise<Array<{ projectId: string; id: string; zone: string; path: string }>> {
  const { name, origin, scope } = install;
  const projects = scope.level === 'platform'
    ? (await readdir(projectsRoot).catch(() => [] as string[])).filter((p) => installRowReaches({ scope, ...(install.for ? { for: install.for } : {}) }, { projectId: p })).sort()
    : [scope.projectId];
  const found: Array<{ projectId: string; id: string; zone: string; path: string }> = [];
  for (const projectId of projects) {
    try {
      const id = packageInstanceId({ kind: 'installed', name, origin, projectId, scope: instanceScopeOf(scope) });
      const zone = sanitizePackageId(id);
      found.push({ projectId, id, zone: zone.split('\\').join('/'), path: join(resolveProjectDataRoot(projectsRoot, projectId), zone) });
    } catch {
      continue; // not a project id (a stray entry of the projects folder)
    }
  }
  return found;
}

/** The data folders that exist for the instance `name@origin` loads as, in every project its scope reaches. */
export async function existingDataFolders(projectsRoot: string, install: InstanceAt): Promise<Array<{ projectId: string; zone: string; path: string }>> {
  const found: Array<{ projectId: string; zone: string; path: string }> = [];
  for (const { projectId, zone, path } of await instancesOf(projectsRoot, install)) if (await isDir(path)) found.push({ projectId, zone, path });
  return found;
}

/**
 * A renamed row's data folders move with it: each project's folder of the
 * old instance becomes the new instance's (one `rename`). A project whose new
 * folder already exists, or whose move fails, keeps its folder where it was —
 * named in the answer; the rest move.
 */
export async function moveDataFolders(projectsRoot: string, from: InstanceAt, to: InstanceAt): Promise<string[]> {
  const kept: string[] = [];
  const targets = new Map((await instancesOf(projectsRoot, to)).map((t) => [t.projectId, t.path]));
  for (const { projectId, path } of await existingDataFolders(projectsRoot, from)) {
    const target = targets.get(projectId);
    if (!target || await isDir(target) || !(await rename(path, target).then(() => true, () => false))) kept.push(projectId);
  }
  return kept;
}

/** The file a removal writes into each data folder it leaves: the host's own trace that an install of the name held the folder. */
export const LEFT_BY_REMOVAL = '.neuralis-removed.json';

/** Before a removal's record write: mark every data folder `row`'s instance leaves (`{name, origin, removedAt}`); a write that fails fails the removal. */
export async function markLeftDataFolders(projectsRoot: string, row: InstanceAt, removedAt: string): Promise<void> {
  const trace = `${JSON.stringify({ name: row.name, origin: row.origin, removedAt })}\n`;
  for (const { path } of await existingDataFolders(projectsRoot, row)) await writeFile(join(path, LEFT_BY_REMOVAL), trace);
}

/**
 * The data folder of the instance `name@origin` would load as, in every
 * project its scope reaches. A folder another installed row loads as is
 * refused (`data_folder_taken`); so is one no removal left — no
 * `LEFT_BY_REMOVAL` trace (a person's or an agent's own `research` folder).
 * A folder a removed install of the name left is kept and becomes this one's.
 */
export async function dataFolderVerdict(
  projectsRoot: string,
  rows: readonly InstallRecord[],
  install: InstanceAt,
): Promise<DataFolderVerdict> {
  const kept: string[] = [];
  for (const { projectId, zone, path } of await existingDataFolders(projectsRoot, install)) {
    const other = rows.find((r) => r.kind === 'declarative' && r.state === 'installed' && r.name === install.name && !sameKey(r.scope, install.scope)
      && installRowReaches(r, { projectId }) && sameZone(r, projectId, zone));
    if (other) return { ok: false, message: `The data folder ${zone} in project ${projectId} belongs to ${install.name} installed from ${other.origin}.` };
    if (!(await stat(join(path, LEFT_BY_REMOVAL)).then((s) => s.isFile(), () => false))) return { ok: false, message: `Project ${projectId} already has a data folder named ${zone} that no package made; an install of that name would take it over. Pick another name, or move the folder.` };
    kept.push(projectId);
  }
  return { ok: true, kept };
}

function sameZone(row: InstallRecord, projectId: string, zone: string): boolean {
  try {
    return sanitizePackageId(packageInstanceId({ kind: 'installed', name: row.name, origin: row.origin, projectId, scope: instanceScopeOf(row.scope) })).split('\\').join('/') === zone;
  } catch {
    return false;
  }
}
