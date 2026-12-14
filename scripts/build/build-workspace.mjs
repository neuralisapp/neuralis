#!/usr/bin/env node
/**
 * build-workspace.mjs — the image build's helpers, run with bare node by the
 * builder (`neuralis/Dockerfile`, and an npm install folder's generated
 * Dockerfile) and imported by the host's setup for the checks it runs first.
 *
 * THE LOCAL-SOURCE RULE (canonical statement — every other site points here):
 * a host dependency whose spec starts with `file:` or `link:` is a LOCAL SOURCE.
 * It is never part of a PUBLIC artifact: never committed (lock or manifest),
 * never in an npm tarball (the host `prepack` guard refuses), never in a test
 * universe that pins the shippable set. The image build no longer builds one
 * either: a package from a folder or a tarball joins the host with `neuralis
 * package install`, and `neuralis rebuild` burns the record's PINNED rows into
 * this machine's image (`burn` below) — a folder source stays a development
 * copy the running host serves.
 *
 * Plain ESM, so the host's command spelling (`scripts/cli/spelling.mts`) is
 * not importable here: a message the builder prints names the neutral
 * `neuralis <verb>`.
 *
 * Subcommands (builder):
 *   scope-routes <buildlock-dir> <tracked> <ws> <npmrc>  exit 1 when a private scope the build needs (lock, manifest or the private-scope record) has no .npmrc route
 *   build-package <kernel-root>            build ONE workspace member (cwd)
 *   ui-compat <deploy-root> <kernel-root> <out-file>
 *   validate <deploy-root> <kernel-root> <host-manifest> <lock|-> <out-file> [<burn.json>]
 *   release-age-excludes <npmrc>           the private scopes' minimumReleaseAge exclusions
 *   overrides <pnpm-workspace.yaml> <deploy-root>
 *   operator-install <ctx-dir> <host-root> <npmrc>  burn the record's pinned packages into the image (`operatorInstall`)
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const DEP_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];

export function isLocalSourceSpec(spec) {
  return typeof spec === 'string' && (spec.startsWith('file:') || spec.startsWith('link:'));
}

/**
 * A build `.npmrc` may carry scope lines and their auth only. A default
 * `registry=` makes pnpm 12 fetch pnpm ITSELF from that registry (the root
 * `packageManager` pin), which a private registry does not serve.
 */
export function npmrcProblems(text) {
  const problems = [];
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#') && !l.startsWith(';'));
  if (lines.some((l) => /^registry\s*=/.test(l))) {
    problems.push('carries a default `registry=` line — use `@<scope>:registry=<url>` lines only');
  }
  if (!lines.some((l) => /^@[^:\s]+:registry\s*=/.test(l))) {
    problems.push('carries no `@<scope>:registry=<url>` line');
  }
  return problems;
}

/**
 * The public registry and its mirror (`registry.yarnpkg.com` serves the same
 * fresh releases): a scope routed there keeps every supply-chain floor.
 */
const PUBLIC_REGISTRY = /^https?:\/\/registry\.(npmjs\.(org|com)|yarnpkg\.com)\/?$/;

/**
 * The scopes a build `.npmrc` routes to a PRIVATE registry, sorted. Only these
 * are the operator's own releases; a scope pointed at the public registry is
 * not one.
 */
export function privateScopes(text) {
  return [...privateScopeRoutes(text).keys()].sort();
}

/** Each scope a build `.npmrc` routes to a PRIVATE registry → that registry's origin. */
function privateScopeRoutes(text) {
  const routes = new Map();
  for (const raw of text.split(/\r?\n/)) {
    const m = raw.trim().match(/^(@[a-z0-9][a-z0-9._-]*):registry\s*=\s*(\S+)\s*$/i);
    if (m && !PUBLIC_REGISTRY.test(m[2])) routes.set(m[1], privateOrigin(m[2]) ?? m[2]);
  }
  return routes;
}

/**
 * The install-line flags that lift `minimumReleaseAge` for the given private
 * scopes ONLY — a fresh release of the operator's own package installs at once, every
 * public package keeps the one-day floor. pnpm 12 accumulates a repeated flag
 * (a comma or space list is read as ONE pattern), so it is one flag per scope.
 * Never written into the tracked `pnpm-workspace.yaml`.
 */
export function releaseAgeExcludeFlags(scopes) {
  return scopes.map((scope) => `--config.minimum-release-age-exclude=${scope}/*`);
}

/** A lock key or a dependency name without its version: `'@a/b@1.0.0(c@2)'` → `@a/b`. */
function lockKeyName(key) {
  const k = key.replace(/^'|'$/g, '');
  const at = k.indexOf('@', 1);
  return at === -1 ? k : k.slice(0, at);
}

const scopeOf = (name) => (name.startsWith('@') && name.includes('/') ? name.split('/')[0] : null);

/** A tarball URL's origin when it is NOT the public registry, else null. */
function privateOrigin(url) {
  let origin;
  try {
    origin = new URL(url).origin;
  } catch {
    return null;
  }
  // A scheme-less value parses to the opaque origin "null" — not a registry.
  if (origin === 'null') return null;
  return PUBLIC_REGISTRY.test(origin) ? null : origin;
}

/**
 * What a lock text shows about registries: the private origin each scope was
 * served from (a tarball URL off the public registry), the snapshot graph's
 * dependency edges, and the names never asked of a registry (local folders and
 * tarballs).
 */
function scanLockGraph(lockTexts) {
  const origins = new Map();
  const edges = new Map();
  const local = new Set();
  for (const text of lockTexts) {
    let section = null;
    let current = null;
    let inDeps = false;
    for (const line of text.split('\n')) {
      let m;
      if (/^\S/.test(line)) {
        section = line.replace(/:.*$/, '');
        current = null;
      } else if ((m = line.match(/^ {2}(\S.*?):(\s+\{\})?\s*$/))) {
        current = lockKeyName(m[1]);
        inDeps = false;
      } else if (current && section === 'packages' && (m = line.match(/^ {4}resolution: \{.*\btarball: (https?:\/\/[^,}\s]+)/))) {
        noteOrigin(origins, scopeOf(current), privateOrigin(m[1]));
      } else if (current && section === 'packages' && /^ {4}resolution: \{(directory: |.*\btarball: file:)/.test(line)) {
        local.add(current);
      } else if (current && section === 'snapshots' && (m = line.match(/^ {4}(\S+):\s*$/))) {
        inDeps = m[1] === 'dependencies' || m[1] === 'optionalDependencies';
      } else if (current && section === 'snapshots' && inDeps && (m = line.match(/^ {6}('[^']+'|[^\s:]+):\s/))) {
        edges.set(current, (edges.get(current) ?? new Set()).add(m[1].replace(/^'|'$/g, '')));
      }
    }
  }
  return { origins, edges, local };
}

function noteOrigin(origins, scope, origin) {
  if (scope && origin) origins.set(scope, (origins.get(scope) ?? new Set()).add(origin));
}

/**
 * The scopes this build would resolve from the PUBLIC registry although a lock
 * (the kept build lock, the tracked one), a manifest spec or the private-scope
 * record shows them served by a private one — and no build `.npmrc` scope line
 * routes them there. pnpm would ask the public registry for those names
 * (metadata, the release-age check): a private scope's name leaks, and whoever
 * publishes it there is installed at native trust. Only names this build
 * REACHES count — the current host and local manifests' dependencies, walked
 * through the locks' snapshots — so a package removed since leaves no refusal
 * behind.
 *
 * @param {{ lockTexts: string[]; manifests: object[]; npmrcText: string; record?: Map<string, { origins: string[] }> }} input
 * @returns {Array<{ scope: string; origins: string[]; packages: string[] }>}
 */
export function unroutedPrivateScopes({ lockTexts, manifests, npmrcText, record = new Map() }) {
  const { origins, edges, local } = scanLockGraph(lockTexts);
  for (const [scope, entry] of record) for (const origin of entry.origins) noteOrigin(origins, scope, origin);
  const reach = [];
  for (const manifest of manifests) {
    for (const field of DEP_FIELDS) {
      for (const [dep, spec] of Object.entries(manifest?.[field] ?? {})) {
        reach.push(dep);
        if (typeof spec === 'string' && /^https?:\/\//.test(spec)) noteOrigin(origins, scopeOf(dep), privateOrigin(spec));
        if (isLocalSourceSpec(spec) || (typeof spec === 'string' && spec.startsWith('workspace:'))) local.add(dep);
      }
    }
  }
  const reached = new Set();
  while (reach.length > 0) {
    const name = reach.pop();
    if (reached.has(name)) continue;
    reached.add(name);
    for (const dep of edges.get(name) ?? []) reach.push(dep);
  }
  const routed = new Set(privateScopes(npmrcText));
  const out = [];
  for (const [scope, from] of origins) {
    if (routed.has(scope)) continue;
    const packages = [...reached].filter((n) => scopeOf(n) === scope && !local.has(n)).sort();
    if (packages.length > 0) out.push({ scope, origins: [...from].sort(), packages });
  }
  return out.sort((a, b) => a.scope.localeCompare(b.scope));
}

/** One refusal line for an `unroutedPrivateScopes` entry — the image build and the burn print the same. */
export function describeUnroutedScope(u) {
  return (
    `${u.scope} (${u.packages.join(', ')}) is served by ${u.origins.join(', ')}: add "${u.scope}:registry=${u.origins[0]}/" ` +
    'and its token line to the .npmrc that .env NEURALIS_BUILD_NPMRC names'
  );
}

/**
 * THE PRIVATE-SCOPE RECORD (`<NEURALIS_HOME>/app/config/private-scopes.json`,
 * where the running host reads it; the build reads the copy setup places beside
 * the kept build lock in `<NEURALIS_HOME>/build`, so it reaches the build in the
 * same named context — `app/config` is never a build context): every scope this
 * machine has ever seen served by a private registry — a build `.npmrc` route,
 * or a kept lock's tarball off the public registry — with its origins and when
 * it was first seen. The lock is pruned when the package that needed the scope
 * goes, and the operator may unset the `.npmrc`; the record outlives both, so a
 * later package depending on that scope is refused instead of being asked of
 * the public registry. It is fed before every build (`resolveBuildInputs`,
 * before the kept lock can be replaced) and never pruned automatically: a scope
 * that is public now is forgotten by deleting its entry from the file.
 *
 * The boundary: a scope this machine never saw served privately is
 * indistinguishable from a public scope — its first resolve depends on the
 * operator's `.npmrc`.
 */
export const PRIVATE_SCOPES_FILE = 'private-scopes.json';

/** Where an operator edits the record (the build's copy is rewritten from it before every build). */
const RECORD_AT = `<NEURALIS_HOME>/app/config/${PRIVATE_SCOPES_FILE}`;

const SCOPE_NAME = /^@[a-z0-9][a-z0-9._-]*$/i;

/**
 * The record's text → `scope → { origins, firstSeen }`. Throws on any shape it
 * does not know: an unreadable record must refuse, never read as "no private
 * scope".
 *
 * @returns {Map<string, { origins: string[]; firstSeen: string }>}
 */
export function parsePrivateScopeRecord(text) {
  const raw = JSON.parse(text);
  const scopes = raw?.scopes;
  if (!scopes || typeof scopes !== 'object' || Array.isArray(scopes)) throw new Error('has no "scopes" object');
  const record = new Map();
  for (const [scope, entry] of Object.entries(scopes)) {
    const origins = entry?.origins;
    if (!SCOPE_NAME.test(scope) || !Array.isArray(origins) || origins.length === 0 || !origins.every((o) => typeof o === 'string' && o) ||
        typeof entry.firstSeen !== 'string') {
      throw new Error(`entry "${scope}" is not { "origins": ["<url>", …], "firstSeen": "<date>" }`);
    }
    record.set(scope, { origins: [...origins], firstSeen: entry.firstSeen });
  }
  return record;
}

/** The record in `dir` (empty when there is none). Throws, naming the file, when it cannot be read. */
export function readPrivateScopeRecord(dir) {
  const file = join(dir, PRIVATE_SCOPES_FILE);
  if (!existsSync(file)) return new Map();
  try {
    return parsePrivateScopeRecord(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`${file} cannot be read (${err instanceof Error ? err.message : String(err)}) — fix or delete it`);
  }
}

/**
 * Merge what a build `.npmrc` routes privately and what the given locks show
 * served privately into the record in `dir`, and write it (through a rename,
 * sorted, so the same scopes give the same bytes) only when it changed. Nothing
 * is ever removed. Returns the record.
 */
export function feedPrivateScopeRecord(dir, { npmrcText, lockTexts }, now = new Date()) {
  const record = readPrivateScopeRecord(dir);
  const seen = scanLockGraph(lockTexts).origins;
  for (const [scope, origin] of privateScopeRoutes(npmrcText)) noteOrigin(seen, scope, origin);
  let changed = false;
  for (const [scope, from] of seen) {
    const entry = record.get(scope) ?? { origins: [], firstSeen: now.toISOString() };
    const origins = [...new Set([...entry.origins, ...from])].sort();
    if (!record.has(scope) || origins.length !== entry.origins.length) changed = true;
    record.set(scope, { origins, firstSeen: entry.firstSeen });
  }
  if (!changed) return record;
  const scopes = Object.fromEntries([...record.keys()].sort().map((s) => [s, record.get(s)]));
  const text = `${JSON.stringify({ scopes }, null, 2)}\n`;
  if (record.size === 0 || text.length < 20) throw new Error('refusing to write an empty private-scope record');
  mkdirSync(dir, { recursive: true });
  const staged = join(dir, `.${PRIVATE_SCOPES_FILE}.tmp`);
  writeFileSync(staged, text);
  renameSync(staged, join(dir, PRIVATE_SCOPES_FILE));
  return record;
}

/** A packed package's manifest, read from the archive without unpacking it to disk; null when unreadable. */
export function readTarballManifest(tgz) {
  const list = spawnSync('tar', ['-tzf', tgz], { encoding: 'utf8' });
  if (list.status !== 0) return null;
  const top = list.stdout.split('\n').find(Boolean)?.split('/')[0];
  if (!top) return null;
  const read = spawnSync('tar', ['-xzOf', tgz, `${top}/package.json`], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (read.status !== 0) return null;
  try {
    return JSON.parse(read.stdout);
  } catch {
    return null;
  }
}

/**
 * The root of the host dependency that provides the `runtime` contract — the
 * package whose loader decides admission — or `null`. `rootOf` maps a
 * dependency name to its installed root.
 */
export function runtimeProviderRoot(hostManifest, rootOf) {
  for (const name of Object.keys(hostManifest?.dependencies ?? {}).sort()) {
    let root;
    try {
      root = rootOf(name);
    } catch {
      continue;
    }
    let manifest;
    try {
      manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    } catch {
      continue;
    }
    if (Array.isArray(manifest?.neuralis?.provides) && manifest.neuralis.provides.includes('runtime')) return root;
  }
  return null;
}

/**
 * Ask the runtime provider's admission predicate (the loader's own check, no
 * package code imported) about each package root. Throws when the predicate
 * cannot be loaded — the caller decides what an unavailable check means.
 *
 * @returns {Promise<Array<{ root: string; packageId: string | null; errors: string[] }>>}
 */
export async function validatePackageRoots(roots, providerRoot, kernelRoot) {
  const kernel = await import(pathToFileURL(join(kernelRoot, 'dist', 'src', 'runtime', 'serviceRegistry.js')).href);
  const validator = await kernel.loadPackageValidator(providerRoot);
  const out = [];
  for (const root of roots) out.push({ root, ...(await validator.validate(root)) });
  return out;
}

export function sha256Text(text) {
  return createHash('sha256').update(text).digest('hex');
}

/**
 * One `"name": "spec"` line inserted at the top of a manifest's `dependencies`
 * object, as TEXT: a parse → stringify round trip would reflow the whole file,
 * and every other line of the file keeps its bytes.
 */
export function insertDependencyLine(content, name, spec) {
  const match = content.match(/^([ \t]*)"dependencies"\s*:\s*\{\s*\n([ \t]*)/m);
  if (!match) throw new Error('Could not locate the "dependencies" object in package.json');
  const indent = match[2];
  const insertAt = match.index + match[0].length - indent.length;
  return `${content.slice(0, insertAt)}${indent}${JSON.stringify(name)}: ${JSON.stringify(spec)},\n${content.slice(insertAt)}`;
}

// ---------------------------------------------------------------------------
// Builder subcommands
// ---------------------------------------------------------------------------

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function writeJson(path, value) {
  const text = `${JSON.stringify(value, null, 2)}\n`;
  if (text.length < 3) throw new Error(`refusing to write an empty manifest to ${path}`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

/** The single top-level directory npm/pnpm pack writes (`package/` by convention). */
export function unpackTarball(file, into) {
  const tmp = mkdtempSync(join(dirname(into), '.unpack-'));
  const res = spawnSync('tar', ['-xzf', file, '-C', tmp], { encoding: 'utf8' });
  if (res.status !== 0) throw new Error(`cannot unpack ${basename(file)}: ${(res.stderr || '').trim()}`);
  const tops = readdirSync(tmp);
  if (tops.length !== 1) throw new Error(`${basename(file)} holds ${tops.length} top-level entries, a packed package holds one`);
  return { root: join(tmp, tops[0]), cleanup: () => rmSync(tmp, { recursive: true, force: true }) };
}

/** A lock line without its peer-context suffixes: `5.0.3(vite@8.3.1(esbuild@0.28.2))` → `5.0.3`. */
function withoutPeerContext(line) {
  let out = line;
  for (let prev = ''; prev !== out; ) {
    prev = out;
    out = out.replace(/\([^()]*\)/g, '');
  }
  return out;
}

/**
 * Every importer dependency of a lock, keyed `importer › field › name`, with its
 * specifier and its version without the peer context.
 */
function importerEntries(lockText) {
  const entries = new Map();
  let inImporters = false;
  let importer = null;
  let field = null;
  let dep = null;
  let specifier = null;
  const unquote = (s) => s.replace(/^'|'$/g, '');
  for (const line of lockText.split('\n')) {
    if (/^\S/.test(line)) {
      inImporters = line === 'importers:';
      importer = null;
      continue;
    }
    if (!inImporters) continue;
    let m;
    if (/^ {2}\S/.test(line)) {
      importer = unquote(line.trim().replace(/:.*$/, ''));
      field = null;
      dep = null;
    } else if ((m = line.match(/^ {4}(\S+):\s*$/))) {
      field = m[1];
      dep = null;
    } else if ((m = line.match(/^ {6}(\S.*?):\s*$/))) {
      dep = unquote(m[1]);
      specifier = null;
    } else if ((m = line.match(/^ {8}specifier:\s*(.*)$/))) {
      specifier = m[1];
    } else if ((m = line.match(/^ {8}version:\s*(.*)$/)) && importer !== null && field !== null && dep !== null) {
      entries.set(`${importer} › ${field} › ${dep}`, { importer, name: dep, specifier, version: withoutPeerContext(m[1]) });
    }
  }
  return entries;
}

/**
 * Refuse before pnpm touches the network when a private scope this build needs
 * has no route in the build `.npmrc` (`unroutedPrivateScopes`): the evidence is
 * the tracked and kept locks, the host and local manifests (a tarball's from
 * inside it) and the private-scope record that arrives beside the kept lock.
 */
function scopeRoutes(buildlockDir, trackedPath, wsRoot, npmrcPath) {
  let record;
  try {
    record = readPrivateScopeRecord(buildlockDir);
  } catch (err) {
    console.error(`[build-workspace] the private-scope record ${err instanceof Error ? err.message : String(err)} (the copy of ${RECORD_AT})`);
    process.exit(1);
  }
  const lockTexts = [trackedPath].filter((p) => existsSync(p)).map((p) => readFileSync(p, 'utf8'));
  const hostManifest = join(wsRoot, 'neuralis', 'package.json');
  const manifests = existsSync(hostManifest) ? [readJson(hostManifest)] : [];
  const npmrcText = npmrcPath && existsSync(npmrcPath) ? readFileSync(npmrcPath, 'utf8') : '';
  const unrouted = unroutedPrivateScopes({ lockTexts, manifests, npmrcText, record });
  if (unrouted.length === 0) return;
  console.error('[build-workspace] a private scope has no registry route — pnpm would ask the PUBLIC registry for it, so nothing is resolved:');
  for (const u of unrouted) console.error(`  - ${describeUnroutedScope(u)}`);
  console.error('  Or remove the package that needs it: neuralis package remove <name>');
  if (unrouted.some((u) => record.has(u.scope))) console.error(`  A recorded scope that is public now: delete its entry from ${RECORD_AT} (the record never forgets one by itself).`);
  process.exit(1);
}

function run(cmd, args, cwd = process.cwd(), shell = false) {
  const res = spawnSync(cmd, args, { stdio: 'inherit', cwd, shell });
  if (res.status !== 0) process.exit(res.status ?? 1);
}

/**
 * Build the package in `cwd`: its `build` script, then — when it declares
 * `neuralis.app.module` — its UI module through the kernel CLI by NODE PATH. The
 * `neuralis-build` bin link is created at install time, before the kernel's
 * dist exists, so it is never there to call. The script runs through the
 * package manager that installed the folder: pnpm for a workspace member, npm
 * for an operator folder — pnpm would re-resolve an npm-installed folder from
 * the registry before running anything.
 */
function buildPackage(kernelRoot, cwd = process.cwd(), runCommand = run, packageManager = 'pnpm') {
  const manifest = readJson(join(cwd, 'package.json'));
  // Windows resolves the package manager only as a `.cmd`, which Node spawns through a shell
  // alone; the arguments are fixed literals.
  if (typeof manifest.scripts?.build === 'string') runCommand(packageManager, ['run', 'build'], cwd, process.platform === 'win32');
  if (manifest.neuralis?.app?.module) {
    if (typeof manifest.scripts?.['build:ui'] !== 'string') {
      console.error(`[build-workspace] ${manifest.name} declares neuralis.app.module but no "build:ui" script`);
      process.exit(1);
    }
    runCommand('node', [join(kernelRoot, 'dist', 'src', 'cli', 'neuralis-build.js'), 'ui', '.'], cwd);
  }
}

// ---------------------------------------------------------------------------
// The burn: the record's pinned packages, installed into this machine's image
// ---------------------------------------------------------------------------

/** Where the burn installs the record's packages — a root of its own, never the image's. */
export const OPERATOR_ROOT = '_operator';

/**
 * The one-day release-age floor of the tracked `pnpm-workspace.yaml`
 * (`minimumReleaseAge: 1440` minutes), in npm's unit; a drift test holds the two equal.
 */
export const OPERATOR_RELEASE_AGE_DAYS = 1;

/** sha256 of every `@neuralis/*` manifest under `<hostRoot>/node_modules` — the image's own packages. */
export function neuralisManifestDigests(hostRoot) {
  const scope = join(hostRoot, 'node_modules', '@neuralis');
  const out = new Map();
  if (!existsSync(scope)) return out;
  for (const name of readdirSync(scope).sort()) {
    const file = join(scope, name, 'package.json');
    if (existsSync(file)) out.set(`@neuralis/${name}`, createHash('sha256').update(readFileSync(file)).digest('hex'));
  }
  return out;
}

/** The package names an `npm error path …/node_modules/<name>/…` log line names, de-duplicated. */
export function failedInstallNames(log) {
  const names = new Set();
  for (const m of log.matchAll(/^npm error path \S*\/node_modules\/((?:@[^/\s]+\/)?[^/\s]+)/gm)) names.add(m[1]);
  return [...names];
}

/** The burn's input, written by the host's setup (`planBurn`, scripts/setup/compose.mts) into the build context. */
export const BURN_FILE = 'burn.json';

/** What the burn installed, in the image's build report (`neuralis rebuild` moves the record's rows by it). */
export const BURNED_FILE = 'burned.json';

const byCodeUnit = (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

function hashTreeInto(hash, abs, rel) {
  for (const entry of readdirSync(abs, { withFileTypes: true }).sort(byCodeUnit)) {
    const path = join(abs, entry.name);
    const name = rel === '' ? entry.name : `${rel}/${entry.name}`;
    if (entry.isSymbolicLink()) {
      hash.update(`link\0${name}\0${readlinkSync(path)}\0`);
    } else if (entry.isDirectory()) {
      hash.update(`dir\0${name}\0`);
      hashTreeInto(hash, path, name);
    } else if (entry.isFile()) {
      const bytes = readFileSync(path);
      hash.update(`file\0${name}\0${bytes.length}\0`);
      hash.update(bytes);
    } else {
      hash.update(`other\0${name}\0`);
    }
  }
}

/**
 * sha256 (hex) over a package's tree — the record's `contentHash` formula
 * (`src/server/packages/install/runtimeIntegrity.ts` `packageContentHash`; a
 * drift test holds the two equal). Plain ESM here, because the image layer runs
 * it with bare node.
 */
export function treeContentHash(dir) {
  const hash = createHash('sha256');
  hashTreeInto(hash, dir, '');
  return hash.digest('hex');
}

/**
 * Whether the burn needs the native build tools: a registry line resolves in
 * the build (unknown, so yes); a stored tree only when its bytes run an install
 * script (`treeInstallScripts` — the one predicate setup's plan asks too).
 *
 * @param {string} ctxDir  `burn.json`
 * @param {string} treesDir  the store root the trees are read from — the burn's
 *   inputs are each a mount of its stage's name, so `trees` sits beside `burn`
 * @returns {boolean}
 */
export function burnNeedsBuildTools(ctxDir, treesDir = join(dirname(ctxDir), 'trees')) {
  const burn = readJson(join(ctxDir, BURN_FILE));
  if (Object.keys(burn.dependencies ?? {}).length > 0) return true;
  return Object.values(burn.trees ?? {}).some((dir) => treeInstallScripts(join(treesDir, dir)).length > 0);
}

const INSTALL_SCRIPT_NAMES = ['preinstall', 'install', 'postinstall'];

/**
 * The packages of a stored tree that run an install script when npm rebuilds it — the tree's own manifest and every
 * package under its `node_modules` (links skipped): a `pre/install/postinstall` script, `gypfile`, or npm's implicit
 * one, a root `binding.gyp`. Read off the bytes the approval hashed, never a lock. Cost: one manifest read per package.
 * @param {string} tree
 * @returns {string[]}
 */
export function treeInstallScripts(tree) {
  const found = [];
  const visit = (dir) => {
    let manifest;
    try { manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')); } catch { return; }
    const scripts = manifest.scripts ?? {};
    if (INSTALL_SCRIPT_NAMES.some((k) => typeof scripts[k] === 'string') || manifest.gypfile === true || existsSync(join(dir, 'binding.gyp'))) found.push(typeof manifest.name === 'string' ? manifest.name : relative(tree, dir));
    const nm = join(dir, 'node_modules');
    for (const entry of existsSync(nm) ? readdirSync(nm) : []) {
      if (entry.startsWith('.')) continue;
      const paths = entry.startsWith('@') ? readdirSync(join(nm, entry)).map((c) => join(nm, entry, c)) : [join(nm, entry)];
      for (const path of paths) if (lstatSync(path).isDirectory()) visit(path);
    }
  };
  visit(tree);
  return found.sort();
}

/**
 * THE BURN — one layer of the image `neuralis rebuild` builds: the monorepo
 * Dockerfile's `burned` stage and an npm install folder's generated Dockerfile
 * run it the same way. `<ctxDir>/burn.json` carries what cannot run from its
 * store folder: the record's registry rows in an image state as npm lines
 * (`dependencies`, their integrity pins `pins` — resolved here through the
 * `.npmrc` secret), the stored trees (`trees`: name → its `dir` under
 * `treesDir`, the store root, with the approved `hashes`) and the rows left
 * out by name (`skipped`, printed first). A stored tree is copied, its peer
 * links dropped, its hash checked against the approval — its `node_modules`
 * is the one the approval installed and hashed, so npm never installs into
 * it — and, only when a package in it has an install script
 * (`treeInstallScripts`), `npm rebuild` runs those in place with the tree's own
 * `.npmrc` held aside (no file the package ships steers npm); a tree with none
 * is burned as copied, no npm at all. Install scripts RUN (a native dependency
 * builds here), the layout is npm's nested one (the runtime install's), peers are never
 * installed, and a second copy of an image `@neuralis/*` package is refused,
 * so the parent walk `_operator/…/node_modules` → `node_modules` reaches the
 * image's ONE kernel. Each package is linked at `<hostRoot>/node_modules/<name>`
 * and its line added to the host manifest discovery reads; the proof the image
 * itself is untouched: every `@neuralis/*` manifest byte-equal before and
 * after. Floors, before npm touches a network: EVERY scope the private-scope
 * record holds needs its `.npmrc` route, and the release-age floor holds for
 * every scope but the privately routed ones. A registry package whose
 * installed integrity differs from its record pin, or a tree whose bytes
 * differ from its approval, is refused. What went in is written to
 * `<hostRoot>/_runtime/build/burned.json` (name, version, integrity,
 * contentHash, `fromTree`). Throws, naming every problem; the build fails with
 * no half image.
 *
 * The image build hands every input in as a read-only BIND mount, never a COPY,
 * so no layer carries `burn.json`, the trees' originals or the record; npm's
 * own locks under `_operator` (resolved addresses) are deleted once read.
 *
 * @param {string} ctxDir  `burn.json`
 * @param {string} hostRoot
 * @param {string} npmrcPath
 * @param {(cmd: string, args: string[], opts: { cwd: string; encoding: 'utf8' }) => { status: number | null; stdout?: string; stderr?: string }} [exec]
 * @param {{ trees?: string; buildlock?: string }} [dirs]  the store root and the private-scope record (default: under `ctxDir`)
 */
export function operatorInstall(ctxDir, hostRoot, npmrcPath, exec = spawnSync, dirs = {}) {
  const treesDir = dirs.trees ?? join(ctxDir, 'trees');
  const buildlockDir = dirs.buildlock ?? join(ctxDir, 'buildlock');
  const burn = readJson(join(ctxDir, BURN_FILE));
  const deps = burn.dependencies ?? {};
  const pins = burn.pins ?? {};
  const trees = burn.trees ?? {};
  const hashes = burn.hashes ?? {};
  const names = [...new Set([...Object.keys(deps), ...Object.keys(trees)])].sort();
  for (const s of burn.skipped ?? []) console.log(`[burn] ${s.name}: not burned — ${s.reason}`);
  const report = join(hostRoot, '_runtime', 'build', BURNED_FILE);
  if (names.length === 0) {
    writeJson(report, { burned: [] });
    console.log('[burn] the record pins no package to burn — the image is the release as it is');
    return;
  }
  const npmrcText = npmrcPath && existsSync(npmrcPath) ? readFileSync(npmrcPath, 'utf8') : '';
  const routed = privateScopes(npmrcText);
  const record = readPrivateScopeRecord(buildlockDir);
  const problems = [];
  for (const [scope, entry] of record) {
    if (!routed.includes(scope)) {
      problems.push(`${describeUnroutedScope({ scope, origins: entry.origins, packages: ['any of its packages'] })} — or, if ${scope} is public now, delete its entry from ${RECORD_AT}`);
    }
  }
  for (const name of names) {
    if (existsSync(join(hostRoot, 'node_modules', name))) problems.push(`${name} is part of the release image — a package of the record never replaces one (neuralis package remove ${name})`);
    const line = deps[name];
    if (line !== undefined && isLocalSourceSpec(line)) problems.push(`${name}: ${line} — the burn installs a registry version or a stored tree, nothing else`);
    if (trees[name] !== undefined && (!/^[A-Za-z0-9@._+/-]+$/.test(trees[name]) || trees[name].split('/').includes('..') || !existsSync(join(treesDir, trees[name], 'package.json')))) problems.push(`${name}: packages/cache/${trees[name]} is not in the build context`);
  }
  if (problems.length > 0) throw new Error(`the packages cannot be burned:\n${problems.map((p) => `  - ${p}`).join('\n')}`);

  const npmFlags = ['--no-audit', '--no-fund', '--legacy-peer-deps', '--install-strategy=nested', `--min-release-age=${OPERATOR_RELEASE_AGE_DAYS}`, ...routed.map((s) => `--min-release-age-exclude=${s}/*`)];
  const npm = (args, cwd, what) => {
    const res = exec('npm', [...args, ...npmFlags], { cwd, encoding: 'utf8' });
    const log = `${res.stdout ?? ''}${res.stderr ?? ''}`;
    process.stdout.write(log);
    if (res.status !== 0) {
      const named = failedInstallNames(log);
      throw new Error(`${what} failed (npm exit ${res.status})${named.length ? ` — in ${named.join(', ')}` : ''}; a native dependency needs python3, make and g++, which this layer provides`);
    }
    return res.stdout ?? '';
  };

  const before = neuralisManifestDigests(hostRoot);
  const root = join(hostRoot, OPERATOR_ROOT);
  const registry = Object.keys(deps).sort();
  writeJson(join(root, 'package.json'), { name: 'neuralis-operator-packages', private: true, dependencies: deps });
  if (registry.length > 0) npm(['install', '--omit=dev'], root, `the burn (${registry.join(', ')}): npm install`);
  const treeRoot = join(root, 'trees');
  for (const name of Object.keys(trees).sort()) {
    const tree = join(treeRoot, name);
    cpSync(join(treesDir, trees[name]), tree, { recursive: true, verbatimSymlinks: true });
    const peers = Object.keys(readJson(join(tree, 'package.json')).peerDependencies ?? {});
    for (const peer of peers) if (lstatSync(join(tree, 'node_modules', peer), { throwIfNoEntry: false })?.isSymbolicLink()) rmSync(join(tree, 'node_modules', peer));
    // The folders those links alone filled go too (the approval's hash leaves them out with the links).
    for (const dir of [...new Set(peers.filter((p) => p.startsWith('@')).map((p) => join(tree, 'node_modules', p.split('/')[0]))), join(tree, 'node_modules')]) {
      if (existsSync(dir) && readdirSync(dir).length === 0) rmSync(dir, { recursive: true });
    }
    if (treeContentHash(tree) !== hashes[name]) throw new Error(`the packages cannot be burned:\n  - ${name}: packages/cache/${trees[name]} is not the approved tree — reinstall it while the host runs (neuralis package update ${name}), then rebuild`);
    const scripted = treeInstallScripts(tree);
    if (scripted.length === 0) continue;
    // npm reads a project `.npmrc` from its cwd: the package's own is held outside the tree while npm runs, then put back.
    const own = join(tree, '.npmrc');
    const held = join(root, 'held', name.replace('/', '+'));
    const holds = existsSync(own);
    if (holds) { mkdirSync(dirname(held), { recursive: true }); renameSync(own, held); }
    try {
      npm(['rebuild'], tree, `the burn of ${name}: npm rebuild (the install scripts of ${scripted.join(', ')})`);
    } finally {
      if (holds) renameSync(held, own);
    }
  }
  rmSync(join(root, 'held'), { recursive: true, force: true });

  for (const name of before.keys()) {
    if (existsSync(join(root, 'node_modules', name))) problems.push(`a second copy of ${name} under ${OPERATOR_ROOT}/node_modules — a package's dependency pulled it in; the image's copy must serve it (one module instance per package)`);
    for (const tree of Object.keys(trees)) if (existsSync(join(treeRoot, tree, 'node_modules', name)) && !lstatSync(join(treeRoot, tree, 'node_modules', name)).isSymbolicLink()) problems.push(`a second copy of ${name} under ${OPERATOR_ROOT}/trees/${tree}/node_modules — the image's copy must serve it (one module instance per package)`);
  }
  const lock = existsSync(join(root, 'package-lock.json')) ? readJson(join(root, 'package-lock.json')).packages ?? {} : {};
  const burned = [];
  let manifest = readFileSync(join(hostRoot, 'package.json'), 'utf8');
  for (const name of names) {
    const fromTree = trees[name] !== undefined;
    const installed = fromTree ? join(treeRoot, name) : join(root, 'node_modules', name);
    if (!existsSync(join(installed, 'package.json'))) {
      problems.push(`${name} is not in ${OPERATOR_ROOT}/node_modules after the install`);
      continue;
    }
    const integrity = fromTree ? undefined : lock[`node_modules/${name}`]?.integrity;
    if (!fromTree && pins[name] !== undefined && integrity !== pins[name]) {
      problems.push(`${name}: the image installed ${integrity ?? 'bytes with no integrity'}, the record pins ${pins[name]} — reinstall it while the host runs (neuralis package update ${name}), then rebuild`);
      continue;
    }
    const version = readJson(join(installed, 'package.json')).version ?? deps[name];
    const target = join(hostRoot, 'node_modules', name);
    mkdirSync(dirname(target), { recursive: true });
    symlinkSync(relative(dirname(target), installed), target);
    manifest = insertDependencyLine(manifest, name, version);
    burned.push({ name, version, ...(typeof integrity === 'string' ? { integrity } : {}), contentHash: fromTree ? hashes[name] : treeContentHash(installed), ...(fromTree ? { fromTree: true } : {}) });
  }
  JSON.parse(manifest);
  writeFileSync(join(hostRoot, 'package.json'), manifest);
  const after = neuralisManifestDigests(hostRoot);
  for (const [name, digest] of before) {
    if (after.get(name) !== digest) problems.push(`${name}/package.json changed — the image's own packages must stay byte-equal`);
  }
  if (problems.length > 0) throw new Error(`the packages cannot be burned:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
  for (const left of ['package-lock.json', join('node_modules', '.package-lock.json')]) rmSync(join(root, left), { recursive: true, force: true });
  writeJson(report, { burned });
  console.log(`[burn] ${names.length} package(s) of the record burned into the image: ${names.join(', ')}`);
}

/**
 * Every installed package's UI module against THIS build's host API and React,
 * and its entry for the install export the host attaches through (read off the
 * built file, prebuilt modules included — no package code runs).
 */
async function uiCompat(deployRoot, kernelRoot, outFile) {
  const kernel = await import(pathToFileURL(join(kernelRoot, 'dist', 'src', 'client', 'sharedModules.js')).href);
  const uiBuild = await import(pathToFileURL(join(kernelRoot, 'dist', 'src', 'runtime', 'uiBuild.js')).href);
  const nm = join(deployRoot, 'node_modules');
  const hostReactMajor = Number.parseInt(readJson(join(nm, 'react', 'package.json')).version, 10);
  const names = [];
  for (const entry of readdirSync(nm)) {
    if (entry.startsWith('.')) continue;
    if (entry.startsWith('@')) for (const sub of readdirSync(join(nm, entry))) names.push(`${entry}/${sub}`);
    else names.push(entry);
  }
  const refused = [];
  let checked = 0;
  for (const name of names.sort()) {
    let manifest;
    try {
      manifest = readJson(join(nm, name, 'package.json'));
    } catch {
      continue;
    }
    if (!manifest?.neuralis?.app?.module) continue;
    checked += 1;
    let raw = null;
    try {
      raw = readJson(join(nm, name, 'dist', 'app', kernel.UI_MODULE_RECORD_FILE));
    } catch (err) {
      refused.push({ packageId: name, reason: err?.code === 'ENOENT' ? 'not-built' : 'shared-imports-unreadable' });
      continue;
    }
    const verdict = kernel.checkUiModuleBuildRecord(raw, hostReactMajor);
    if ('reason' in verdict) {
      refused.push({ packageId: name, reason: verdict.reason });
      continue;
    }
    let exports = [];
    try {
      exports = await uiBuild.readUiModuleEntryExports(join(nm, name, manifest.neuralis.app.module.entry));
    } catch {
      /* an unreadable entry exports nothing the host can call */
    }
    if (!exports.some((e) => kernel.UI_MODULE_INSTALL_EXPORT.test(e))) refused.push({ packageId: name, reason: 'no-install-export' });
  }
  mkdirSync(dirname(outFile), { recursive: true });
  writeFileSync(outFile, `${JSON.stringify({ hostReactMajor, hostApiVersion: kernel.UI_MODULE_HOST_API_VERSION, checked, refused }, null, 2)}\n`);
  for (const r of refused) {
    console.log(`[ui-compat] ${r.packageId}: UI module refused (${r.reason}) — its owner rebuilds it with neuralis-build ui against this host`);
  }
  console.log(`[ui-compat] ${checked} UI module(s) checked, ${refused.length} refused`);
}

/**
 * Where each host dependency comes from, read off the host importer of the
 * build's resolved lock: `member` = a workspace package (`link:`), `local` = a
 * `file:` line (a local folder or tarball — the build refuses one before it starts),
 * `registry` = anything else.
 *
 * @returns {Map<string, 'member' | 'local' | 'registry'>}
 */
export function hostDependencyLanes(hostManifest, lockText, importer = 'neuralis') {
  const entries = importerEntries(lockText);
  const deps = hostManifest?.dependencies ?? {};
  const lanes = new Map();
  for (const name of Object.keys(deps)) {
    const version = entries.get(`${importer} › dependencies › ${name}`)?.version ?? '';
    lanes.set(
      name,
      version.startsWith('link:') ? 'member' : isLocalSourceSpec(deps[name]) || version.startsWith('file:') ? 'local' : 'registry',
    );
  }
  return lanes;
}

/**
 * The lanes of a built image that carries no lock (the burn's layer): a package
 * the burn installed (`burn.json` `dependencies`) is `registry` — refused and
 * named when it fails, never failing the build — and every other one is the
 * release's own `member`.
 *
 * @returns {Map<string, 'member' | 'registry'>}
 */
export function burnLanes(hostManifest, burn) {
  const burned = new Set(Object.keys(burn?.dependencies ?? {}));
  return new Map(Object.keys(hostManifest?.dependencies ?? {}).map((name) => [name, burned.has(name) ? 'registry' : 'member']));
}

/**
 * Decide every set-level conflict (two packages claiming one singular contract,
 * overlapping OAuth prefixes, one config key) by SOURCE, never by name:
 * - a workspace member against any other package: the other is the newcomer —
 *   a local one FAILS the build, a registry one is REFUSED;
 * - what remains is judged again over the set without those refusals: two
 *   members, or any local contender, FAIL the build (every local one named);
 *   two registry packages are both REFUSED — except a package that provides a
 *   REQUIRED contract (the platform's runtime), which is never the one left
 *   out; when BOTH provide one, no source decides and the build FAILS.
 * Every message names both packages and the contract or key.
 *
 * @param {string[]} names the builtin set, in host order
 * @param {(names: string[]) => Array<{ packages: [string, string]; message: string }>} findConflicts
 * @param {Map<string, 'member' | 'local' | 'registry'>} lanes
 * @param {Set<string>} platformRoots packages that provide a required contract
 * @returns {{ refused: Map<string, string[]>; failed: Map<string, string[]> }}
 */
export function decideSetConflicts(names, findConflicts, lanes, platformRoots) {
  const refused = new Map();
  const failed = new Map();
  const note = (map, id, message) => {
    const list = map.get(id) ?? [];
    if (!list.includes(message)) list.push(message);
    map.set(id, list);
  };
  const live = () => names.filter((n) => !refused.has(n));
  const isMember = (id) => lanes.get(id) === 'member';
  for (const { packages: [a, b], message } of findConflicts(live())) {
    if (isMember(a) === isMember(b)) continue;
    const newcomer = isMember(a) ? b : a;
    note(lanes.get(newcomer) === 'local' ? failed : refused, newcomer, message);
  }
  for (const { packages: [a, b], message } of findConflicts(live())) {
    if (isMember(a) !== isMember(b)) continue;
    if (isMember(a)) {
      note(failed, a, message);
      note(failed, b, message);
      continue;
    }
    const locals = [a, b].filter((id) => lanes.get(id) === 'local');
    if (locals.length > 0) {
      for (const id of locals) note(failed, id, message);
      continue;
    }
    const kept = [a, b].filter((id) => platformRoots.has(id));
    if (kept.length === 2) {
      note(failed, a, message);
      note(failed, b, message);
      continue;
    }
    for (const id of [a, b]) if (kept[0] !== id) note(refused, id, message);
  }
  return { refused, failed };
}

/**
 * Every installed builtin-class dependency against the runtime provider's
 * admission predicate — the check the loader runs at boot, here before the
 * image exists — and then the whole set against the set-level conflicts no
 * per-package check can see (`decideSetConflicts`). A package THIS build built
 * (a workspace member or a local source, by the lock) that fails FAILS the
 * build, every one named with its messages; a REGISTRY package is
 * refused-and-named (printed, kept in the record) and the build goes on —
 * unless it provides a REQUIRED contract, which no boot can run without, so it
 * fails the build like a package built here. The boot reads the record
 * (`_runtime/build/validate.json`) and leaves every refused package out before
 * its own set-level checks.
 */
async function validateInstalled(deployRoot, kernelRoot, hostManifestPath, lockPath, outFile, burnPath) {
  const hostManifest = readJson(hostManifestPath);
  const deps = hostManifest.dependencies ?? {};
  const nm = join(deployRoot, 'node_modules');
  const lanes = lockPath === '-' ? burnLanes(hostManifest, burnPath ? readJson(burnPath) : {}) : hostDependencyLanes(hostManifest, readFileSync(lockPath, 'utf8'));
  const providerRoot = runtimeProviderRoot(hostManifest, (name) => join(nm, name));
  if (!providerRoot) {
    console.error('[validate] no dependency provides the runtime contract — nothing can judge the packages');
    process.exit(1);
  }
  const roots = [];
  for (const name of Object.keys(deps).sort()) {
    try {
      const block = readJson(join(nm, name, 'package.json'))?.neuralis;
      // `referenceOnly` = the contract kernel: never loaded, so never judged.
      if (block && block.referenceOnly !== true) roots.push({ name, root: join(nm, name), block });
    } catch {
      /* not installed in the runner tree — not builtin-class */
    }
  }
  const failed = [];
  const refused = [];
  // Two runtime providers: no source decides which one judges the rest, and
  // no boot could start either way.
  const runtimes = roots.filter(({ block }) => Array.isArray(block.provides) && block.provides.includes('runtime')).map((r) => r.name);
  if (runtimes.length > 1) {
    const message = `contract "runtime" is provided by ${runtimes.map((n) => `"${n}"`).join(' and ')} — exactly one provider is allowed`;
    for (const packageId of runtimes) failed.push({ packageId, errors: [message] });
    mkdirSync(dirname(outFile), { recursive: true });
    writeFileSync(outFile, `${JSON.stringify({ checked: roots.length, failed, refused }, null, 2)}\n`);
    console.error(`[validate] ${message}`);
    process.exit(1);
  }
  const registry = await import(pathToFileURL(join(kernelRoot, 'dist', 'src', 'runtime', 'serviceRegistry.js')).href);
  const services = await import(pathToFileURL(join(kernelRoot, 'dist', 'src', 'contracts', 'services.js')).href);
  const platformRoots = new Set(roots
    .filter(({ block }) => Array.isArray(block.provides) && block.provides.some((c) => services.REQUIRED_SERVICE_CONTRACTS.includes(c)))
    .map(({ name }) => name));
  const results = await validatePackageRoots(roots.map((r) => r.root), providerRoot, kernelRoot);
  results.forEach((res, i) => {
    if (res.errors.length === 0) return;
    const { name } = roots[i];
    if (lanes.get(name) === 'registry' && !platformRoots.has(name)) refused.push({ packageId: name, reason: 'invalid', errors: res.errors });
    else failed.push({ packageId: name, errors: res.errors });
  });

  const definitions = new Map(roots.map(({ name, block }) => [
    name,
    { id: name, provides: block.provides, configSettings: block.configSettings, access: { trust: 'native' } },
  ]));
  const judged = roots.map((r) => r.name).filter((name) => !refused.some((r) => r.packageId === name));
  const decided = decideSetConflicts(
    judged,
    (names) => registry.findBuiltinSetConflicts(names.map((n) => definitions.get(n))),
    lanes,
    platformRoots,
  );
  for (const [packageId, errors] of decided.refused) refused.push({ packageId, reason: 'conflict', errors });
  for (const [packageId, errors] of decided.failed) failed.push({ packageId, errors });

  mkdirSync(dirname(outFile), { recursive: true });
  writeFileSync(outFile, `${JSON.stringify({ checked: roots.length, failed, refused }, null, 2)}\n`);
  for (const r of refused) {
    console.log(`[validate] ${r.packageId}: refused (${r.reason}) — the boot will not load it: ${r.errors.join('; ')}`);
  }
  for (const f of failed) {
    console.error(`[validate] ${f.packageId} (built here): ${f.errors.join('; ')}`);
  }
  console.log(`[validate] ${roots.length} package(s) checked, ${refused.length} refused, ${failed.length} package(s) built here failing`);
  if (failed.length > 0) {
    console.error('[validate] fix the package(s) above and rebuild — the platform would refuse them at every boot');
    process.exit(1);
  }
}

/** The resolved version of every `overrides` key in the deploy tree (printed, the pins' evidence). */
function overrides(workspaceYamlPath, deployRoot) {
  const lines = readFileSync(workspaceYamlPath, 'utf8').split('\n');
  const start = lines.findIndex((l) => /^overrides:\s*$/.test(l));
  if (start === -1) return;
  const nm = join(deployRoot, 'node_modules');
  const versionAt = (dir) => {
    try {
      return readJson(join(dir, 'package.json')).version;
    } catch {
      return null;
    }
  };
  for (const line of lines.slice(start + 1)) {
    if (!/^\s+\S/.test(line)) break;
    const m = line.trim().match(/^'?([^':]+(?:>[^':]+)?)'?\s*:\s*(.+)$/);
    if (!m) continue;
    const [key, range] = [m[1], m[2]];
    const [parent, child] = key.includes('>') ? key.split('>') : [null, key];
    const found = parent
      ? versionAt(join(nm, parent, 'node_modules', child)) ?? versionAt(join(nm, child))
      : versionAt(join(nm, child));
    console.log(`[overrides] ${key} (${range}) → ${found ?? 'not in the deploy tree'}`);
  }
}

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  const [command, ...args] = process.argv.slice(2);
  switch (command) {
    case 'scope-routes': scopeRoutes(args[0], args[1], args[2], args[3]); break;
    case 'build-package': buildPackage(args[0]); break;
    case 'ui-compat': await uiCompat(args[0], args[1], args[2]); break;
    case 'overrides': overrides(args[0], args[1]); break;
    case 'build-tools': console.log(burnNeedsBuildTools(args[0]) ? 'yes' : 'no'); break;
    case 'operator-install':
      try {
        operatorInstall(args[0], args[1], args[2], spawnSync, { trees: args[3], buildlock: args[4] });
      } catch (err) {
        console.error(`[burn] ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
      }
      break;
    case 'validate': await validateInstalled(args[0], args[1], args[2], args[3], args[4], args[5]); break;
    case 'release-age-excludes':
      if (args[0] && existsSync(args[0])) process.stdout.write(releaseAgeExcludeFlags(privateScopes(readFileSync(args[0], 'utf8'))).join(' '));
      break;
    default:
      console.error(`usage: build-workspace.mjs <scope-routes|build-package|ui-compat|validate|overrides|release-age-excludes|operator-install> …`);
      process.exit(2);
  }
}
