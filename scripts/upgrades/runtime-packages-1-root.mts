/**
 * Offline upgrade `runtime-packages-1-root`: the packages installed while the
 * host runs leave `app/packages/` — their bytes move to `<home>/packages/`
 * (`runtimePackagesRoot`), their record becomes `app/config/packages.lock.json`
 * (the kernel's `InstallRecordFile` at version 2, the frozen v2 serializer, every row
 * `installed` with its `origin`, pinned by the integrity npm's lock carries and
 * the `contentHash` of its moved tree — the chain's next step,
 * `package-instance-v3`, finds nothing to convert in it; the step after it
 * plans its moves from this step's `census` and `recordRows`), and
 * the operator's allow-list moves to `app/config/package-allow-list.json`. The
 * peer links are not moved: every start derives them for its own host tree.
 *
 * Blocks: inside a container whose `<home>/packages` is no bind of the host's
 * (the bytes would live in the writable layer a recreate discards — the same
 * test as the checkpoints'); a target folder that already holds something this
 * step did not put there; a record file that already exists; a recorded line
 * whose folder or lock integrity is missing, or that the record cannot express
 * (the rows are judged before anything moves). A home without `app/packages`
 * passes and writes nothing. Idempotent: a marker file in the target names a
 * move in progress, so a resumed run finishes it instead of blocking on it.
 * The dry run names the kind's own files beside `app/packages`, so the
 * upgrade's checkpoint records them as absent and its restore removes what
 * this step wrote: the way back leaves nothing that blocks the way forward.
 */

import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import type { OfflineUpgradeContext, OfflineUpgradeModule, OfflineUpgradePlan } from '@neuralis/package-system/data';
import { originOfSource, type InstallRecord, type InstallSource } from '@neuralis/package-system/contracts';
import { installRecordPath, packageAllowListPath, runtimePackagesRoot } from '@neuralis/package-system/paths';
import { hostDependencyNames } from '../../src/server/host/builtinSlots';
import { INSTALL_RECORD_FILE_VERSION, dependenciesHashOf, derivedPeerNames, packageContentHash, serializeInstallRecordFile } from './frozen/runtime-packages-v2.mts';
// The host's own kind declarations (the upgrade command verifies modules against every loaded one).
import { HOST_DATA_FORMATS, RUNTIME_PACKAGES_UPGRADE_STEPS } from '../../src/server/store/dataFormats';
import { bindMountOf } from '../setup/detect.mts';

const ID = RUNTIME_PACKAGES_UPGRADE_STEPS.root.id;
const MARKER = '.moving-from-app-packages';
const REMEDY =
  'run the upgrade where `<home>/packages` is a bind of the host\'s (`neuralis setup --compose-only` adds it), empty or remove what the target folder holds, ' +
  'and reinstall a package whose folder or lock line is missing (or delete its line from app/packages/package.json)';

type OldManifest = { dependencies?: Record<string, string> };
type LockEntry = { integrity?: unknown; version?: unknown };
type Census = { summary: string[]; blockers: string[]; rows: Array<{ name: string; line: string; lock: LockEntry | undefined }>; files: string[]; manifest?: string };

export type RuntimePackagesProbes = { inContainer: () => boolean; mountinfo: () => string };

function readJson<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, 'utf-8')) as T;
  } catch {
    return null;
  }
}

export function census(ctx: Pick<OfflineUpgradeContext, 'home' | 'appRoot'>, probes: RuntimePackagesProbes): Census {
  const from = join(ctx.appRoot, 'packages');
  const to = runtimePackagesRoot(ctx.home);
  const out: Census = { summary: [], blockers: [], rows: [], files: [] };
  if (!existsSync(from)) {
    out.summary.push('runtime packages: none in app/packages (nothing to move)');
    return out;
  }
  out.files.push(relative(ctx.home, from), ...HOST_DATA_FORMATS.runtimePackages.files);
  if (probes.inContainer() && bindMountOf(resolve(to), probes.mountinfo()) === null) {
    out.blockers.push('packages · <home>/packages is not a folder of the host here — the moved packages would be lost at the next recreate');
  }
  const resuming = existsSync(join(to, MARKER));
  if (!resuming && existsSync(to) && readdirSync(to).length > 0) {
    out.blockers.push(`packages · the target folder already holds: ${readdirSync(to).sort().join(', ')}`);
  }
  if (!resuming && existsSync(installRecordPath(ctx.appRoot))) {
    out.blockers.push(`${relative(ctx.home, installRecordPath(ctx.appRoot))} · already exists — this step writes it once`);
  }
  // A resumed run finds what it already moved in the target.
  const at = (rel: string): string => (resuming && !existsSync(join(from, rel)) ? join(to, rel) : join(from, rel));
  out.manifest = at('package.json');
  const lines = readJson<OldManifest>(out.manifest)?.dependencies ?? {};
  const lock = readJson<{ packages?: Record<string, LockEntry> }>(at('package-lock.json'))?.packages ?? {};
  for (const [name, line] of Object.entries(lines).sort(([a], [b]) => (a < b ? -1 : 1))) {
    const entry = lock[`node_modules/${name}`];
    if (!existsSync(at(join('node_modules', name)))) out.blockers.push(`app/packages · ${name} · its folder is missing`);
    else if (typeof entry?.integrity !== 'string') out.blockers.push(`app/packages/package-lock.json · ${name} · no integrity for the recorded line`);
    out.rows.push({ name, line, lock: entry });
  }
  // The rows are built and judged here, so a line the record cannot express blocks the dry run and moves nothing.
  if (out.blockers.length === 0 && out.rows.length > 0) {
    const placeholder = '0'.repeat(64);
    const judged = serializeInstallRecordFile({ version: INSTALL_RECORD_FILE_VERSION, dependenciesHash: placeholder, packages: recordRows(out.rows, new Date(0).toISOString(), () => placeholder) }, new Set());
    if (!judged.ok) for (const p of judged.problems) out.blockers.push(`app/packages/package.json · ${p.name ?? p.index} · the record cannot express this line: ${p.message}`);
  }
  out.summary.push(
    out.rows.length > 0
      ? `runtime packages: ${out.rows.map((r) => r.name).join(', ')} → <home>/packages, recorded in app/config/packages.lock.json`
      : 'runtime packages: app/packages records none — its files move to <home>/packages',
  );
  if (existsSync(join(from, 'allow-list.json'))) out.summary.push('allow-list: app/packages/allow-list.json → app/config/package-allow-list.json');
  return out;
}

/** The record rows of the old lines: every row `installed`, pinned by npm's lock integrity, hashed by `contentHash`, its `origin` the kernel's. */
export function recordRows(rows: Census['rows'], approvedAt: string, contentHash: (name: string) => string): InstallRecord[] {
  return rows.map(({ name, line, lock }) => {
    const source: InstallSource = line.startsWith('file:tarballs/')
      ? { source: 'upload', filename: line.slice('file:tarballs/'.length) }
      : { source: 'npm', package: name, version: line };
    const origin = originOfSource(source);
    if (!origin.ok) throw new Error(`${ID}: ${name}: ${origin.message}`);
    return {
      name,
      kind: 'code',
      scope: { level: 'platform' },
      source,
      origin: origin.origin,
      pin: { integrity: String(lock?.integrity), ...(typeof lock?.version === 'string' ? { version: lock.version } : {}) },
      contentHash: contentHash(name),
      state: 'installed',
      approvedAt,
      approvedBy: ID,
    };
  });
}

function plan(c: Census): OfflineUpgradePlan {
  return { files: c.files, summary: c.summary, ...(c.blockers.length > 0 ? { blockers: { lines: c.blockers, remedy: REMEDY } } : {}) };
}

/** Move one entry; a bind mount is another device, so a rename that crosses one is a copy (links copied as links) and a delete. */
function move(src: string, dst: string): void {
  mkdirSync(dirname(dst), { recursive: true });
  try {
    renameSync(src, dst);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
    cpSync(src, dst, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
    rmSync(src, { recursive: true, force: true });
  }
}

/**
 * Every top-level `node_modules` entry but the peer links: a link under a host
 * dependency name, or any entry under a peer name the recorded packages
 * declare (`derivedPeerNames` — every start links it to the host's copy).
 */
function moveNodeModules(src: string, dst: string, hostNames: ReadonlySet<string>, derived: ReadonlySet<string>): void {
  if (!existsSync(src)) return;
  for (const entry of readdirSync(src)) {
    const names = entry.startsWith('@') && lstatSync(join(src, entry)).isDirectory()
      ? readdirSync(join(src, entry)).map((child) => `${entry}/${child}`)
      : [entry];
    for (const name of names) {
      const path = join(src, name);
      if (derived.has(name) || (hostNames.has(name) && lstatSync(path).isSymbolicLink())) continue;
      move(path, join(dst, name));
    }
  }
}

function writeOnce(path: string, text: string): void {
  if (text.length < 3) throw new Error(`${ID}: refusing to write an empty ${path}`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.tmp`, text, 'utf-8');
  renameSync(`${path}.tmp`, path);
}

export function createRuntimePackagesUpgrade(probes: RuntimePackagesProbes): OfflineUpgradeModule {
  return {
    id: ID,
    kinds: [{ kind: HOST_DATA_FORMATS.runtimePackages.kind, to: RUNTIME_PACKAGES_UPGRADE_STEPS.root.to }],
    dryRun: async (ctx) => plan(census(ctx, probes)),
    async apply(ctx) {
      const c = census(ctx, probes);
      if (c.blockers.length > 0) throw new Error(`${ID}: ${c.blockers.join('; ')} — ${REMEDY}`);
      const from = join(ctx.appRoot, 'packages');
      if (!existsSync(from)) return;
      const to = runtimePackagesRoot(ctx.home);
      const hostNames = hostDependencyNames();
      // The old record kept no approval time: its last write is the closest one.
      const approvedAt = (c.manifest && existsSync(c.manifest) ? statSync(c.manifest).mtime : new Date()).toISOString();
      mkdirSync(to, { recursive: true, mode: 0o700 });
      writeFileSync(join(to, MARKER), `${ID}\n`, 'utf-8');
      // A resumed run finds some declarers already in the target.
      const derived = new Set([from, to].flatMap((root) => [...derivedPeerNames(root, c.rows.map((r) => r.name), hostNames)]));
      moveNodeModules(join(from, 'node_modules'), join(to, 'node_modules'), hostNames, derived);
      for (const entry of readdirSync(from)) {
        if (entry === 'node_modules' || entry === 'allow-list.json') continue;
        move(join(from, entry), join(to, entry));
      }
      const rows = recordRows(c.rows, approvedAt, (name) => packageContentHash(join(to, 'node_modules', name)));
      // The moved tree holds no peer link (none was moved): nothing is exempt, and a start links them and exempts each by its target.
      const record = serializeInstallRecordFile(
        { version: INSTALL_RECORD_FILE_VERSION, dependenciesHash: dependenciesHashOf(to, rows.map((r) => r.name), new Map()).hash, packages: rows },
        new Set(),
      );
      if (!record.ok || record.text === undefined) {
        throw new Error(`${ID}: the record would break its rules: ${record.ok ? 'no text' : record.problems.map((p) => `${p.name ?? p.index}: ${p.message}`).join('; ')}`);
      }
      writeOnce(installRecordPath(ctx.appRoot), record.text);
      ctx.log(`app/config/packages.lock.json: ${rows.length} runtime package(s), bytes in <home>/packages`);
      const allowList = join(from, 'allow-list.json');
      if (existsSync(allowList)) {
        writeOnce(packageAllowListPath(ctx.appRoot), readFileSync(allowList, 'utf-8'));
        ctx.log('app/config/package-allow-list.json: the allow-list, from app/packages');
      }
      rmSync(from, { recursive: true, force: true });
      rmSync(join(to, MARKER), { force: true });
    },
  };
}

export default createRuntimePackagesUpgrade({
  inContainer: () => existsSync('/.dockerenv'),
  mountinfo: () => readFileSync('/proc/self/mountinfo', 'utf-8'),
}) satisfies OfflineUpgradeModule;
