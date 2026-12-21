/**
 * The catalogues a scope added — `marketplace.json` files (Claude, Codex,
 * Cursor) read by the kernel's one reader (`readMarketplace`) — and the
 * resolution of `<plugin>@<catalogue>` to a package source.
 *
 *   <appRoot>/config/marketplaces.json        one row per (name, scope): its
 *                                             source, the pin it was read at and
 *                                             the sha256 of the file read
 *   <home>/packages/marketplaces/<sha256>.json the catalogue file, stored ONCE
 *                                             by content (two scopes adding the
 *                                             same source at the same pin share
 *                                             it); deleted with its last row
 *
 * Rights: a row is added, updated and removed with the scope's install right
 * (`user.packages`, `project.packages`, `platform.packages` — the host's ONE
 * rights function); a catalogue read from a server folder (add and update)
 * needs `platform.packages` on every scope, as a folder install does. `list`
 * and `show` name who added a row only to that person, and a server folder's
 * path only to a `platform.packages` holder. An agent has no list of its own.
 * A lookup (`askedSource`) walks the target scope's list,
 * then the wider ones — project → project, platform; user → the caller's own,
 * the project's, platform; agent → its project's, platform — never a narrower
 * one; the same name twice: the narrower wins.
 *
 * Removing a catalogue removes its row only: the packages installed from it
 * stay, and update from the source their row recorded. Nothing is refreshed on
 * its own.
 *
 * Cost: `add`/`update` = one fetch (git: the fetcher's shallow clone; a file
 * over https: at most 5 MiB in 10 s; a source address: the caller's read), one
 * JSON parse, one sha256, one row-file write and at most one snapshot write;
 * `list` = the row file (and one rights check when a row reads a server
 * folder); `show`/`askedSource` = the row file and, per catalogue,
 * one snapshot read and parse unless the in-memory cache (at most 16 parsed
 * catalogues, least recently used out) holds it; `remove` = the row file, the
 * install record (the names that stay) and at most one snapshot delete.
 */

import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { httpLink, installScopeKey, parseInstallSource, sourceRepositoryLink } from '@neuralis/package-system/contracts';
import type { InstallMarketplace, InstallRecordFile, ParsedInstallText, InstallScope, InstallScopeLevel, InstallSource, InviteLinkProvenance, MarketplaceEntryView, MarketplaceRow, MarketplaceRowView, MarketplaceSource, PlatformPackagesPort, PlatformPackageUriReader, SessionContext } from '@neuralis/package-system/contracts';
import { followRename, MARKETPLACE_FILES, marketplaceNameVerdict, pickMarketplaceFile, readMarketplace, type Marketplace, type MarketplaceBase, type MarketplaceEntry } from '@neuralis/package-system/source';
import { runtimePackagesRoot } from '@neuralis/package-system/paths';
import { productionFetchBytes, type FetchedSource, type GivenSource, type SourceFetcherDeps } from './fetchSource';
import type { InstallAuthorize } from './pendingScope';

export const MARKETPLACES_FILE_VERSION = 1;
/** A catalogue file fetched over https: at most this many bytes … */
export const MARKETPLACE_FILE_MAX_BYTES = 5 * 1024 * 1024;
/** … in this long. */
export const MARKETPLACE_FILE_TIMEOUT_MS = 10_000;
/** Parsed catalogues held in memory, by snapshot hash. */
export const MARKETPLACE_CACHE_SIZE = 16;

type RowFile = { version: typeof MARKETPLACES_FILE_VERSION; marketplaces: MarketplaceRow[] };
type Refuse = (status: number, code: string, message: string) => Error;

export type MarketplacesDeps = {
  appRoot: string;
  home: string;
  /** The ONE fetcher (`fetchSource.ts`): a git source's tree and its commit. */
  fetchSource: (source: InstallSource, dir: string, given?: GivenSource) => Promise<FetchedSource>;
  /** One https file goes through the outbound floor (production: `safeFetchBytes`, 443 only); a test swaps it here. */
  fetchSeam?: Pick<SourceFetcherDeps, 'fetchBytes'>;
  /** The source-address byte and file ceilings (`packageUriMaxMb`, `packageFetchMaxFiles`). */
  uriMaxBytes: () => number;
  fetchMaxFiles: () => number;
  forbiddenRoots: () => readonly string[];
  bindScope: (caller: SessionContext, level: InstallScopeLevel) => InstallScope;
  authorize: InstallAuthorize;
  readRecord: () => Promise<InstallRecordFile>;
  audit: (event: { action: 'package.marketplace'; userId: string; target?: string; details?: Record<string, unknown> }) => void;
  refuse: Refuse;
  /** The lane's one mutation chain: a row write and the snapshot delete of its last reference never interleave. */
  serial: <T>(work: () => Promise<T>) => Promise<T>;
  now: () => Date;
};

/** An install ask's source: the parsed one, or a catalogue entry's with the row's `marketplace` field (`notice`: it fell back to the recorded source). */
/** `renamed`: the installed name an update was asked by, which the catalogue's `renames` lead to the entry asked from. */
export type AskedSource = { source: InstallSource; marketplace?: InstallMarketplace; notice?: string; renamed?: { from: string } };
type CataloguePort = Pick<PlatformPackagesPort, 'marketplaceAdd' | 'marketplaceList' | 'marketplaceShow' | 'marketplaceUpdate' | 'marketplaceRemove'>;

const sha256 = (bytes: Uint8Array | string): string => createHash('sha256').update(bytes).digest('hex');
const isGit = (s: MarketplaceSource): s is Extract<InstallSource, { source: 'github' | 'url' | 'git-subdir' }> => s.source === 'github' || s.source === 'url' || s.source === 'git-subdir';

/** (pure) The catalogue source a user typed: `owner/repo`, an https `.json` file, or any git / source-address / folder source. */
export function parseMarketplaceSource(text: string): { ok: true; source: MarketplaceSource } | { ok: false; message: string } {
  const t = text.trim();
  if (/^[A-Za-z0-9][\w.-]*\/[\w.-]+$/.test(t)) return { ok: true, source: { source: 'github', repo: t.replace(/\.git$/, '') } };
  if (/^https:\/\/[^#]+\.json$/i.test(t)) return { ok: true, source: { source: 'file', url: t } };
  const parsed = parseInstallSource(t);
  if (!parsed.ok) return { ok: false, message: parsed.message };
  if (!('source' in parsed)) return { ok: false, message: 'A catalogue is added by where it is (owner/repo, a git or https address, a source address or a folder), not by an entry.' };
  const kind = parsed.source.source;
  if (kind === 'npm' || kind === 'archive' || kind === 'upload') return { ok: false, message: `A catalogue is read from git, a source address, a folder or one https .json file — not from ${kind === 'npm' ? 'a registry' : `an ${kind}`}.` };
  return { ok: true, source: parsed.source };
}

/** (pure) A row's own source as the verdict on reserved names reads it. */
function verdictSource(source: MarketplaceSource): InstallSource {
  return source.source === 'file' ? { source: 'archive', url: source.url } : source;
}

/** (pure) The folder a relative entry resolves under, from the row's source and pin. */
function baseOf(row: Pick<MarketplaceRow, 'source' | 'pin'>, folder?: string): MarketplaceBase {
  const s = row.source;
  if (isGit(s)) return { kind: 'git', source: { ...s, sha: row.pin } as typeof s };
  if (s.source === 'uri') return { kind: 'uri', uri: folder ?? s.uri };
  if (s.source === 'path') return { kind: 'path', path: folder ?? s.path };
  return { kind: 'file' };
}

/** (pure) A source address or folder that names the catalogue FILE: the catalogue's folder, else the address as given. */
function catalogueFolder(location: string): string {
  const trimmed = location.replace(/\/+$/, '');
  for (const file of MARKETPLACE_FILES) if (trimmed.endsWith(`/${file.path}`)) return trimmed.slice(0, -file.path.length - 1);
  return trimmed;
}

/** (pure) An entry's repository link: its own, else its git source's web address. */
function repositoryOf(entry: MarketplaceEntry): string | undefined {
  return entry.repository ? httpLink(entry.repository) : sourceRepositoryLink(entry.source);
}

/** (pure) The entry as a list shows it. */
export function entryView(entry: MarketplaceEntry): MarketplaceEntryView {
  const repository = repositoryOf(entry);
  return {
    name: entry.name, installable: entry.installable,
    ...(entry.displayName ? { displayName: entry.displayName } : {}), ...(entry.description ? { description: entry.description } : {}),
    ...(entry.version ? { version: entry.version } : {}), ...(entry.category ? { category: entry.category } : {}),
    ...(entry.author ? { author: entry.author } : {}), ...(entry.homepage ? { homepage: entry.homepage } : {}), ...(repository ? { repository } : {}),
    ...(entry.refused ? { refused: entry.refused } : !entry.installable ? { refused: 'its catalogue does not offer it for installation' } : {}),
  };
}

/** (pure) The scopes a lookup for `target` reads, narrowest first. */
export function lookupScopes(target: InstallScope): InstallScope[] {
  if (target.level === 'platform') return [target];
  const project: InstallScope = { level: 'project', projectId: target.projectId };
  const own: InstallScope[] = target.level === 'user' ? [{ level: 'user', projectId: target.projectId, userId: target.userId }] : [];
  return [...own, project, { level: 'platform' }];
}

export function createMarketplaces(deps: MarketplacesDeps) {
  const rowPath = join(deps.appRoot, 'config', 'marketplaces.json');
  const snapshotRoot = join(runtimePackagesRoot(deps.home), 'marketplaces');
  const snapshotPath = (hash: string): string => join(snapshotRoot, `${hash}.json`);
  const cache = new Map<string, Marketplace>();

  const readRows = async (): Promise<MarketplaceRow[]> => {
    const text = await readFile(rowPath, 'utf-8').catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return null;
      throw deps.refuse(409, 'marketplaces_unreadable', 'config/marketplaces.json in the data folder cannot be read.');
    });
    if (text === null) return [];
    try {
      const file = JSON.parse(text) as RowFile;
      if (file.version !== MARKETPLACES_FILE_VERSION || !Array.isArray(file.marketplaces)) throw new Error('shape');
      return file.marketplaces;
    } catch {
      throw deps.refuse(409, 'marketplaces_unreadable', `config/marketplaces.json in the data folder is not a version-${MARKETPLACES_FILE_VERSION} catalogue list — restore it from a backup.`);
    }
  };
  const writeRows = async (rows: MarketplaceRow[]): Promise<void> => {
    const text = `${JSON.stringify({ version: MARKETPLACES_FILE_VERSION, marketplaces: rows } satisfies RowFile, null, 2)}\n`;
    await mkdir(dirname(rowPath), { recursive: true });
    await writeFile(`${rowPath}.tmp`, text, 'utf-8');
    await rename(`${rowPath}.tmp`, rowPath);
  };

  /** The parsed catalogue of a row: the cache, else its stored file read again under the row's base. */
  const catalogueOf = async (row: MarketplaceRow): Promise<Marketplace> => {
    const held = cache.get(row.snapshot);
    if (held) {
      cache.delete(row.snapshot);
      cache.set(row.snapshot, held);
      return held;
    }
    const text = await readFile(snapshotPath(row.snapshot), 'utf-8').catch(() => null);
    const read = text === null ? null : readMarketplace(text, baseOf(row, storedFolder(row)));
    if (!read?.ok) throw deps.refuse(409, 'marketplace_unreadable', `The stored copy of ${row.name} cannot be read — update it: neuralis package marketplace update ${row.name}`);
    remember(row.snapshot, read.marketplace);
    return read.marketplace;
  };
  const remember = (hash: string, marketplace: Marketplace): void => {
    cache.delete(hash);
    cache.set(hash, marketplace);
    while (cache.size > MARKETPLACE_CACHE_SIZE) cache.delete(cache.keys().next().value as string);
  };
  /** A source-address or folder row: the folder its relative entries resolve under. */
  const storedFolder = (row: MarketplaceRow): string | undefined =>
    row.source.source === 'uri' ? catalogueFolder(row.source.uri) : row.source.source === 'path' ? catalogueFolder(row.source.path) : undefined;

  /** Fetch and read a catalogue: its bytes, the pin, and the parse. */
  const fetchCatalogue = async (source: MarketplaceSource, readUri?: PlatformPackageUriReader): Promise<{ text: string; pin: string; marketplace: Marketplace; warnings: string[] }> => {
    let text: string;
    let pin: string;
    let base: MarketplaceBase;
    const warnings: string[] = [];
    const pick = (files: ReadonlyMap<string, string>): string => {
      const picked = pickMarketplaceFile(files);
      if (!picked) throw deps.refuse(422, 'no_marketplace', `No catalogue there: none of ${MARKETPLACE_FILES.map((f) => f.path).join(', ')}.`);
      warnings.push(...picked.warnings);
      return picked.text;
    };
    if (source.source === 'file') {
      const bytes = (await (deps.fetchSeam?.fetchBytes ?? productionFetchBytes)(source.url, { maxBytes: MARKETPLACE_FILE_MAX_BYTES, timeoutMs: MARKETPLACE_FILE_TIMEOUT_MS })).bytes;
      text = Buffer.from(bytes).toString('utf-8');
      pin = sha256(bytes);
      base = { kind: 'file' };
    } else if (source.source === 'uri') {
      if (!readUri) throw deps.refuse(422, 'uri_unreadable', 'A catalogue at a source address is read with your session — ask through the workspace or the CLI.');
      const folder = catalogueFolder(source.uri);
      const files = await readUri(folder, { maxBytes: deps.uriMaxBytes(), maxFiles: deps.fetchMaxFiles() });
      text = pick(new Map(files.filter((f) => MARKETPLACE_FILES.some((m) => m.path === f.path)).map((f) => [f.path, Buffer.from(f.data).toString('utf-8')])));
      pin = sha256(text);
      base = { kind: 'uri', uri: folder };
    } else if (source.source === 'path') {
      const folder = resolve(catalogueFolder(source.path));
      if (deps.forbiddenRoots().some((root) => folder === root || folder.startsWith(root + sep) || root.startsWith(folder + sep))) {
        throw deps.refuse(422, 'folder_refused', 'That folder is part of this host\'s own installation or data, so no catalogue is read from it.');
      }
      const files = new Map<string, string>();
      for (const file of MARKETPLACE_FILES) {
        const body = await readFile(join(folder, file.path), 'utf-8').catch(() => null);
        if (body !== null) files.set(file.path, body);
      }
      text = pick(files);
      pin = sha256(text);
      base = { kind: 'path', path: folder };
    } else if (isGit(source)) {
      const dir = join(snapshotRoot, `.fetch-${randomUUID()}`);
      try {
        await mkdir(dir, { recursive: true });
        const fetched = await deps.fetchSource(source, dir);
        if (!('tree' in fetched) || !fetched.pin.commit) throw deps.refuse(502, 'fetch_failed', 'The catalogue\'s repository gave no tree.');
        const files = new Map<string, string>();
        for (const file of MARKETPLACE_FILES) {
          const body = await readFile(join(fetched.tree, file.path), 'utf-8').catch(() => null);
          if (body !== null) files.set(file.path, body);
        }
        text = pick(files);
        pin = fetched.pin.commit;
        base = { kind: 'git', source: { ...source, sha: pin } as typeof source };
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    } else {
      throw deps.refuse(422, 'bad_source', 'A catalogue is read from git, a source address, a folder or one https .json file.');
    }
    const read = readMarketplace(text, base);
    if (!read.ok) throw deps.refuse(422, 'not_a_marketplace', `That is no catalogue: ${read.reason}.`);
    return { text, pin, marketplace: read.marketplace, warnings: [...warnings, ...read.marketplace.warnings] };
  };

  const storeSnapshot = async (text: string): Promise<string> => {
    const hash = sha256(text);
    const path = snapshotPath(hash);
    await mkdir(snapshotRoot, { recursive: true });
    if (await readFile(path).then(() => false, () => true)) {
      await writeFile(`${path}.tmp`, text, 'utf-8');
      await rename(`${path}.tmp`, path);
    }
    return hash;
  };
  /** After a row write: a snapshot no row names any more goes. */
  const collect = async (rows: readonly MarketplaceRow[], hash: string): Promise<void> => {
    if (rows.some((r) => r.snapshot === hash)) return;
    cache.delete(hash);
    await rm(snapshotPath(hash), { force: true });
  };

  /** The scope a catalogue call acts in, with its right checked; an agent has no list. */
  const rowScope = async (caller: SessionContext, level: InstallScopeLevel | undefined): Promise<InstallScope> => {
    if (level === 'agent') throw deps.refuse(422, 'agent_has_no_marketplaces', 'an agent has no catalogue list of its own — add it with --scope user or project');
    const scope = deps.bindScope(caller, level ?? 'project');
    await deps.authorize(caller, 'ask', scope.level === 'platform' ? undefined : scope);
    return scope;
  };
  const sameScope = (a: InstallScope, b: InstallScope): boolean => installScopeKey(a) === installScopeKey(b);
  /** A server folder can hold any project's files: reading a catalogue from one is a platform right, whatever the scope. */
  const folderRight = (caller: SessionContext, source: MarketplaceSource): Promise<void> | undefined => (source.source !== 'path' ? undefined
    : deps.authorize(caller, 'ask').catch(() => { throw deps.refuse(403, 'folder_needs_platform', 'A folder on the server can hold any project\'s files, so reading a catalogue from one needs \'platform.packages\'.'); }));
  /** A row as the caller sees it: who added it only on the caller's own rows, a server folder's path only for a `platform.packages` holder. */
  const viewOf = async (caller: SessionContext, rows: readonly MarketplaceRow[]): Promise<MarketplaceRowView[]> => {
    const folders = rows.some((r) => r.source.source === 'path') && await deps.authorize(caller, 'ask').then(() => true, () => false);
    return rows.map(({ addedBy, source, ...row }) => ({ ...row, source: source.source === 'path' && !folders ? { source: 'path' } : source, ...(addedBy === caller.userId ? { addedBy } : {}) }));
  };
  /** The reachable row named `name` for a target scope, narrowest first. */
  const reachable = (rows: readonly MarketplaceRow[], target: InstallScope, name: string): MarketplaceRow | undefined => {
    for (const scope of lookupScopes(target)) {
      const row = rows.find((r) => r.name === name && sameScope(r.scope, scope));
      if (row) return row;
    }
    return undefined;
  };

  const port: CataloguePort = {
    async marketplaceAdd(caller: SessionContext, ask: { source: string; as?: string; scope?: InstallScopeLevel }, _via: InviteLinkProvenance, readUri?: PlatformPackageUriReader): Promise<{ row: MarketplaceRow; warnings: string[] }> {
      const parsed = parseMarketplaceSource(ask.source);
      if (!parsed.ok) throw deps.refuse(400, 'bad_source', parsed.message);
      const scope = await rowScope(caller, ask.scope);
      await folderRight(caller, parsed.source);
      const fetched = await fetchCatalogue(parsed.source, readUri);
      const name = ask.as?.trim() || fetched.marketplace.name;
      const verdict = marketplaceNameVerdict(name, verdictSource(parsed.source));
      if (!verdict.ok) throw deps.refuse(422, verdict.code, verdict.message);
      return deps.serial(async () => {
        const rows = await readRows();
        if (rows.some((r) => r.name === name && sameScope(r.scope, scope))) throw deps.refuse(409, 'marketplace_exists', `${name} is already in this ${scope.level}'s list — update it: neuralis package marketplace update ${name}`);
        const snapshot = await storeSnapshot(fetched.text);
        remember(snapshot, fetched.marketplace);
        const at = deps.now().toISOString();
        const entries = fetched.marketplace.entries;
        const row: MarketplaceRow = { name, source: parsed.source, scope, addedBy: caller.userId, addedAt: at, updatedAt: at, pin: fetched.pin, snapshot, plugins: entries.length, notInstallable: entries.filter((e) => !e.installable).length };
        await writeRows([...rows, row]);
        deps.audit({ action: 'package.marketplace', userId: caller.userId, target: name, details: { change: 'add', scope: scope.level, source: parsed.source.source, pin: fetched.pin } });
        return { row, warnings: fetched.warnings };
      });
    },

    async marketplaceList(caller: SessionContext, level?: InstallScopeLevel): Promise<MarketplaceRowView[]> {
      const scope = await rowScope(caller, level);
      const rows = await readRows();
      return viewOf(caller, lookupScopes(scope).flatMap((s) => rows.filter((r) => sameScope(r.scope, s))));
    },

    async marketplaceShow(caller: SessionContext, name: string, level?: InstallScopeLevel, search?: string): Promise<{ row: MarketplaceRowView; entries: MarketplaceEntryView[] } | null> {
      const scope = await rowScope(caller, level);
      const row = reachable(await readRows(), scope, name);
      if (!row) return null;
      const words = (search ?? '').toLowerCase().split(/\s+/).filter(Boolean);
      const entries = (await catalogueOf(row)).entries
        .filter((e) => words.every((w) => `${e.name} ${e.displayName ?? ''} ${e.description ?? ''}`.toLowerCase().includes(w)))
        .map(entryView);
      return { row: (await viewOf(caller, [row]))[0], entries };
    },

    async marketplaceUpdate(caller: SessionContext, name: string, level: InstallScopeLevel | undefined, _via: InviteLinkProvenance, readUri?: PlatformPackageUriReader): Promise<{ row: MarketplaceRow; before: { plugins: number; pin: string } }> {
      const scope = await rowScope(caller, level);
      const prior = (await readRows()).find((r) => r.name === name && sameScope(r.scope, scope));
      if (!prior) throw deps.refuse(404, 'no_marketplace', `no marketplace ${name} in this ${scope.level}'s list`);
      await folderRight(caller, prior.source);
      const fetched = await fetchCatalogue(prior.source, readUri);
      return deps.serial(async () => {
        const rows = await readRows();
        const current = rows.find((r) => r.name === name && sameScope(r.scope, scope));
        if (!current) throw deps.refuse(404, 'no_marketplace', `no marketplace ${name} in this ${scope.level}'s list`);
        const snapshot = await storeSnapshot(fetched.text);
        remember(snapshot, fetched.marketplace);
        const entries = fetched.marketplace.entries;
        const row: MarketplaceRow = { ...current, pin: fetched.pin, snapshot, updatedAt: deps.now().toISOString(), plugins: entries.length, notInstallable: entries.filter((e) => !e.installable).length };
        const next = rows.map((r) => (r === current ? row : r));
        await writeRows(next);
        if (current.snapshot !== snapshot) await collect(next, current.snapshot);
        deps.audit({ action: 'package.marketplace', userId: caller.userId, target: name, details: { change: 'update', scope: scope.level, pin: fetched.pin, before: current.pin } });
        return { row, before: { plugins: current.plugins, pin: current.pin } };
      });
    },

    async marketplaceRemove(caller: SessionContext, name: string, level: InstallScopeLevel | undefined): Promise<{ removed: string; stay: string[] }> {
      const scope = await rowScope(caller, level);
      return deps.serial(async () => {
        const rows = await readRows();
        const row = rows.find((r) => r.name === name && sameScope(r.scope, scope));
        if (!row) throw deps.refuse(404, 'no_marketplace', `no marketplace ${name} in this ${scope.level}'s list`);
        const next = rows.filter((r) => r !== row);
        await writeRows(next);
        await collect(next, row.snapshot);
        const stay = (await deps.readRecord()).packages.filter((r) => r.marketplace?.name === name && sameScope(r.scope, scope)).map((r) => r.name).sort();
        deps.audit({ action: 'package.marketplace', userId: caller.userId, target: name, details: { change: 'remove', scope: scope.level, stay: stay.length } });
        return { removed: name, stay };
      });
    },
  };

  return {
    /** The port's catalogue methods, spread into the install lane's port as they are. */
    port,
    /**
     * An install ask's source, before anything is fetched. `<plugin>@<catalogue>`
     * runs `checkScope` (the ask's scope and right) first, then resolves through
     * the target scope's lists to the entry's source and the row's `marketplace`
     * field — or the refusal, by name (an unknown catalogue never reaches npm).
     * The declarative row an update replaces: a catalogue no longer in the list
     * updates from that row's recorded source (`notice` says so), one whose
     * entry points elsewhere is refused. A name the catalogue no longer lists
     * follows its `renames`: an installed row updates from the entry the chain
     * leads to (`renamed`); a fresh install, a removed name and a chain that
     * does not resolve are refused, by name.
     */
    async askedSource(caller: SessionContext, level: InstallScopeLevel | undefined, parsed: ParsedInstallText, checkScope: () => Promise<unknown>): Promise<AskedSource | undefined> {
      if (!parsed.ok) return undefined;
      if (!('marketplaceRef' in parsed)) return { source: parsed.source };
      const ref = parsed.marketplaceRef;
      await checkScope();
      const target = deps.bindScope(caller, level ?? 'project');
      const prior = (await deps.readRecord()).packages.find((r) => r.kind === 'declarative' && r.name === ref.plugin && sameScope(r.scope, target));
      const row = reachable(await readRows(), target, ref.marketplace);
      if (!row) {
        if (prior?.marketplace?.name === ref.marketplace) {
          return { source: prior.source, marketplace: prior.marketplace, notice: `catalogue ${ref.marketplace} was removed — updating from the recorded source` };
        }
        throw deps.refuse(404, 'no_marketplace', `no marketplace ${ref.marketplace} — add it with neuralis package marketplace add <owner/repo or address>, or write npm:${ref.plugin}${/^[a-z]/.test(ref.marketplace) ? `@${ref.marketplace}` : ''} for the npm package`);
      }
      const catalogue = await catalogueOf(row);
      let entry = catalogue.entries.find((e) => e.name === ref.plugin);
      let renamed: { from: string; notice: string } | undefined;
      if (!entry) {
        const rename = followRename(catalogue, ref.plugin);
        if (rename === null) throw deps.refuse(404, 'no_entry', `${row.name} lists no ${ref.plugin} — see its entries: neuralis package marketplace show ${row.name}`);
        if ('removed' in rename) {
          const gone = `"${ref.plugin}" was removed from ${row.name} (its renames map says so)`;
          throw deps.refuse(404, 'removed', prior ? `${gone} — remove it: neuralis package remove ${ref.plugin} --scope ${target.level}` : `${gone}, and nothing of that name is installed here — there is nothing to install.`);
        }
        if ('broken' in rename) throw deps.refuse(409, 'renames_broken', `${row.name}'s renames map does not resolve for ${ref.plugin} (${rename.broken}).`);
        // The map migrates what is installed; it never makes the old name an alias for a fresh install.
        if (prior?.marketplace?.name !== row.name) throw deps.refuse(404, 'renamed', `${row.name} lists no ${ref.plugin}; it is now ${rename.to} — neuralis package install ${rename.to}@${row.name}`);
        entry = catalogue.entries.find((e) => e.name === rename.to)!;
        renamed = { from: ref.plugin, notice: `"${ref.plugin}" is now "${rename.to}" in ${row.name} — updated from that entry` };
      }
      if (!entry.installable || !entry.source) throw deps.refuse(422, 'not_installable', `${entry.name}@${row.name} does not install here: ${(entry.refused ?? 'its catalogue does not offer it for installation').replace(/\.$/, '')}.`);
      if (prior?.marketplace?.name === row.name && !sameRepository(prior.source, entry.source)) {
        // A rename may move the plugin's folder (the vendor's own example does); the repository stays pinned.
        if (!renamed) throw deps.refuse(409, 'catalogue_moved', `${entry.name}@${row.name} now points at another source than the one installed — remove the package and install it again to change where it comes from.`);
        const base = baseOf(row, storedFolder(row));
        if (!sameRepositoryRoot(prior.source, entry.source) && !(insideBase(prior.source, base) && insideBase(entry.source, base))) {
          throw deps.refuse(409, 'catalogue_moved', `${renamed.from} was renamed to ${entry.name} and moved to another repository — remove ${renamed.from} and install ${entry.name}.`);
        }
        renamed.notice = `${renamed.notice}, now at ${sourceShown(entry.source)}`;
      }
      return { source: entry.source, marketplace: { name: row.name, entry: entry.overlay }, ...(renamed ? { notice: renamed.notice, renamed: { from: renamed.from } } : {}) };
    },
  };
}

/** (pure) Two sources name the same repository or folder (a pin and a ref aside). */
export function sameRepository(a: InstallSource, b: InstallSource): boolean {
  const where = (s: InstallSource): string => {
    if (s.source === 'github') return `https://github.com/${s.repo}.git`.toLowerCase();
    if (s.source === 'url') return s.url.toLowerCase().replace(/\.git$/, '') + '.git';
    if (s.source === 'git-subdir') return `${s.url.toLowerCase().replace(/\.git$/, '')}.git//${s.path}`;
    if (s.source === 'npm') return `npm:${s.package}`;
    if (s.source === 'archive') return s.url;
    if (s.source === 'path') return `path:${s.path}`;
    if (s.source === 'uri') return `uri:${s.uri}`;
    return s.source;
  };
  const strip = (s: string): string => s.replace(/\/\/$/, '');
  return strip(where(a)) === strip(where(b)) || (a.source === 'github' && b.source === 'github' && a.repo.toLowerCase() === b.repo.toLowerCase());
}

/** (pure) The repository a git source lives in, its folder inside it aside; none for any other kind. */
function repositoryRootOf(s: InstallSource): string | undefined {
  if (s.source === 'github') return `https://github.com/${s.repo}.git`.toLowerCase();
  if (s.source === 'url' || s.source === 'git-subdir') return `${s.url.toLowerCase().replace(/\.git$/, '')}.git`;
  return undefined;
}

/** (pure) Two git sources in one repository, whatever folder each names. */
function sameRepositoryRoot(a: InstallSource, b: InstallSource): boolean {
  const root = repositoryRootOf(a);
  return root !== undefined && root === repositoryRootOf(b);
}

/** (pure) A source that resolves inside a catalogue's own folder (where its relative entries land). */
function insideBase(s: InstallSource, base: MarketplaceBase): boolean {
  const under = (child: string, parent: string): boolean => {
    const p = parent.replace(/[\\/]+$/, '');
    return child === p || child.startsWith(`${p}/`);
  };
  if (base.kind === 'git') return sameRepositoryRoot(s, base.source);
  if (base.kind === 'path') return s.source === 'path' && under(s.path, base.path);
  if (base.kind === 'uri') return s.source === 'uri' && under(s.uri, base.uri);
  return false;
}

/** (pure) Where a source points, as one line a notice can name. */
function sourceShown(s: InstallSource): string {
  if (s.source === 'git-subdir') return `${s.url} (${s.path})`;
  if (s.source === 'github') return `github:${s.repo}`;
  if (s.source === 'url' || s.source === 'archive') return s.url;
  if (s.source === 'npm') return `npm:${s.package}`;
  if (s.source === 'path') return s.path;
  if (s.source === 'uri') return s.uri;
  return s.source;
}

export type MarketplacesLane = ReturnType<typeof createMarketplaces>;
