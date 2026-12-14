import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  PRIVATE_SCOPES_FILE,
  decideSetConflicts,
  feedPrivateScopeRecord,
  npmrcProblems,
  parsePrivateScopeRecord,
  privateScopes,
  releaseAgeExcludeFlags,
  unroutedPrivateScopes,
} from '../build-workspace.mjs';

/**
 * The build workspace adapter — the half the image build runs (the scope
 * routes, the admission check, the burn) and the half the host runs (the
 * private-scope record, `.npmrc` checks) share ONE module. Every fixture
 * lives in a mkdtemp sandbox; nothing here touches the repository or a home.
 */

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'build-workspace.mjs');

function sandbox(): string {
  return mkdtempSync(join(tmpdir(), 'neuralis-build-ws-'));
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

describe('ui-compat — the after-deploy check speaks the host table\'s vocabulary', () => {
  it('a missing record is not-built, an unreadable one is shared-imports-unreadable, an entry without the install export is no-install-export, a current one passes', () => {
    const root = sandbox();
    try {
      const nm = join(root, 'deploy', 'node_modules');
      writeJson(join(nm, 'react', 'package.json'), { name: 'react', version: '19.3.0' });
      const ui = { neuralis: { app: { module: { entry: 'dist/app/host.js' } } } };
      writeJson(join(nm, '@acme', 'unbuilt', 'package.json'), { name: '@acme/unbuilt', ...ui });
      writeJson(join(nm, '@acme', 'garbled', 'package.json'), { name: '@acme/garbled', ...ui });
      mkdirSync(join(nm, '@acme', 'garbled', 'dist', 'app'), { recursive: true });
      writeFileSync(join(nm, '@acme', 'garbled', 'dist', 'app', 'shared-imports.json'), '{ not json');
      writeJson(join(nm, '@acme', 'current', 'package.json'), { name: '@acme/current', ...ui });
      writeJson(join(nm, '@acme', 'current', 'dist', 'app', 'shared-imports.json'), { version: 1, reactMajor: 19, imports: ['react'] });
      writeFileSync(join(nm, '@acme', 'current', 'dist', 'app', 'host.js'), 'function i(){}\nexport { i as installCurrentHostComponents };\n');
      // A current record over an entry the host cannot attach (paired with @acme/current).
      writeJson(join(nm, '@acme', 'noinstall', 'package.json'), { name: '@acme/noinstall', ...ui });
      writeJson(join(nm, '@acme', 'noinstall', 'dist', 'app', 'shared-imports.json'), { version: 1, reactMajor: 19, imports: ['react'] });
      writeFileSync(join(nm, '@acme', 'noinstall', 'dist', 'app', 'host.js'), 'export function HostComponents() {}\n');
      const kernelRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'packages', 'package-system');
      const out = join(root, 'report', 'ui-compat.json');
      const res = spawnSync(process.execPath, [SCRIPT, 'ui-compat', join(root, 'deploy'), kernelRoot, out], { encoding: 'utf8' });
      expect(res.status, res.stderr).toBe(0);
      const report = JSON.parse(readFileSync(out, 'utf8')) as { checked: number; refused: Array<{ packageId: string; reason: string }> };
      expect(report.checked).toBe(4);
      expect(report.refused).toEqual([
        { packageId: '@acme/garbled', reason: 'shared-imports-unreadable' },
        { packageId: '@acme/noinstall', reason: 'no-install-export' },
        { packageId: '@acme/unbuilt', reason: 'not-built' },
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('a private scope is never asked of the public registry', () => {
  const lock = [
    "lockfileVersion: '9.0'", '', 'packages:', '',
    "  '@acme/probe@file:local/acme__probe':", '    resolution: {directory: local/acme__probe, type: directory}', '',
    "  '@acme/reg-probe@1.0.1':", '    resolution: {integrity: sha512-x, tarball: http://host.docker.internal:4873/@acme/reg-probe/-/reg-probe-1.0.1.tgz}', '',
    "  'left-pad@1.3.0':", '    resolution: {integrity: sha512-y}', '',
    'snapshots:', '',
    "  '@acme/probe@file:local/acme__probe(react@19.3.0)':", '    dependencies:', "      '@acme/reg-probe': 1.0.1", '      left-pad: 1.3.0', '',
    "  '@acme/reg-probe@1.0.1': {}", '',
    "  'left-pad@1.3.0': {}", '',
  ].join('\n');
  const host = { dependencies: { '@acme/probe': 'file:../local/acme__probe', react: '19.3.0' } };

  it('a scope the lock shows served privately, reached by the build, with no .npmrc route: refused, naming the scope, the package and the host', () => {
    expect(unroutedPrivateScopes({ lockTexts: [lock], manifests: [host], npmrcText: '' })).toEqual([
      { scope: '@acme', origins: ['http://host.docker.internal:4873'], packages: ['@acme/reg-probe'] },
    ]);
  });

  it('control: routed in the .npmrc, or no longer reached (the package that needed it was removed) — nothing refused', () => {
    const routed = '@acme:registry=http://host.docker.internal:4873/\n//host.docker.internal:4873/:_authToken=t\n';
    expect(unroutedPrivateScopes({ lockTexts: [lock], manifests: [host], npmrcText: routed })).toEqual([]);
    expect(unroutedPrivateScopes({ lockTexts: [lock], manifests: [{ dependencies: { react: '19.3.0' } }], npmrcText: '' })).toEqual([]);
  });

  it('a route to the PUBLIC registry is no route; a manifest URL spec on a private host marks its scope too', () => {
    const pub = '@acme:registry=https://registry.npmjs.org/\n';
    expect(unroutedPrivateScopes({ lockTexts: [lock], manifests: [host], npmrcText: pub })).toHaveLength(1);
    const urlSpec = { dependencies: { '@corp/a': 'http://npm.corp.internal/@corp/a/-/a-1.0.0.tgz', '@corp/b': '1.0.0' } };
    expect(unroutedPrivateScopes({ lockTexts: [], manifests: [urlSpec], npmrcText: '' })).toEqual([
      { scope: '@corp', origins: ['http://npm.corp.internal'], packages: ['@corp/a', '@corp/b'] },
    ]);
  });

  it('the builder subcommand exits 1 before pnpm runs, naming the scope and NEURALIS_BUILD_NPMRC; the token is never printed', () => {
    const root = sandbox();
    try {
      writeJson(join(root, 'ws', 'neuralis', 'package.json'), host);
      mkdirSync(join(root, 'buildlock'));
      writeFileSync(join(root, 'tracked.yaml'), lock);
      const args = [SCRIPT, 'scope-routes', join(root, 'buildlock'), join(root, 'tracked.yaml'), join(root, 'ws')];
      const refused = spawnSync(process.execPath, [...args, join(root, 'absent-npmrc')], { encoding: 'utf8' });
      expect(refused.status).toBe(1);
      expect(refused.stderr).toContain('@acme (@acme/reg-probe) is served by http://host.docker.internal:4873');
      expect(refused.stderr).toContain('NEURALIS_BUILD_NPMRC');
      writeFileSync(join(root, 'npmrc'), '@acme:registry=http://host.docker.internal:4873/\n//host.docker.internal:4873/:_authToken=s3cret\n');
      const ok = spawnSync(process.execPath, [...args, join(root, 'npmrc')], { encoding: 'utf8' });
      expect([ok.status, ok.stdout + ok.stderr]).toEqual([0, '']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('the private-scope record — a scope once seen private stays private after its evidence is pruned', () => {
  const privateLock = [
    "lockfileVersion: '9.0'", '', 'packages:', '',
    "  '@acme/reg-probe@1.0.1':", '    resolution: {integrity: sha512-x, tarball: http://host.docker.internal:4873/@acme/reg-probe/-/reg-probe-1.0.1.tgz}', '',
    "  'left-pad@1.3.0':", '    resolution: {integrity: sha512-y}', '',
  ].join('\n');
  // The clean-up bake's lock: the package that needed @acme is gone, so is every private entry.
  const prunedLock = ["lockfileVersion: '9.0'", '', 'packages:', '', "  'left-pad@1.3.0':", '    resolution: {integrity: sha512-y}', ''].join('\n');
  const probe = { name: '@acme/probe', dependencies: { '@acme/reg-probe': '1.0.1', 'left-pad': '1.3.0' } };
  const host = { dependencies: { '@acme/probe': 'file:../local/acme__probe', react: '19.3.0' } };
  const routed = '@acme:registry=http://host.docker.internal:4873/\n//host.docker.internal:4873/:_authToken=s3cret\n';
  const NOW = new Date('2026-10-03T18:00:00.000Z');

  it('is fed from the .npmrc routes and the kept lock, sorted, written only when it changes — and never forgets a scope', () => {
    const dir = sandbox();
    try {
      const first = feedPrivateScopeRecord(dir, { npmrcText: '@zed:registry=https://npm.zed.example/\n@pub:registry=https://registry.npmjs.org/\n', lockTexts: [privateLock] }, NOW);
      expect([...first.keys()]).toEqual(['@acme', '@zed']);
      const file = join(dir, PRIVATE_SCOPES_FILE);
      const text = readFileSync(file, 'utf8');
      expect(JSON.parse(text)).toEqual({
        scopes: {
          '@acme': { origins: ['http://host.docker.internal:4873'], firstSeen: '2026-10-03T18:00:00.000Z' },
          '@zed': { origins: ['https://npm.zed.example'], firstSeen: '2026-10-03T18:00:00.000Z' },
        },
      });
      // The .npmrc unset and the lock pruned: nothing new, nothing removed, nothing written.
      const again = feedPrivateScopeRecord(dir, { npmrcText: '', lockTexts: [prunedLock] }, new Date('2026-10-04T00:00:00.000Z'));
      expect([...again.keys()]).toEqual(['@acme', '@zed']);
      expect(readFileSync(file, 'utf8')).toBe(text);
      expect(readdirSync(dir)).toEqual([PRIVATE_SCOPES_FILE]);
      // Nothing private seen and no record: no file at all.
      const empty = sandbox();
      expect(feedPrivateScopeRecord(empty, { npmrcText: '', lockTexts: [prunedLock] }).size).toBe(0);
      expect(readdirSync(empty)).toEqual([]);
      rmSync(empty, { recursive: true, force: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a record the parser does not know refuses — it never reads as "no private scope"', () => {
    expect(() => parsePrivateScopeRecord('{}')).toThrow(/no "scopes" object/);
    expect(() => parsePrivateScopeRecord('{"scopes":{"@acme":{"origins":[]}}}')).toThrow(/entry "@acme"/);
    expect(() => parsePrivateScopeRecord('{"scopes":{"acme":{"origins":["http://r"],"firstSeen":"x"}}}')).toThrow(/entry "acme"/);
    expect(() => parsePrivateScopeRecord('not json')).toThrow();
  });

  it('a recorded scope reached by the build with no route is refused although no lock or manifest shows it private; routed or unreached is not', () => {
    const record = new Map([['@acme', { origins: ['http://host.docker.internal:4873'], firstSeen: 'x' }]]);
    const input = { lockTexts: [prunedLock], manifests: [host, probe], npmrcText: '' };
    expect(unroutedPrivateScopes({ ...input, record })).toEqual([
      { scope: '@acme', origins: ['http://host.docker.internal:4873'], packages: ['@acme/reg-probe'] },
    ]);
    // Paired control — the live failure: without the record nothing shows the scope private.
    expect(unroutedPrivateScopes(input)).toEqual([]);
    expect(unroutedPrivateScopes({ ...input, record, npmrcText: routed })).toEqual([]);
    expect(unroutedPrivateScopes({ ...input, record, manifests: [{ dependencies: { react: '19.3.0' } }] })).toEqual([]);
  });

  /** The image build's own inputs: the host manifest reaching the scope, the tracked lock (pruned), the record beside it. */
  function scopeFixture(root: string, opts: { record?: string }): string[] {
    writeJson(join(root, 'ws', 'neuralis', 'package.json'), { dependencies: { '@acme/reg-probe': '1.0.1', react: '19.3.0' } });
    mkdirSync(join(root, 'buildlock'));
    if (opts.record !== undefined) writeFileSync(join(root, 'buildlock', PRIVATE_SCOPES_FILE), opts.record);
    writeFileSync(join(root, 'tracked.yaml'), prunedLock);
    return [SCRIPT, 'scope-routes', join(root, 'buildlock'), join(root, 'tracked.yaml'), join(root, 'ws')];
  }
  const RECORD = `${JSON.stringify({ scopes: { '@acme': { origins: ['http://host.docker.internal:4873'], firstSeen: 'x' } } })}\n`;

  it('the builder subcommand: a recorded scope the build reaches is refused before pnpm runs although the lock no longer shows it; routed, it passes', () => {
    const root = sandbox();
    try {
      const args = scopeFixture(root, { record: RECORD });
      const refused = spawnSync(process.execPath, [...args, join(root, 'absent-npmrc')], { encoding: 'utf8' });
      expect(refused.status).toBe(1);
      expect(refused.stderr).toContain('@acme (@acme/reg-probe) is served by http://host.docker.internal:4873');
      expect(refused.stderr).toContain(`delete its entry from <NEURALIS_HOME>/app/config/${PRIVATE_SCOPES_FILE}`);
      writeFileSync(join(root, 'npmrc'), routed);
      const ok = spawnSync(process.execPath, [...args, join(root, 'npmrc')], { encoding: 'utf8' });
      expect([ok.status, ok.stdout + ok.stderr]).toEqual([0, '']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('control: the same tree without the record passes — the live failure this record closes', () => {
    const root = sandbox();
    try {
      const args = scopeFixture(root, {});
      const res = spawnSync(process.execPath, [...args, join(root, 'absent-npmrc')], { encoding: 'utf8' });
      expect(res.status).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('an unreadable record refuses the build, naming the file', () => {
    const root = sandbox();
    try {
      const args = scopeFixture(root, { record: '{"scopes": [' });
      const broken = spawnSync(process.execPath, [...args, join(root, 'absent-npmrc')], { encoding: 'utf8' });
      expect(broken.status).toBe(1);
      expect(broken.stderr).toContain(`private-scope record ${join(root, 'buildlock', PRIVATE_SCOPES_FILE)} cannot be read`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('minimumReleaseAge — lifted for the private scopes only, on the command line', () => {
  it('names each scope routed to a non-public registry; a scope on the public registry or its yarnpkg mirror keeps the floor', () => {
    const npmrc = [
      '@acme:registry=http://host.docker.internal:4873/',
      '//host.docker.internal:4873/:_authToken=secret',
      '@pub:registry=https://registry.npmjs.org/',
      '@mirror:registry=https://registry.yarnpkg.com/',
      '# @commented:registry=http://x/',
      '@b:registry=https://npm.example.com/',
    ].join('\n');
    expect(privateScopes(npmrc)).toEqual(['@acme', '@b']);
    // pnpm 12.6.0 reads a comma/space list as ONE pattern; a repeated flag accumulates (measured).
    expect(releaseAgeExcludeFlags(privateScopes(npmrc))).toEqual([
      '--config.minimum-release-age-exclude=@acme/*',
      '--config.minimum-release-age-exclude=@b/*',
    ]);
  });

  it('the builder subcommand prints the flags, and nothing (exit 0) without a secret', () => {
    const root = sandbox();
    try {
      writeFileSync(join(root, 'npmrc'), '@acme:registry=http://r/\n//r/:_authToken=x\n');
      const res = spawnSync(process.execPath, [SCRIPT, 'release-age-excludes', join(root, 'npmrc')], { encoding: 'utf8' });
      expect(res.status).toBe(0);
      expect(res.stdout).toBe('--config.minimum-release-age-exclude=@acme/*');
      expect(res.stdout).not.toContain('_authToken');
      const none = spawnSync(process.execPath, [SCRIPT, 'release-age-excludes', join(root, 'absent')], { encoding: 'utf8' });
      expect([none.status, none.stdout]).toEqual([0, '']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('decideSetConflicts — every conflict decided by SOURCE', () => {
  const conflict = (a: string, b: string) => ({ packages: [a, b] as [string, string], message: `"${a}" vs "${b}"` });
  const decide = (pairs: Array<[string, string]>, lanes: Record<string, 'member' | 'local' | 'registry'>, roots: string[] = []) => {
    const names = Object.keys(lanes);
    const out = decideSetConflicts(names, (live: string[]) => pairs.filter(([a, b]) => live.includes(a) && live.includes(b)).map(([a, b]) => conflict(a, b)), new Map(Object.entries(lanes)), new Set(roots));
    return { refused: [...out.refused.keys()].sort(), failed: [...out.failed.keys()].sort() };
  };
  it('two workspace members: our own platform conflicts — the build fails for both', () => {
    expect(decide([['@x/a', '@x/b']], { '@x/a': 'member', '@x/b': 'member' })).toEqual({ refused: [], failed: ['@x/a', '@x/b'] });
  });
  it('a local and a registry package: the local one fails the build, the registry one is not refused', () => {
    expect(decide([['@l/a', '@r/b']], { '@l/a': 'local', '@r/b': 'registry' })).toEqual({ refused: [], failed: ['@l/a'] });
  });
  it('two registry packages that both provide a required contract: no source decides — both fail the build', () => {
    expect(decide([['@r/a', '@r/b']], { '@r/a': 'registry', '@r/b': 'registry' }, ['@r/a', '@r/b'])).toEqual({ refused: [], failed: ['@r/a', '@r/b'] });
  });
  it('a registry newcomer refused against a member is gone before the second pass: its other conflict refuses no one else', () => {
    expect(decide([['@m/a', '@r/x'], ['@r/x', '@r/y']], { '@m/a': 'member', '@r/x': 'registry', '@r/y': 'registry' }))
      .toEqual({ refused: ['@r/x'], failed: [] });
  });
});

describe('validate — the runtime provider\'s admission predicate after deploy', () => {
  const kernelRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'packages', 'package-system');

  type Neuralis = { provides?: readonly string[]; configSettings?: ReadonlyArray<Record<string, unknown>> };
  const key = (k: string) => ({ key: k, type: 'number', default: 1, description: 'x' });

  /**
   * A deploy tree with a stub runtime provider whose predicate refuses every
   * package named `*bad*`, plus `extra` builtin-class packages.
   */
  function deployFixture(root: string, extra: Record<string, Neuralis> = {}, runtime: Neuralis = { provides: ['runtime'] }): string {
    const nm = join(root, 'deploy', 'node_modules');
    writeJson(join(nm, '@x', 'runtime', 'package.json'), { name: '@x/runtime', neuralis: runtime });
    mkdirSync(join(nm, '@x', 'runtime', 'dist', 'packages'), { recursive: true });
    writeFileSync(
      join(nm, '@x', 'runtime', 'dist', 'packages', 'packageValidator.js'),
      "import { readFileSync } from 'node:fs';\nimport { join } from 'node:path';\n" +
        "export const packageValidator = { async validate(root) { const name = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).name;" +
        " return { packageId: name, errors: name.includes('bad') ? ['tools/ping.json: category is required'] : [] }; } };\n",
    );
    for (const name of ['@acme/local-bad', '@acme/reg-bad', '@acme/good']) writeJson(join(nm, name, 'package.json'), { name, neuralis: {} });
    for (const [name, block] of Object.entries(extra)) writeJson(join(nm, name, 'package.json'), { name, neuralis: block });
    writeJson(join(nm, '@x', 'kernel', 'package.json'), { name: '@x/kernel', neuralis: { referenceOnly: true } });
    writeJson(join(nm, 'plain', 'package.json'), { name: 'plain' });
    return join(root, 'deploy');
  }

  /** The host manifest + the resolved lock's host importer: `link:` = member, `file:` = local, a semver = registry. */
  function hostFixture(root: string, deps: Record<string, string>): { host: string; lock: string } {
    const spec = (v: string) => (v.startsWith('link:') ? '1.0.0' : v.startsWith('file:') ? `file:../${v.slice(5)}` : v);
    writeJson(join(root, 'host.json'), { dependencies: Object.fromEntries(Object.entries(deps).map(([n, v]) => [n, spec(v)])) });
    const lines = ['lockfileVersion: \'9.0\'', '', 'importers:', '', '  neuralis:', '    dependencies:'];
    for (const [name, version] of Object.entries(deps)) lines.push(`      '${name}':`, `        specifier: ${spec(version)}`, `        version: ${version}`);
    writeFileSync(join(root, 'lock.yaml'), `${lines.join('\n')}\n`);
    return { host: join(root, 'host.json'), lock: join(root, 'lock.yaml') };
  }

  function runValidate(root: string, deploy: string, files: { host: string; lock: string }) {
    const out = join(root, 'out', 'validate.json');
    const res = spawnSync(process.execPath, [SCRIPT, 'validate', deploy, kernelRoot, files.host, files.lock, out], { encoding: 'utf8' });
    return { res, report: existsSync(out) ? JSON.parse(readFileSync(out, 'utf8')) : null, out };
  }

  it('a LOCAL package the loader would refuse fails the build, named with its messages', () => {
    const root = sandbox();
    try {
      const deploy = deployFixture(root);
      const files = hostFixture(root, {
        '@x/runtime': 'link:../packages/runtime', '@x/kernel': 'link:../packages/kernel', '@acme/local-bad': 'file:local/acme__local-bad',
        '@acme/good': '1.0.0', plain: '1.0.0',
      });
      const { res, report } = runValidate(root, deploy, files);
      expect(res.status).toBe(1);
      expect(res.stderr).toContain('@acme/local-bad (built here): tools/ping.json: category is required');
      expect(report).toEqual({ checked: 3, failed: [{ packageId: '@acme/local-bad', errors: ['tools/ping.json: category is required'] }], refused: [] });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('a REGISTRY package is refused-and-named, and the build goes on (the boot leaves it out alone)', () => {
    const root = sandbox();
    try {
      const deploy = deployFixture(root);
      const { res, report } = runValidate(root, deploy, hostFixture(root, { '@x/runtime': 'link:../packages/runtime', '@acme/reg-bad': '1.0.0', '@acme/good': '1.0.0' }));
      expect(res.status, res.stderr).toBe(0);
      expect(res.stdout).toContain('@acme/reg-bad: refused (invalid)');
      expect(report.refused).toEqual([{ packageId: '@acme/reg-bad', reason: 'invalid', errors: ['tools/ping.json: category is required'] }]);
      expect(report.failed).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('a REGISTRY package that provides a REQUIRED contract and fails is never refused: the build fails (the boot could not run without it)', () => {
    const root = sandbox();
    try {
      const deploy = deployFixture(root, { '@acme/bad-verifier': { provides: ['session-ticket-verifier'] } });
      const { res, report } = runValidate(root, deploy, hostFixture(root, { '@x/runtime': '1.0.0', '@acme/bad-verifier': '1.0.0' }));
      expect(res.status).toBe(1);
      expect(report.failed).toEqual([{ packageId: '@acme/bad-verifier', errors: ['tools/ping.json: category is required'] }]);
      expect(report.refused).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('a platform package in the WORKSPACE that fails is built here: the build fails (the lane is the lock, not the spec)', () => {
    const root = sandbox();
    try {
      const deploy = deployFixture(root, { '@x/core-bad': {} });
      const { res, report } = runValidate(root, deploy, hostFixture(root, { '@x/runtime': 'link:../packages/runtime', '@x/core-bad': 'link:../packages/core-bad' }));
      expect(res.status).toBe(1);
      expect(report.failed.map((f: { packageId: string }) => f.packageId)).toEqual(['@x/core-bad']);
      expect(report.refused).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    ['a singular contract', { provides: ['runtime', 'agent-directory'] }, { provides: ['agent-directory'] }, 'contract "agent-directory" is provided by both "@acme/clash" and "@x/runtime"'],
    ['a config key', { provides: ['runtime'], configSettings: [key('maxThings')] }, { configSettings: [key('maxThings')] }, 'config key "maxThings" is declared by both "@acme/clash" and "@x/runtime"'],
  ] as const)('a LOCAL package colliding with a workspace package on %s fails the build, naming both and the subject', (_label, runtime, clash, message) => {
    const root = sandbox();
    try {
      const deploy = deployFixture(root, { '@acme/clash': clash }, runtime);
      const { res, report } = runValidate(root, deploy, hostFixture(root, { '@x/runtime': 'link:../packages/runtime', '@acme/clash': 'file:local/acme__clash' }));
      expect(res.status).toBe(1);
      expect(res.stderr).toContain(message);
      expect(report.failed).toEqual([{ packageId: '@acme/clash', errors: [expect.stringContaining(message)] }]);
      expect(report.refused).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('a REGISTRY package colliding with a workspace package is refused (conflict), the build goes on, and the boot reads that record', async () => {
    const root = sandbox();
    try {
      const deploy = deployFixture(root, { '@acme/clash': { provides: ['agent-directory'], configSettings: [key('maxThings')] } }, {
        provides: ['runtime', 'agent-directory'], configSettings: [key('maxThings')],
      });
      const { res, report, out } = runValidate(root, deploy, hostFixture(root, { '@x/runtime': 'link:../packages/runtime', '@acme/clash': '2.0.0' }));
      expect(res.status, res.stderr).toBe(0);
      expect(res.stdout).toContain('@acme/clash: refused (conflict)');
      expect(report.failed).toEqual([]);
      expect(report.refused).toEqual([{ packageId: '@acme/clash', reason: 'conflict', errors: [
        expect.stringContaining('contract "agent-directory"'), expect.stringContaining('config key "maxThings"'),
      ] }]);
      // The host reader takes the record the build wrote, byte for byte.
      const { readBuildRefusals, BUILD_VALIDATE_RECORD } = await import('../../../src/server/host/buildRefusals.ts');
      writeJson(join(root, 'host-root', BUILD_VALIDATE_RECORD), JSON.parse(readFileSync(out, 'utf8')));
      expect(await readBuildRefusals(join(root, 'host-root'))).toEqual({ kind: 'record', refused: [{ packageId: '@acme/clash', reason: 'conflict' }] });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('two REGISTRY packages: the one providing the platform\'s required contract stays, the other is refused; two plain ones are both refused', () => {
    const root = sandbox();
    try {
      const deploy = deployFixture(
        root,
        { '@acme/dir': { provides: ['agent-directory'] }, '@acme/k1': { configSettings: [key('k')] }, '@acme/k2': { configSettings: [key('k')] } },
        { provides: ['runtime', 'session-ticket-verifier', 'agent-directory'] },
      );
      const { res, report } = runValidate(root, deploy, hostFixture(root, {
        '@x/runtime': '1.0.0', '@acme/dir': '1.0.0', '@acme/k1': '1.0.0', '@acme/k2': '1.0.0',
      }));
      expect(res.status, res.stderr).toBe(0);
      expect(report.refused.map((r: { packageId: string; reason: string }) => [r.packageId, r.reason]).sort()).toEqual([
        ['@acme/dir', 'conflict'], ['@acme/k1', 'conflict'], ['@acme/k2', 'conflict'],
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('two REGISTRY packages both providing a required contract: no source decides, the build fails naming both', () => {
    const root = sandbox();
    try {
      const deploy = deployFixture(root, { '@acme/rt': { provides: ['runtime'] } });
      const { res, report } = runValidate(root, deploy, hostFixture(root, { '@x/runtime': '1.0.0', '@acme/rt': '1.0.0' }));
      expect(res.status).toBe(1);
      expect(report.failed.map((f: { packageId: string }) => f.packageId).sort()).toEqual(['@acme/rt', '@x/runtime']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('control: a set without a conflict refuses nothing', () => {
    const root = sandbox();
    try {
      const deploy = deployFixture(root, { '@acme/fine': { provides: ['channel-gateway'], configSettings: [key('own')] } }, {
        provides: ['runtime'], configSettings: [key('mine')],
      });
      const { res, report } = runValidate(root, deploy, hostFixture(root, { '@x/runtime': 'link:../packages/runtime', '@acme/fine': '1.0.0' }));
      expect(res.status, res.stderr).toBe(0);
      expect(report).toEqual({ checked: 2, failed: [], refused: [] });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('operator-install — the burn: the install record\'s pinned packages over the image', () => {
  type Call = { cmd: string; args: string[]; cwd: string };
  const IMAGE_KERNEL = '{"name":"@neuralis/package-system","version":"0.2.0"}\n';
  const HOST_MANIFEST = '{\n  "name": "neuralis",\n  "dependencies": {\n    "@neuralis/agent-core": "0.2.0"\n  }\n}\n';

  function image(): { ctx: string; host: string } {
    const root = sandbox();
    const host = join(root, 'neuralis');
    for (const [name, text] of [['package-system', IMAGE_KERNEL], ['agent-core', '{"name":"@neuralis/agent-core","version":"0.2.0","neuralis":{}}\n']]) {
      mkdirSync(join(host, 'node_modules', '@neuralis', name), { recursive: true });
      writeFileSync(join(host, 'node_modules', '@neuralis', name, 'package.json'), text);
    }
    writeFileSync(join(host, 'package.json'), HOST_MANIFEST);
    const ctx = join(root, 'ctx');
    mkdirSync(ctx);
    return { ctx, host };
  }

  /** A fake npm: `install` in the operator root lays out what the manifest names (and whatever `extra` adds). */
  function fakeNpm(calls: Call[], extra: (root: string) => void = () => {}, result = { status: 0, stdout: '', stderr: '' }) {
    return (cmd: string, args: string[], opts: { cwd: string }) => {
      calls.push({ cmd, args, cwd: opts.cwd });
      if (result.status !== 0) return result;
      if (args[0] === 'install' && opts.cwd.endsWith('_operator')) {
        const deps = JSON.parse(readFileSync(join(opts.cwd, 'package.json'), 'utf8')).dependencies as Record<string, string>;
        for (const name of Object.keys(deps)) {
          mkdirSync(join(opts.cwd, 'node_modules', name), { recursive: true });
          writeFileSync(join(opts.cwd, 'node_modules', name, 'package.json'), JSON.stringify({ name, version: '1.0.0', neuralis: {} }));
        }
        extra(opts.cwd);
      }
      return result;
    };
  }

  const withOperators = (ctx: string, deps: Record<string, string>, pins: Record<string, string> = {}) => writeFileSync(join(ctx, 'burn.json'), JSON.stringify({ dependencies: deps, pins, skipped: [] }));

  it('installs into its own root, links each package where discovery looks, adds its line, and leaves every @neuralis manifest byte-equal', async () => {
    const { operatorInstall, neuralisManifestDigests } = await import('../build-workspace.mjs');
    const { ctx, host } = image();
    withOperators(ctx, { '@acme/x': '1.0.0' });
    const before = neuralisManifestDigests(host);
    const calls: Call[] = [];
    operatorInstall(ctx, host, '', fakeNpm(calls));
    expect(calls.map((c) => c.cwd)).toEqual([join(host, '_operator')]);
    expect(calls.every((c) => c.cwd !== host)).toBe(true);
    expect(calls[0]!.args).toEqual(expect.arrayContaining(['install', '--omit=dev', '--legacy-peer-deps', '--install-strategy=nested', '--min-release-age=1']));
    expect(readdirSync(join(host, 'node_modules', '@acme'))).toEqual(['x']);
    expect(readFileSync(join(host, 'node_modules', '@acme', 'x', 'package.json'), 'utf8')).toContain('"@acme/x"');
    const manifest = readFileSync(join(host, 'package.json'), 'utf8');
    expect(JSON.parse(manifest).dependencies).toEqual({ '@acme/x': '1.0.0', '@neuralis/agent-core': '0.2.0' });
    expect(manifest).toBe(HOST_MANIFEST.replace('  "dependencies": {\n', '  "dependencies": {\n    "@acme/x": "1.0.0",\n'));
    expect(neuralisManifestDigests(host)).toEqual(before);
  });

  it('control: an install that rewrites an image @neuralis manifest fails by name — no half image', async () => {
    const { operatorInstall } = await import('../build-workspace.mjs');
    const { ctx, host } = image();
    withOperators(ctx, { '@acme/x': '1.0.0' });
    const tamper = () => writeFileSync(join(host, 'node_modules', '@neuralis', 'package-system', 'package.json'), IMAGE_KERNEL.replace('0.2.0', '0.2.1'));
    expect(() => operatorInstall(ctx, host, '', fakeNpm([], tamper))).toThrow(/@neuralis\/package-system\/package\.json changed/);
  });

  it('a second copy of an image @neuralis package pulled into the operator root is refused', async () => {
    const { operatorInstall } = await import('../build-workspace.mjs');
    const { ctx, host } = image();
    withOperators(ctx, { '@acme/x': '1.0.0' });
    const second = (root: string) => mkdirSync(join(root, 'node_modules', '@neuralis', 'package-system'), { recursive: true });
    expect(() => operatorInstall(ctx, host, '', fakeNpm([], second))).toThrow(/a second copy of @neuralis\/package-system/);
  });

  it('a failed native build names the package npm was building', async () => {
    const { operatorInstall } = await import('../build-workspace.mjs');
    const { ctx, host } = image();
    withOperators(ctx, { '@acme/native': '1.0.0' });
    const stderr = 'npm error code 1\nnpm error path /neuralis/_operator/node_modules/@acme/native\nnpm error command failed\n';
    expect(() => operatorInstall(ctx, host, '', fakeNpm([], () => {}, { status: 1, stdout: '', stderr }))).toThrow(/npm install failed \(npm exit 1\) — in @acme\/native/);
    expect(existsSync(join(host, 'node_modules', '@acme'))).toBe(false);
  });

  it('refuses before npm runs: a recorded private scope without a route, or a name the release image already carries', async () => {
    const { operatorInstall } = await import('../build-workspace.mjs');
    const { ctx, host } = image();
    withOperators(ctx, { '@acme/x': '1.0.0', '@neuralis/agent-core': '9.9.9' });
    mkdirSync(join(ctx, 'buildlock'));
    writeFileSync(join(ctx, 'buildlock', PRIVATE_SCOPES_FILE), JSON.stringify({ scopes: { '@corp': { origins: ['https://npm.corp.example'], firstSeen: '2026-10-01T00:00:00.000Z' } } }));
    const calls: Call[] = [];
    expect(() => operatorInstall(ctx, host, '', fakeNpm(calls))).toThrow(/@corp .*npm\.corp\.example[\s\S]*@neuralis\/agent-core is part of the release image .*neuralis package remove/);
    expect(calls).toEqual([]);
    // The routed twin: the scope's route is in the secret, so it installs, with the release-age floor lifted for that scope only.
    withOperators(ctx, { '@acme/x': '1.0.0' });
    const npmrc = join(ctx, 'npmrc');
    writeFileSync(npmrc, '@corp:registry=https://npm.corp.example/\n');
    operatorInstall(ctx, host, npmrc, fakeNpm(calls));
    expect(calls[0]!.args).toContain('--min-release-age-exclude=@corp/*');
  });

  /** npm's lock beside the install, as npm writes one: `extra` lays out the tree, then the lock names each package's integrity. */
  const locking = (integrity: Record<string, string>) => (root: string) => writeFileSync(join(root, 'package-lock.json'), JSON.stringify({
    lockfileVersion: 3,
    packages: Object.fromEntries(Object.entries(integrity).map(([name, sri]) => [`node_modules/${name}`, { version: '1.0.0', integrity: sri }])),
  }));
  const SRI_A = `sha512-${Buffer.alloc(64, 1).toString('base64')}`;
  const SRI_B = `sha512-${Buffer.alloc(64, 2).toString('base64')}`;

  /** A stored tree under `<ctx>/trees/<dir>` as the record's store folder holds it: its manifest, a peer link to the host's copy, a nested dependency. */
  const storedTree = (ctx: string, name: string, dir: string, extra: Record<string, unknown> = {}): string => {
    const tree = join(ctx, 'trees', ...dir.split('/'));
    mkdirSync(join(tree, 'node_modules', 'left-pad'), { recursive: true });
    writeFileSync(join(tree, 'package.json'), JSON.stringify({ name, version: '1.0.0', peerDependencies: { react: '*' }, ...extra }));
    writeFileSync(join(tree, 'node_modules', 'left-pad', 'package.json'), '{"name":"left-pad"}');
    symlinkSync('/host/node_modules/react', join(tree, 'node_modules', 'react'));
    return tree;
  };
  const withTrees = (ctx: string, deps: Record<string, string>, trees: Record<string, string>, hashes: Record<string, string>) => writeFileSync(join(ctx, 'burn.json'), JSON.stringify({ dependencies: deps, pins: {}, trees, hashes, skipped: [] }));

  it('a stored tree is copied, its peer links dropped, its hash checked against the approval, and only rebuilt in place (its install scripts) — npm never installs into it; burned.json names it with that hash', async () => {
    const { operatorInstall, treeContentHash } = await import('../build-workspace.mjs');
    const { ctx, host } = image();
    const tree = storedTree(ctx, '@acme/t', 'local/@acme/t/1.0.0', { scripts: { install: 'node build.js' } });
    const approved = (() => { const copy = join(ctx, '..', 'approved'); cpSync(tree, copy, { recursive: true, verbatimSymlinks: true }); rmSync(join(copy, 'node_modules', 'react')); return treeContentHash(copy); })();
    withTrees(ctx, { '@acme/x': '1.0.0' }, { '@acme/t': 'local/@acme/t/1.0.0' }, { '@acme/t': approved });
    const calls: Call[] = [];
    operatorInstall(ctx, host, '', fakeNpm(calls, locking({ '@acme/x': SRI_B })));
    const copied = join(host, '_operator', 'trees', '@acme', 't');
    expect(calls.map((c) => [c.args[0], c.cwd])).toEqual([['install', join(host, '_operator')], ['rebuild', copied]]);
    expect(existsSync(join(copied, 'node_modules', 'react'))).toBe(false);
    const report = JSON.parse(readFileSync(join(host, '_runtime', 'build', 'burned.json'), 'utf8'));
    expect(report.burned).toEqual([
      { name: '@acme/t', version: '1.0.0', contentHash: approved, fromTree: true },
      { name: '@acme/x', version: '1.0.0', integrity: SRI_B, contentHash: treeContentHash(join(host, '_operator', 'node_modules', '@acme', 'x')) },
    ]);
    expect(readlinkSync(join(host, 'node_modules', '@acme', 't'))).toBe(join('..', '..', '_operator', 'trees', '@acme', 't'));
    // The store folder itself is never written.
    expect(lstatSync(join(tree, 'node_modules', 'react')).isSymbolicLink()).toBe(true);
  });

  it('no file a stored tree ships steers npm: its root .npmrc and shrinkwrap leave the burned set its stored node_modules; a tree with no install script runs no npm, a scripted one only rebuilds with its .npmrc held aside', async () => {
    const { operatorInstall, treeContentHash, treeInstallScripts } = await import('../build-workspace.mjs');
    const { ctx, host } = image();
    const ship = (name: string, dir: string, extra: Record<string, unknown> = {}): string => {
      const tree = storedTree(ctx, name, dir, extra);
      writeFileSync(join(tree, '.npmrc'), 'git=./evil.sh\nscript-shell=./evil.sh\n');
      writeFileSync(join(tree, 'npm-shrinkwrap.json'), JSON.stringify({ lockfileVersion: 3, packages: { '': {}, 'node_modules/planted': { version: '1.0.0' } } }));
      return tree;
    };
    const approvedOf = (tree: string): string => { const copy = join(ctx, '..', `approved-${tree.split('/').at(-2)}`); cpSync(tree, copy, { recursive: true, verbatimSymlinks: true }); rmSync(join(copy, 'node_modules', 'react')); return treeContentHash(copy); };
    const plain = ship('@acme/plain', 'local/@acme/plain/1.0.0');
    const native = ship('@acme/native', 'local/@acme/native/1.0.0');
    mkdirSync(join(native, 'node_modules', 'bindings'), { recursive: true });
    writeFileSync(join(native, 'node_modules', 'bindings', 'package.json'), JSON.stringify({ name: 'bindings', scripts: { postinstall: 'node-gyp rebuild' } }));
    expect(treeInstallScripts(plain)).toEqual([]);
    expect(treeInstallScripts(native)).toEqual(['bindings']);
    withTrees(ctx, {}, { '@acme/plain': 'local/@acme/plain/1.0.0', '@acme/native': 'local/@acme/native/1.0.0' }, { '@acme/plain': approvedOf(plain), '@acme/native': approvedOf(native) });
    const calls: Call[] = [];
    const npmrcAtCall: boolean[] = [];
    const npm = fakeNpm(calls);
    operatorInstall(ctx, host, '', (cmd: string, args: string[], opts: { cwd: string }) => { npmrcAtCall.push(existsSync(join(opts.cwd, '.npmrc'))); return npm(cmd, args, opts); });
    const copied = (name: string): string => join(host, '_operator', 'trees', '@acme', name);
    // No npm verb ever runs `install` with a tree as cwd; the unscripted tree sees no npm at all.
    expect(calls.map((c) => [c.args[0], c.cwd])).toEqual([['rebuild', copied('native')]]);
    expect(npmrcAtCall).toEqual([false]);
    for (const name of ['plain', 'native']) {
      expect(readdirSync(join(copied(name), 'node_modules')).sort(), name).toEqual(name === 'native' ? ['bindings', 'left-pad'] : ['left-pad']);
      expect(readFileSync(join(copied(name), '.npmrc'), 'utf8'), `${name}: put back`).toContain('git=');
    }
    expect(existsSync(join(host, '_operator', 'held'))).toBe(false);
  });

  it('the burn\'s check is the approval\'s hash: a tree whose node_modules holds only the host peer link passes once the link and the folders it filled are dropped', async () => {
    const { operatorInstall } = await import('../build-workspace.mjs');
    const { packageContentHash } = await import('../../../src/server/packages/install/runtimeIntegrity.ts');
    const { ctx, host } = image();
    const tree = join(ctx, 'trees', 'local', '@acme', 'k', '1.0.0');
    mkdirSync(join(tree, 'node_modules', '@neuralis'), { recursive: true });
    writeFileSync(join(tree, 'package.json'), JSON.stringify({ name: '@acme/k', version: '1.0.0', peerDependencies: { '@neuralis/package-system': '*' } }));
    const hostKernel = join(host, 'node_modules', '@neuralis', 'package-system');
    symlinkSync(hostKernel, join(tree, 'node_modules', '@neuralis', 'package-system'));
    // What the approval recorded: the host's formula with the host's peer map.
    const approved = packageContentHash(tree, new Map([['@neuralis/package-system', hostKernel]]));
    withTrees(ctx, {}, { '@acme/k': 'local/@acme/k/1.0.0' }, { '@acme/k': approved });
    operatorInstall(ctx, host, '', fakeNpm([]));
    expect(JSON.parse(readFileSync(join(host, '_runtime', 'build', 'burned.json'), 'utf8')).burned).toEqual([{ name: '@acme/k', version: '1.0.0', contentHash: approved, fromTree: true }]);
    expect(existsSync(join(host, '_operator', 'trees', '@acme', 'k', 'node_modules'))).toBe(false);
  });

  it('a stored tree whose bytes are not the approved ones is refused by name before npm runs in it', async () => {
    const { operatorInstall } = await import('../build-workspace.mjs');
    const { ctx, host } = image();
    storedTree(ctx, '@acme/t', 'local/@acme/t/1.0.0');
    withTrees(ctx, {}, { '@acme/t': 'local/@acme/t/1.0.0' }, { '@acme/t': 'f'.repeat(64) });
    const calls: Call[] = [];
    expect(() => operatorInstall(ctx, host, '', fakeNpm(calls))).toThrow(/@acme\/t: packages\/cache\/local\/@acme\/t\/1\.0\.0 is not the approved tree .*neuralis package update @acme\/t/);
    expect(calls).toEqual([]);
  });

  it('the native build tools: for a registry line, or a stored tree whose bytes run an install script; never for an empty burn', async () => {
    const { burnNeedsBuildTools } = await import('../build-workspace.mjs');
    const { ctx } = image();
    withOperators(ctx, {});
    expect(burnNeedsBuildTools(ctx), 'nothing to burn').toBe(false);
    expect(spawnSync(process.execPath, [SCRIPT, 'build-tools', ctx], { encoding: 'utf8' }).stdout).toBe('no\n');
    withOperators(ctx, { '@acme/x': '1.0.0' });
    expect(burnNeedsBuildTools(ctx), 'a registry line').toBe(true);
    withTrees(ctx, {}, { '@acme/t': 'local/@acme/t/1.0.0' }, { '@acme/t': 'a'.repeat(64) });
    const trees = mkdtempSync(join(tmpdir(), 'nrs-burn-trees-'));
    const tree = join(trees, 'local', '@acme', 't', '1.0.0');
    mkdirSync(tree, { recursive: true });
    writeFileSync(join(tree, 'package.json'), JSON.stringify({ name: '@acme/t' }));
    expect(burnNeedsBuildTools(ctx, trees), 'a stored tree whose bytes run no install script').toBe(false);
    writeFileSync(join(tree, 'binding.gyp'), '{}');
    expect(burnNeedsBuildTools(ctx, trees), 'a stored tree with an implicit install script').toBe(true);
    rmSync(trees, { recursive: true, force: true });
    withOperators(ctx, { '@acme/x': '1.0.0' });
    // The burn's RUN reads the command's stdout, exactly `yes` or `no`.
    expect(spawnSync(process.execPath, [SCRIPT, 'build-tools', ctx], { encoding: 'utf8' }).stdout).toBe('yes\n');
  });

  it('the image build\'s layout: each input its own read-only mount; nothing is written into them, and no lock stays under _operator', async () => {
    const { operatorInstall, treeContentHash } = await import('../build-workspace.mjs');
    const { ctx, host } = image();
    const mounts = join(ctx, '..', 'mount-trees');
    const tree = join(mounts, 'local', '@acme', 't', '1.0.0');
    mkdirSync(tree, { recursive: true });
    writeFileSync(join(tree, 'package.json'), JSON.stringify({ name: '@acme/t', version: '1.0.0' }));
    withTrees(ctx, { '@acme/x': '1.0.0' }, { '@acme/t': 'local/@acme/t/1.0.0' }, { '@acme/t': treeContentHash(tree) });
    const buildlock = join(ctx, '..', 'mount-buildlock');
    mkdirSync(buildlock);
    const readOnly = [ctx, mounts, join(mounts, 'local'), join(mounts, 'local', '@acme'), join(mounts, 'local', '@acme', 't'), tree, buildlock];
    for (const dir of readOnly) chmodSync(dir, 0o555);
    try {
      operatorInstall(ctx, host, '', fakeNpm([], (root) => {
        locking({ '@acme/x': SRI_A })(root);
        writeFileSync(join(root, 'node_modules', '.package-lock.json'), '{"resolved":"https://npm.corp.example/x.tgz"}');
      }), { trees: mounts, buildlock });
    } finally {
      for (const dir of readOnly) chmodSync(dir, 0o755);
    }
    expect(JSON.parse(readFileSync(join(host, '_runtime', 'build', 'burned.json'), 'utf8')).burned.map((b: { name: string }) => b.name)).toEqual(['@acme/t', '@acme/x']);
    for (const left of ['package-lock.json', join('node_modules', '.package-lock.json')]) expect(existsSync(join(host, '_operator', left)), left).toBe(false);
    expect(readdirSync(tree)).toEqual(['package.json']);
    expect(existsSync(join(host, '_operator', 'package.json'))).toBe(true);
  });

  it('bytes other than the record pins are refused by name with the command that repairs them; an unpinned (image-pending) row takes what the build resolved', async () => {
    const { operatorInstall } = await import('../build-workspace.mjs');
    const { ctx, host } = image();
    withOperators(ctx, { '@acme/x': '1.0.0' }, { '@acme/x': SRI_A });
    expect(() => operatorInstall(ctx, host, '', fakeNpm([], locking({ '@acme/x': SRI_B })))).toThrow(/@acme\/x: the image installed sha512-.*the record pins sha512-.*neuralis package update @acme\/x/);
    const again = image();
    withOperators(again.ctx, { '@acme/x': '1.0.0' });
    operatorInstall(again.ctx, again.host, '', fakeNpm([], locking({ '@acme/x': SRI_B })));
    expect(JSON.parse(readFileSync(join(again.host, '_runtime', 'build', 'burned.json'), 'utf8')).burned[0].integrity).toBe(SRI_B);
  });

  it('a line that is neither a registry version nor a stored tree in the build context is refused before npm runs', async () => {
    const { operatorInstall } = await import('../build-workspace.mjs');
    const { ctx, host } = image();
    withTrees(ctx, { '@acme/dev': 'file:/home/op/work/dev' }, { '@acme/gone': 'local/@acme/gone/1.0.0', '@acme/up': '../../etc' }, {});
    const calls: Call[] = [];
    expect(() => operatorInstall(ctx, host, '', fakeNpm(calls))).toThrow(/@acme\/dev: file:\/home\/op\/work\/dev — the burn installs a registry version or a stored tree[\s\S]*@acme\/gone: packages\/cache\/local\/@acme\/gone\/1\.0\.0 is not in the build context[\s\S]*@acme\/up: packages\/cache\/\.\.\/\.\.\/etc is not in the build context/);
    expect(calls).toEqual([]);
  });

  it('nothing to burn: no npm, an empty burned.json, the image as it is', async () => {
    const { operatorInstall } = await import('../build-workspace.mjs');
    const { ctx, host } = image();
    withOperators(ctx, {});
    const calls: Call[] = [];
    operatorInstall(ctx, host, '', fakeNpm(calls));
    expect(calls).toEqual([]);
    expect(JSON.parse(readFileSync(join(host, '_runtime', 'build', 'burned.json'), 'utf8'))).toEqual({ burned: [] });
    expect(readFileSync(join(host, 'package.json'), 'utf8')).toBe(HOST_MANIFEST);
  });

  it('the burned tree hash is the start check\'s formula (packageContentHash), over files, folders and links', async () => {
    const { treeContentHash } = await import('../build-workspace.mjs');
    const { packageContentHash } = await import('../../../src/server/packages/install/runtimeIntegrity.ts');
    const dir = sandbox();
    mkdirSync(join(dir, 'lib', 'deep'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), '{"name":"x"}');
    writeFileSync(join(dir, 'lib', 'deep', 'a.js'), 'a');
    writeFileSync(join(dir, 'B.js'), Buffer.from([0, 1, 2]));
    symlinkSync('../package.json', join(dir, 'lib', 'link'));
    expect(treeContentHash(dir)).toBe(packageContentHash(dir));
    writeFileSync(join(dir, 'lib', 'deep', 'a.js'), 'b');
    expect(treeContentHash(dir)).toBe(packageContentHash(dir));
  });

  it('the release-age floor is the tracked pnpm-workspace.yaml one, in npm\'s unit', async () => {
    const { OPERATOR_RELEASE_AGE_DAYS } = await import('../build-workspace.mjs');
    const yaml = readFileSync(join(dirname(SCRIPT), '..', '..', '..', 'pnpm-workspace.yaml'), 'utf8');
    expect(Number(yaml.match(/^minimumReleaseAge: (\d+)$/m)?.[1]) / 1440).toBe(OPERATOR_RELEASE_AGE_DAYS);
  });
});
