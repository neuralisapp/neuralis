/**
 * docker-compose.yml emission.
 *
 * Extracted from `setup.mts` (S3): the wizard module exports nothing and runs
 * `main()` at load, so the compose emitter — whose network topology and
 * secret-interpolation rules are pinned by tests — has to live outside it,
 * same as the `.env` read-back rules in `envFile.mts` (F3 INC-S1).
 *
 * The compose file is a setup artifact (machine-specific topology), not a
 * tracked product file — same family as .env and platform.json. The generator
 * emits CONCRETE values (UID/GID, ports, URLs) instead of ${VAR:-default}
 * interpolations; the .env values are setup INPUTS, baked in at generation
 * time. The deliberate interpolation is QDRANT_API_KEY, which must stay in
 * .env (the compose file must never carry a secret; the session secret is a
 * file in the bound data home, never an env value), and —
 * on the monorepo channel only — the two cosmetic build args NEURALIS_VERSION /
 * NEURALIS_REVISION, which `pnpm neuralis:rebuild` sets per build (a value
 * baked here would name the commit setup ran on, not the one being built).
 * Lifecycle rule: this base file is regenerable/disposable on update; the
 * machine-local docker-compose.override.yml (pnpm neuralis:mount) survives
 * updates. See docs/architect/setup-and-update.md.
 */

import { createHash } from 'node:crypto';
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { rename, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { parseInstallRecordFile, serializeInstallRecordFile, type InstallRecord, type InstallState } from '@neuralis/package-system/contracts';
import { IMAGE_DATA_HOME, installRecordPath, pluginCacheDir, pluginCacheLeaf, pluginCacheRoot, privateScopeRecordPath } from '@neuralis/package-system/paths';
import { BURN_FILE, feedPrivateScopeRecord, isLocalSourceSpec, PRIVATE_SCOPES_FILE, treeInstallScripts, npmrcProblems, readTarballManifest, sha256Text, treeContentHash, unpackTarball } from '../build/build-workspace.mjs';
import { spell } from '../cli/spelling.mts';
import { CLOUDFLARED_IMAGE, tunnelDir } from './cloudflaredVersion.mts';
import { OLLAMA_DEFAULT_PORT, OLLAMA_IMAGE } from './ollamaVersion.mts';

export type ComposeEmitInput = {
  /** Compose project name — prefixes volumes, networks and container names. */
  composeProject: string;
  uid: number;
  gid: number;
  /** GID owning /var/run/docker.sock, or null → group_add omitted. */
  dockerGid: number | null;
  appPort: number;
  mcpPort: number;
  /** Host-published MCP Apps sandbox-origin port (same container port as the
   *  app — a SECOND published port = a distinct browser origin for the
   *  isolated-origin MCP Apps iframe; MCP1-C). */
  sandboxPort: number;
  brainInfraMode: 'local' | 'inmemory';
  qdrantMode: 'docker' | 'binary' | 'external' | 'skip';
  /** Host-side Qdrant URL (used for binary/external modes). */
  qdrantUrl: string;
  /** Docker mode: the host loopback port Qdrant is published on (`.env` `NEURALIS_QDRANT_PORT`); the container side stays 6333. */
  qdrantPort: number;
  /**
   * Docker mode: the digest-pinned image of the version this install's storage
   * is ON (`qdrantImageRef(state.version)`, `setup/qdrantVersion.mts`) — never
   * the newest pin, which would start a newer engine on older storage. Only
   * `pnpm neuralis:qdrant-upgrade` advances that state. `null` outside docker
   * mode; docker mode without it is refused, never defaulted.
   */
  qdrantImage: string | null;
  /**
   * Qdrant web dashboard (static SPA at /dashboard). ON by default — the
   * operator flips it via the `.env` `QDRANT_DASHBOARD=off` switch, then
   * `pnpm neuralis:setup --compose-only` + `docker compose up -d`. When off,
   * the qdrant service gets QDRANT__SERVICE__ENABLE_STATIC_CONTENT=false.
   */
  qdrantDashboard: boolean;
  /**
   * Publish the Codex OAuth loopback on the HOST's `127.0.0.1:1455` — operator opt-in
   * `NEURALIS_CODEX_LOOPBACK=on` (the full setup asks it on Docker; `--compose-only`
   * reads `.env`), default off. Docker holds that host port for as long as the stack runs, and `up` fails while another
   * process holds it, so a server install (browser elsewhere) never pays that.
   */
  codexLoopbackPublish: boolean;
  /** Emit the compose-managed ollama service (user picked it during setup). */
  composeOllama: boolean;
  /** Emit the `cloudflared` service (`.env NEURALIS_TUNNEL=cloudflare`, written by `neuralis tunnel on`). */
  tunnel: boolean;
  /** Concrete host ~/.neuralis root — the two binds + NEURALIS_HOST_HOME. */
  neuralisHome: string;
  machine: {
    image: string;
    screen: string;
    sidecarPort: number;
    cdpPort: number;
    seccompUnconfined: boolean;
    dockerSocket: string;
  };
  /** Monorepo dev (workspace detected) → build: block; otherwise image:. */
  monorepo: boolean;
  /**
   * The image channels' exact `neuralisapp/neuralis` tag — install state read
   * from `.env NEURALIS_IMAGE_TAG` (`resolveImageTag`, `setup/envFile.mts`).
   * Ignored on the monorepo channel, which builds; required on every other one.
   */
  imageTag: string | null;
  /**
   * What a build is handed beside its context (`resolveBuildInputs`): the burn
   * (the install record's pinned packages, `planBurn`), the build-state folder
   * (the private-scope record) and the operator's `.npmrc` as a BuildKit
   * secret — a path, never its content. On an image channel they feed the
   * derived image only.
   */
  build: BuildInputs;
  /**
   * The npm install folder's derived image (`planOperatorImage`): the burn over
   * `neuralisapp/neuralis:<imageTag>`, built from a generated context beside
   * this file. `null` — nothing to burn, or not an install folder — keeps the
   * plain `image:` line.
   */
  operatorImage: OperatorImage | null;
};

export type BuildInputs = {
  burn: BurnPlan;
  buildLockDir: string | null;
  npmrcFile: string | null;
};

/** The record states whose rows the image carries (or is asked to): a registry row in one of them is burned by its pin. */
export const IMAGE_ROW_STATES: ReadonlySet<InstallState> = new Set<InstallState>(['image', 'image-stale', 'image-pending']);

/** Why a code row stays out of the image. */
const LEFT_OUT: Partial<Record<InstallState, string>> = {
  'image-removed': 'removed — this rebuild leaves it out of the image',
  refused: 'refused',
};

/**
 * What `neuralis rebuild` burns into this machine's image, read from the
 * install record (`<home>/app/config/packages.lock.json`) — only what cannot
 * run from its own store folder (`<home>/packages/cache/<dir>`), which is
 * every other code row:
 *
 * - an ENTERPRISE row (a line the operator's `package.json` held, taken over
 *   into the record — `approvedBy: 'operator'`) and a PRIVATE-REGISTRY row (a
 *   registry ask while a private scope is recorded, `image-pending`): a
 *   registry row in an image state is burned as its pinned npm line (the build
 *   resolves it with the build's credentials, which a running host never reads);
 *   one with a store folder is burned FROM that folder;
 * - an INSTALL-SCRIPT row: a package whose tree runs an install script (its
 *   bytes, `treeInstallScripts` — the predicate the burn rebuilds by) — a
 *   running host installs with `--ignore-scripts`, so the build runs them,
 *   over the approved tree, from its store folder.
 *
 * The trees go in through ONE read-only context, the store root. Every other
 * row is named with why it stays out; `fromCache` counts the code rows that
 * run from their store folder; declarative rows only counted (they never
 * enter an image).
 */
export type BurnPlan = {
  /** Registry rows: name → the npm line the image installs. */
  dependencies: Readonly<Record<string, string>>;
  /** Registry rows' integrity pins. */
  pins: Readonly<Record<string, string>>;
  /** Tree rows: name → its store folder (`dir`) under the store root. */
  trees: Readonly<Record<string, string>>;
  /** Tree rows' approved content hash. */
  hashes: Readonly<Record<string, string>>;
  /** Why each burned row burns: the three counts the plan prints. */
  counts: Readonly<{ enterprise: number; privateRegistry: number; installScript: number }>;
  skipped: ReadonlyArray<{ name: string; reason: string }>;
  /** Code rows that run from their store folder (not burned). */
  fromCache: number;
  declarative: number;
  /** The store root (`<home>/packages/cache`) when a tree burns. */
  treesDir: string | null;
  /** Where the monorepo build reads `burn.json` (`<home>/build/burn`, the `burn` named context); null on the other channels and with nothing to burn. */
  contextDir: string | null;
};

export const NO_BURN: BurnPlan = { dependencies: {}, pins: {}, trees: {}, hashes: {}, counts: { enterprise: 0, privateRegistry: 0, installScript: 0 }, skipped: [], fromCache: 0, declarative: 0, treesDir: null, contextDir: null };

export const NO_BUILD_INPUTS: BuildInputs = { burn: NO_BURN, buildLockDir: null, npmrcFile: null };

/** The burn plan of `neuralisHome`'s record and every problem that stops it (an unreadable record, an image row with neither a pin nor a tree). */
export function planBurn(neuralisHome: string): { plan: BurnPlan; problems: string[] } {
  const recordPath = installRecordPath(join(neuralisHome, 'app'));
  const parsed = parseInstallRecordFile(existsSync(recordPath) ? readFileSync(recordPath, 'utf-8') : null, new Set());
  if (!parsed.ok) {
    return { plan: NO_BURN, problems: parsed.problems.map((p) => `${recordPath} · ${p.name ?? `row ${p.index}`}: ${p.message}`) };
  }
  const dependencies: Record<string, string> = {};
  const pins: Record<string, string> = {};
  const trees: Record<string, string> = {};
  const hashes: Record<string, string> = {};
  const counts = { enterprise: 0, privateRegistry: 0, installScript: 0 };
  const skipped: Array<{ name: string; reason: string }> = [];
  const problems: string[] = [];
  let declarative = 0;
  let fromCache = 0;
  for (const row of [...parsed.file.packages].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (row.kind !== 'code') {
      declarative += 1;
      continue;
    }
    // An image is every project's: only a row for the whole platform may enter it (fail-closed on a scope or a `for`).
    if (row.scope.level !== 'platform' || row.for !== undefined) {
      skipped.push({ name: row.name, reason: 'not for the whole platform — an image serves every project, so it runs only from its store folder' });
      continue;
    }
    const left = LEFT_OUT[row.state];
    if (left !== undefined) {
      skipped.push({ name: row.name, reason: row.state === 'refused' && row.reason ? `refused: ${row.reason}` : left });
      continue;
    }
    const tree = row.dir ? pluginCacheDir(neuralisHome, row.dir) : null;
    const hasTree = tree !== null && existsSync(join(tree, 'package.json'));
    const imageRow = IMAGE_ROW_STATES.has(row.state);
    const scripted = hasTree && treeInstallScripts(tree).length > 0;
    if (!imageRow && !scripted) {
      fromCache += 1;
      continue;
    }
    if (hasTree && row.contentHash) {
      trees[row.name] = row.dir!;
      hashes[row.name] = row.contentHash;
    } else if (row.source.source === 'npm' && imageRow) {
      dependencies[row.name] = row.pin?.version ?? row.source.version ?? 'latest';
      if (row.pin?.integrity) pins[row.name] = row.pin.integrity;
    } else {
      problems.push(`${row.name}: ${row.state}, but neither a registry pin nor its stored tree (${row.dir ? `packages/cache/${row.dir}` : 'no store folder'}) — reinstall it while the host runs (\`neuralis package update ${row.name}\`), or remove it`);
      continue;
    }
    if (row.approvedBy === 'operator') counts.enterprise += 1;
    else if (imageRow && row.source.source === 'npm') counts.privateRegistry += 1;
    else counts.installScript += 1;
  }
  return {
    plan: { dependencies, pins, trees, hashes, counts, skipped, fromCache, declarative, treesDir: Object.keys(trees).length > 0 ? pluginCacheRoot(neuralisHome) : null, contextDir: null },
    problems,
  };
}

/** The plan as the operator reads it, one line: why each burned package burns, and how many run from their store folder. */
export function burnSummary(plan: BurnPlan): string {
  const n = (count: number, word: string): string => `${count} ${word}${count === 1 ? '' : 's'}`;
  return `burn: ${n(plan.counts.enterprise, 'enterprise package')} (neuralis/package.json), ${plan.counts.privateRegistry} private-registry, ${plan.counts.installScript} install-script · ${n(plan.fromCache, 'package')} run from packages/cache (not burned)`;
}

/** The file the burn reads from its context: `burn.json`. */
export function burnContextFiles(plan: BurnPlan): Record<string, string> {
  return { [BURN_FILE]: `${JSON.stringify({ dependencies: plan.dependencies, pins: plan.pins, trees: plan.trees, hashes: plan.hashes, skipped: plan.skipped }, null, 2)}\n` };
}

/** Whether the plan installs anything — the one predicate the channels share. */
export function burnsAnything(plan: BurnPlan): boolean {
  return Object.keys(plan.dependencies).length > 0 || Object.keys(plan.trees).length > 0;
}

/**
 * The burn's own layer, shared by the monorepo Dockerfile's `burned` stage and
 * an npm install folder's generated Dockerfile (a drift test holds the
 * Dockerfile to it): the native build tools only when a package may run an
 * install script (`burnNeedsBuildTools`), requested with `--upgrade` so a
 * runner layer built against an older Alpine index takes the index's matching
 * python3 instead of a new sub-package over its files (the runner keeps
 * python3 and make in its world, so `apk del` leaves them), the burn, then the
 * UI-compatibility and admission checks over the whole set — the burned
 * packages judged as a registry package is (named and refused, never a failed
 * build). Every input is a read-only BIND mount of a stage of its name
 * (`burnhelper` the build helper, `burn`, `trees` the store root, `buildlock`), never a
 * COPY, so no layer of the image carries them; the `.npmrc` is a BuildKit
 * secret.
 */
export const BURN_RUN_LINES: readonly string[] = [
  'RUN --mount=type=secret,id=npmrc,target=/root/.npmrc,required=false \\',
  '    --mount=type=bind,from=burnhelper,target=/tmp/operator/helper \\',
  '    --mount=type=bind,from=burn,target=/tmp/operator/burn \\',
  '    --mount=type=bind,from=trees,target=/tmp/operator/trees \\',
  '    --mount=type=bind,from=buildlock,target=/tmp/operator/buildlock \\',
  '    tools=$(node /tmp/operator/helper/build-workspace.mjs build-tools /tmp/operator/burn) && \\',
  '    if [ "$tools" = yes ]; then apk add --no-cache --upgrade --virtual .operator-build python3 make g++; fi && \\',
  '    node /tmp/operator/helper/build-workspace.mjs operator-install /tmp/operator/burn /neuralis /root/.npmrc /tmp/operator/trees /tmp/operator/buildlock && \\',
  '    node /tmp/operator/helper/build-workspace.mjs ui-compat /neuralis /neuralis/node_modules/@neuralis/package-system /neuralis/_runtime/build/ui-compat.json && \\',
  '    node /tmp/operator/helper/build-workspace.mjs validate /neuralis /neuralis/node_modules/@neuralis/package-system /neuralis/package.json - /neuralis/_runtime/build/validate.json /tmp/operator/burn/burn.json && \\',
  '    if [ "$tools" = yes ]; then apk del .operator-build; fi && rm -rf /root/.npm /root/.cache',
];

/**
 * The build inputs of THIS machine, derived and checked before a compose file
 * is written: the burn (`planBurn`; on the monorepo channel its files go to
 * `<neuralisHome>/build/burn`), the private-scope record in
 * `<neuralisHome>/build/` (fed HERE from the `.npmrc`, and from the build lock
 * an older release kept there; the folder is handed to the build whenever it
 * holds one), and `.env NEURALIS_BUILD_NPMRC`. On the monorepo channel a
 * `file:`/`link:` line in the host manifest is refused by name: the image build
 * builds no folder or tarball from package.json — `neuralis package install`
 * installs one. Throws, naming every problem, so a rebuild stops before Docker
 * instead of failing minutes into the build.
 */
export function resolveBuildInputs(params: {
  hostDir: string;
  neuralisHome: string;
  npmrcPath: string | undefined;
  monorepo: boolean;
}): BuildInputs {
  const errors: string[] = [];
  if (params.monorepo) {
    const hostManifest = JSON.parse(readFileSync(join(params.hostDir, 'package.json'), 'utf-8')) as { dependencies?: Record<string, unknown> };
    for (const [name, spec] of Object.entries(hostManifest.dependencies ?? {})) {
      if (isLocalSourceSpec(spec)) {
        errors.push(`${name} (${String(spec)}) is a local package line in package.json — the image build builds no folder or tarball from it: delete the line, then \`neuralis package install ${String(spec).replace(/^(file|link):/, '')}\` while the host runs`);
      }
    }
  }
  const burned = planBurn(params.neuralisHome);
  errors.push(...burned.problems);
  const burn: BurnPlan = params.monorepo && burnsAnything(burned.plan) ? { ...burned.plan, contextDir: join(params.neuralisHome, 'build', 'burn') } : burned.plan;

  let npmrcFile: string | null = null;
  let npmrcText = '';
  const npmrc = params.npmrcPath?.trim();
  if (npmrc) {
    if (!existsSync(npmrc) || !statSync(npmrc).isFile()) {
      errors.push(`.env NEURALIS_BUILD_NPMRC=${npmrc} — no such file`);
    } else {
      npmrcText = readFileSync(npmrc, 'utf-8');
      const problems = npmrcProblems(npmrcText);
      errors.push(...problems.map((p) => `.env NEURALIS_BUILD_NPMRC (${npmrc}) ${p}`));
      npmrcFile = npmrc;
    }
  }

  const lockDir = join(params.neuralisHome, 'build');
  const keptLock = join(lockDir, 'pnpm-lock.yaml');
  // The record lives in `app/config` (the running host reads it there); the build reads the ONE
  // file's copy in `build/` — `app/config` is never a build context.
  const record = privateScopeRecordPath(join(params.neuralisHome, 'app'));
  const buildCopy = join(lockDir, PRIVATE_SCOPES_FILE);
  let recordedScopes = 0;
  if (!existsSync(record) && existsSync(buildCopy)) {
    errors.push(`the private-scope record is still at ${buildCopy} only — \`${spell('upgrade --apply')}\` moves it to ${record}; or delete it if no scope of this machine is private any more`);
  } else {
    try {
      const lockTexts = existsSync(keptLock) ? [readFileSync(keptLock, 'utf-8')] : [];
      recordedScopes = feedPrivateScopeRecord(dirname(record), { npmrcText, lockTexts }).size;
      if (recordedScopes > 0) {
        const text = readFileSync(record, 'utf-8');
        if (!existsSync(buildCopy) || readFileSync(buildCopy, 'utf-8') !== text) {
          mkdirSync(lockDir, { recursive: true });
          writeFileSync(`${buildCopy}.tmp`, text);
          renameSync(`${buildCopy}.tmp`, buildCopy);
        }
      }
    } catch (err) {
      errors.push(`the private-scope record: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (errors.length > 0) {
    throw new Error(`the build inputs are not usable:\n${errors.map((e) => `  - ${e}`).join('\n')}`);
  }
  return { burn, buildLockDir: recordedScopes > 0 ? lockDir : null, npmrcFile };
}

/**
 * The community-edition image at one exact tag. The org segment is `neuralisapp` —
 * OUR Docker Hub namespace. Never emit a bare `neuralis/…` form here: that
 * namespace is foreign, so a generated compose file naming it would pull whatever
 * an unrelated account publishes under it. Never a moving tag either: the tag is
 * the release this install runs, and only `neuralis:update` (or the operator's
 * `.env` edit) moves it.
 */
export function communityImage(tag: string): string {
  return `neuralisapp/neuralis:${tag}`;
}

/** The derived image's generated build context, beside docker-compose.yml. */
export const OPERATOR_IMAGE_DIR = 'operator-image';

/**
 * The dependency lines of an npm install folder's `package.json` but `neuralis`
 * itself (`{}` when it has none) — the operator lines a release before the
 * install record wrote, taken over by `takeOverOperatorLines` — or `null` when
 * the manifest is no install folder (the host package itself: the monorepo
 * member, a public clone, the image's own `/neuralis`).
 */
export function operatorDependencies(manifest: unknown): Record<string, string> | null {
  const m = manifest as { name?: unknown; dependencies?: Record<string, unknown> } | null;
  const deps = m?.dependencies;
  if (!deps || typeof deps.neuralis !== 'string' || m?.name === 'neuralis') return null;
  return Object.fromEntries(
    Object.entries(deps)
      .filter((entry): entry is [string, string] => entry[0] !== 'neuralis' && typeof entry[1] === 'string')
      .sort(([a], [b]) => a.localeCompare(b)),
  );
}

/** The copy of an install folder's `package.json` the take-over makes before it changes a line — the way back. */
export const PRE_RECORD_MANIFEST = 'package.json.pre-0.4.3';

const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export type TakeOver = {
  /** Lines moved into the install record and removed from package.json. */
  taken: Array<{ name: string; line: string; state: InstallState }>;
  /** Lines left where they are, each with the step that moves it. */
  kept: Array<{ name: string; line: string; why: string }>;
  /** The copy made first (null when nothing changed). */
  backup: string | null;
};

/**
 * The take-over of an npm install folder's operator lines (written by a release
 * before the install record) into `<home>/app/config/packages.lock.json`, run by
 * `setup --compose-only` once no offline upgrade is pending (the record's own
 * upgrade writes the file first). Per line: a registry version becomes an
 * `image-pending` row (`approvedBy: 'operator'`, origin `npm`); a `.tgz` is unpacked
 * into its store folder `<home>/packages/cache/local/<name>/<version>`, pinned by
 * its sha512 integrity and recorded `image-stale` (burned from that folder — the
 * next `neuralis rebuild` installs its dependencies there); a folder
 * stays, named, because it becomes a development copy only through `neuralis
 * package install <folder>`. Before the first change `package.json` is copied
 * to `package.json.pre-0.4.3`; the record is written before a line is removed,
 * and a name the record already holds only loses its line, so a second run
 * changes nothing; a record the running host wrote since the read
 * (`replaceRecordIfUnchanged`) leaves every line where it is, named. The
 * default role grants the old command recorded stay.
 */
export function takeOverOperatorLines(p: { installDir: string; neuralisHome: string; now?: Date }): TakeOver {
  const manifestPath = join(p.installDir, 'package.json');
  const text = readFileSync(manifestPath, 'utf-8');
  const deps = operatorDependencies(JSON.parse(text) as unknown) ?? {};
  const out: TakeOver = { taken: [], kept: [], backup: null };
  if (Object.keys(deps).length === 0) return out;
  const recordPath = installRecordPath(join(p.neuralisHome, 'app'));
  const recordText = existsSync(recordPath) ? readFileSync(recordPath, 'utf-8') : null;
  const parsed = parseInstallRecordFile(recordText, new Set());
  if (!parsed.ok) {
    for (const [name, line] of Object.entries(deps)) out.kept.push({ name, line, why: `the install record is unreadable (${parsed.problems.map((x) => x.message).join('; ')})` });
    return out;
  }
  const held = new Set(parsed.file.packages.map((r) => r.name));
  const approvedAt = (p.now ?? new Date()).toISOString();
  const rows: InstallRecord[] = [];
  for (const [name, line] of Object.entries(deps)) {
    const path = line.replace(/^(file|link):/, '');
    if (!isLocalSourceSpec(line)) {
      if (!held.has(name)) {
        rows.push({
          name, kind: 'code', scope: { level: 'platform' }, source: { source: 'npm', package: name, version: line },
          ...(EXACT_VERSION.test(line) ? { pin: { version: line } } : {}), state: 'image-pending', origin: 'npm', approvedAt, approvedBy: 'operator',
        });
      }
      out.taken.push({ name, line, state: 'image-pending' });
      continue;
    }
    if (!path.endsWith('.tgz')) {
      out.kept.push({ name, line, why: `a folder is no pinned package — after the update: \`neuralis package install ${path}\` (a development copy the host serves), then delete this line` });
      continue;
    }
    if (held.has(name)) {
      out.taken.push({ name, line, state: 'image-stale' });
      continue;
    }
    const tgz = isAbsolute(path) ? path : resolve(p.installDir, path);
    const manifest = existsSync(tgz) ? (readTarballManifest(tgz) as { name?: unknown; version?: unknown } | null) : null;
    if (!manifest || manifest.name !== name || typeof manifest.version !== 'string') {
      out.kept.push({ name, line, why: `${tgz} is no readable packed ${name} — after the update: \`neuralis package install <a .tgz of ${name}>\`, then delete this line` });
      continue;
    }
    const filename = `${name.replace(/^@/, '').replace('/', '-')}-${manifest.version}.tgz`;
    const bytes = readFileSync(tgz);
    const unpacked = unpackTarball(tgz, join(tmpdir(), 'neuralis-take-over'));
    let contentHash: string;
    let dir: string;
    try {
      contentHash = treeContentHash(unpacked.root);
      dir = pluginCacheLeaf('local', name, manifest.version);
      const target = pluginCacheDir(p.neuralisHome, dir);
      if (existsSync(target) && treeContentHash(target) !== contentHash) {
        out.kept.push({ name, line, why: `${target} already holds other bytes — remove that folder or the line, then \`neuralis package install ${tgz}\`` });
        continue;
      }
      if (!existsSync(target)) {
        mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
        cpSync(unpacked.root, target, { recursive: true, verbatimSymlinks: true });
      }
    } finally {
      unpacked.cleanup();
    }
    rows.push({
      name, kind: 'code', scope: { level: 'platform' }, source: { source: 'upload', filename }, origin: 'local', dir,
      pin: { integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`, version: manifest.version },
      contentHash, state: 'image-stale', approvedAt, approvedBy: 'operator',
    });
    out.taken.push({ name, line, state: 'image-stale' });
  }
  if (out.taken.length === 0) return out;

  if (rows.length > 0) {
    const written = serializeInstallRecordFile({ ...parsed.file, packages: [...parsed.file.packages, ...rows] }, new Set());
    if (!written.ok || written.text === undefined) {
      const why = written.ok ? 'no text' : written.problems.map((x) => `${x.name ?? x.index}: ${x.message}`).join('; ');
      throw new Error(`the install record would break its rules: ${why} — nothing was taken over`);
    }
    if (!replaceRecordIfUnchanged(recordPath, recordText, written.text)) {
      for (const { name, line } of out.taken) out.kept.push({ name, line, why: RECORD_CHANGED });
      out.taken = [];
      return out;
    }
  }
  const backup = join(p.installDir, PRE_RECORD_MANIFEST);
  if (!existsSync(backup)) copyFileSync(manifestPath, backup);
  out.backup = backup;
  let next = text;
  for (const { name, line } of out.taken) {
    const pattern = new RegExp(`^[ \\t]*${escapeRegExp(JSON.stringify(name))}[ \\t]*:[ \\t]*${escapeRegExp(JSON.stringify(line))}[ \\t]*,?[ \\t]*\\r?\\n`, 'm');
    next = next.replace(pattern, '');
  }
  next = next.replace(/,(\s*\n[ \t]*\})/g, '$1');
  const left = operatorDependencies(JSON.parse(next) as unknown) ?? {};
  const expected = Object.keys(deps).filter((n) => !out.taken.some((t) => t.name === n));
  if (Object.keys(left).sort().join('\0') !== expected.sort().join('\0')) {
    throw new Error(`package.json could not be rewritten line by line (expected ${expected.join(', ') || 'no'} operator line(s) to stay) — it is unchanged; ${backup} is the copy`);
  }
  replaceFile(manifestPath, next);
  return out;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Why a script's record write stood down: the running host wrote the record between the read and the write. */
export const RECORD_CHANGED = 'the install record changed while this command read it (the running host approved or removed a package) — nothing was written over it; run the command again';

/**
 * The install record written by a host script, which shares no lock with the
 * running host (its writes ride an in-process chain, `platformPackages.ts`
 * `serial`): the text is staged, the record re-read right before the rename,
 * and a record that is no longer `readText` (null = absent) is left as it is —
 * false. The window left is the one between that re-read and the rename.
 */
export function replaceRecordIfUnchanged(path: string, readText: string | null, text: string): boolean {
  if (text.length < 3) throw new Error(`refusing to write an empty ${path}`);
  mkdirSync(dirname(path), { recursive: true });
  const staged = join(dirname(path), `.${basename(path)}.tmp`);
  writeFileSync(staged, text, 'utf-8');
  const now = existsSync(path) ? readFileSync(path, 'utf-8') : null;
  if (now !== readText) {
    rmSync(staged, { force: true });
    return false;
  }
  renameSync(staged, path);
  return true;
}

/** Write through a sibling temp file and a rename: a reader never sees half a file. */
function replaceFile(path: string, text: string): void {
  if (text.length < 3) throw new Error(`refusing to write an empty ${path}`);
  mkdirSync(dirname(path), { recursive: true });
  const staged = join(dirname(path), `.${basename(path)}.tmp`);
  writeFileSync(staged, text, 'utf-8');
  renameSync(staged, path);
}

export type OperatorImage = {
  /**
   * `neuralis-<project>:<release tag>-<hash of the context>` — a new burn set
   * or release is a new name, so a stale derived image is visibly stale in
   * `docker images`, and an unchanged one builds from cache.
   */
  name: string;
  /** The generated build context directory. */
  contextDir: string;
  /** Its files, name → text: the Dockerfile, `burn.json`, the npm lock, the build helper. */
  files: Readonly<Record<string, string>>;
};

/**
 * The derived image of an npm install folder: the release image this install
 * runs, plus the burn (`build.burn`) — nothing else. The Dockerfile names the
 * `trees` (the store root) and private-scope-record stages (named contexts) and runs the
 * shared burn layer (`BURN_RUN_LINES`). `null` when there is nothing to burn:
 * then the install runs the release image as it is.
 */
export function planOperatorImage(p: {
  contextDir: string;
  composeProject: string;
  imageTag: string;
  build: BuildInputs;
  /** `scripts/build/build-workspace.mjs` of the installed host package — copied, never generated; read only when there is an image to build. */
  readBuildHelper: () => string;
}): OperatorImage | null {
  if (!burnsAnything(p.build.burn)) return null;
  const context = burnContextFiles(p.build.burn);
  const dockerfile = [
    '# syntax=docker/dockerfile:1',
    '# GENERATED by `neuralis setup --compose-only` — do not hand-edit; `neuralis rebuild`',
    '# regenerates and builds it. The release image this install runs, plus the pinned',
    "# packages of the install record (burn.json), installed by the build helper's",
    '# operator-install into /neuralis/_operator and linked into /neuralis/node_modules.',
    '# Its inputs are bind-mounted into the one RUN from the stages below, never copied.',
    `FROM ${communityImage(p.imageTag)} AS release`,
    'FROM scratch AS trees',
    'FROM scratch AS buildlock',
    'FROM scratch AS burn',
    `COPY ${Object.keys(context).join(' ')} /`,
    'FROM scratch AS burnhelper',
    'COPY build-workspace.mjs /',
    'FROM release',
    'USER root',
    ...BURN_RUN_LINES,
    'USER nextjs',
    '',
  ].join('\n');
  const files = { Dockerfile: dockerfile, ...context, 'build-workspace.mjs': p.readBuildHelper() };
  const hash = sha256Text(Object.entries(files).map(([name, text]) => `${name}\0${text}`).join('\0')).slice(0, 12);
  return { name: `neuralis-${p.composeProject}:${p.imageTag}-${hash}`, contextDir: p.contextDir, files };
}

/**
 * Rewrites a loopback URL into a form the neuralis container can reach when
 * running in docker. Setup runs from the host shell where `127.0.0.1` points
 * at the host itself; inside the container the same literal points at the
 * container's own loopback. `host.docker.internal` is the bridge — paired
 * with `extra_hosts: host.docker.internal:host-gateway` in docker-compose.
 *
 * Leaves external hosts, already-host.docker.internal URLs, and compose
 * service names untouched.
 */
export function hostReachableUrl(url: string, mode: 'native' | 'docker'): string {
  if (mode === 'native' || !url) return url;
  // Cheap literal swap — preserves the caller's path + trailing-slash shape.
  return url
    .replace(/^(https?:\/\/)127\.0\.0\.1(?=[:/]|$)/i, '$1host.docker.internal')
    .replace(/^(https?:\/\/)localhost(?=[:/]|$)/i, '$1host.docker.internal');
}

/**
 * A build block's inputs: the burn's folders and the build-state folder, each
 * overriding the Dockerfile stage of its name, and the `.npmrc` secret —
 * shared by the monorepo build and the derived image.
 */
function buildInputLines(build: BuildInputs): string[] {
  const lines: string[] = [];
  const contexts = [
    ...(build.burn.contextDir ? [['burn', build.burn.contextDir, 'burn.json'] as const] : []),
    ...(build.burn.treesDir ? [['trees', build.burn.treesDir, 'the stored trees the burn installs'] as const] : []),
    ...(build.buildLockDir ? [['buildlock', build.buildLockDir, 'the private-scope record'] as const] : []),
  ];
  if (contexts.length > 0) {
    lines.push(
      '      # The burn (the install record\'s pinned packages) and the build-state',
      '      # folder, each overriding the Dockerfile stage of its name.',
      '      additional_contexts:',
      ...contexts.map(([key, dir, what]) => `        ${key}: ${JSON.stringify(dir)} # ${what}`),
    );
  }
  if (build.npmrcFile) {
    lines.push(
      '      # The private-registry .npmrc, mounted for the install steps only —',
      '      # a BuildKit secret, never a layer (.env NEURALIS_BUILD_NPMRC).',
      '      secrets:',
      '        - npmrc',
      '      # A registry on THIS machine is reached from the build the way the app',
      '      # reaches host services: http://host.docker.internal:<port> in the .npmrc.',
      '      extra_hosts:',
      '        - "host.docker.internal:host-gateway"',
    );
  }
  return lines;
}

/**
 * The `qdrant` service of a generated compose file: the recorded image,
 * loopback-published on `port`, the named `qdrant-data` volume (never a bind
 * mount), its own network, the key interpolated from `.env`. The full stack
 * (`buildComposeContent`) and the desktop app's own Qdrant
 * (`buildDesktopCompanionCompose`) both emit it.
 */
export function qdrantServiceLines(q: { image: string; port: number; dashboard: boolean }): string[] {
  const lines: string[] = [
    '  # ── Qdrant (Vector DB — the core knowledge store) ────────────',
    '  # The image is the version the storage of THIS install is on, digest-',
    '  # pinned (recorded in <NEURALIS_HOME>/qdrant-version.json). Qdrant',
    '  # storage is forward-only and upgrades one minor at a time, so never',
    '  # edit this line: `neuralis qdrant-upgrade` walks every minor with',
    '  # a cold backup and a rollback, then regenerates this file.',
    '  # Recovery is that backup, never `down -v` (that deletes the',
    '  # qdrant-data volume and every embedding with it — re-embedding is the',
    '  # only way back, and it costs real provider spend).',
    '  qdrant:',
    `    image: ${q.image}`,
    '    ports:',
    `      - "127.0.0.1:${q.port}:6333"`,
    '    volumes:',
    '      - qdrant-data:/qdrant/storage',
    '      # Snapshots outside the container layer, so one survives a recreate.',
    '      - qdrant-snapshots:/qdrant/snapshots',
    '    # Own network only: the app reaches Qdrant over the qdrant network;',
    '    # webtop/sidecar containers (on the default network) cannot.',
    '    networks:',
    '      - qdrant',
    '    environment:',
    '      # Keep Qdrant own INFO, but silence the per-request actix access-log',
    '      # spam (every upsert/scroll/delete logged identically). The meaningful,',
    '      # uri-aware op log lives host-side (BRAIN_VECTOR_LOG_CONSOLE).',
    '      - QDRANT__LOG_LEVEL=info,actix_web::middleware::logger=warn',
    '      # Server-side API key: EVERY request must carry it (only /healthz,',
    '      # /readyz, /livez, / and the dashboard statics are exempt upstream).',
    '      # The value stays in .env — the compose file never carries a secret.',
    '      - QDRANT__SERVICE__API_KEY=${QDRANT_API_KEY:?Run neuralis setup (the key lives in .env)}',
    '      # On-prem: no phone-home. Qdrant reports anonymous usage upstream',
    '      # unless told not to.',
    '      - QDRANT__TELEMETRY_DISABLED=true',
  ];
  if (!q.dashboard) {
    lines.push(
      '      # Operator switch: .env QDRANT_DASHBOARD=off disables the static',
      '      # web UI entirely (the API is unaffected).',
      '      - QDRANT__SERVICE__ENABLE_STATIC_CONTENT=false',
    );
  }
  lines.push(
    '    healthcheck:',
    `      test: ["CMD-SHELL", "bash -c 'echo > /dev/tcp/localhost/6333'"]`,
    '      interval: 10s',
    '      timeout: 5s',
    '      retries: 5',
    '      start_period: 15s',
    '    logging:',
    '      driver: json-file',
    '      options:',
    '        max-size: "10m"',
    '        max-file: "3"',
    '    restart: unless-stopped',
    '    labels:',
    '      neuralis.kind: "vectorstore"',
  );
  return lines;
}

/**
 * The `ollama` service of a generated compose file: the pinned image,
 * published on the HOST's loopback only (Ollama has no authentication, so a
 * LAN switch or a tunnel never moves it), its models in the named
 * `ollama-data` volume. The full stack (`buildComposeContent`, reached from the
 * app at `http://ollama:11434`) and the desktop app's own companions
 * (`buildDesktopCompanionCompose`, on `hostPort`) both emit it.
 */
export function ollamaServiceLines(hostPort: number): string[] {
  return [
    '  # ── Ollama (local embeddings / local LLM) — loopback only, no auth ──',
    '  ollama:',
    `    image: ${OLLAMA_IMAGE}`,
    '    ports:',
    `      - "127.0.0.1:${hostPort}:11434"`,
    '    volumes:',
    '      - ollama-data:/root/.ollama',
    '    environment:',
    '      - OLLAMA_MAX_LOADED_MODELS=1',
    '      - OLLAMA_KEEP_ALIVE=5m',
    '    # Soft limit: guaranteed 2g, may grow while the host has free memory;',
    '    # hard cap at 6g so a large model can never starve the rest of the VM.',
    '    mem_reservation: 2g',
    '    mem_limit: 6g',
    '    restart: unless-stopped',
    '    labels:',
    '      neuralis.kind: "embeddings"',
  ];
}

/**
 * The desktop app's own companions (`setup --native`): its Qdrant
 * (`QDRANT_MODE=docker` — the same `qdrant` service and named volumes as the
 * full stack) and/or its Ollama (`OLLAMA_MODE=docker`), no app service. It is
 * `docker-compose.yml` beside the native `.env` in `<home>/app/config`, so
 * Compose reads `QDRANT_API_KEY` from that `.env` and every operator command
 * runs it the one way — in the folder, `-p <project>`, no `-f`. Its header is
 * not the full stack's, so the folder never reads as an image-only install.
 */
export function buildDesktopCompanionCompose(
  input: { project: string; qdrant: { image: string; port: number } | null; ollama: { port: number } | null },
  stamp: { date: string; version: string },
): string {
  if (!input.qdrant && !input.ollama) throw new Error('the desktop app\'s compose file needs at least one companion');
  const volumes = [
    ...(input.qdrant ? ['  qdrant-data:', '    driver: local', '  qdrant-snapshots:', '    driver: local'] : []),
    ...(input.ollama ? ['  ollama-data:', '    driver: local'] : []),
  ];
  return [
    `# The desktop app's companions — written by neuralis setup --native (${stamp.date}, neuralis ${stamp.version}); do not hand-edit.`,
    '# `neuralis up` starts them and stops them again, `neuralis backup` copies the Qdrant volume,',
    '# `neuralis qdrant-upgrade` moves Qdrant to a newer version and rewrites this file. The key lives in .env beside it.',
    `name: ${input.project}`,
    '',
    'services:',
    ...(input.qdrant ? qdrantServiceLines({ image: input.qdrant.image, port: input.qdrant.port, dashboard: true }) : []),
    ...(input.qdrant && input.ollama ? [''] : []),
    ...(input.ollama ? ollamaServiceLines(input.ollama.port) : []),
    '',
    ...(input.qdrant ? ['networks:', '  qdrant:', '    driver: bridge', ''] : []),
    'volumes:',
    ...volumes,
    '',
  ].join('\n');
}

/** Write `<configDir>/docker-compose.yml` of the desktop app's own companions — the one writer setup and `qdrant-upgrade` share. */
export async function writeDesktopCompanionCompose(
  configDir: string,
  input: { project: string; qdrant: { image: string; port: number } | null; ollama: { port: number } | null },
  stamp: { date: string; version: string },
): Promise<void> {
  const path = join(configDir, 'docker-compose.yml');
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, buildDesktopCompanionCompose(input, stamp), { encoding: 'utf-8', mode: 0o600 });
  await rename(tmp, path);
}

/**
 * The `cloudflared` service of a Docker install with a tunnel (`neuralis tunnel
 * on`, `.env NEURALIS_TUNNEL=cloudflare`): the pinned image in the APP's network
 * namespace (`network_mode: service:neuralis`), so it dials the app on
 * `127.0.0.1` exactly like the desktop app's own connector — one loopback rule
 * for both (a forwarding header takes the "this machine" verdict away). Its
 * folder in the data home (certificate, credentials, `config.yml`) is mounted
 * read-only; nothing in it is a `.env` value.
 */
export function cloudflaredServiceLines(tunnelDirOnHost: string): string[] {
  return [
    '  # ── Cloudflare tunnel (`neuralis tunnel on`) — reachability, never identity ──',
    '  cloudflared:',
    `    image: ${CLOUDFLARED_IMAGE}`,
    '    command: ["tunnel", "--no-autoupdate", "--config", "/etc/cloudflared/config.yml", "run"]',
    '    network_mode: "service:neuralis"',
    '    volumes:',
    `      - ${JSON.stringify(`${tunnelDirOnHost}:/etc/cloudflared:ro`)}`,
    '    depends_on:',
    '      - neuralis',
    '    restart: unless-stopped',
    '    labels:',
    '      neuralis.kind: "tunnel"',
  ];
}

/**
 * The app service's seccomp profile, written beside the compose file: Docker's
 * default profile (pinned moby commit, named in the file's rule comments) plus
 * THREE argument-filtered rules — `unshare(CLONE_NEWUSER|CLONE_NEWNS)` and the two
 * mount flag words the sandbox helper's `--private-tmp` calls — so a confined
 * command can have its level's own `/tmp`. ⛔ Never an unconditional
 * `unshare`/`mount` allow, never `seccomp=unconfined` or `apparmor=unconfined`:
 * the unconditional form hands every confined command namespace-root.
 */
export const SECCOMP_PROFILE_FILE = 'seccomp-private-tmp.json';

export function buildComposeContent(input: ComposeEmitInput, stamp: { date: string; version: string }): string {
  const m = input.machine;
  const lines: string[] = [
    `# GENERATED by neuralis setup (${stamp.date}, neuralis ${stamp.version}) — do not hand-edit.`,
    '# Re-run setup (or `neuralis setup --compose-only`) to regenerate after',
    '# changing .env or topology. Values are emitted concrete on purpose: this file',
    '# is machine-specific and gitignored; .env holds the setup inputs. The kept',
    '# interpolations are QDRANT_API_KEY — a secret that lives in .env, never',
    '# here — and the build args `neuralis rebuild` sets per build.',
    '# Machine-local mounts + the --neuralis overlay live in docker-compose.override.yml',
    '# (written by `neuralis mount`, auto-merged by Compose — survives updates).',
    '',
    '# Explicit project name: the file location is channel-dependent; without this a',
    '# directory move would re-prefix the named volumes and orphan qdrant-data.',
    `name: ${input.composeProject}`,
    '',
    'services:',
    '  # ── App (Next.js — API + UI + embedded brain) ─────────────────',
    '  neuralis:',
  ];

  if (input.monorepo) {
    lines.push(
      '    build:',
      '      context: ..',
      '      dockerfile: neuralis/Dockerfile',
      '      # Version + commit shown in the admin environment table and the image',
      '      # labels. Cosmetic: `neuralis rebuild` sets both per build.',
      '      args:',
      '        NEURALIS_VERSION: ${NEURALIS_VERSION:-0.0.0-dev}',
      '        NEURALIS_REVISION: ${NEURALIS_REVISION:-unknown}',
      // The record's pinned packages over the built image (`neuralis rebuild` burns them).
      ...(input.build.burn.contextDir ? ['      target: burned'] : []),
    );
    lines.push(...buildInputLines(input.build));
  } else {
    if (!input.imageTag) throw new Error('image-channel compose needs the recorded NEURALIS_IMAGE_TAG; none was resolved.');
    if (input.operatorImage) {
      lines.push(
        '    # The install record\'s pinned packages over the release image — the',
        `    # generated ${OPERATOR_IMAGE_DIR}/ context; \`neuralis rebuild\` builds it.`,
        '    build:',
        `      context: ${JSON.stringify(input.operatorImage.contextDir)}`,
        ...buildInputLines(input.build),
        `    image: ${input.operatorImage.name}`,
      );
    } else {
      lines.push(`    image: ${communityImage(input.imageTag)}`);
    }
  }

  lines.push(`    user: "${input.uid}:${input.gid}"`);
  lines.push(
    '    # Docker\'s default seccomp profile + the sandbox helper\'s private-/tmp',
    '    # namespace rule (argument-filtered), written beside this file by setup.',
    '    security_opt:',
    `      - seccomp=./${SECCOMP_PROFILE_FILE}`,
  );

  if (input.dockerGid !== null) {
    lines.push(
      '    # Host docker-group GID as a supplementary group so the non-root app user',
      '    # can access the bind-mounted /var/run/docker.sock (machine-core).',
      '    group_add:',
      `      - "${input.dockerGid}"`,
    );
  } else {
    lines.push(
      '    # /var/run/docker.sock owner GID was not detected on this host — group_add',
      '    # omitted; the machine widget surfaces a clean "docker-missing" error.',
    );
  }

  lines.push(
    '    ports:',
    `      - "${input.appPort}:3100"`,
    `      - "${input.mcpPort}:3101"`,
    '      # MCP Apps sandbox origin (MCP1-C): the SAME app port published a',
    '      # second time — the browser treats hostname:sandboxPort as a distinct',
    '      # origin; the host proxy serves ONLY /mcp-sandbox on it.',
    `      - "${input.sandboxPort}:3100"`,
  );
  if (input.codexLoopbackPublish) {
    lines.push(
      '      # Codex OAuth loopback callback (.env NEURALIS_CODEX_LOOPBACK=on): the',
      '      # IdP redirects the browser to localhost:1455, which on this shape is the',
      '      # HOST loopback. Published there and only there — the listener is',
      '      # pre-auth by construction, so never a LAN bind.',
      '      - "127.0.0.1:1455:1455"',
    );
  }
  lines.push(
    '    # Give the SIGTERM stream-drain time to finalize+persist in-flight agent',
    '    # turns before Compose escalates to SIGKILL on recreate/stop/restart',
    '    # (drain bound is ~25s; headroom on top). Prevents the running turn from',
    '    # vanishing from messages.jsonl on `docker compose up -d --build -V`.',
    '    stop_grace_period: 40s',
    '    # Resolve host-side services (e.g. a native Ollama) from inside the',
    '    # container via host.docker.internal.',
    '    extra_hosts:',
    '      - "host.docker.internal:host-gateway"',
    '    volumes:',
    `      - ${input.neuralisHome}/app:${IMAGE_DATA_HOME}/app`,
    `      - ${input.neuralisHome}/projects:${IMAGE_DATA_HOME}/projects`,
    '      # Checkpoints (the way back one build) and the bytes of the packages installed while the host',
    '      # runs: on the host, never in the writable layer a recreate or `run --rm` discards.',
    `      - ${input.neuralisHome}/checkpoints:${IMAGE_DATA_HOME}/checkpoints`,
    `      - ${input.neuralisHome}/packages:${IMAGE_DATA_HOME}/packages`,
    '      # Each member\'s temp folder per project (`tmp/<project>/<member>`): kept across a recreate.',
    `      - ${input.neuralisHome}/tmp:${IMAGE_DATA_HOME}/tmp`,
    '      # machine-core: host Docker socket so MachineSessionManager can spawn',
    '      # per-user Webtop containers. Remove to disable the machine widget.',
    '      - /var/run/docker.sock:/var/run/docker.sock',
  );

  if (input.qdrantMode === 'docker') {
    lines.push(
      '    # The app spans BOTH networks; Qdrant sits only on its own (see the',
      '    # top-level networks block).',
      '    networks:',
      '      - default',
      '      - qdrant',
    );
  }

  lines.push(
    '    env_file:',
    '      - path: .env',
    '        required: false',
    '    environment:',
    '      - NODE_ENV=production',
    '      - NEURALIS_DOCKER=true',
    // Always explicit, so it overrides the env_file copy: the in-container
    // listener binds 0.0.0.0 only when THIS file publishes 1455 — an `.env`
    // flipped to `on` without the regen must not open it to the compose network.
    `      - NEURALIS_CODEX_LOOPBACK=${input.codexLoopbackPublish ? 'on' : 'off'}`,
    `      - NEURALIS_HOME=${IMAGE_DATA_HOME}`,
    '      # Host-pair root: lets LocalDiskConnector.resolveOsUri translate container',
    '      # paths back to host paths for vectors and UI.',
    `      - NEURALIS_HOST_HOME=${input.neuralisHome}`,
    `      - BRAIN_INFRA_MODE=${input.brainInfraMode}`,
    '      # 1 = colour-coded, uri-aware line per meaningful Qdrant vector op to',
    "      # this container log (writes + searches; scroll suppressed). 'all' adds",
    '      # scroll. Dev affordance; off in prod.',
    '      - BRAIN_VECTOR_LOG_CONSOLE=${BRAIN_VECTOR_LOG_CONSOLE:-0}',
  );

  if (input.qdrantMode === 'docker') {
    lines.push('      - QDRANT_URL=http://qdrant:6333');
  } else if (input.qdrantMode === 'binary' || input.qdrantMode === 'external') {
    lines.push(`      - QDRANT_URL=${hostReachableUrl(input.qdrantUrl || 'http://localhost:6333', 'docker')}`);
  }
  // qdrantMode 'skip' → no QDRANT_URL (BRAIN_INFRA_MODE=inmemory covers it).

  lines.push(
    '      - MCP_HTTP_PORT=3101',
    '      # MCP Apps isolated-origin sandbox port (browser-visible published',
    '      # port). Read by the host proxy (sandbox-origin fence) and the',
    '      # mcp-apps/template route; unset ⇒ the card fails closed (no srcdoc).',
    `      - NEURALIS_MCP_SANDBOX_PORT=${input.sandboxPort}`,
    '      # machine-core (LinuxServer Webtop + KasmVNC + Playwright-over-CDP)',
    `      - NEURALIS_MACHINE_DOCKER_SOCKET=${m.dockerSocket}`,
    `      - NEURALIS_MACHINE_IMAGE=${m.image}`,
    `      - NEURALIS_MACHINE_SCREEN=${m.screen}`,
    `      - NEURALIS_MACHINE_SIDECAR_PORT=${m.sidecarPort}`,
    `      - NEURALIS_MACHINE_CDP_PORT=${m.cdpPort}`,
    `      - NEURALIS_MACHINE_SECCOMP_UNCONFINED=${m.seccompUnconfined}`,
    '      # Deterministic webtop/sidecar network pin: child containers join the',
    '      # compose DEFAULT network by name, never the qdrant one — with two',
    '      # user-defined networks on the app container, first-key detection',
    '      # would be name-luck, not a contract.',
    `      - NEURALIS_MACHINE_SHARED_NETWORK=${input.composeProject}_default`,
  );

  if (input.qdrantMode === 'docker') {
    lines.push(
      '    depends_on:',
      '      qdrant:',
      '        condition: service_healthy',
      '        required: false',
    );
  }

  lines.push(
    '    # Readiness: /api/health is 200 only once the in-process agent-core',
    '    # bootstrap completes — not merely when the HTTP server binds — and while',
    '    # the host serves (a package reporting degraded included). wget, not',
    '    # a node process: one small fork per probe.',
    '    healthcheck:',
    '      test: ["CMD-SHELL", "wget -q -O /dev/null http://127.0.0.1:3100/api/health || exit 1"]',
    '      interval: 15s',
    '      timeout: 5s',
    '      retries: 5',
    '      start_period: 50s',
    '    restart: unless-stopped',
    '    # neuralis.* labels let a future label-scoped prune target ONLY Neuralis',
    '    # resources (never a blanket prune of a shared/enterprise host).',
    '    labels:',
    '      neuralis.kind: "app"',
  );

  if (input.qdrantMode === 'docker') {
    if (!input.qdrantImage) throw new Error('docker-mode compose needs the recorded Qdrant image; none was resolved.');
    lines.push('', ...qdrantServiceLines({ image: input.qdrantImage, port: input.qdrantPort, dashboard: input.qdrantDashboard }));
  }

  if (input.composeOllama) {
    // No networks: key — ollama joins the DEFAULT network (never the qdrant one;
    // it has no business with the vector store).
    lines.push('', ...ollamaServiceLines(OLLAMA_DEFAULT_PORT));
  }

  if (input.tunnel) lines.push('', ...cloudflaredServiceLines(tunnelDir(input.neuralisHome)));

  if (input.qdrantMode === 'docker') {
    lines.push(
      '',
      '# Two networks, one boundary: the app spans both; Qdrant sits ONLY on its',
      '# own. Webtop/sidecar child containers join <project>_default (the',
      '# NEURALIS_MACHINE_SHARED_NETWORK pin above), so a virtual desktop shell',
      '# can never reach the vector store — the Qdrant API key is the second,',
      '# independent layer on the same data.',
      'networks:',
      '  default:',
      '    driver: bridge',
      '  qdrant:',
      '    driver: bridge',
    );
  }

  const volumeLines: string[] = [];
  // The named volumes are DELIBERATELY not given a custom `neuralis.*` label. Compose
  // already tags every resource it creates with `com.docker.compose.project=neuralis`
  // (what tooling addressing containers by name depends on), so a custom volume label is redundant —
  // AND adding one to an EXISTING volume makes `docker compose up` emit the interactive
  // `Volume "…" exists but doesn't match configuration … Recreate (data will be lost)?`
  // prompt, which hangs a non-interactive rebuild and risks wiping qdrant-data on a
  // reflexive "y" (live-verified 2026-07-14). Service labels are safe (containers
  // recreate freely); volume labels are not. The vector store is protected from
  // `docker volume prune` by being ATTACHED regardless.
  if (input.qdrantMode === 'docker') {
    volumeLines.push('  qdrant-data:', '    driver: local', '  qdrant-snapshots:', '    driver: local');
  }
  if (input.composeOllama) volumeLines.push('  ollama-data:', '    driver: local');
  if (volumeLines.length > 0) {
    lines.push('', 'volumes:', ...volumeLines);
  }

  if ((input.monorepo || input.operatorImage) && input.build.npmrcFile) {
    lines.push('', 'secrets:', '  npmrc:', `    file: ${JSON.stringify(input.build.npmrcFile)}`);
  }

  return lines.join('\n') + '\n';
}
