/**
 * The runtime package install — a native package installed, updated or
 * removed while the host runs, and active from its next start (the way Claude
 * Code and Codex apply a plugin at the next session). One transaction on every
 * host kind: the desktop app's native host and a Docker host alike keep the
 * record in the app data folder and the bytes beside it in the home (both
 * survive an image rebuild), apart from the packages the image itself ships.
 *
 *   <appRoot>/config/packages.lock.json   THE RECORD (kernel `InstallRecordFile`):
 *                                         one row per package — source, pin,
 *                                         its store folder `dir`, `contentHash`,
 *                                         state, who approved it; discovery
 *                                         reads it (`builtinSlots.ts`), the start
 *                                         checks each folder against it
 *                                         (`runtimeIntegrity.ts`)
 *   <appRoot>/config/package-allow-list.json  the operator's allow-list
 *   <home>/packages/cache/<dir>/          EVERY installed package's own folder,
 *                                         code and declarative alike; a code
 *                                         package's dependencies in its own
 *                                         `node_modules/` beside the peer links
 *                                         to the host's copies (`peerLinks.ts`)
 *   <appRoot>/package-uploads/<id>/       an unfinished chunked upload (`uploadStore.ts`)
 *   <appRoot>/package-requests/<id>/      a pending ask: request.json (+ the
 *                                         staged package.tgz; none for a
 *                                         package waiting for the image build)
 *
 * Writing the record is the trust act: a platform code row loads in-process
 * with native trust, now or after the next image build; a project, user or
 * agent code row runs in its level's package runner. So every member asks the
 * host's ONE rights function FRESH, by the scope the call acts in
 * (`pendingScope.ts`: the caller's view, the person-only approvals, the
 * per-scope ceilings) — a platform code package's approval, one with an
 * install script and the restart are a person's (`human_only`, read off the call's provenance: the route marks an
 * agent's run by its auth channel, and a person's CLI login stays a person's);
 * the record changes ONLY in `approve`, its rows driven by the kernel's
 * `INSTALL_STATE_TABLE`. `request` parses the source with the kernel
 * (`parseInstallSource`) and stages it through the ONE fetcher
 * (`fetchSource.ts`: npm, upload, git, archive, server folder, source address)
 * without running any of the package's code. Refused before anything is
 * fetched: a name the operator's allow-list
 * (`<appRoot>/config/package-allow-list.json`) leaves out and a recorded
 * private scope — a registry name under one becomes a byte-less ask a person
 * approves into an `image-pending` row, every other kind is refused. Refused
 * after the fetch (`judgePackage.ts`): a name the host itself ships (the image's copy wins, an
 * image row's own update apart), a package without a `neuralis` block, one that
 * lists a shared platform package as its own dependency or needs a peer the
 * host lacks, and one in conflict with a loaded builtin (a contract, an OAuth
 * prefix, a config key). `approve` checks the staged tarball against the
 * approved sha512, unpacks it, runs npm INSIDE that tree for its own
 * dependencies (a package without any asks npm nothing), then checks what npm
 * installed: no own copy of a shared peer in the tree's lock, the runtime's own
 * admission check; it hashes the tree, places it in its store folder
 * (`placeStoreTree`) and writes the record — a refusal anywhere leaves the
 * record and every other package's folder as they were. A registry request also asks the registry whether
 * this exact version carries an npm provenance attestation (`npm view
 * <name>@<version> dist --json`) and the summary says so; none is shown as "no
 * verified build source", never refused.
 *
 * Cost: `list` = the record, one manifest per installed package, one
 * folder `package.json` per linked row and the request folder (the host's own
 * rows come from boot memory); `request` = the fetcher's cost (`fetchSource.ts`)
 * plus one `npm install --package-lock-only` child when the package has
 * dependencies, one attestation read (registry), two `tar` children, one
 * manifest parse and its in-memory validation, the allow-list file; `approve` = one unpack, one npm child
 * when the package has dependencies, one metadata-only validation (one
 * manifest read and one directory walk), one lock parse, two hashes of the
 * package's own tree (staged and placed) — never another package's. Nothing
 * runs between calls.
 */

import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { INSTALL_RECORD_FILE_VERSION, INSTALL_STATE_TABLE, installScopeKey, type InstallScope, installStateOutcome, LINKED_SOURCE_KINDS, parseInstallRecordFile, parseInstallSource, providedFeatureIds, serializeInstallRecordFile, validateInstallSource } from '@neuralis/package-system/contracts';
import type { HostPorts, InstallMarketplace, InstallRecord, InstallRecordFile, InstallScopeLevel, InstallSource, InstallState, PackageDefinition, PackageRename, SessionContext } from '@neuralis/package-system/contracts';
import { installRecordPath, pluginCacheDir, sanitizePackageId } from '@neuralis/package-system/paths';
import { HOST_PACKAGE_ID } from '../../host/builtinSlots';
import type { AuditAction } from '../../store/AuditStore';
import { defaultGrantedFeatures, recordBuiltinAddition, recordBuiltinRemoval } from '../builtinGrantChangesRecord';
import { createDeclarativeLane, type DeclarativeLaneDeps, type HeldInstalledRoots } from './declarativePackages';
import { originOrRefuse, placeStoreTree, removeStoreFolder, reservedInstallNames, storeDirFor, sweepStoreFolder } from './installIdentity';
import { blankSummary, createPackageJudge, IMAGE_STATES, shippedWithHost, surfaceNamesOf, tarballManifest, type NpmPackManifest } from './judgePackage';
import { createSourceFetcher, extractTarGz, FetchRefusal, uploadFilename, type SourceFetcherDeps } from './fetchSource';
import { createMarketplaces } from './marketplaces';
import { linkedFolderNotice } from './linkedPackages';
import { linkSharedPeers, sharedPeers } from './peerLinks';
import { createUploadStore, originView, uploadSource, type UploadLimits } from './uploadStore';
import { auditVia, callerOf, installedByOf, needsPerson, ownReach, pendingCeilingRefusal, requestDismissable, requestPreviewable, requestQueue, requestScope, requestVisible, rightsOf, visibleRows, type InstallAuthorize, type StoredPackageRequest } from './pendingScope';
import { askedLinkReport, createRequestPreview, platformLinks, type StagedLinkReport } from './stagedTree';
import { packageContentHashOf } from './runtimeIntegrity';
import { dependencyManifestOf, npmFailureText, readRecordedPrivateScopes, sha512Integrity, tarballEntries, tarballText, type NpmRunner } from './npm';

// The kernel's port vocabulary (`contracts/hostPorts.ts`), reached through `HostPorts`.
export type PlatformPackagesPort = NonNullable<HostPorts['platformPackages']>;
export type PlatformPackagesView = Awaited<ReturnType<PlatformPackagesPort['list']>>;
export type PlatformPackageRow = PlatformPackagesView['installed'][number];
export type PlatformPackageRequest = PlatformPackagesView['requests'][number];
export type PlatformPackageSummary = PlatformPackageRequest['summary'];
export type PlatformPackageProvenance = Parameters<PlatformPackagesPort['approve']>[2];

/** A pending ask expires after a day. */
export const REQUEST_TTL_MS = 24 * 60 * 60 * 1000;

export const PLATFORM_PACKAGES_FEATURE = 'platform.packages';
export const PLATFORM_PACKAGES_APPROVE_FEATURE = 'platform.packages.approve';
export const USER_PACKAGES_FEATURE = 'user.packages';
export const REQUESTS_DIR = 'package-requests';

const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Rows the image build burned: the image's copy loads, the runtime bytes stay beside it. */
const IMAGE_PENDING_NOTICE = 'nothing is fetched while a private scope is recorded: the next image build installs it — neuralis rebuild';

/** A refusal with the HTTP status and a stable code the route answers with. */
export class PlatformPackageError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = 'PlatformPackageError';
  }
}

/** What this lane writes to the audit trail — members of `AuditAction`, so an unlisted tag does not compile. */
export type PlatformPackageAuditAction = Extract<AuditAction, 'package.install' | 'package.update' | 'package.rename' | 'package.uninstall' | 'package.request' | 'package.request_dismissed' | 'package.restart' | 'package.marketplace'>;

export type PlatformPackagesDeps = {
  appRoot: string;
  /** The projects folder (`<projectsRoot>/<id>/data/<slug>` is a package's project data folder). */
  projectsRoot: string;
  /** NEURALIS_HOME — the bytes live under `<home>/packages`, the private-scope record under `<home>/build`. */
  home: string;
  /** This process's builtin ids, the record entries it loaded and each one's `contentHash` as it started. */
  activeIds: ReadonlySet<string>;
  runtimeInstalledAtBoot: ReadonlySet<string>;
  bootRecordLines: Readonly<Record<string, string>>;
  /** The host's own dependency names (an image copy wins over the record, by name). */
  hostLines: ReadonlySet<string>;
  /** The host's own installation as rows (`slot: 'image'`), from boot memory. */
  imageRows: () => readonly PlatformPackageRow[];
  /** Why this start left a builtin out, when it did (`disabled` or a refusal). */
  refusedAtBoot: (id: string) => 'disabled' | 'refused' | undefined;
  /** Why this start's byte check refused a record row, in words (`prepareRuntimePackages`); absent when it did not. */
  bootRefusalReason: (id: string) => string | undefined;
  /** The builtin manifests this boot read (trust stamped), for the set-conflict check. */
  builtinDefinitions: () => readonly PackageDefinition[];
  /** Who declared a config key (`PlatformConfigStore.getRegisteredSetting`). */
  configKeyOwner: (key: string) => string | undefined;
  /** The host's root of a dependency; throws when the host has none. */
  resolveHostPeer: (name: string) => string;
  /** The runtime provider's admission check (metadata-only). */
  validate: (packageRoot: string, opts?: { runner?: boolean }) => Promise<{ errors: string[] }>;
  registryUrl: () => string;
  timeoutMs: () => number;
  /** The chunked upload's ceilings (`uploadStore.ts`); a source address's byte ceiling (`packageUriMaxMb`). */
  uploadLimits: () => UploadLimits; uriMaxBytes: () => number;
  /** The fetch caps (`packageFetchMaxMb`, `packageFetchMaxFiles`) of a git, archive or folder source. */
  fetchMaxBytes: () => number;
  fetchMaxFiles: () => number;
  /** Folders a folder source may not be inside of or hold: the home, the host's tree, the app folder, the runtime packages folder. */
  forbiddenRoots: () => readonly string[];
  /** The fetcher's outbound seam (`fetchSource.ts`); production leaves it unset — the kernel's floor and https. */
  fetchSeam?: Pick<SourceFetcherDeps, 'resolveTarget' | 'fetchBytes' | 'gitScheme'>;
  /** null: this Node ships no npm. */
  npm: NpmRunner | null;
  /** The host's ONE rights function: throws a 403 unless the caller may `ask` or `approve` in that scope (absent: a code package) right now. */
  authorize: InstallAuthorize;
  /** The ceilings, read live: a user's and an agent's own scope (`packagePendingPerUserMax`, `packageInstalledPerScopeMax`, its MB in bytes) and the host's waiting asks (`packagePendingMax`). */
  scopeCeilings: () => { pending: number; installed: number; installedBytes: number; hostPending: number };
  resolveAudience: DeclarativeLaneDeps['resolveAudience'];
  /** This host runs package runners (Linux): a code package may install for a project, a user or an agent. */
  runnersSupported: boolean;
  /** The running runtime's package runners: a project, user or agent code row starts (or is replaced) live, and a removal drains its runner first. Unset: nothing runs live. */
  hosted?: { add: (row: InstallRecord) => Promise<void>; remove: (row: InstallRecord) => Promise<void> };
  /** Declarative rows changed: the package engine re-derives the roots of every project they reach (`projectPackages.ts`); resolves once all have, with the projects that failed. */
  declarativeChanged?: (rows: readonly InstallRecord[]) => Promise<string[]>;
  /** What the running package engine holds of the installed roots (`projectPackages.ts`); unset: nothing activated. */
  heldInstalledRoots?: () => Promise<HeldInstalledRoots>;
  audit: (event: { action: PlatformPackageAuditAction; userId: string; target?: string; details?: Record<string, unknown> }) => void;
  /** The host log: npm's own output lands here, never in an answer (its lines name host paths). */
  log: (message: string, meta: Record<string, unknown>) => void;
  restartMode: PlatformPackagesView['restart'];
  stopForRestart: () => void;
  now?: () => Date;
  newId?: () => string;
  tar?: { entries: (tgz: string) => string[] | null; text: (tgz: string, member: string) => string | null };
};

type LockFile = { packages?: Record<string, { version?: string; integrity?: string; resolved?: string }> };

type StoredRequest = StoredPackageRequest & { spec?: string; artifact?: string };

async function readJson<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, 'utf-8')) as T;
  } catch {
    return null;
  }
}

async function writeText(path: string, text: string): Promise<void> {
  if (text.length < 3) throw new Error('refusing to write an empty record');
  await mkdir(dirname(path), { recursive: true });
  await writeFile(`${path}.tmp`, text, 'utf-8');
  await rename(`${path}.tmp`, path);
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await writeText(path, `${JSON.stringify(value, null, 2)}\n`);
}

/**
 * Move what npm installed in the host's folder `work` into the package's tree: its `node_modules` (each top-level
 * entry, and each of npm's `.bin` links — relative, so they still reach their package; an entry the package already
 * ships is refused by name) and npm's lock (what the image build reads for install scripts).
 */
async function adoptDependencies(work: string, tree: string, clash: (name: string) => Error): Promise<void> {
  const from = join(work, 'node_modules');
  const to = join(tree, 'node_modules');
  const entries = await readdir(from).catch(() => [] as string[]);
  const names: string[] = [];
  for (const entry of entries) {
    if (entry === '.package-lock.json') continue;
    if (entry === '.bin') for (const bin of await readdir(join(from, entry))) names.push(`.bin/${bin}`);
    else if (entry.startsWith('@')) for (const child of await readdir(join(from, entry))) names.push(`${entry}/${child}`);
    else names.push(entry);
  }
  for (const name of names) if (await lstat(join(to, name)).then(() => true, () => false)) throw clash(name);
  for (const name of names) {
    await mkdir(dirname(join(to, name)), { recursive: true });
    await rename(join(from, name), join(to, name));
  }
  await rename(join(work, 'package-lock.json'), join(tree, 'package-lock.json')).catch((err: NodeJS.ErrnoException) => { if (err.code !== 'ENOENT') throw err; });
}

function sameLines(a: Readonly<Record<string, string>>, b: Readonly<Record<string, string>>): boolean {
  const ka = Object.keys(a).sort();
  const kb = Object.keys(b).sort();
  return ka.length === kb.length && ka.every((k, i) => k === kb[i] && a[k] === b[k]);
}

/** The two sentences a scoped code row's summary carries: its level's shared runner, and a main-window module it runs without. */
export function scopedCodeNotes(level: string, manifest: PackageDefinition | undefined): string[] {
  const notes = [`This package runs in this ${level}'s package runner, together with the other code packages of this ${level}.`];
  const surfaces = (manifest?.app?.surfaces ?? []) as Array<{ component?: { renderer?: unknown }; render?: { renderer?: unknown } }>;
  if (surfaces.some((s) => (s.component ?? s.render)?.renderer === 'direct')) {
    notes.push(`This package ships a main-window module; installed for a ${level} it runs only in its sandboxed frame — install it platform-wide to keep the module.`);
  }
  return notes;
}

export function createPlatformPackages(deps: PlatformPackagesDeps): PlatformPackagesPort {
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? randomUUID;
  const tar = deps.tar ?? { entries: (tgz: string) => tarballEntries(tgz), text: (tgz: string, member: string) => tarballText(tgz, member) };
  // Every package's bytes in its own store folder under the home; the record and the allow-list in the app's config.
  const requestsRoot = join(deps.appRoot, REQUESTS_DIR);
  const recordPath = installRecordPath(deps.appRoot);
  // One mutation at a time: every record/stage write rides this chain.
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const next = chain.then(work, work);
    chain = next.catch(() => undefined);
    return next;
  };

  /** The record through the kernel's rules: absent = empty; a file that fails them refuses every call until it is fixed. */
  const readRecord = async (): Promise<InstallRecordFile> => {
    const text = await readFile(recordPath, 'utf-8').catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return null;
      throw new PlatformPackageError(409, 'record_unreadable', 'config/packages.lock.json in the data folder cannot be read.');
    });
    const parsed = parseInstallRecordFile(text, new Set());
    if (!parsed.ok) {
      throw new PlatformPackageError(409, 'record_unreadable', `config/packages.lock.json in the data folder breaks the record's rules (${parsed.problems.slice(0, 3).map((p) => p.message).join('; ')}) — restore it from a backup before installing.`);
    }
    return parsed.file;
  };
  /** A project, user or agent code row of `name` in exactly `scope`. */
  const scopedCodeRow = (file: InstallRecordFile, name: string, scope: InstallScope): InstallRecord | undefined =>
    file.packages.find((r) => r.kind === 'code' && r.name === name && installScopeKey(r.scope) === installScopeKey(scope));
  /** A code name is the platform's or the levels', never both; and a name is one kind (the record's set rules, said before any fetch is judged). */
  const refuseCodeName = (file: InstallRecordFile, name: string, scope: InstallScope | undefined): void => {
    const other = file.packages.find((r) => r.name === name && (r.kind === 'declarative' || (r.scope.level === 'platform') !== (scope === undefined)));
    if (!other) return;
    if (other.kind === 'declarative') throw new PlatformPackageError(409, 'name_taken', `${name} is installed here as a declarative package; a name is one kind.`);
    throw new PlatformPackageError(409, 'name_taken', scope ? `${name} is installed for the whole platform; a code package's name is the platform's or the projects', never both.` : `${name} is installed as a code package for a project, a user or an agent; a code package's name is the platform's or the projects', never both.`);
  };
  /** The platform's code rows, by name. */
  const codeRows = (file: InstallRecordFile): Map<string, InstallRecord> =>
    new Map(file.packages.filter((r) => r.kind === 'code' && r.scope.level === 'platform').map((r) => [r.name, r]));
  const writeRecord = async (file: InstallRecordFile): Promise<void> => {
    const out = serializeInstallRecordFile(file, new Set());
    if (!out.ok || out.text === undefined) throw new PlatformPackageError(500, 'record_invalid', `The record would break its rules: ${out.ok ? 'empty' : out.problems.map((p) => p.message).join('; ')}.`);
    await writeText(recordPath, out.text);
  };
  /** A row's store folder, when it names one. */
  const treeOf = (row: InstallRecord): string | null => (row.dir ? pluginCacheDir(deps.home, row.dir) : null);
  /** A code tree's own proof: its hash without the links to the host's copies of its peers (`runtimeIntegrity.ts`). */
  const codeHashOf = (tree: string): Promise<string> => packageContentHashOf(tree, sharedPeers(tree, deps.resolveHostPeer));
  const rowManifestText = (row: InstallRecord | undefined): Promise<string | null> => {
    const tree = row ? treeOf(row) : null;
    return tree ? readFile(join(tree, 'package.json'), 'utf-8').catch(() => null) : Promise.resolve(null);
  };
  const rowManifest = async (row: InstallRecord | undefined): Promise<NpmPackManifest | null> => {
    const text = await rowManifestText(row);
    try {
      return text ? (JSON.parse(text) as NpmPackManifest) : null;
    } catch {
      return null;
    }
  };
  const installedManifest = async (id: string): Promise<NpmPackManifest | null> => rowManifest(codeRows(await readRecord()).get(id));

  const requireNpm = (): NpmRunner => {
    if (!deps.npm) throw new PlatformPackageError(503, 'npm_unavailable', 'This host\'s Node.js ships no npm, so it cannot install packages while it runs.');
    return deps.npm;
  };

  const fetchSource = createSourceFetcher({
    npm: deps.npm,
    registryUrl: deps.registryUrl,
    timeoutMs: deps.timeoutMs,
    caps: () => ({ maxBytes: deps.fetchMaxBytes(), maxFiles: deps.fetchMaxFiles() }),
    forbiddenRoots: deps.forbiddenRoots,
    log: deps.log,
    ...deps.fetchSeam,
  });

  /** The scopes this machine recorded as private; an unreadable record refuses. */
  const recordedPrivateScopes = async (): Promise<string[]> => {
    try {
      return await readRecordedPrivateScopes(deps.appRoot);
    } catch (err) {
      throw new PlatformPackageError(409, 'private_scope_record_unreadable', `${err instanceof Error ? err.message : String(err)} — fix or delete it before installing.`);
    }
  };
  const privateScopeRefusal = (scopes: readonly string[], what: string): PlatformPackageError =>
    new PlatformPackageError(409, 'private_scope_recorded',
      `This machine has installed packages of ${scopes.join(', ')} from a private registry, so the running host fetches nothing while one is recorded; ${what} Or delete the entry from app/config/private-scopes.json in the data folder if the scope is public now.`);
  const refusePrivateScopes = async (): Promise<void> => {
    const scopes = await recordedPrivateScopes();
    if (scopes.length > 0) throw privateScopeRefusal(scopes, 'ask for it by its registry name — the next image build installs it.');
  };

  const { refuseUnlisted, provenanceOf, sharedNames, judge, resolveDependencies } = createPackageJudge({
    ...deps, tar, readRecord, codeRows, codeTrees: (file) => [...codeRows(file).values()].flatMap((r) => treeOf(r) ?? []), installedManifest, requireNpm, readJson, writeJson,
    refuse: (status, code, message) => new PlatformPackageError(status, code, message),
  });

  /** What a code package's removal leaves (its data folders by owner, its own config keys, its credential ids): one folder listing, one stat per project. */
  const leftInPlace = async (id: string, block: Partial<PackageDefinition>): Promise<NonNullable<PlatformPackageSummary['stays']>> => {
    const slug = sanitizePackageId(id);
    const isDir = (path: string): Promise<boolean> => stat(path).then((s) => s.isDirectory(), () => false);
    const dataZones = (await isDir(join(deps.appRoot, 'data', slug))) ? ['platform'] : [];
    for (const pid of (await readdir(deps.projectsRoot).catch(() => [] as string[])).sort()) if (await isDir(join(deps.projectsRoot, pid, 'data', slug))) dataZones.push(pid);
    // Its own keys only: a declarer of another owner's key is refused at the ask (`judgePackage.ts`).
    return { dataZones, configKeys: (block.configSettings ?? []).map((s) => s.key).sort(), credentials: (block.credentials ?? []).map((c) => c.id).sort() };
  };

  const listRequests = async (): Promise<StoredRequest[]> => {
    let names: string[];
    try {
      names = await readdir(requestsRoot);
    } catch {
      return [];
    }
    const cutoff = now().getTime() - REQUEST_TTL_MS;
    const out: StoredRequest[] = [];
    for (const name of names.filter((n) => REQUEST_ID.test(n)).sort()) {
      const stored = await readJson<StoredRequest>(join(requestsRoot, name, 'request.json'));
      if (stored && stored.id === name && Date.parse(stored.requestedAt) >= cutoff) out.push(stored);
    }
    return out.sort((a, b) => a.requestedAt.localeCompare(b.requestedAt));
  };

  const pruneExpired = async (): Promise<void> => {
    const live = new Set((await listRequests()).map((r) => r.id));
    let names: string[] = [];
    try {
      names = await readdir(requestsRoot);
    } catch {
      return;
    }
    for (const name of names) {
      if (!REQUEST_ID.test(name) || live.has(name)) continue;
      await rm(join(requestsRoot, name), { recursive: true, force: true });
      surfaceNames.delete(name);
    }
  };

  /**
   * The surfaces a pending request ships, by name, read from its own `package.tgz` the first time it is shown and
   * held per request id until it is approved, dismissed or expires (the stored summary keeps the count only).
   */
  const surfaceNames = new Map<string, string[]>();
  const surfaceNamesOfRequest = (stored: StoredRequest): string[] => {
    if (stored.summary.surfaces === 0 || stored.artifact !== 'package.tgz') return [];
    const held = surfaceNames.get(stored.id);
    if (held) return held;
    const read = tarballManifest(tar, join(requestsRoot, stored.id, 'package.tgz'));
    if (!read) deps.log('request surfaces not read: its package.tgz is missing or unreadable', { requestId: stored.id, packageId: stored.summary.id });
    const names = read ? surfaceNamesOf((read.manifest as { neuralis?: Partial<PackageDefinition> }).neuralis) : [];
    surfaceNames.set(stored.id, names);
    return names;
  };
  /** A request as `viewer` sees it (an upload's folder path is its asker's alone). */
  const publicRequest = (stored: StoredRequest, viewer = stored.requestedBy): PlatformPackageRequest => ({
    id: stored.id, action: stored.action, summary: { ...stored.summary, source: originView(stored.summary.source, viewer) }, surfaceNames: surfaceNamesOfRequest(stored),
    requestedBy: stored.requestedBy, via: stored.via, ...(stored.agent ? { agent: stored.agent } : {}), requestedAt: stored.requestedAt,
  });
  const declarative = createDeclarativeLane({ ...deps, requestsRoot, readRecord, writeRecord, recordedPrivateScopes, now, reservedNames: () => reservedInstallNames([...deps.activeIds, ...deps.hostLines, HOST_PACKAGE_ID]), caps: () => ({ maxBytes: deps.fetchMaxBytes(), maxFiles: deps.fetchMaxFiles() }),
    writeRequest: (dir, stored) => writeJson(join(dir, 'request.json'), stored), refuse: (status, code, message) => new PlatformPackageError(status, code, message), changed: deps.declarativeChanged ?? (() => Promise.resolve([])) });

  const refuse = (status: number, code: string, message: string): PlatformPackageError => new PlatformPackageError(status, code, message);
  const marketplaces = createMarketplaces({ ...deps, fetchSource, readRecord, refuse, serial, now, bindScope: (caller, level) => declarative.bindScope(caller, level) });
  const uploads = createUploadStore({ appRoot: deps.appRoot, limits: deps.uploadLimits, now, newId, refuse });
  /**
   * Every ask-time check, from the ASKING session: the scope (never the body's ids), its right, its pending ceiling
   * (open uploads counted — `ownOpen` when the upload store's chain already holds the count, as an open does).
   */
  const askScope = async (caller: SessionContext, level: InstallScopeLevel | undefined, finishing?: string, ownOpen?: number) => {
    const scope = level !== undefined && level !== 'platform' ? declarative.bindScope(caller, level) : undefined;
    await deps.authorize(caller, 'ask', scope);
    const full = pendingCeilingRefusal(await listRequests(), scope, deps.scopeCeilings().pending, caller.userId, ownOpen ?? await uploads.openOwn(caller.userId, finishing));
    if (full) throw refuse(429, 'scope_pending_full', full);
    return { scope, binding: { scopeKey: scope ? installScopeKey(scope) : 'platform', own: scope?.level === 'user' || scope?.level === 'agent' } };
  };

  const newRequestDir = async (): Promise<{ id: string; dir: string }> => {
    await pruneExpired();
    const max = deps.scopeCeilings().hostPending;
    if ((await listRequests()).length >= max) throw new PlatformPackageError(429, 'too_many_requests', `${max} requests are already waiting on this host (the "Pending Packages" setting) — approve or dismiss one first.`);
    const id = newId();
    const dir = join(requestsRoot, id);
    await mkdir(dir, { recursive: true });
    return { id, dir };
  };
  /** A pending request in the caller's view (`may`: dismissing reaches further); any other id — expired, malformed, or someone else's — is a 404. */
  const visibleRequest = async (caller: SessionContext, requestId: string, may = requestVisible): Promise<StoredRequest> => {
    const stored = REQUEST_ID.test(requestId) ? (await listRequests()).find((r) => r.id === requestId) : undefined;
    if (!stored || !(await may(caller, stored, rightsOf(caller, deps.authorize)))) throw new PlatformPackageError(404, 'request_not_found', 'No such request (it may have expired).');
    return stored;
  };

  const preview = createRequestPreview({ requestsRoot, newId, find: (caller, requestId) => visibleRequest(caller, requestId, requestPreviewable).catch(() => null),
    unpack: (tgz, dest) => extractTarGz(tgz, dest, { maxBytes: deps.fetchMaxBytes(), maxFiles: deps.fetchMaxFiles() }) });

  /** Fetch a source into a new request, judge it, keep only `package.tgz` and `request.json`. */
  const stage = async (caller: SessionContext, label: ReturnType<typeof callerOf>, source: InstallSource, upload?: Parameters<typeof fetchSource>[2], want?: { scope?: InstallScopeLevel; for?: string[]; name?: string; marketplace?: InstallMarketplace; notice?: string; renamed?: { from: string } }, askedLinks?: StagedLinkReport): Promise<PlatformPackageRequest> => {
    const { id, dir } = await newRequestDir();
    try {
      let fetched;
      try {
        fetched = await fetchSource(source, dir, upload);
      } catch (err) {
        if (err instanceof FetchRefusal) throw new PlatformPackageError(err.status, err.code, err.message);
        throw err;
      }
      const lane = await declarative.intake(caller, label, { id, dir, source, fetched, want, askedLinks });
      if ('request' in lane) return lane.request;
      const judged = await judge(lane.tgz, source, fetched.pin, lane.scope ? { runner: true } : undefined);
      const scope = lane.scope;
      const file = await readRecord();
      refuseCodeName(file, judged.summary.id, scope);
      const prior = scope ? scopedCodeRow(file, judged.summary.id, scope) : codeRows(file).get(judged.summary.id);
      // Named again (`{}` clears), or the row's own audience kept.
      const named = lane.for ?? prior?.for ?? {};
      const audience = Object.keys(named).length > 0 ? named : undefined;
      // A folder packed again with nothing changed is no update.
      if (prior && (LINKED_SOURCE_KINDS.includes(source.source) || (source.source === 'upload' && source.from !== undefined)) && prior.pin?.integrity === judged.summary.integrity && JSON.stringify(prior.for ?? null) === JSON.stringify(audience ?? null)) {
        throw new PlatformPackageError(409, 'unchanged', `${judged.summary.id}'s folder packs exactly what is installed — nothing to update.`);
      }
      const resolved = await resolveDependencies(dir, judged.manifest, judged.summary);
      // Which registry served the bytes: the approver reads it, since a config holder can repoint it.
      const provenance = fetched.registry ? await provenanceOf(requireNpm(), fetched.registry, dir, judged.summary.id, judged.summary.version) : 'none';
      const summary: PlatformPackageSummary = { ...judged.summary, ...resolved, ...(fetched.registry ? { registry: fetched.registry } : {}), provenance, links: platformLinks(fetched.links ?? askedLinks), ...(scope ? { kind: 'code' as const, scope, notes: scopedCodeNotes(scope.level, (judged.manifest as { neuralis?: PackageDefinition }).neuralis), ...(audience ? { for: audience } : {}) } : {}) };
      const stored: StoredRequest = {
        id, action: 'install', summary, requestedBy: caller.userId, ...label, requestedAt: now().toISOString(),
        artifact: 'package.tgz', ...(fetched.spec ? { spec: `${summary.id}@${summary.version}` } : {}),
      };
      if (lane.tgz !== join(dir, 'package.tgz')) await rename(lane.tgz, join(dir, 'package.tgz'));
      // The staging keeps the approved bytes only: a fetched tree is dropped once it is packed.
      for (const name of await readdir(dir)) if (name !== 'package.tgz') await rm(join(dir, name), { recursive: true, force: true });
      await writeJson(join(dir, 'request.json'), stored);
      deps.audit({ action: 'package.request', userId: caller.userId, target: summary.id, details: { kind: 'code', version: summary.version, integrity: summary.integrity, source: source.source, ...summary.pin, provenance, requestId: id, ...(scope ? { scope: scope.level } : {}), ...auditVia(label) } });
      return publicRequest(stored);
    } catch (err) {
      await rm(dir, { recursive: true, force: true });
      throw err;
    }
  };

  /** A registry ask while a private scope is recorded: a pending request with NO bytes (nothing is fetched); only a person's approval makes it an `image-pending` row. */
  const stageImagePending = async (caller: SessionContext, label: ReturnType<typeof callerOf>, source: Extract<InstallSource, { source: 'npm' }>): Promise<PlatformPackageRequest> => {
    const { id, dir } = await newRequestDir();
    const prior = codeRows(await readRecord()).get(source.package);
    const summary: PlatformPackageSummary = { ...blankSummary(source.package, source.version ?? 'latest', source, {}), imagePending: true, ...(prior ? { replaces: prior.pin?.version ?? prior.state } : {}), provenance: 'none' };
    const stored: StoredRequest = { id, action: 'install', summary, requestedBy: caller.userId, ...label, requestedAt: now().toISOString() };
    await writeJson(join(dir, 'request.json'), stored);
    deps.audit({ action: 'package.request', userId: caller.userId, target: summary.id, details: { kind: 'code', version: summary.version, source: 'npm', imagePending: true, requestId: id, ...auditVia(label) } });
    return publicRequest(stored);
  };

  /** Approve an image-pending ask: one record row, no npm run, no byte — the next image build installs it. */
  const recordImagePending = async (caller: SessionContext, stored: StoredRequest, label: ReturnType<typeof callerOf>): Promise<{ packageId: string; version: string }> => {
    const { summary } = stored;
    await refuseUnlisted(summary.id);
    const record = await readRecord();
    const prior = codeRows(record).get(summary.id);
    if (prior && prior.state !== 'image-pending') {
      throw new PlatformPackageError(409, 'private_scope_recorded', `${summary.id} is installed (${prior.state}); while a private scope is recorded it changes only through the image build — neuralis rebuild.`);
    }
    const row: InstallRecord = {
      name: summary.id, kind: 'code', scope: { level: 'platform' }, source: summary.source, origin: originOrRefuse(summary.source, refuse), state: 'image-pending',
      approvedAt: now().toISOString(), approvedBy: caller.userId, installedBy: installedByOf(label),
    };
    await writeRecord({ ...record, packages: [...record.packages.filter((r) => r !== prior), row] });
    await recordBuiltinAddition(deps.appRoot, summary.id, now());
    deps.audit({ action: prior ? 'package.update' : 'package.install', userId: caller.userId, target: summary.id, details: { version: summary.version, source: 'npm', imagePending: true, requestId: stored.id, ...auditVia(label) } });
    return { packageId: summary.id, version: summary.version };
  };

  const install = async (caller: SessionContext, stored: StoredRequest, label: ReturnType<typeof callerOf>): Promise<{ packageId: string; version: string; notice?: string }> => {
    if (stored.summary.imagePending) return recordImagePending(caller, stored, label);
    const npm = requireNpm();
    const { summary } = stored;
    // A registry ask names the registry that served it: the approver reads it, since a config holder can repoint it.
    if (summary.source.source === 'npm' && summary.registry !== undefined && summary.registry !== deps.registryUrl()) {
      throw new PlatformPackageError(409, 'registry_changed', `The package registry changed since ${summary.id} was asked for (${summary.registry} → ${deps.registryUrl()}). Ask again to review it from the current registry.`);
    }
    // The allow-list may have changed since the ask: judged again before npm touches a network.
    await refuseUnlisted(summary.id);
    await refusePrivateScopes();
    // The request's copy IS the bytes installed: proved the approved tarball before anything is unpacked.
    const tgz = join(requestsRoot, stored.id, 'package.tgz');
    if (await sha512Integrity(tgz).catch(() => null) !== summary.integrity) {
      throw new PlatformPackageError(409, 'integrity_mismatch', `The staged tarball of ${summary.id}@${summary.version} is not the approved one.`);
    }
    const record = await readRecord();
    // A project, user or agent code row (its level's package runner); absent: the platform's.
    const scope = requestScope(stored);
    refuseCodeName(record, summary.id, scope);
    const prior = scope ? scopedCodeRow(record, summary.id, scope) : codeRows(record).get(summary.id);
    const outcome = prior ? installStateOutcome(prior, 'update') : null;
    const state: InstallState = LINKED_SOURCE_KINDS.includes(summary.source.source) ? 'linked' : outcome?.next === 'image-stale' ? 'image-stale' : 'installed';
    const staged = join(requestsRoot, stored.id, 'tree');
    const refused = (status: number, code: string, message: string): PlatformPackageError => new PlatformPackageError(status, code, message);
    try {
      await rm(staged, { recursive: true, force: true });
      await extractTarGz(tgz, staged, { maxBytes: deps.fetchMaxBytes(), maxFiles: deps.fetchMaxFiles() });
      const unpacked = await readJson<NpmPackManifest>(join(staged, 'package.json'));
      if (!unpacked || unpacked.name !== summary.id || unpacked.version !== summary.version) throw refused(409, 'integrity_mismatch', `The staged tarball holds ${String(unpacked?.name ?? 'nothing')}@${String(unpacked?.version ?? '?')}, not the approved ${summary.id}@${summary.version}.`);
      // Its own dependencies: npm runs in a folder the HOST wrote (the project the ask resolved, `dependencyManifestOf`),
      // never in the package's tree — no file the package ships steers npm — and the result moves into its own folder.
      let npmMs: number | undefined;
      const project = dependencyManifestOf(unpacked);
      if (project !== null) {
        const work = join(requestsRoot, stored.id, 'dependencies');
        await rm(work, { recursive: true, force: true });
        await mkdir(work, { recursive: true });
        try {
          await writeJson(join(work, 'package.json'), project);
          const run = await npm(['install', '--omit=dev'], { cwd: work, registry: deps.registryUrl(), timeoutMs: deps.timeoutMs() });
          npmMs = run.ms;
          if (run.code !== 0) {
            deps.log('npm install failed', { packageId: summary.id, output: npmFailureText(run) });
            throw refused(502, 'npm_failed', `npm could not install what ${summary.id} depends on. The host log has npm's output.`);
          }
          const shared = await sharedNames(summary.id, summary.peers);
          const lock = await readJson<LockFile>(join(work, 'package-lock.json'));
          const copies = Object.keys(lock?.packages ?? {}).filter((path) => [...shared].some((name) => path === `node_modules/${name}` || path.endsWith(`/node_modules/${name}`)));
          if (copies.length > 0) throw refused(422, 'brings_own_peer', `${summary.id} brings its own copy of a shared platform package (${copies.join(', ')}).`);
          await adoptDependencies(work, staged, (name) => refused(422, 'dependency_clash', `${summary.id} ships node_modules/${name} without bundling it, and it also depends on ${name}.`));
        } finally {
          await rm(work, { recursive: true, force: true });
        }
      }
      const hostPeers = sharedPeers(staged, deps.resolveHostPeer);
      linkSharedPeers(staged, hostPeers);
      // A scoped code row runs in its level's runner: judged as the runner loads it.
      const verdict = await deps.validate(staged, scope ? { runner: true } : undefined);
      if (verdict.errors.length > 0) throw refused(422, 'refused_by_validator', `The runtime would refuse ${summary.id}: ${verdict.errors.slice(0, 5).join('; ')}`);
      const hashOf = (dir: string): Promise<string> => packageContentHashOf(dir, hostPeers);
      const contentHash = await hashOf(staged);
      const origin = originOrRefuse(summary.source, refuse);
      const dir = await storeDirFor(deps.home, record.packages, { name: summary.id, origin, version: summary.version, commit: summary.pin.commit, contentHash }, hashOf);
      const placed = await placeStoreTree(deps.home, dir, staged, contentHash, (why) => refused(500, 'store_failed', `${summary.id} could not be stored${why}.`), hashOf);
      const row: InstallRecord = {
        name: summary.id, kind: 'code', scope: scope ?? { level: 'platform' }, source: summary.source, origin, dir,
        pin: { ...summary.pin, integrity: summary.integrity, version: summary.version }, contentHash, state,
        approvedAt: now().toISOString(), approvedBy: caller.userId, installedBy: installedByOf(label), ...(scope && summary.for ? { for: summary.for } : {}),
      };
      const next: InstallRecordFile = { version: INSTALL_RECORD_FILE_VERSION, packages: [...record.packages.filter((r) => r !== prior), row] };
      // A write that fails leaves no folder this approval placed.
      try {
        await writeRecord(next);
      } catch (err) {
        if (placed) await removeStoreFolder(deps.home, dir).catch(() => undefined);
        deps.log('runtime package record not written', { packageId: summary.id, error: err instanceof Error ? err.message : String(err) });
        throw refused(500, 'record_unwritable', `The record of ${summary.id} could not be written; nothing was installed.`);
      }
      // The folder an update replaced goes with the old row, AFTER the record: one that will not go is a notice.
      // A scoped row runs live: its runner drains, then the next call starts on the new tree — before the old folder goes.
      // A runner that refuses the row leaves the record, the folder and the runtime as they were.
      if (scope) {
        try {
          await deps.hosted?.add(row);
        } catch (err) {
          const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));
          deps.log('runner refused a scoped package', { packageId: summary.id, error: message(err) });
          await writeRecord(record).catch((e: unknown) => deps.log('runtime package record not restored', { packageId: summary.id, error: message(e) }));
          await (prior ? deps.hosted?.add(prior) : deps.hosted?.remove(row))?.catch((e: unknown) => deps.log('runner row not restored', { packageId: summary.id, error: message(e) }));
          if (placed && dir !== prior?.dir) await removeStoreFolder(deps.home, dir).catch((e: unknown) => deps.log('refused store folder not removed', { packageId: summary.id, error: message(e) }));
          // The runner's own refusal (the definition) is the approver's to read; a filesystem error names a host path: its code only.
          const code = (err as NodeJS.ErrnoException | null)?.code;
          const reason = typeof code === 'string' && /^E[A-Z0-9]+$/.test(code) ? `(${code}) — the host log has the rest` : message(err);
          throw refused(422, 'runner_refused', `${summary.id} could not start in its runner: ${reason}`);
        }
      }
      const notice = prior?.dir && prior.dir !== dir && !next.packages.some((r) => r.dir === prior.dir) ? await sweepStoreFolder(deps.home, prior.dir, deps.log) : undefined;
      if (!scope) await recordBuiltinAddition(deps.appRoot, summary.id, now());
      deps.audit({
        action: prior ? 'package.update' : 'package.install',
        userId: caller.userId,
        target: summary.id,
        details: {
          version: summary.version, integrity: summary.integrity, source: summary.source.source, ...summary.pin, state, dir, ...(scope ? { scope: scope.level } : {}),
          contentHash, ...(prior?.contentHash ? { replacesContentHash: prior.contentHash } : {}),
          ...(summary.replaces ? { replaces: summary.replaces } : {}), ...(npmMs !== undefined ? { npmMs } : {}), requestId: stored.id, ...auditVia(label),
        },
      });
      return { packageId: summary.id, version: summary.version, ...(notice ? { notice } : {}) };
    } finally {
      await rm(staged, { recursive: true, force: true });
    }
  };

  const remove = async (caller: SessionContext, stored: StoredRequest, label: ReturnType<typeof callerOf>): Promise<{ packageId: string; version: string; notice?: string }> => {
    const record = await readRecord();
    const id = stored.summary.id;
    const scope = requestScope(stored);
    const gone = scope ? scopedCodeRow(record, id, scope) : codeRows(record).get(id);
    if (!gone) throw new PlatformPackageError(404, 'not_installed', `${id} is not installed here.`);
    // A scoped row's runner drains and its row leaves the runtime BEFORE its folder goes.
    if (scope) await deps.hosted?.remove(gone);
    const outcome = installStateOutcome(gone, 'remove')!;
    const audit = (details: Record<string, unknown>): void =>
      deps.audit({ action: 'package.uninstall', userId: caller.userId, target: id, details: { kind: 'code', version: stored.summary.version, state: gone.state, requestId: stored.id, ...details, ...auditVia(label) } });
    // The image still brings it: the row says so until the next image build drops it; its own folder goes.
    const changed: InstallRecord = { ...gone, state: outcome.next as InstallState };
    if (outcome.bytes === 'delete') delete changed.dir;
    const after = outcome.next === 'deleted' ? record.packages.filter((r) => r !== gone) : record.packages.map((r) => (r === gone ? changed : r));
    const manifest = await rowManifest(gone);
    await writeRecord({ ...record, packages: after });
    // The record applied: the folder goes after it, and a folder that will not go is a notice, never an error.
    const notice = outcome.bytes === 'delete' && gone.dir && !after.some((r) => r.dir === gone.dir) ? await sweepStoreFolder(deps.home, gone.dir, deps.log) : undefined;
    const done = { packageId: id, version: stored.summary.version, ...(notice ? { notice } : {}) };
    if (outcome.next !== 'deleted') {
      audit({ next: outcome.next });
      return done;
    }
    if (scope) {
      audit({ scope: scope.level, ...(gone.contentHash ? { contentHash: gone.contentHash } : {}) });
      return done;
    }
    // An image-pending row had no bytes: only its pending grant addition goes.
    await recordBuiltinRemoval(deps.appRoot, id, outcome.bytes === 'none' ? [] : defaultGrantedFeatures((manifest?.neuralis as Partial<PackageDefinition> | undefined)?.requires), now());
    audit({ ...(gone.contentHash ? { contentHash: gone.contentHash } : {}) });
    return done;
  };

  /** The words of the state table for an image row, or a linked folder that changed. */
  const noticeOf = (row: InstallRecord, manifestText: string | null): string | undefined => {
    if (row.state === 'image-stale') return INSTALL_STATE_TABLE.code.image.update.notice;
    if (row.state === 'image-removed') return INSTALL_STATE_TABLE.code.image.remove.notice;
    if (row.state === 'image-pending') return IMAGE_PENDING_NOTICE;
    if (row.state === 'linked') return linkedFolderNotice(row, manifestText);
    return undefined;
  };

  return {
    async list(caller, lane) {
      const rights = rightsOf(caller, deps.authorize);
      const record = await readRecord();
      const lines: Record<string, string> = {};
      const installed: PlatformPackageRow[] = [...deps.imageRows()];
      for (const row of codeRows(record).values()) {
        const id = row.name;
        const recordFields = {
          source: row.source, kind: row.kind, scope: row.scope, state: row.state, links: platformLinks(), // a code row has no link report
          ...(row.pin ? { pin: row.pin } : {}), ...(row.contentHash ? { contentHash: row.contentHash } : {}), integrity: row.pin?.integrity ?? null,
        };
        if (row.state === 'image-pending' || IMAGE_STATES.has(row.state)) {
          const notice = noticeOf(row, null);
          // A burned row is the image's own row with the record's words; otherwise it waits for the build.
          const image = installed.findIndex((r) => r.id === id && r.slot === 'image');
          if (image >= 0) installed[image] = { ...installed[image]!, ...recordFields, ...(notice ? { notice } : {}) };
          else installed.push({ id, version: row.pin?.version ?? row.source.source, slot: 'runtime', status: 'rebuild', optional: false, ...recordFields, ...(notice ? { notice } : {}) });
          continue;
        }
        const loadable = row.state === 'installed' || row.state === 'linked';
        if (loadable) lines[id] = row.contentHash ?? '';
        if (lane === 'own') continue;
        const text = await rowManifestText(row);
        let manifest: NpmPackManifest | null = null;
        try {
          manifest = text ? (JSON.parse(text) as NpmPackManifest) : null;
        } catch {
          manifest = null;
        }
        const sameRow = loadable && deps.bootRecordLines[id] === row.contentHash;
        const asStarted = sameRow && deps.runtimeInstalledAtBoot.has(id);
        // The byte check also refuses a row discovery could not resolve (its files are gone): refused, not `restart`.
        const reason = sameRow ? deps.bootRefusalReason(id) : undefined;
        const refused = asStarted ? deps.refusedAtBoot(id) : reason !== undefined ? 'refused' : undefined;
        const notice = noticeOf(row, text);
        installed.push({
          id,
          version: typeof manifest?.version === 'string' ? manifest.version : row.pin?.version ?? '',
          slot: 'runtime',
          status: refused ?? (asStarted ? 'loaded' : loadable ? 'restart' : 'refused'),
          optional: false,
          ...recordFields,
          ...(row.installedBy ? { installedBy: row.installedBy } : {}),
          ...(refused === 'refused' && reason !== undefined ? { reason } : {}),
          ...(notice ? { notice } : {}),
        });
      }
      // A scoped code row runs in its level's runner from its approval on: loaded, never a restart.
      const scopedCode = record.packages.filter((r) => r.kind === 'code' && r.scope.level !== 'platform');
      for (const row of await visibleRows(lane === 'own' ? ownReach(caller, scopedCode) : scopedCode, rights)) {
        installed.push({
          id: row.name, version: row.pin?.version ?? '', slot: 'runtime', status: row.state === 'installed' || row.state === 'linked' ? 'loaded' : 'refused', optional: false,
          source: row.source, kind: row.kind, scope: row.scope, state: row.state, links: platformLinks(),
          ...(row.pin ? { pin: row.pin } : {}), ...(row.contentHash ? { contentHash: row.contentHash } : {}), integrity: row.pin?.integrity ?? null,
          ...(row.installedBy ? { installedBy: row.installedBy } : {}), ...(row.for ? { for: row.for } : {}),
        });
      }
      // Only the rows the caller sees are hashed: the price of a list is the caller's view, never the host's.
      installed.push(...await declarative.rows({ ...record, packages: await visibleRows(lane === 'own' ? ownReach(caller, record.packages) : record.packages, rights) }, deps.heldInstalledRoots ? await deps.heldInstalledRoots() : { activated: [], held: new Set() }));
      installed.sort((a, b) => a.id.localeCompare(b.id));
      return {
        installed: (await visibleRows(lane === 'own' ? ownReach(caller, installed) : installed, rights)).map((r) => (r.source ? { ...r, source: originView(r.source, caller.userId) } : r)),
        ...(await requestQueue(caller, (await listRequests()).map((r) => publicRequest(r, caller.userId)), rights)),
        restartRequired: !sameLines(lines, deps.bootRecordLines),
        restart: deps.restartMode,
      };
    },

    pending: (caller, requestId) => visibleRequest(caller, requestId).then((r) => publicRequest(r, caller.userId), () => null),

    openUpload(caller, open) {
      // The checks, the count and the create run as ONE step on the upload store's chain: parallel opens never share a count.
      return uploads.open(caller, open.size, async (ownOpen) => {
        const { scope, binding } = await askScope(caller, open.scope, undefined, ownOpen);
        if (scope) await declarative.refuseFullAtOpen(scope, open.name, open.size);
        return binding;
      }, open.name);
    },

    putUploadChunk: (caller, id, seq, bytes) => uploads.put(caller, id, seq, bytes),

    async request(caller, ask, via, readUri) {
      const parsed = 'install' in ask ? (typeof ask.install === 'string' ? parseInstallSource(ask.install) : validateInstallSource(ask.install)) : null;
      const asked = parsed ? await marketplaces.askedSource(caller, ask.scope, parsed, () => askScope(caller, ask.scope)) : undefined;
      // A source address is read with the asking session BEFORE the port's chain (one brain round trip per file —
      // a device-linked source included — would stall every other ask); the checks run again on the chain.
      let uriTree: Awaited<ReturnType<NonNullable<typeof readUri>>> | undefined;
      if (asked?.source.source === 'uri' && readUri) {
        await askScope(caller, ask.scope);
        uriTree = await readUri(asked.source.uri, { maxBytes: deps.uriMaxBytes(), maxFiles: deps.fetchMaxFiles() });
      }
      return serial(async () => {
        const { binding } = await askScope(caller, ask.scope, 'upload' in ask ? ask.upload?.id : undefined);
        const label = callerOf(caller, via);
        const lane = await declarative.ask(caller, label, ask, newRequestDir);
        if (lane) return lane;
        if ('remove' in ask) {
          const id = typeof ask.remove === 'string' ? ask.remove.trim() : '';
          const row = codeRows(await readRecord()).get(id);
          if (!row) throw new PlatformPackageError(404, 'not_installed', `${id || 'That package'} is not installed here${shippedWithHost(deps.hostLines, id) ? ' — it is part of the host\'s own installation' : ''}.`);
          const manifest = await rowManifest(row);
          const block = (manifest?.neuralis ?? {}) as Partial<PackageDefinition>;
          const { id: reqId, dir } = await newRequestDir();
          const summary: PlatformPackageSummary = {
            ...blankSummary(id, typeof manifest?.version === 'string' ? manifest.version : row.pin?.version ?? '', row.source, row.pin ?? {}), features: providedFeatureIds(block.requires?.providesFeatures).sort(),
            defaultRoleGrants: block.requires?.defaultRoleGrants ?? {}, configKeys: (block.configSettings ?? []).map((s) => s.key).sort(), stays: await leftInPlace(id, block),
          };
          const stored: StoredRequest = { id: reqId, action: 'remove', summary, requestedBy: caller.userId, ...label, requestedAt: now().toISOString() };
          await writeJson(join(dir, 'request.json'), stored);
          deps.audit({ action: 'package.request', userId: caller.userId, target: id, details: { remove: true, kind: 'code', requestId: reqId, ...auditVia(label) } });
          return publicRequest(stored);
        }
        if ('upload' in ask) {
          const links = askedLinkReport(ask.links, refuse);
          const scopes = await recordedPrivateScopes();
          if (scopes.length > 0) throw privateScopeRefusal(scopes, 'an uploaded package would fetch its dependencies here — publish it to that registry and ask for it by name.');
          return uploads.take(caller, ask.upload?.id, binding).then(({ bytes, name }) => stage(caller, label, uploadSource(caller, ask.from, refuse, uploadFilename(bytes)), bytes, name === undefined ? ask : { ...ask, name }, links));
        }
        if (!asked) throw parsed?.ok === false ? new PlatformPackageError(400, parsed.code, parsed.message) : new PlatformPackageError(400, 'bad_source', 'Name what to install.');
        const { source, ...catalogue } = asked;
        if (source.source === 'upload') throw new PlatformPackageError(400, 'bad_source', 'An upload is opened at uploads, sent in pieces, then asked for as { upload: { id } }.');
        if (source.source === 'npm') {
          const prior = codeRows(await readRecord()).get(source.package);
          if (shippedWithHost(deps.hostLines, source.package) && !(prior && IMAGE_STATES.has(prior.state))) {
            throw new PlatformPackageError(409, 'shipped_with_host', `${source.package} is part of this host's own installation; that copy is the one that loads.`);
          }
          await refuseUnlisted(source.package);
          // Any recorded private scope: no fetch at all — a person's approval records it for the image build.
          if ((await recordedPrivateScopes()).length > 0) return stageImagePending(caller, label, source);
          requireNpm();
          return stage(caller, label, source, undefined, { ...ask, ...catalogue });
        }
        // A folder is any folder the host reads: a platform-level ask on every lane, whatever the scope.
        if (source.source === 'path') {
          await deps.authorize(caller, 'ask').catch((err: unknown) => {
            if (err instanceof PlatformPackageError && err.status === 403) throw new PlatformPackageError(403, 'folder_needs_platform', 'A folder on the server can hold any project\'s files, so asking for one needs \'platform.packages\' — ask someone whose role holds it, or install from a registry, git or an archive.');
            throw err;
          });
        }
        const scopes = await recordedPrivateScopes();
        if (scopes.length > 0) throw privateScopeRefusal(scopes, `a ${source.source} source is not fetched — publish it to that registry and ask for it by name.`);
        // A source address is read with the asking session (the route's reader); without one the fetcher refuses it.
        return stage(caller, label, source, source.source === 'uri' ? uriTree : undefined, { ...ask, ...catalogue });
      });
    },

    approve(caller, requestId, via, rename) {
      return serial(async () => {
        // Resolved first, in the caller's view, then the scope's right, then the channel: a platform code package, one with an install
        // script, or one for every project is a person's, whatever an agent's role grants (a person's own CLI login is agent-bound, still a person's).
        const stored = await visibleRequest(caller, requestId);
        const live = requestScope(stored);
        await deps.authorize(caller, 'approve', live);
        const label = callerOf(caller, via);
        if (needsPerson(stored) && label.via === 'agent') throw new PlatformPackageError(403, 'human_only', `A person approves this package — approve it in Admin → Packages (${live ? `Project), where it waits as a ${live.level}-level request` : 'Platform)'}, or a person runs, in their own terminal: neuralis package approve ${stored.id}${live ? ` --scope ${live.level}` : ''}`);
        // A row with no bytes anywhere (an image-pending one) unloads nothing when it goes: read before the remove deletes it.
        const removing = !live && stored.action === 'remove' ? codeRows(await readRecord()).get(stored.summary.id) : undefined;
        // `live`: a declarative row, or a code row of a project, user or agent (its runner) — no restart either way.
        const declarativeRow = live !== undefined && stored.summary.kind !== 'code';
        const done: { packageId: string; version: string; notice?: string; renamed?: PackageRename } = declarativeRow ? await declarative.approve(caller, stored, label, rename) : stored.action === 'remove' ? await remove(caller, stored, label) : await install(caller, stored, label);
        await rm(join(requestsRoot, requestId), { recursive: true, force: true });
        surfaceNames.delete(requestId);
        const row = live ? undefined : codeRows(await readRecord()).get(done.packageId);
        const nothingToUnload = removing?.state === 'image-pending';
        const activation = live || nothingToUnload ? 'live' as const : row && (row.state === 'image-pending' || IMAGE_STATES.has(row.state)) ? 'rebuild' as const : 'restart' as const;
        return { action: stored.action, packageId: done.packageId, version: done.version, restartRequired: activation === 'restart', activation, ...(done.notice ? { notice: done.notice } : {}), ...(done.renamed ? { renamed: done.renamed } : {}) };
      });
    },

    ...preview,

    ...marketplaces.port,

    dismiss(caller, requestId, via) {
      return serial(async () => {
        const stored = await visibleRequest(caller, requestId, requestDismissable).catch(() => null);
        if (!stored) return false;
        await rm(join(requestsRoot, requestId), { recursive: true, force: true });
        surfaceNames.delete(requestId);
        deps.audit({ action: 'package.request_dismissed', userId: caller.userId, target: stored.summary.id, details: { requestId, ...auditVia(callerOf(caller, via)) } });
        return true;
      });
    },

    async restart(caller, via) {
      await deps.authorize(caller, 'approve');
      if (callerOf(caller, via).via === 'agent') throw new PlatformPackageError(403, 'human_only', 'A person restarts the host — restart it in Admin → Packages (Platform), or a person runs, in their own terminal: neuralis package restart');
      if (deps.restartMode === 'manual') {
        throw new PlatformPackageError(409, 'restart_unsupervised', 'Nothing would start this host again after it stops: restart it the way it was started.');
      }
      deps.audit({ action: 'package.restart', userId: caller.userId, details: { restart: deps.restartMode, ...auditVia(callerOf(caller, via)) } });
      // After the answer has left: the host stops through its own drain, its supervisor starts it again.
      setTimeout(deps.stopForRestart, 300);
      return { restart: deps.restartMode };
    },
  };
}
