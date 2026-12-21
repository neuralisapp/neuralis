/**
 * The declarative lane of the host's package install: what the HOST decides a
 * fetched tree is, and the managed store of the declarative ones.
 *
 * A tree is `code` when its `package.json#neuralis` comes with code the host
 * would run — the in-process code agent-core's metadata-only discovery counts
 * (`nodeCodePresence`: routes, tool handlers, a lifecycle, channels, event
 * sources; nothing is imported to count it) or an app module the workspace
 * runs. Everything else is `declarative`: a Claude Code, Codex or Cursor
 * plugin tree, an agentskills folder, a code-free Neuralis package. The asker
 * never names the kind; a code tree asked for a project, user or agent is
 * refused, since it runs inside the host for everyone.
 *
 * A declarative package lives in the managed store,
 * `<home>/packages/cache/<origin>/<name>/<version>/` (the row's `dir`) — a
 * plain tree, no npm, no dependency install — under ONE record row per
 * `(name, scope)`; its name and origin (`installIdentity.ts`) are who it is. Its scope
 * is bound from the ASKING session when it asks (never from the body; the
 * approver does not change it). The scope's right approves it, a person's or
 * an agent's alike (`pendingScope.ts`, the host's rights function): the
 * caller's own user or agent scope `user.packages`, a project's
 * `project.packages` in the request's project; one for every project is a
 * person's, with `platform.packages.approve`. A user's and an agent's own scope
 * hold at most the "Installed Packages per Scope" rows and MB.
 * The ONE package engine loads the store through `installedRoots.ts`
 * (markdown-only, untrusted; skill scripts run in the agent's sandboxed shell
 * with the caller's session); an MCP server its plugin manifest names is an
 * offer, off until an agent's owner adopts it — a remote one, or a command the
 * user runs on their own device (never inside the host); a hook command, a
 * command started from the plugin's own files, a secret-carrying MCP entry,
 * an imported `!{cmd}` and any code file are inert text — counted in the
 * summary, never run. A plugin's manifest is read
 * by the kernel's one adapter (`readForeignRoot`). Install, update (a new store folder, the record swapped, the old folder
 * deleted once no row names it) and remove are live: the roots are re-derived,
 * nothing restarts. The installer never writes into a source, a device or a
 * project `_packages/` folder.
 *
 * Cost: an ask adds one tree walk (the inert count), one sha256 of the tree,
 * two metadata-only discovery walks (no import) and, for a packed source, one
 * in-memory unpack; an approval one copy of the tree, two tree hashes and one
 * record write, then the engine's re-derivation of every activated project the
 * row reaches, all awaited at once (a stat per selected installed root — each
 * tree is hashed once per process, `installedRoots.ts`) and one scan of the new root.
 */

import { readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { installRowReaches, installScopeKey, packageInstanceId } from '@neuralis/package-system/contracts';
import type { InstallAudience, InstallMarketplace, InstallRecord, InstallRecordFile, InstallScope, InstallScopeLevel, InstallSource, MarketplaceEntryOverlay, PackageDefinition, PackageRename, PackageRenameMove, PackageRenameStep, PlatformPackageRequest, PlatformPackageRow, PlatformPackageSummary, SessionContext } from '@neuralis/package-system/contracts';
import { markdownOnlyMcpOffers, nonSecretAskKeys, NOT_OFFERED_WHY, readForeignRoot, shownNames, type ForeignAsk, type ForeignManifest } from '@neuralis/package-system/source';
import { pluginCacheDir } from '@neuralis/package-system/paths';
import { forgetVerifiedTree, installedRootHead, noteInstallRecordChanged, noteVerifiedTree, storedTreeVerdictOf } from '../installedRoots';
import { resolveCandidateTree } from '../ProjectPackageScanner';
import { extractTarGz, FetchRefusal, refuseUnbuilt, type FetchedSource } from './fetchSource';
import { platformLinks, type StagedLinkReport } from './stagedTree';
import { blankSummary } from './judgePackage';
import { sha512Integrity } from './npm';
import { packageContentHashOf } from './runtimeIntegrity';
import { dataFolderVerdict, existingDataFolders, identityOrRefuse, instancesOf, instanceScopeOf, markLeftDataFolders, moveDataFolders, nameOf, nameRefusal, placeStoreTree, removeStoreFolder, storeDirFor, sweepStoreFolder } from './installIdentity';
import { auditVia, installedByOf, installedCeilingRefusal, type CallLabel, type StoredPackageRequest } from './pendingScope';
import { ArchiveRefusal, type ArchiveCaps } from './zipReader';
import { dropPackageRow, renamePackageKeys } from '../../store/ProjectStore';

/** What the lane needs from the platform lane: its record, its request store and its refusal. */
export type DeclarativeLaneDeps = {
  home: string;
  /** The projects folder: an install's data folder is `<projectsRoot>/<id>/data/<name>`. */
  projectsRoot: string;
  requestsRoot: string;
  /** Names no declarative row may take: the host's own, its builtins and its dependency lines. */
  reservedNames: () => ReadonlySet<string>;
  caps: () => ArchiveCaps;
  readRecord: () => Promise<InstallRecordFile>;
  writeRecord: (file: InstallRecordFile) => Promise<void>;
  writeRequest: (dir: string, stored: DeclarativeRequest) => Promise<void>;
  recordedPrivateScopes: () => Promise<string[]>;
  /** The ceilings of a user's and an agent's own scope (the installed rows, their stored bytes). */
  scopeCeilings: () => { installed: number; installedBytes: number };
  /** An ask's `for` names, resolved against the asker's view (`audience_unknown` otherwise); `{}` = everyone the scope reaches. */
  resolveAudience: (caller: SessionContext, scope: InstallScope, names: readonly string[]) => Promise<InstallAudience>;
  audit: (event: { action: 'package.install' | 'package.update' | 'package.rename' | 'package.uninstall' | 'package.request'; userId: string; target?: string; details?: Record<string, unknown> }) => void;
  refuse: (status: number, code: string, message: string) => Error;
  /** Declarative rows changed (the row before and after): resolves once every project they reach re-derived its roots and synced, with the projects that failed. */
  changed: (rows: readonly InstallRecord[]) => Promise<string[]>;
  log: (message: string, meta: Record<string, unknown>) => void;
  now: () => Date;
  /** This host runs package runners (Linux): a code package may install for a project, a user or an agent. */
  runnersSupported: boolean;
};

/** What the running package engine holds: the projects it activated, and the installed roots loaded in each (`<projectId> <name>@<origin>`). */
export type HeldInstalledRoots = { activated: readonly string[]; held: ReadonlySet<string> };

/** (pure) Whether every activated project a row reaches (its scope, and `for` when named) holds its root — a project not activated yet loads it when it is. */
export function heldByRuntime(row: Pick<InstallRecord, 'name' | 'origin' | 'scope' | 'for'>, view: HeldInstalledRoots): boolean {
  const reached = view.activated.filter((projectId) => installRowReaches(row, { projectId }));
  return reached.every((projectId) => view.held.has(`${projectId} ${installedRootHead(row.name, row.origin)}`));
}

/** A staged declarative request: its staged tree and that tree's hash. */
export type DeclarativeRequest = StoredPackageRequest & { artifact?: string; contentHash?: string };
type Label = CallLabel;
/** `scope`: a code package for a project, user or agent level (its package runner), bound from the asking session. */
/** A code lane: its bytes, and for a runner row its level and — when `--for` was named — the audience as named (`{}` clears). */
type Intake = { request: PlatformPackageRequest } | { tgz: string; scope?: InstallScope; for?: InstallAudience };

const STAGED_TREE = 'tree';
const CODE_FILE = /\.(?:[cm]?js|[cm]?ts|tsx|jsx|py|sh)$/i;


async function readJsonFile(path: string): Promise<Record<string, unknown> | null> {
  try {
    const value = JSON.parse(await readFile(path, 'utf-8')) as unknown;
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Every file of a tree, as `/`-separated relative paths (the tree came within the fetch caps). */
async function filesOf(tree: string): Promise<string[]> {
  const entries = await readdir(tree, { recursive: true, withFileTypes: true });
  return entries.filter((e) => e.isFile()).map((e) => relative(tree, join(e.parentPath, e.name)).split(sep).join('/')).sort();
}

/** The stored bytes of a tree, one stat per file; an absent tree holds none. */
async function treeBytes(tree: string): Promise<number> {
  let bytes = 0;
  for (const e of await readdir(tree, { recursive: true, withFileTypes: true }).catch(() => [])) if (e.isFile()) bytes += (await stat(join(e.parentPath, e.name))).size;
  return bytes;
}

/** A tree's plugin manifest through the kernel's ONE adapter (its MCP, hook and manifest files, read from this disk). */
export function foreignManifestOf(tree: string, entry?: MarketplaceEntryOverlay): Promise<ForeignManifest> {
  return readForeignRoot({
    names: async () => new Set(await readdir(tree).catch(() => [] as string[])),
    read: (rel) => readFile(join(tree, ...rel.split('/')), 'utf-8').catch(() => null),
  }, { ...(entry ? { entry } : {}), installed: true, commandOffers: true });
}

/** Each installed row's asks, derived once per stored content and catalogue entry (the entry sits outside the content hash). */
const asksByRow = new Map<string, { stamp: string; asks: ForeignAsk[] }>();
const asksKey = (row: Pick<InstallRecord, 'name' | 'origin' | 'scope'>): string => `${row.name}\0${row.origin}\0${installScopeKey(row.scope)}`;

/**
 * THE place a declarative row's asks are derived: its stored tree read with its own catalogue entry, the same
 * adapter the summary used. Kept in memory per row until its content or entry changes — a config read, a skill
 * activation or an adoption reads no tree.
 */
export async function rowAsks(home: string, row: Pick<InstallRecord, 'name' | 'origin' | 'scope' | 'dir' | 'contentHash' | 'marketplace'>): Promise<ForeignAsk[]> {
  if (!row.dir) return [];
  const key = asksKey(row);
  const stamp = `${row.contentHash ?? ''}\0${JSON.stringify(row.marketplace?.entry ?? null)}`;
  const cached = asksByRow.get(key);
  if (cached?.stamp === stamp) return cached.asks;
  const asks = (await foreignManifestOf(pluginCacheDir(home, row.dir), row.marketplace?.entry)).asks;
  asksByRow.set(key, { stamp, asks });
  return asks;
}

/** The `neuralis` manifest's app module or surfaces: workspace code, served and run by the host. */
function declaresApp(block: Record<string, unknown>): boolean {
  const app = block.app as { module?: unknown; surfaces?: unknown } | undefined;
  return Boolean(app && (app.module !== undefined || (Array.isArray(app.surfaces) && app.surfaces.length > 0)));
}

/**
 * The HOST's kind of a fetched tree: `code` when a `neuralis` manifest comes
 * with code the host runs (metadata-only discovery counts it, nothing is
 * imported); everything else `declarative`.
 */
export async function packageKindOf(tree: string): Promise<'code' | 'declarative'> {
  const manifest = await readJsonFile(join(tree, 'package.json'));
  const block = manifest?.neuralis;
  if (!block || typeof block !== 'object' || Array.isArray(block)) return 'declarative';
  if (declaresApp(block as Record<string, unknown>)) return 'code';
  const id = typeof manifest.name === 'string' && manifest.name ? manifest.name : 'candidate';
  const seed: PackageDefinition = { id, name: id, source: { kind: 'local-dir' }, access: { trust: 'untrusted' } };
  const { nodeCodePresence: p } = await resolveCandidateTree(tree, seed, 'metadata-only');
  return p.routes + p.toolHandlers + p.channels + p.events > 0 || p.lifecycle ? 'code' : 'declarative';
}

/** What the summary says of a tree: what loads, what is inert by kind, and the plugin manifest's offers, refusals and asks. */
export type DeclarativeIntake = { loads: Record<string, number>; inert: Record<string, number>; plugin: Pick<PlatformPackageSummary, 'offers' | 'notOffered' | 'asks' | 'unsupported' | 'refused'>; warnings: string[]; version?: string };

/** The tree-only parts no manifest key names, by the folder or file a plugin keeps them in — counted per file, none runs here. */
const INERT_PARTS: ReadonlyArray<readonly [kind: string, test: (rel: string) => boolean]> = [
  ['bin', (rel) => rel.startsWith('bin/')],
  ['workflows', (rel) => rel.startsWith('workflows/')],
  ['outputStyles', (rel) => rel.startsWith('output-styles/')],
  ['themes', (rel) => rel.startsWith('themes/')],
  ['monitors', (rel) => rel.startsWith('monitors/')],
  ['lsp', (rel) => rel === '.lsp.json'],
];

/** What loads (markdown-only, as the engine loads it — a catalogue entry's own boundary too) and what is inert, by kind. */
export async function declarativeIntakeCounts(tree: string, name: string, entry?: MarketplaceEntryOverlay): Promise<DeclarativeIntake> {
  const seed: PackageDefinition = { id: name, name, source: { kind: 'local-dir' }, access: { trust: 'untrusted' } };
  const { definition } = await resolveCandidateTree(tree, seed, 'markdown-only', entry);
  const loads: Record<string, number> = {};
  for (const key of ['skills', 'instructions', 'rules', 'agents', 'docs', 'commands'] as const) {
    const n = (definition[key] ?? []).length;
    if (n > 0) loads[key] = n;
  }
  const files = await filesOf(tree);
  const plugin = await foreignManifestOf(tree, entry);
  // A server that is no offer (a command from the plugin's files, a static secret) is inert text here, as a hook is.
  const counts: Record<string, number> = { code: 0, hooks: plugin.hooks.length, mcpServers: plugin.notOffered.length, shellCommands: 0 };
  // An MCP bundle the manifest names or the tree carries, once each.
  const bundles = new Set(plugin.mcpBundles.map((p) => p.replace(/^\.\//, '')));
  for (const rel of files) {
    // A skill's own scripts run in the agent's sandboxed shell; every other code file is inert here.
    if (CODE_FILE.test(rel) && !rel.startsWith('skills/')) counts.code++;
    for (const [kind, test] of INERT_PARTS) if (test(rel)) counts[kind] = (counts[kind] ?? 0) + 1;
    if (/\.(?:mcpb|dxt)$/i.test(rel)) bundles.add(rel);
    if (rel.startsWith('commands/') && /\.(?:md|toml)$/.test(rel)) {
      counts.shellCommands += ((await readFile(join(tree, rel), 'utf-8')).match(/!`|!\{/g) ?? []).length;
    }
  }
  counts.mcpBundles = bundles.size;
  const inert = Object.fromEntries(Object.entries(counts).filter(([, n]) => n > 0));
  // The offers the loader keeps: the resolved rows (an inline row wins its id over the `.mcp.json` one) through the ONE markdown-only offer rule.
  const offers = markdownOnlyMcpOffers(definition.connectors ?? [], nonSecretAskKeys(plugin.asks)).kept;
  return {
    // The reader's warnings (a server name an MCP client may misread, a command path with a space, …) ride the summary's notes.
    loads, inert, warnings: [...new Set(plugin.warnings)], ...(plugin.fields.version ? { version: plugin.fields.version } : {}), plugin: {
    ...(offers.length > 0 ? { offers: offers.map((c) => (c.transport === 'stdio' ? { id: c.id, command: [c.command ?? '', ...(c.args ?? [])].join(' ') } : { id: c.id, url: c.url ?? '' })) } : {}),
    ...(plugin.notOffered.length > 0 ? { notOffered: plugin.notOffered.map(({ server, why, text }) => ({ server, why, ...(text ? { text } : {}) })) } : {}),
    ...(plugin.asks.length > 0 ? { asks: plugin.asks } : {}),
    ...(plugin.unsupported.length > 0 ? { unsupported: shownNames(plugin.unsupported) } : {}),
    ...(plugin.refused.length > 0 ? { refused: shownNames(plugin.refused.map((r) => `${r.field} ${r.path} (${r.why})`)) } : {}),
    } };
}

/** The summary's `notes`, one line each and once, absent when there is none. */
const noteLines = (lines: readonly string[]): Pick<PlatformPackageSummary, 'notes'> => (lines.length > 0 ? { notes: [...new Set(lines)] } : {});

export function createDeclarativeLane(deps: DeclarativeLaneDeps) {
  const rowsOf = (file: InstallRecordFile, name: string): InstallRecord[] => file.packages.filter((r) => r.kind === 'declarative' && r.name === name);
  const sameScope = (a: InstallScope, b: InstallScope): boolean => installScopeKey(a) === installScopeKey(b);
  /** Every record write of the lane, then the derivations read it again — and no zone owner of a removed row survives, whatever fails after the write. */
  const writeRecord = async (file: InstallRecordFile): Promise<void> => { await deps.writeRecord(file); noteInstallRecordChanged(); };

  /** The scope a level names, from the ASKING session — the body names a level, never an id. */
  const bindScope = (caller: SessionContext, level: InstallScopeLevel): InstallScope => {
    if (level === 'platform') return { level: 'platform' };
    if (!caller.projectId) throw deps.refuse(422, 'scope_unbound', 'A project, user or agent scope is bound to the project you ask from — select one.');
    if (level === 'project') return { level: 'project', projectId: caller.projectId };
    if (level === 'user') return { level: 'user', projectId: caller.projectId, userId: caller.userId };
    if (!caller.agentId) throw deps.refuse(422, 'scope_unbound', 'An agent scope is bound to the agent that asks — ask from its session (`--agent <id>`).');
    return { level: 'agent', projectId: caller.projectId, userId: caller.userId, agentId: caller.agentId };
  };

  /** Drop a store folder no row names any more (another scope may share it), after the record write: one that will not go is a notice. */
  const collect = async (file: InstallRecordFile, dir: string | undefined): Promise<string | undefined> => {
    if (!dir || file.packages.some((r) => r.dir === dir)) return undefined;
    storedBytes.delete(dir);
    forgetVerifiedTree(deps.home, dir);
    return sweepStoreFolder(deps.home, dir, deps.log);
  };

  const summaryOf = (name: string, version: string, source: InstallSource, scope: InstallScope, extra: Partial<PlatformPackageSummary>): PlatformPackageSummary => ({
    ...blankSummary(name, version, source, {}), provenance: 'none', kind: 'declarative', scope, ...extra,
  });
  /**
   * The stored bytes of an installed row, by its store folder — a folder holds one content (another gets `+<hash8>`),
   * so the bytes never change under one key. Seeded by the approval that stores the tree; after a restart each row is
   * walked once, on the first ceiling check that needs it; dropped with the folder (`collect`). Never on disk.
   */
  const storedBytes = new Map<string, number>();
  const bytesOfRow = async (row: InstallRecord): Promise<number> => {
    if (!row.dir) return 0;
    const known = storedBytes.get(row.dir);
    if (known !== undefined) return known;
    const bytes = await treeBytes(pluginCacheDir(deps.home, row.dir));
    storedBytes.set(row.dir, bytes);
    return bytes;
  };
  /** A user's or an agent's scope past its installed ceilings with `incoming` bytes added (and `prior` replaced): `409 scope_full`, by name. */
  const refuseFullScope = async (file: InstallRecordFile, scope: InstallScope, prior: InstallRecord | undefined, incoming: number): Promise<void> => {
    const { installed, installedBytes } = deps.scopeCeilings();
    const full = await installedCeilingRefusal(file.packages, scope, prior, incoming, { max: installed, maxBytes: installedBytes }, bytesOfRow);
    if (full) throw deps.refuse(409, 'scope_full', full);
  };

  return {
    bindScope,

    /** An upload's opening, before a byte: the scope's installed ceilings with its size added (`name`, when named, finds the row it replaces). */
    async refuseFullAtOpen(scope: InstallScope, name: string | undefined, size: number): Promise<void> {
      const file = await deps.readRecord();
      await refuseFullScope(file, scope, name ? rowsOf(file, name).find((r) => sameScope(r.scope, scope)) : undefined, size);
    },

    /**
     * The declarative rows as the list shows them: `refused` by name when the stored bytes are not the approved ones (one
     * streamed tree hash each); `restart` when an activated project it reaches does not hold its root (`view`, the running engine's);
     * `loaded` otherwise.
     */
    async rows(file: InstallRecordFile, view: HeldInstalledRoots): Promise<PlatformPackageRow[]> {
      const out: PlatformPackageRow[] = [];
      for (const row of file.packages.filter((r) => r.kind === 'declarative')) {
        const verdict = await storedTreeVerdictOf(deps.home, row);
        const held = !verdict.ok || row.state !== 'installed' || heldByRuntime(row, view);
        // The approved bytes only: a refused tree names nothing (one manifest read beside the tree hash above).
        const displayName = verdict.ok && row.dir ? (await foreignManifestOf(pluginCacheDir(deps.home, row.dir), row.marketplace?.entry)).fields.displayName : undefined;
        out.push({
          id: row.name, ...(displayName ? { displayName } : {}), version: row.pin?.version ?? '', slot: 'runtime', status: !verdict.ok ? 'refused' : held ? 'loaded' : 'restart', optional: false,
          source: row.source, kind: row.kind, scope: row.scope, state: verdict.ok ? row.state : 'refused',
          ...(row.pin ? { pin: row.pin } : {}), ...(row.contentHash ? { contentHash: row.contentHash } : {}), integrity: row.pin?.integrity ?? null,
          ...(row.installedBy ? { installedBy: row.installedBy } : {}), ...(row.for ? { for: row.for } : {}), ...(row.marketplace ? { marketplace: { name: row.marketplace.name } } : {}), links: platformLinks(row),
          ...(verdict.ok ? held ? {} : { reason: 'the running host does not hold it — a restart loads it again' } : { reason: verdict.reason }),
        });
      }
      return out;
    },

    /**
     * Before any network: an ask naming a project, user or agent scope fetches
     * nothing while a private scope is recorded; a remove that names a
     * declarative row is staged here. `null` — the platform lane's ask.
     */
    async ask(caller: SessionContext, label: Label, ask: { install: unknown; scope?: InstallScopeLevel } | { remove: string; scope?: InstallScopeLevel } | { upload: unknown; scope?: InstallScopeLevel }, stageRemove: () => Promise<{ id: string; dir: string }>): Promise<PlatformPackageRequest | null> {
      const scoped = ask.scope !== undefined && ask.scope !== 'platform';
      if (!('remove' in ask)) {
        const scopes = scoped ? await deps.recordedPrivateScopes() : [];
        if (scopes.length > 0) throw deps.refuse(409, 'private_scope_recorded', `This machine has installed packages of ${scopes.join(', ')} from a private registry, so the running host fetches nothing while one is recorded.`);
        return null;
      }
      const name = typeof ask.remove === 'string' ? ask.remove.trim() : '';
      const file = await deps.readRecord();
      const code = file.packages.some((r) => r.kind === 'code' && r.name === name);
      // No scope named: a code row is the platform lane's; otherwise the install's default, the project.
      if (!scoped && code) return null;
      const scope = bindScope(caller, ask.scope ?? 'project');
      const row = file.packages.find((r) => r.name === name && sameScope(r.scope, scope));
      if (!row) throw deps.refuse(404, 'not_installed', `${name || 'That package'} is not installed for this ${scope.level}.`);
      const { id, dir } = await stageRemove();
      const stored: DeclarativeRequest = {
        id, action: 'remove', summary: summaryOf(name, row.pin?.version ?? '', row.source, scope, { kind: row.kind, pin: row.pin ?? {}, stays: { dataZones: (await existingDataFolders(deps.projectsRoot, row)).map((f) => f.projectId), configKeys: [], credentials: [] } }),
        requestedBy: caller.userId, ...label, requestedAt: deps.now().toISOString(),
      };
      await deps.writeRequest(dir, stored);
      deps.audit({ action: 'package.request', userId: caller.userId, target: name, details: { remove: true, kind: row.kind, scope: scope.level, requestId: id, ...auditVia(label) } });
      return { id, action: 'remove', summary: stored.summary, surfaceNames: [], requestedBy: stored.requestedBy, via: stored.via, ...(stored.agent ? { agent: stored.agent } : {}), requestedAt: stored.requestedAt };
    },

    /**
     * After the fetch: the host's kind decides the lane. A code tree goes on
     * to the platform lane as its tarball; a declarative tree is staged as a
     * plain tree with its summary.
     */
    /** `askedLinks`: an upload's asker's link report, used only when its bytes carry no link (npm packs none). `want.name`: the name an upload's open gave, for a tree that names none. */
    async intake(caller: SessionContext, label: Label, input: { id: string; dir: string; source: InstallSource; fetched: FetchedSource; want?: { scope?: InstallScopeLevel; for?: string[]; name?: string; marketplace?: InstallMarketplace; notice?: string; renamed?: { from: string } }; askedLinks?: StagedLinkReport }): Promise<Intake> {
      const { id, dir, source, fetched } = input;
      const level = input.want?.scope;
      let tree: string;
      let links = fetched.links;
      try {
        if ('tree' in fetched) tree = fetched.tree;
        else {
          tree = join(dir, 'unpacked');
          const unpacked = await extractTarGz(fetched.tgz, tree, deps.caps());
          links = links ?? (unpacked.linksCopied.length + unpacked.linksLeftOut.length > 0 ? unpacked : input.askedLinks ?? unpacked);
        }
      } catch (err) {
        if (err instanceof ArchiveRefusal) throw deps.refuse(err.code === 'archive_too_large' ? 413 : 422, err.code, err.message);
        throw err;
      }
      const codeLane = async (): Promise<{ tgz: string }> => {
        try {
          // A folder with a package.json is packed before its kind is known; its unpacked copy answers the same `unbuilt_source` a git or archive tree does.
          if (source.source === 'path') refuseUnbuilt(tree);
          return { tgz: 'tree' in fetched ? await fetched.pack() : fetched.tgz };
        } catch (err) {
          if (err instanceof FetchRefusal) throw deps.refuse(err.status, err.code, err.message);
          throw err;
        }
      };
      const marketplace = input.want?.marketplace;
      if (await packageKindOf(tree) === 'code') {
        if (marketplace) throw deps.refuse(422, 'catalogue_code', `${marketplace.name} names a package with code; a code package is installed from its own source (neuralis package install <source>), never through a catalogue.`);
        if (level !== undefined && level !== 'platform') {
          if (!deps.runnersSupported) throw deps.refuse(422, 'code_needs_platform', 'A code package for a project, a user or an agent arrives with package runners; today it installs platform-wide (`--scope platform`).');
          const scope = bindScope(caller, level);
          const named = input.want?.for !== undefined ? { for: await deps.resolveAudience(caller, scope, input.want.for) } : {};
          return { ...(await codeLane()), scope, ...named };
        }
        if (input.want?.for !== undefined) throw deps.refuse(422, 'audience_declarative_only', 'A platform-wide code package runs for every project; name who it is for on a project, a user or an agent install (`--scope`).');
        return codeLane();
      }
      // A catalogue entry's package is named by the entry (what was typed), its origin is the catalogue.
      const entryName = marketplace?.entry?.fields.name;
      const name = marketplace && typeof entryName === 'string' ? entryName : await nameOf(tree, source, input.want?.name);
      // A name the record holds as a CODE row is that row's update, whatever the new tree carries: the code lane and
      // the state table decide (a burned row's new bytes run beside the image's copy until the rebuild).
      if ((level === undefined || level === 'platform') && (await deps.readRecord()).packages.some((r) => r.kind === 'code' && r.name === name)) return codeLane();
      const scope = bindScope(caller, level ?? 'project');
      const badName = nameRefusal(name, deps.reservedNames());
      if (badName) throw deps.refuse(422, 'bad_name', badName);
      const file = await deps.readRecord();
      if (file.packages.some((r) => r.kind === 'code' && r.name === name)) throw deps.refuse(409, 'name_taken', `${name} is installed here as a code package; a name is one kind.`);
      const prior = rowsOf(file, name).find((r) => sameScope(r.scope, scope));
      // A renaming update replaces the old name's row at this scope: its audience, its size and its data folders carry over.
      const renamedFrom = input.want?.renamed ? rowsOf(file, input.want.renamed.from).find((r) => sameScope(r.scope, scope)) : undefined;
      const replaced = prior ?? renamedFrom;
      // Named again (`[]` clears), or the row's own audience kept.
      const resolved = input.want?.for !== undefined ? await deps.resolveAudience(caller, scope, input.want.for) : replaced?.for ?? {};
      const audience = Object.keys(resolved).length > 0 ? resolved : undefined;
      const origin = identityOrRefuse(file.packages, { name, source, scope, ...(marketplace ? { marketplace } : {}), ...(audience ? { for: audience } : {}) }, caller.projectId, deps.refuse);
      // A new install meets the data folders its instance would take; an update keeps its own.
      const folders = prior ? { ok: true as const, kept: [] } : await dataFolderVerdict(deps.projectsRoot, file.packages, { name, origin, scope, ...(audience ? { for: audience } : {}) });
      if (!folders.ok) throw deps.refuse(409, 'data_folder_taken', folders.message);
      const moving = renamedFrom ? (await existingDataFolders(deps.projectsRoot, renamedFrom)).map((f) => f.projectId) : [];
      const onto = moving.find((p) => folders.kept.includes(p));
      if (onto) throw deps.refuse(409, 'data_folder_taken', `Project ${onto} keeps a data folder a removed ${name} left, and ${renamedFrom!.name}'s own folder would move onto it. Move one of them first.`);
      const contentHash = await packageContentHashOf(tree);
      if (prior?.contentHash === contentHash && JSON.stringify(prior.for ?? null) === JSON.stringify(audience ?? null)) {
        // An ask naming nobody keeps the row's audience: the way to clear it is said where it is missed.
        const only = prior.for && input.want?.for === undefined ? Object.values(prior.for).flat() : [];
        const clear = only.length > 0 ? ` It is for ${only.join(', ')} only; to give it to everyone its scope reaches, ask again naming nobody (--for '').` : '';
        throw deps.refuse(409, 'unchanged', `${name} for this ${scope.level} is exactly what is installed — nothing to update.${clear}`);
      }
      const { loads, inert, plugin, warnings, version: declaredVersion } = await declarativeIntakeCounts(tree, name, marketplace?.entry);
      if (Object.keys(loads).length === 0 && !plugin.offers) {
        // The servers it names that are no offer say which and why — the same reasons its summary would carry.
        const notOffered = plugin.notOffered?.length ? ` Not offered: ${plugin.notOffered.map((o) => `${o.server} — ${NOT_OFFERED_WHY[o.why]}`).join('; ')}.` : '';
        throw deps.refuse(422, 'not_a_package', `${name} brings nothing an agent loads (no skill, instruction, rule, agent, doc or command), no MCP server to offer and no in-process code.${notOffered}`);
      }
      // A full scope refuses the ask already, by the same name; the approval checks again (the scope can fill meanwhile).
      await refuseFullScope(file, scope, replaced, await treeBytes(tree));
      const version = (await readJsonFile(join(tree, 'package.json')))?.version ?? declaredVersion;
      const integrity = 'tgz' in fetched ? await sha512Integrity(fetched.tgz) : fetched.pin.integrity ?? '';
      const pin = { ...fetched.pin, ...(integrity ? { integrity } : {}), ...(typeof version === 'string' ? { version } : {}) };
      const summary = summaryOf(name, typeof version === 'string' ? version : '', source, scope, {
        integrity, pin, contentHash, loads, inert, ...plugin, skills: loads.skills ?? 0, links: platformLinks(links), ...(audience ? { for: audience } : {}),
        ...(marketplace ? { marketplace } : {}), ...(input.want?.renamed ? { renamed: { from: input.want.renamed.from, to: name, scope } } : {}), ...noteLines([...(input.want?.notice ? [input.want.notice] : []), ...warnings]), ...(replaced ? { replaces: replaced.pin?.version ?? replaced.contentHash?.slice(0, 8) ?? '' } : {}),
        // A data folder a removed install of this name left stays, and becomes this one's — a renamed row's moves with it: the approver is told where.
        ...(folders.kept.length + moving.length > 0 ? { stays: { dataZones: [...folders.kept, ...moving].sort(), configKeys: [], credentials: [] } } : {}),
      });
      // The staging keeps the tree it summarized, nothing else (moved, never copied: it is inside the same folder).
      const staged = join(dir, STAGED_TREE);
      if (tree !== staged) await rename(tree, staged);
      for (const entry of await readdir(dir)) if (entry !== STAGED_TREE) await rm(join(dir, entry), { recursive: true, force: true });
      const stored: DeclarativeRequest = { id, action: 'install', summary, requestedBy: caller.userId, ...label, requestedAt: deps.now().toISOString(), artifact: STAGED_TREE, contentHash };
      await deps.writeRequest(dir, stored);
      deps.audit({ action: 'package.request', userId: caller.userId, target: name, details: { kind: 'declarative', scope: scope.level, source: source.source, ...fetched.pin, contentHash, requestId: id, linksCopied: summary.links.copied.length, linksLeftOut: summary.links.leftOut.length, ...auditVia(label) } });
      return { request: { id, action: 'install', summary, surfaceNames: [], requestedBy: caller.userId, via: label.via, ...(label.agent ? { agent: label.agent } : {}), requestedAt: stored.requestedAt } };
    },

    /** The record change of an approved declarative request — its scope's right was checked by the caller. */
    async approve(caller: SessionContext, stored: DeclarativeRequest, label: Label, rename?: PackageRenameStep): Promise<{ packageId: string; version: string; notice?: string; renamed?: PackageRename }> {
      const { summary } = stored;
      let left: string | undefined;
      let placedRow: InstallRecord | undefined;
      let moves: PackageRenameMove[] = [];
      // The records outside the host, moved by the caller's step over the exact ids; a throw is a miss of all of them.
      const step = async (phase: 'copy' | 'drop'): Promise<string[]> => {
        if (!rename) return ['the agents'];
        return rename({ ...summary.renamed!, moves }, phase).catch((err: unknown) => {
          deps.log('A renamed package\'s agent records not moved', { packageId: summary.id, phase, error: String(err) });
          return ['the agents'];
        });
      };
      const scope = summary.scope!;
      const file = await deps.readRecord();
      const prior = rowsOf(file, summary.id).find((r) => sameScope(r.scope, scope));
      // A renaming update: the old name's row at this scope goes in the same record write, and what is keyed by it moves.
      const renamedFrom = stored.action === 'install' && summary.renamed ? rowsOf(file, summary.renamed.from).find((r) => sameScope(r.scope, scope)) : undefined;
      if (stored.action === 'remove') {
        if (!prior) throw deps.refuse(404, 'not_installed', `${summary.id} is not installed for this ${scope.level} any more.`);
        await markLeftDataFolders(deps.projectsRoot, prior, deps.now().toISOString());
        const next = { ...file, packages: file.packages.filter((r) => r !== prior) };
        await writeRecord(next);
        // The row's settings go with it: a later install of the same name starts unset.
        asksByRow.delete(asksKey(prior));
        if (prior.scope.level !== 'platform') await dropPackageRow(prior.scope.projectId, packageInstanceId({ kind: 'installed', name: prior.name, origin: prior.origin, projectId: prior.scope.projectId, scope: instanceScopeOf(prior.scope) }));
        left = await collect(next, prior.dir);
        deps.audit({ action: 'package.uninstall', userId: caller.userId, target: summary.id, details: { kind: prior.kind, scope: scope.level, requestId: stored.id, ...auditVia(label) } });
      } else {
        const staged = join(deps.requestsRoot, stored.id, STAGED_TREE);
        const contentHash = stored.contentHash ?? '';
        // The staged bytes ARE the summarized ones, and the store's copy is them again.
        if (await packageContentHashOf(staged) !== contentHash) throw deps.refuse(409, 'integrity_mismatch', `The staged files of ${summary.id} are not the ones summarized.`);
        const incoming = await treeBytes(staged);
        await refuseFullScope(file, scope, prior ?? renamedFrom, incoming);
        const origin = identityOrRefuse(file.packages, { name: summary.id, source: summary.source, scope, ...(summary.marketplace ? { marketplace: summary.marketplace } : {}), ...(summary.for ? { for: summary.for } : {}) }, caller.projectId, deps.refuse);
        if (renamedFrom) {
          // The project's settings of the row are copied onto its new id BEFORE the record names it: no load sees them unset.
          const to = new Map((await instancesOf(deps.projectsRoot, { name: summary.id, origin, scope, ...(summary.for ? { for: summary.for } : {}) })).map((i) => [i.projectId, i.id]));
          moves = (await instancesOf(deps.projectsRoot, renamedFrom)).flatMap((i) => (to.has(i.projectId) ? [{ projectId: i.projectId, from: i.id, to: to.get(i.projectId)! }] : []));
          // The agents' records first: a miss refuses the approval before anything of the host's changed.
          const missed = await step('copy');
          if (missed.length > 0) throw deps.refuse(409, 'rename_incomplete', `${renamedFrom.name} could not move to ${summary.id}: ${missed.join(', ')} could not be written, so nothing was approved — approve it again.`);
          for (const move of moves) await renamePackageKeys(move.projectId, move.from, move.to, 'copy');
        }
        const dir = await storeDirFor(deps.home, file.packages, { name: summary.id, origin, version: summary.version, commit: summary.pin.commit, contentHash });
        const placed = await placeStoreTree(deps.home, dir, staged, contentHash, (why) => deps.refuse(500, 'store_failed', `${summary.id} could not be stored${why}.`));
        const row: InstallRecord = {
          name: summary.id, kind: 'declarative', scope, source: summary.source, origin, dir, ...(summary.marketplace ? { marketplace: summary.marketplace } : {}), ...(Object.keys(summary.pin).length > 0 ? { pin: summary.pin } : {}),
          contentHash, state: 'installed', approvedAt: deps.now().toISOString(), approvedBy: caller.userId, installedBy: installedByOf(label), ...(summary.for ? { for: summary.for } : {}),
          ...(summary.links.copied.length > 0 ? { linksCopied: summary.links.copied } : {}), ...(summary.links.leftOut.length > 0 ? { linksLeftOut: summary.links.leftOut } : {}),
        };
        const next = { ...file, packages: [...file.packages.filter((r) => r !== prior && r !== renamedFrom), row] };
        // A write that fails leaves no tree this approval placed.
        await writeRecord(next).catch(async (err: unknown) => { if (placed) await removeStoreFolder(deps.home, dir); throw err; });
        storedBytes.set(dir, incoming);
        // `placeStoreTree` hashed the store copy in full: its verdict needs no second hash.
        noteVerifiedTree(deps.home, dir, contentHash);
        placedRow = row;
        if (renamedFrom) {
          asksByRow.delete(asksKey(renamedFrom));
          const stayed = await moveDataFolders(deps.projectsRoot, renamedFrom, row);
          if (stayed.length > 0) left = `${renamedFrom.name}'s data folder stays where it was in project ${stayed.join(', ')}; ${summary.id} starts without it there.`;
        }
        for (const gone of [prior, renamedFrom]) if (gone) left = [left, await collect(next, gone.dir)].filter((n) => n !== undefined).join(' ') || undefined;
        deps.audit({ action: renamedFrom ? 'package.rename' : prior ? 'package.update' : 'package.install', userId: caller.userId, target: summary.id, details: { kind: 'declarative', scope: scope.level, contentHash, source: summary.source.source, requestId: stored.id, ...(renamedFrom ? { from: renamedFrom.name, to: summary.id } : {}), ...auditVia(label) } });
      }
      // The answer waits for every project the change reaches to load it (its offers are then listed); a failed load leaves the stored
      // approval standing and is named in the answer.
      const failed = await deps.changed([prior, renamedFrom, placedRow].filter((r): r is InstallRecord => r !== undefined)).catch((err: unknown) => {
        deps.log('Installed package roots not re-derived', { projectId: caller.projectId, packageId: summary.id, error: String(err) });
        return [caller.projectId];
      });
      // The old id's keys go once the new row loaded; a key left behind names nothing any more.
      for (const move of moves) {
        await renamePackageKeys(move.projectId, move.from, move.to, 'drop').catch((err: unknown) => deps.log('A renamed package\'s project settings kept their old id', { projectId: move.projectId, from: move.from, error: String(err) }));
      }
      const kept = renamedFrom ? await step('drop') : [];
      if (kept.length > 0) left = [left, `${kept.join(', ')} still name${kept.length === 1 ? 's' : ''} ${renamedFrom!.name} beside ${summary.id}; that name no longer loads, so nothing changes.`].filter((n) => n !== undefined).join(' ');
      const reload = failed.length > 0 ? `Approved — ${failed.length === 1 ? 'project' : 'projects'} ${failed.join(', ')} did not load it yet; Rescan on that project's Admin dashboard, or a restart, loads it.` : undefined;
      const notice = [left, reload].filter((n): n is string => n !== undefined).join(' ');
      return { packageId: summary.id, version: summary.version, ...(notice ? { notice } : {}), ...(summary.renamed ? { renamed: summary.renamed } : {}) };
    },
  };
}

export type DeclarativeLane = ReturnType<typeof createDeclarativeLane>;
