import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
// `describe`/`it` come from VITEST, not `node:test`. Importing them from
// `node:test` made node's own runner execute the suite inside the vitest worker
// and print a passing TAP summary (`# pass 9`) while vitest collected ZERO tests
// and failed the file — a suite that looked green in its own output and red in
// the runner's. Read the exit code, never the TAP tail.
import { describe, expect, it, vi } from 'vitest';
import { sha256Dir } from '../build/treeDigest.mjs';
import { applyBurnTransition, composeAppImage } from '../rebuild.mts';
import { planBurn } from '../setup/compose.mts';

type Scenario = {
  buildCode?: number;
  volumeCode?: number;
  boundedCode?: number;
  hardCode?: number;
  measurements?: Array<string | null>;
  /** When set, the sandbox gets a provisioned device plane and the fake image reports this helper sha. */
  hostPlane?: { imageSha: string; installedContent: string; unconfined?: boolean };
  /** The sidecar image's source-hash label: undefined = matches the tree (default), null = no image, string = that label. */
  sidecarLabel?: string | null;
  sidecarBuildCode?: number;
  /** Run a scratch copy of `scripts/` with no `packages/` beside it — an installed tree. */
  installedTree?: boolean;
  /** Exit code of the compose regeneration (the in-process `setup --compose-only` step). */
  composeCode?: number;
  /** Installed tree only: what the regeneration writes as the install folder's docker-compose.yml. */
  composeText?: string;
  /** The container answers `compose ps` and `docker cp` hands back this build report. */
  report?: { uiCompat?: unknown; burned?: unknown };
  /** The install record the home holds before the run (`<home>/app/config/packages.lock.json`). */
  record?: unknown;
  /** What `upgrade --check` would list for the new build (the pending offline data formats). */
  pending?: string[];
};

const SIDECAR_LABEL = 'io.neuralis.sidecar.source-hash';
const sidecarDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'packages', 'agent-core', 'docker', 'mcp-sidecar');


const neuralisDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
/** The sidecar tag is the HOST version — the tag agent-core's `mcpSidecarImage` default resolves. */
const SIDECAR_IMAGE = `neuralisapp/mcp-sidecar:${(JSON.parse(readFileSync(join(neuralisDir, 'package.json'), 'utf8')) as { version: string }).version}`;

function runScenario(scenario: Scenario, args: string[] = []) {
  const sandbox = mkdtempSync(join(tmpdir(), 'neuralis-rebuild-test-'));
  const binDir = join(sandbox, 'bin');
  const dockerPath = join(binDir, 'docker');
  const logPath = join(sandbox, 'commands.jsonl');
  const statePath = join(sandbox, 'state.json');

  try {
    mkdirSync(binDir);
    writeFileSync(
      dockerPath,
      `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const scenario = JSON.parse(process.env.FAKE_DOCKER_SCENARIO);
const logPath = process.env.FAKE_DOCKER_LOG;
const statePath = process.env.FAKE_DOCKER_STATE;
fs.appendFileSync(logPath, JSON.stringify(args) + '\\n');

function finish(code, out = '', err = '') {
  if (out) process.stdout.write(out);
  if (err) process.stderr.write(err);
  process.exit(code);
}

if (args[0] === 'compose' && args[1] === 'up') {
  finish(scenario.buildCode ?? 0);
}
if (args[0] === 'volume' && args[1] === 'prune') {
  finish(scenario.volumeCode ?? 0, 'Total reclaimed space: 1GB\\n', 'volume prune failed');
}
if (args[0] === 'builder' && args[1] === 'prune' && args.includes('--max-used-space')) {
  finish(scenario.boundedCode ?? 0, 'Total reclaimed space: 2GB\\n', 'bounded prune failed');
}
if (args[0] === 'builder' && args[1] === 'prune') {
  finish(scenario.hardCode ?? 0, 'Total reclaimed space: 3GB\\n', 'hard prune failed');
}
if (args[0] === 'compose' && args[1] === '-p' && args[3] === 'config') {
  finish(0, JSON.stringify({ services: { neuralis: { labels: { 'neuralis.kind': 'app' } }, qdrant: { labels: { 'neuralis.kind': 'vectorstore' } } } }));
}
if (args[0] === 'compose' && args[1] === '-p' && args[3] === 'ps') {
  finish(0, scenario.hostPlane || scenario.report ? 'ctr-fake-1\\n' : '');
}
if (args[0] === 'cp') {
  if (!scenario.report) finish(1, '', 'no such path');
  const dest = args[2];
  if (scenario.report.uiCompat) fs.writeFileSync(dest + '/ui-compat.json', JSON.stringify(scenario.report.uiCompat));
  if (scenario.report.burned) fs.writeFileSync(dest + '/burned.json', JSON.stringify(scenario.report.burned));
  finish(0);
}
if (args[0] === 'exec' && args[2] === 'sha256sum') {
  finish(0, (scenario.hostPlane ? scenario.hostPlane.imageSha : '0'.repeat(64)) + '  /usr/local/bin/nrs-sandboxer\\n');
}
if (args[0] === 'image' && args[1] === 'inspect') {
  const label = 'sidecarLabel' in scenario ? scenario.sidecarLabel : process.env.FAKE_SIDECAR_TREE_HASH;
  if (label === null) finish(1, '', 'Error: No such image: ' + args[args.length - 1]);
  finish(0, label + '\\n');
}
if (args[0] === 'build') {
  finish(scenario.sidecarBuildCode ?? 0, '', scenario.sidecarBuildCode ? 'sidecar build failed' : '');
}
if (args[0] === 'system' && args[1] === 'df') {
  let state = { measurement: 0 };
  try { state = JSON.parse(fs.readFileSync(statePath, 'utf8')); } catch {}
  const value = (scenario.measurements ?? [])[state.measurement] ?? null;
  state.measurement += 1;
  fs.writeFileSync(statePath, JSON.stringify(state));
  if (value !== null) {
    finish(0, JSON.stringify({ Type: 'Build Cache', Size: value }) + '\\n');
  }
  finish(0, JSON.stringify({ Type: 'Images', Size: '1GB' }) + '\\n');
}

finish(98, '', 'unexpected fake docker command: ' + args.join(' '));
`,
      { mode: 0o755 },
    );
    chmodSync(dockerPath, 0o755);
    // The compose regeneration is the setup verb called in-process; the harness
    // below hands `run` a recorder in its place, so a test never reads the live
    // .env nor rewrites the live docker-compose.yml.
    const setupLogPath = join(sandbox, 'setup.jsonl');

    // Hermetic machine side: NEURALIS_HOME and XDG_CONFIG_HOME point into the
    // sandbox, so the real machine's device service never leaks into the command
    // log. When the scenario asks for one, write the device's service naming a
    // helper file (an unconfined device's service names none).
    const home = join(sandbox, 'neuralis-home');
    const configHome = join(sandbox, 'config');
    const recordPath = join(home, 'app', 'config', 'packages.lock.json');
    if (scenario.record !== undefined) {
      mkdirSync(dirname(recordPath), { recursive: true });
      writeFileSync(recordPath, JSON.stringify(scenario.record));
    }
    if (scenario.hostPlane) {
      const helperPath = join(sandbox, 'nrs-sandboxer');
      writeFileSync(helperPath, scenario.hostPlane.installedContent);
      mkdirSync(join(configHome, 'systemd', 'user'), { recursive: true });
      writeFileSync(
        join(configHome, 'systemd', 'user', 'neuralis-device.service'),
        `[Service]\nEnvironment=NEURALIS_HOME=${home}\n${scenario.hostPlane.unconfined ? '' : `Environment=NEURALIS_DEVICE_SANDBOXER=${helperPath}\n`}`,
      );
    }

    let cwd = neuralisDir;
    if (scenario.installedTree) {
      cwd = join(sandbox, 'installed', 'neuralis');
      cpSync(join(neuralisDir, 'scripts'), join(cwd, 'scripts'), { recursive: true });
      // An installed tree resolves its dependencies (the kernel the command line imports) from its node_modules.
      symlinkSync(join(neuralisDir, 'node_modules'), join(cwd, 'node_modules'), 'dir');
    }
    const harness = join(sandbox, 'harness.mts');
    writeFileSync(
      harness,
      `import { appendFileSync, writeFileSync } from 'node:fs';
import { run } from ${JSON.stringify(join(cwd, 'scripts', 'rebuild.mts'))};
import { exitCodeFor } from ${JSON.stringify(join(cwd, 'scripts', 'cli', 'registry.mts'))};
const ctx = {
  packageDir: ${JSON.stringify(cwd)}, installDir: ${JSON.stringify(cwd)}, cwd: ${JSON.stringify(cwd)}, env: process.env, stdin: process.stdin,
  stdout: (t) => { process.stdout.write(t); }, stderr: (t) => { process.stderr.write(t); },
};
const regenerate = async () => {
  appendFileSync(${JSON.stringify(setupLogPath)}, JSON.stringify(['setup', '--compose-only']) + '\\n');
  ${scenario.installedTree && scenario.composeText !== undefined ? `writeFileSync(${JSON.stringify(join(cwd, 'docker-compose.yml'))}, ${JSON.stringify(scenario.composeText)});` : ''}
  return ${scenario.composeCode ?? 0};
};
const pendingCheck = async () => ${JSON.stringify(scenario.pending ?? [])};
let code;
try { code = await run(process.argv.slice(2), ctx, regenerate, pendingCheck); } catch (err) { code = exitCodeFor(err, ctx); }
process.exit(code);
`,
    );
    const result = spawnSync(
      process.execPath,
      [harness, ...args],
      {
        cwd,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH ?? ''}`,
          NEURALIS_HOME: home,
          XDG_CONFIG_HOME: configHome,
          FAKE_DOCKER_SCENARIO: JSON.stringify(scenario),
          FAKE_DOCKER_LOG: logPath,
          FAKE_DOCKER_STATE: statePath,
          FAKE_SIDECAR_TREE_HASH: sha256Dir(sidecarDir),
        },
      },
    );
    const readLog = (path: string): string[][] => {
      let text = '';
      try { text = readFileSync(path, 'utf8'); } catch { /* never written */ }
      return text.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as string[]);
    };
    const commands = readLog(logPath);
    const setupCommands = readLog(setupLogPath);
    let recordAfter: unknown = null;
    try {
      recordAfter = JSON.parse(readFileSync(recordPath, 'utf8'));
    } catch { /* no record */ }

    for (const command of commands) {
      assert.notDeepEqual(command, ['volume', 'prune', '--all']);
      assert.notDeepEqual(command.slice(0, 2), ['image', 'prune']);
      assert.notDeepEqual(command.slice(0, 2), ['system', 'prune']);
      if (command.slice(0, 2).join(' ') === 'compose up') {
        assert.ok(!command.includes('-f'));
      }
    }

    return { ...result, commands, setupCommands, recordAfter };
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

/** The post-build report read (`compose -p <project> config` + `ps`, `cp`) — its project name comes from the live `.env`. */
const isReportProbe = (c: string[]): boolean => (c[0] === 'compose' && c[1] === '-p') || c[0] === 'cp';

describe('neuralis:rebuild — the compose file is regenerated before the build', () => {
  it('regenerates through the setup verb, in-process, BEFORE compose up', () => {
    const result = runScenario({}, ['--no-prune', '--no-sidecar']);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.deepEqual(result.setupCommands, [['setup', '--compose-only']]);
    assert.ok(result.commands.some((c) => c[0] === 'compose' && c[1] === 'up'));
  });

  it('a pending offline upgrade is named before the build, with the stop → apply → start order; none says nothing', () => {
    const pending = runScenario({ pending: ['source-folder-v1: brain-core/source → v3'] }, ['--no-prune', '--no-sidecar']);
    assert.equal(pending.status, 0, pending.stdout + pending.stderr);
    assert.match(pending.stdout, /pending offline upgrade — the rebuilt app answers 503 until it is applied/);
    assert.match(pending.stdout, /source-folder-v1: brain-core\/source → v3/);
    assert.match(pending.stdout, /docker compose stop neuralis` → `.*upgrade --apply` → `docker compose up -d -V`/);
    assert.ok(pending.commands.some((c) => c[0] === 'compose' && c[1] === 'up'), 'the build still runs');
    const none = runScenario({}, ['--no-prune', '--no-sidecar']);
    assert.doesNotMatch(none.stdout, /pending offline upgrade/);
  });

  it('a failed regeneration stops before Docker builds anything, with its exit code', () => {
    const result = runScenario({ composeCode: 3 });
    assert.equal(result.status, 3);
    assert.deepEqual(result.commands, []);
    assert.match(result.stdout, /compose regeneration failed \(exit 3\) — nothing was built/);
  });
});

describe('neuralis:rebuild — the installed arm says what it builds', () => {
  const app = (image: string, build: boolean) =>
    `name: neuralis\nservices:\n  neuralis:\n${build ? '    build:\n      context: "/i/operator-image"\n' : ''}    image: ${image}\n    user: "1000:1000"\n\n  qdrant:\n    image: qdrant/qdrant:v1\n`;

  it('reads the app service off the generated compose: the derived image, the release image, or the monorepo build', () => {
    expect(composeAppImage(app('neuralis-neuralis:0.2.0-0123456789ab', true))).toEqual({ image: 'neuralis-neuralis:0.2.0-0123456789ab', builds: true });
    expect(composeAppImage(app('neuralisapp/neuralis:0.2.0', false))).toEqual({ image: 'neuralisapp/neuralis:0.2.0', builds: false });
    expect(composeAppImage('services:\n  neuralis:\n    build:\n      context: ..\n  qdrant:\n    image: qdrant/qdrant:v1\n')).toEqual({ image: null, builds: true });
    expect(composeAppImage(null)).toEqual({ image: null, builds: false });
  });

  it('an install folder whose record pins a package names its derived image; with none, says there is nothing to burn', () => {
    const derived = runScenario({ installedTree: true, composeText: app('neuralis-neuralis:0.2.0-0123456789ab', true) }, ['--no-prune', '--no-sidecar']);
    assert.equal(derived.status, 0, derived.stdout + derived.stderr);
    assert.match(derived.stdout, /app image {6}: .*neuralis-neuralis:0\.2\.0-0123456789ab.*derived image/);
    const plain = runScenario({ installedTree: true, composeText: app('neuralisapp/neuralis:0.2.0', false) }, ['--no-prune', '--no-sidecar']);
    assert.match(plain.stdout, /app image {6}: .*neuralisapp\/neuralis:0\.2\.0.*nothing to burn/);
    assert.deepEqual(plain.commands.filter((c) => c[0] === 'compose' && c[1] === 'up'), [['compose', 'up', '-d', '--build', '-V']]);
  });
});

describe('neuralis:rebuild — the build report after a green build', () => {
  it('names every UI module the build refused for this host', () => {
    const result = runScenario({
      report: { uiCompat: { checked: 3, refused: [{ packageId: '@acme/probe', reason: 'react-major' }] } },
    }, ['--no-prune', '--no-sidecar']);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /UI module refused: .*@acme\/probe.* \(react-major\)/);
    assert.equal(result.recordAfter, null);
  });

  it('moves the burned rows of the install record to `image` after a green build, and prints the burn plan before Docker', () => {
    const row = (name: string, state: string, extra: Record<string, unknown> = {}) => ({
      name, kind: 'code', scope: { level: 'platform' }, source: { source: 'npm', package: name }, origin: 'npm', approvedAt: '2026-11-24T00:00:00.000Z', approvedBy: 'owner', state, ...extra,
    });
    const SRI = `sha512-${Buffer.alloc(64, 1).toString('base64')}`;
    const record = { version: 3, packages: [
      row('@acme/new', 'installed', { pin: { integrity: SRI, version: '1.0.0' }, contentHash: 'a'.repeat(64), dir: 'npm/@acme/new/1.0.0' }),
      row('@acme/ops', 'image-pending', { pin: { version: '2.0.0' }, approvedBy: 'operator' }),
      row('@acme/gone', 'image-removed', { pin: { integrity: SRI }, contentHash: 'a'.repeat(64) }),
    ] };
    const burned = { burned: [
      { name: '@acme/new', version: '1.0.0', integrity: SRI, contentHash: 'b'.repeat(64) },
      { name: '@acme/ops', version: '2.0.0', integrity: SRI, contentHash: 'c'.repeat(64) },
    ] };
    const result = runScenario({ record, report: { uiCompat: { checked: 1, refused: [] }, burned } }, ['--no-prune', '--no-sidecar']);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /burn: 1 enterprise package \(neuralis\/package\.json\), 0 private-registry, 0 install-script · 1 package run from packages\/cache \(not burned\)/);
    assert.match(result.stdout, /burned {9}: .*@acme\/ops@2\.0\.0/);
    assert.match(result.stdout, /stays out {6}: .*@acme\/gone.*removed/);
    assert.ok(result.stdout.indexOf('burn: ') < result.stdout.indexOf('install record   :'), 'the plan prints before the build report');
    const after = (result.recordAfter as { packages: Array<Record<string, unknown>> }).packages;
    assert.deepEqual(after.map((r) => [r.name, r.state]), [['@acme/new', 'image'], ['@acme/ops', 'image']]);
    // No stored tree in <home>/packages/cache: the image copy's hash is the record's now.
    assert.equal(after[0]!.contentHash, 'b'.repeat(64));
    assert.deepEqual(after[1]!.pin, { version: '2.0.0', integrity: SRI });
    assert.equal(after[1]!.approvedBy, 'operator');
    assert.match(result.stdout, /@acme\/gone: removed — out of the image, its row deleted/);
  });
});

describe('applyBurnTransition — the record by what the image carries', () => {
  const SRI = `sha512-${Buffer.alloc(64, 1).toString('base64')}`;
  const OTHER = `sha512-${Buffer.alloc(64, 2).toString('base64')}`;
  const row = (name: string, state: string, extra: Record<string, unknown> = {}) => ({
    name, kind: 'code', scope: { level: 'platform' }, source: { source: 'npm', package: name }, origin: 'npm', approvedAt: '2026-11-24T00:00:00.000Z', approvedBy: 'owner', state,
    ...(state === 'image-pending' ? {} : { pin: { integrity: SRI }, contentHash: 'a'.repeat(64) }),
    ...(state === 'installed' || state === 'linked' ? { dir: `npm/${name}/1.0.0` } : {}), ...extra,
  });
  /** A v3 record; `stored`: the rows whose store folder holds their tree (each gets its `dir`). */
  function homeWith(packages: Array<Record<string, unknown>>, stored: string[] = []): string {
    const home = mkdtempSync(join(tmpdir(), 'neuralis-transition-'));
    mkdirSync(join(home, 'app', 'config'), { recursive: true });
    const rows = packages.map((r) => (stored.includes(r.name as string) ? { ...r, dir: `npm/${r.name as string}/1.0.0` } : r));
    writeFileSync(join(home, 'app', 'config', 'packages.lock.json'), JSON.stringify({ version: 3, packages: rows }));
    for (const name of stored) {
      mkdirSync(join(home, 'packages', 'cache', 'npm', ...name.split('/'), '1.0.0'), { recursive: true });
      writeFileSync(join(home, 'packages', 'cache', 'npm', ...name.split('/'), '1.0.0', 'package.json'), JSON.stringify({ name, version: '1.0.0' }));
    }
    return home;
  }
  const read = (home: string) => (JSON.parse(readFileSync(join(home, 'app', 'config', 'packages.lock.json'), 'utf8')) as { packages: Array<Record<string, unknown>> }).packages;

  it('other bytes than the pin, or an image row the image lacks, is named and left as it was; a row that runs from its store folder, linked and refused rows are never touched', () => {
    const home = homeWith([
      row('@acme/drift', 'image-stale'),
      row('@acme/missing', 'installed'),
      { ...row('@acme/dev', 'linked'), source: { source: 'path', path: '/w/dev' }, origin: 'local', dir: 'local/@acme/dev/1.0.0', pin: undefined },
      row('@acme/lost', 'image'),
      row('@acme/no', 'refused', { reason: 'bad' }),
    ], ['@acme/drift']);
    try {
      const moved = applyBurnTransition(home, [{ name: '@acme/drift', version: '1.0.0', integrity: OTHER, contentHash: 'b'.repeat(64) }]);
      expect(moved.ok).toBe(false);
      expect(moved.lines).toEqual([
        '@acme/drift: the image carries other bytes than the record pins — unchanged (image-stale)',
        '@acme/lost: image, but the image does not carry it — unchanged',
      ]);
      expect(read(home).map((r) => [r.name, r.state]).sort()).toEqual([['@acme/dev', 'linked'], ['@acme/drift', 'image-stale'], ['@acme/lost', 'image'], ['@acme/missing', 'installed'], ['@acme/no', 'refused']]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('a row burned from its stored tree keeps that tree\'s hash; a registry row with no stored tree takes the image copy\'s', () => {
    const home = homeWith([row('@acme/a', 'installed'), row('@acme/b', 'image-stale')], ['@acme/a']);
    try {
      const burned = [{ name: '@acme/a', version: '1.0.0', contentHash: 'a'.repeat(64), fromTree: true }, { name: '@acme/b', version: '1.0.0', integrity: SRI, contentHash: 'c'.repeat(64) }];
      expect(applyBurnTransition(home, burned).ok).toBe(true);
      expect(read(home).map((r) => [r.name, r.state, r.contentHash])).toEqual([['@acme/a', 'image', 'a'.repeat(64)], ['@acme/b', 'image', 'c'.repeat(64)]]);
      // A second run moves nothing more.
      expect(applyBurnTransition(home, burned).lines).toEqual(['2 burned row(s) already image']);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('a removed image row: its bytes already gone — the burn takes the other row by its pin, and the move deletes the removed row', async () => {
    const { burnContextFiles } = await import('../setup/compose.mts');
    const home = homeWith([row('@acme/gone', 'image-removed'), row('@acme/keep', 'image', { pin: { integrity: SRI, version: '1.0.0' } })]);
    try {
      const { plan, problems } = planBurn(home);
      expect(problems).toEqual([]);
      expect(plan.dependencies).toEqual({ '@acme/keep': '1.0.0' });
      expect(plan.skipped).toEqual([{ name: '@acme/gone', reason: 'removed — this rebuild leaves it out of the image' }]);
      const context = burnContextFiles(plan);
      expect(Object.keys(JSON.parse(context['burn.json']!).dependencies)).toEqual(['@acme/keep']);
      const moved = applyBurnTransition(home, [{ name: '@acme/keep', version: '1.0.0', integrity: SRI, contentHash: 'c'.repeat(64) }]);
      expect(moved).toEqual({ ok: true, stale: false, lines: ['@acme/gone: removed — out of the image, its row deleted'] });
      expect(read(home).map((r) => [r.name, r.state, r.contentHash])).toEqual([['@acme/keep', 'image', 'c'.repeat(64)]]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('a record the running host writes between the read and the rename is kept as the host wrote it — stale, named, nothing booked', async () => {
    const hostWrite = JSON.stringify({ version: 3, packages: [row('@acme/a', 'installed'), row('@acme/approved', 'installed')] });
    vi.resetModules();
    vi.doMock('../setup/compose.mts', async (importOriginal) => {
      const real = await importOriginal<typeof import('../setup/compose.mts')>();
      return {
        ...real,
        replaceRecordIfUnchanged: (path: string, readText: string | null, text: string) => {
          writeFileSync(path, hostWrite); // an approval lands in the same instant
          return real.replaceRecordIfUnchanged(path, readText, text);
        },
      };
    });
    const home = homeWith([row('@acme/a', 'installed')]);
    try {
      const { applyBurnTransition: guarded } = await import('../rebuild.mts');
      const moved = guarded(home, [{ name: '@acme/a', version: '1.0.0', integrity: SRI, contentHash: 'c'.repeat(64) }]);
      expect(moved.ok).toBe(false);
      expect(moved.stale).toBe(true);
      expect(moved.lines).toHaveLength(1);
      expect(moved.lines[0]).toMatch(/^the install record changed while the rebuild read it .*nothing was written over it; run the command again \(`.*rebuild`\)/);
      expect(readFileSync(join(home, 'app', 'config', 'packages.lock.json'), 'utf8')).toBe(hostWrite);
      expect(readdirSync(join(home, 'app', 'config'))).toEqual(['packages.lock.json']);
    } finally {
      vi.doUnmock('../setup/compose.mts');
      vi.resetModules();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('control: no record, nothing to move and nothing written', () => {
    const home = mkdtempSync(join(tmpdir(), 'neuralis-transition-'));
    try {
      expect(applyBurnTransition(home, [])).toEqual({ ok: true, stale: false, lines: [] });
      expect(existsSync(join(home, 'app'))).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('neuralis:rebuild cache guard', () => {
  it('returns the exact build failure and runs no cleanup', () => {
    const result = runScenario({ buildCode: 23 });

    assert.equal(result.status, 23);
    assert.deepEqual(result.commands, [
      ['compose', 'up', '-d', '--build', '-V'],
    ]);
  });

  it('honors the explicit --no-prune opt-out after a green build', () => {
    const result = runScenario({}, ['--no-prune']);

    assert.equal(
      result.status,
      0,
      `${result.stdout}\n${result.stderr}\n${result.error?.message ?? ''}\nsignal=${result.signal}`,
    );
    assert.deepEqual(result.commands.filter((c) => !isReportProbe(c)), [
      ['compose', 'up', '-d', '--build', '-V'],
      ['image', 'inspect', '--format', `{{ index .Config.Labels "${SIDECAR_LABEL}" }}`, SIDECAR_IMAGE],
    ]);
  });

  it('accepts a measurable cache below the hard limit without a hard prune', () => {
    const result = runScenario({ measurements: ['37.49GB'] });

    assert.equal(
      result.status,
      0,
      `${result.stdout}\n${result.stderr}\n${result.error?.message ?? ''}\nsignal=${result.signal}`,
    );
    assert.ok(
      result.commands.some(
        (command) =>
          JSON.stringify(command) ===
          JSON.stringify([
            'builder',
            'prune',
            '--all',
            '-f',
            '--max-used-space',
            '35GB',
          ]),
      ),
    );
    assert.equal(
      result.commands.filter(
        (command) =>
          command[0] === 'builder' &&
          command[1] === 'prune' &&
          !command.includes('--max-used-space'),
      ).length,
      0,
    );
  });

  it('hard-prunes an oversized cache and verifies the result', () => {
    const result = runScenario({ measurements: ['63.3GB', '12GB'] });

    assert.equal(result.status, 0);
    assert.ok(
      result.commands.some(
        (command) =>
          JSON.stringify(command) ===
          JSON.stringify(['builder', 'prune', '--all', '-f']),
      ),
    );
    assert.match(result.stdout, /verified/);
  });

  it('hard-prunes when the first measurement is unavailable', () => {
    const result = runScenario({ measurements: [null, '8GB'] });

    assert.equal(result.status, 0);
    assert.ok(
      result.commands.some(
        (command) =>
          JSON.stringify(command) ===
          JSON.stringify(['builder', 'prune', '--all', '-f']),
      ),
    );
  });

  it('fails when the hard prune command fails', () => {
    const result = runScenario({
      measurements: ['63.3GB'],
      hardCode: 9,
    });

    assert.equal(result.status, 1);
    assert.doesNotMatch(result.stdout, /done\./);
  });

  for (const { name, after } of [
    { name: 'unmeasurable', after: null },
    { name: 'still above 40GB', after: '41GB' },
  ]) {
    it(`fails when the post-hard-prune cache is ${name}`, () => {
      const result = runScenario({ measurements: ['63.3GB', after] });

      assert.equal(result.status, 1);
      assert.doesNotMatch(result.stdout, /done\./);
    });
  }

  it('accepts the exact 40GB boundary', () => {
    const result = runScenario({ measurements: ['40GB'] });

    assert.equal(result.status, 0);
    assert.match(result.stdout, /at\/below hard guard 40GB/);
  });

  it('after a green rebuild the server device gets a MEASURED helper-drift line naming `neuralis device install`', () => {
    const installed = 'stale-helper-bytes';
    const result = runScenario({
      measurements: ['1GB'],
      hostPlane: { imageSha: createHash('sha256').update('fresh-helper-bytes').digest('hex'), installedContent: installed },
    });
    assert.equal(result.status, 0);
    assert.match(result.stdout, /device helper\s+: .*differs from the new image/);
    assert.match(result.stdout, /npm install -g @neuralis\/cli@<this release>.*neuralis device install/);
    assert.ok(result.commands.some((cmd) => cmd[0] === 'exec' && cmd[2] === 'sha256sum'));
  });

  it('control: a device helper that matches the new image reports so, no install hint', () => {
    const installed = 'fresh-helper-bytes';
    const result = runScenario({
      measurements: ['1GB'],
      hostPlane: { imageSha: createHash('sha256').update(installed).digest('hex'), installedContent: installed },
    });
    assert.equal(result.status, 0);
    assert.match(result.stdout, /device helper\s+: .*matches the new image/);
    assert.doesNotMatch(result.stdout, /neuralis device install/);
  });

  it('control: no device service, or an unconfined one naming no helper ⇒ no docker exec, no helper line', () => {
    for (const scenario of [{ measurements: ['1GB'] }, { measurements: ['1GB'], hostPlane: { imageSha: 'b'.repeat(64), installedContent: 'x', unconfined: true } }]) {
      const result = runScenario(scenario);
      assert.equal(result.status, 0);
      assert.doesNotMatch(result.stdout, /device helper/);
      assert.ok(!result.commands.some((cmd) => cmd[0] === 'exec'));
    }
  });
});


describe('neuralis:rebuild sidecar image — built only when there is a reason', () => {
  const inspect = (cmd: string[]) => cmd[0] === 'image' && cmd[1] === 'inspect';
  const build = (cmd: string[]) => cmd[0] === 'build';

  it('a MISSING image is built once, labelled with the tree hash, after the app build', () => {
    const result = runScenario({ sidecarLabel: null }, ['--no-prune']);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const builds = result.commands.filter(build);
    assert.equal(builds.length, 1);
    assert.deepEqual(builds[0].slice(0, 5), ['build', '-f', join(sidecarDir, 'Dockerfile'), '-t', SIDECAR_IMAGE]);
    assert.equal(builds[0][6], `${SIDECAR_LABEL}=${sha256Dir(sidecarDir)}`);
    assert.equal(builds[0][7], sidecarDir);
    assert.ok(result.commands.findIndex(build) > result.commands.findIndex((c) => c[0] === 'compose' && c[1] === 'up'));
    assert.match(result.stdout, /sidecar image\s+: .*missing — building/);
  });

  it('a label that MATCHES the tree is one line and no build (the D7 rule)', () => {
    const result = runScenario({}, ['--no-prune']);
    assert.equal(result.status, 0);
    assert.equal(result.commands.filter(inspect).length, 1);
    assert.equal(result.commands.filter(build).length, 0);
    assert.match(result.stdout, /up to date .* — not rebuilt/);
  });

  it('a label that DIFFERS from the tree rebuilds', () => {
    const result = runScenario({ sidecarLabel: 'f'.repeat(64) }, ['--no-prune']);
    assert.equal(result.status, 0);
    assert.equal(result.commands.filter(build).length, 1);
    assert.match(result.stdout, /source changed .* — building/);
  });

  it('--no-sidecar skips the step entirely and is NOT forwarded to compose', () => {
    const result = runScenario({ sidecarLabel: null }, ['--no-prune', '--no-sidecar']);
    assert.equal(result.status, 0);
    assert.deepEqual(result.commands.filter((c) => !isReportProbe(c)), [['compose', 'up', '-d', '--build', '-V']]);
    assert.match(result.stdout, /skipped \(--no-sidecar\)/);
  });

  it('a failed sidecar build is NOT fatal — the rebuild still exits 0 and cleanup still runs', () => {
    const result = runScenario({ sidecarLabel: null, sidecarBuildCode: 7, measurements: ['1GB'] });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /sidecar image build failed \(exit 7\)/);
    assert.ok(result.commands.some((c) => c[0] === 'volume' && c[1] === 'prune'));
  });

  it('an INSTALLED tree (no packages/ beside scripts/) skips the step by name — never an ENOENT after the app is up', () => {
    const result = runScenario({ installedTree: true, sidecarLabel: null, measurements: ['1GB'] });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(result.commands.filter((c) => c[0] === 'image' || c[0] === 'build').length, 0);
    assert.match(result.stdout, /skipped — no .* \(installed tree; the sidecar image is not distributed there yet\)/);
    assert.ok(result.commands.some((c) => c[0] === 'volume' && c[1] === 'prune'));
  });

  it('a failed APP build never reaches the sidecar step', () => {
    const result = runScenario({ buildCode: 23, sidecarLabel: null });
    assert.equal(result.status, 23);
    assert.equal(result.commands.filter(inspect).length, 0);
  });
});
