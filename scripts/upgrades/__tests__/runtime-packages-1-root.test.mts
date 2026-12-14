/**
 * `runtime-packages-1-root` on a throwaway home shaped like an older release's:
 * `app/packages/` holds npm's manifest, lock, tree (with a peer link) and an
 * uploaded tarball. The bytes move to `<home>/packages`, the record is written
 * once by the kernel's rules, a re-run changes nothing, and the step blocks on a
 * non-empty target and inside a container whose target is no host bind (the
 * mount table is a fixture). Never the live home: every root is a temp dir.
 */

import { afterAll, describe, expect, it } from 'vitest';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCheckpoint, restoreCheckpoint } from '@neuralis/package-system/data';
import { dependenciesHashOf, packageContentHash, parseInstallRecordFile, type InstallRecordFile } from '../frozen/runtime-packages-v2.mts';
import { hostDependencyNames } from '../../../src/server/host/builtinSlots';
import upgrade, { createRuntimePackagesUpgrade } from '../runtime-packages-1-root.mts';

const dirs: string[] = [];
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

type Fixture = { home: string; appRoot: string; projectsRoot: string; log: (line: string) => void; logs: string[] };
const INTEGRITY = 'sha512-QUFBQQ==';

function put(path: string, text: string): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, text);
}

function home(opts: { packages?: boolean } = {}): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'nrs-runtime-packages-'));
  dirs.push(root);
  const appRoot = join(root, 'app');
  mkdirSync(join(appRoot, 'config'), { recursive: true });
  if (opts.packages !== false) {
    const old = join(appRoot, 'packages');
    put(join(old, 'package.json'), JSON.stringify({ name: 'neuralis-platform-packages', private: true, dependencies: { '@acme/a': '1.0.0', up: 'file:tarballs/up-1.0.0.tgz' } }));
    put(join(old, 'package-lock.json'), JSON.stringify({ packages: {
      '': {}, 'node_modules/@acme/a': { version: '1.0.0', integrity: INTEGRITY }, 'node_modules/up': { version: '1.0.0', integrity: INTEGRITY },
    } }));
    put(join(old, 'node_modules', '@acme', 'a', 'package.json'), JSON.stringify({ name: '@acme/a', version: '1.0.0' }));
    put(join(old, 'node_modules', '@acme', 'a', 'node_modules', 'ms', 'index.js'), 'module.exports = 1;');
    put(join(old, 'node_modules', 'up', 'index.js'), 'export default 1;');
    mkdirSync(join(old, 'node_modules', '@neuralis'), { recursive: true });
    symlinkSync(tmpdir(), join(old, 'node_modules', '@neuralis', 'package-system'));
    put(join(old, 'tarballs', 'up-1.0.0.tgz'), 'tgz');
    put(join(old, 'allow-list.json'), '["@acme"]\n');
  }
  const logs: string[] = [];
  return { home: root, appRoot, projectsRoot: join(root, 'projects'), log: (line) => logs.push(line), logs };
}

/** What a v2 start refused: a row whose tree no longer hashes to its line, every row when the shared folder's hash moved. */
function v2Refused(root: string, file: InstallRecordFile): string[] {
  const names = file.packages.map((r) => r.name);
  if (dependenciesHashOf(root, names, new Map()).hash !== file.dependenciesHash) return names;
  return file.packages.filter((r) => packageContentHash(join(root, 'node_modules', r.name)) !== r.contentHash).map((r) => r.name);
}

const onHost = createRuntimePackagesUpgrade({ inContainer: () => false, mountinfo: () => '' });
const MOUNT = (point: string): string => `36 35 0:31 / ${point} rw,relatime - ext4 /dev/sdb rw\n`;

describe('runtime-packages-1-root — the runtime package bytes leave app/', () => {
  it('raises the runtime package kind to the version the host declares, offline', () => {
    expect(upgrade.id).toBe('runtime-packages-1-root');
    expect(upgrade.kinds).toEqual([{ kind: 'neuralis/runtime-packages', to: 1 }]);
  });

  it('with packages: bytes to <home>/packages, the record from npm\'s lines and lock, the allow-list into config, no peer link moved — and a start accepts the result', async () => {
    const f = home();
    const plan = await onHost.dryRun(f);
    expect(plan.blockers).toBeUndefined();
    expect(plan.files).toEqual(['app/packages', 'app/config/packages.lock.json', 'app/config/package-allow-list.json', 'packages']);
    await onHost.apply(f);
    const to = join(f.home, 'packages');
    expect(existsSync(join(f.appRoot, 'packages'))).toBe(false);
    expect(existsSync(join(to, 'node_modules', '@neuralis', 'package-system'))).toBe(false);
    expect(readFileSync(join(to, 'tarballs', 'up-1.0.0.tgz'), 'utf-8')).toBe('tgz');
    expect(readFileSync(join(f.appRoot, 'config', 'package-allow-list.json'), 'utf-8')).toBe('["@acme"]\n');
    expect(existsSync(join(to, '.moving-from-app-packages'))).toBe(false);
    const parsed = parseInstallRecordFile(readFileSync(join(f.appRoot, 'config', 'packages.lock.json'), 'utf-8'), new Set());
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.file.packages.map((r) => [r.name, r.state, r.source, r.pin?.integrity, r.contentHash])).toEqual([
      ['@acme/a', 'installed', { source: 'npm', package: '@acme/a', version: '1.0.0' }, INTEGRITY, packageContentHash(join(to, 'node_modules', '@acme', 'a'))],
      ['up', 'installed', { source: 'upload', filename: 'up-1.0.0.tgz' }, INTEGRITY, packageContentHash(join(to, 'node_modules', 'up'))],
    ]);
    expect(v2Refused(to, parsed.file)).toEqual([]);
  });

  it('a hoisted copy under a host dependency name moves as bytes and is hashed; a peer the packages declare is never moved', async () => {
    const f = home();
    const old = join(f.appRoot, 'packages', 'node_modules');
    put(join(old, 'react', 'index.js'), 'export const v = 1;');
    put(join(old, '@acme', 'a', 'package.json'), JSON.stringify({ name: '@acme/a', version: '1.0.0', peerDependencies: { '@neuralis/agent-core': '*' } }));
    put(join(old, '@neuralis', 'agent-core', 'index.js'), 'npm-made copy');
    expect(hostDependencyNames().has('react') && hostDependencyNames().has('@neuralis/agent-core')).toBe(true);
    await onHost.apply(f);
    const to = join(f.home, 'packages');
    expect(existsSync(join(to, 'node_modules', '@neuralis', 'agent-core'))).toBe(false);
    const parsed = parseInstallRecordFile(readFileSync(join(f.appRoot, 'config', 'packages.lock.json'), 'utf-8'), new Set());
    if (!parsed.ok) throw new Error('record');
    expect(v2Refused(to, parsed.file)).toEqual([]);
    writeFileSync(join(to, 'node_modules', 'react', 'index.js'), 'export const v = 2;');
    expect(v2Refused(to, parsed.file)).toEqual(['@acme/a', 'up']);
  });

  it('a line the record cannot express blocks the dry run and the apply moves nothing', async () => {
    const f = home();
    const manifest = join(f.appRoot, 'packages', 'package.json');
    put(manifest, JSON.stringify({ dependencies: { '@acme/a': 'git+https://example.test/a.git', up: 'file:tarballs/up-1.0.0.tgz' } }));
    const plan = await onHost.dryRun(f);
    expect(plan.blockers?.lines.some((line) => line.includes('@acme/a') && line.includes('the record cannot express this line'))).toBe(true);
    await expect(onHost.apply(f)).rejects.toThrow(/cannot express/);
    expect(existsSync(join(f.home, 'packages'))).toBe(false);
    expect(lstatSync(join(f.appRoot, 'packages', 'node_modules', 'up')).isDirectory()).toBe(true);
  });

  it('a home without app/packages writes nothing; a second run after the move changes nothing', async () => {
    const empty = home({ packages: false });
    expect(await onHost.dryRun(empty)).toEqual({ files: [], summary: ['runtime packages: none in app/packages (nothing to move)'] });
    await onHost.apply(empty);
    expect(existsSync(join(empty.home, 'packages'))).toBe(false);
    expect(existsSync(join(empty.appRoot, 'config', 'packages.lock.json'))).toBe(false);

    const f = home();
    await onHost.apply(f);
    const record = readFileSync(join(f.appRoot, 'config', 'packages.lock.json'), 'utf-8');
    expect((await onHost.dryRun(f)).blockers).toBeUndefined();
    await onHost.apply(f);
    expect(readFileSync(join(f.appRoot, 'config', 'packages.lock.json'), 'utf-8')).toBe(record);
  });

  it('an interrupted move resumes from its marker instead of blocking on its own half-moved target', async () => {
    const f = home();
    const to = join(f.home, 'packages');
    mkdirSync(join(to, 'node_modules'), { recursive: true });
    writeFileSync(join(to, '.moving-from-app-packages'), 'runtime-packages-1-root\n');
    // The first run moved npm's manifest, lock and one package before it stopped.
    for (const rel of ['package.json', 'package-lock.json', join('node_modules', 'up')]) {
      mkdirSync(join(to, rel, '..'), { recursive: true });
      renameSync(join(f.appRoot, 'packages', rel), join(to, rel));
    }
    expect((await onHost.dryRun(f)).blockers).toBeUndefined();
    await onHost.apply(f);
    const parsed = parseInstallRecordFile(readFileSync(join(f.appRoot, 'config', 'packages.lock.json'), 'utf-8'), new Set());
    expect(parsed.ok && parsed.file.packages.map((r) => r.name)).toEqual(['@acme/a', 'up']);
    expect(existsSync(join(f.appRoot, 'packages'))).toBe(false);
  });

  it('back and forward: the upgrade\'s own checkpoint, restored, removes what the step wrote, and the step runs again to the same record', async () => {
    const f = home();
    const plan = await onHost.dryRun(f);
    const checkpoint = await createCheckpoint(f.home, { label: 'upgrade-runtime-packages-1-root', files: [...plan.files] });
    await onHost.apply(f);
    const first = parseInstallRecordFile(readFileSync(join(f.appRoot, 'config', 'packages.lock.json'), 'utf-8'), new Set());
    await restoreCheckpoint(f.home, checkpoint.id);
    expect(lstatSync(join(f.appRoot, 'packages', 'node_modules', 'up')).isDirectory()).toBe(true);
    for (const rel of ['packages', 'app/config/packages.lock.json', 'app/config/package-allow-list.json']) expect(existsSync(join(f.home, rel))).toBe(false);
    expect((await onHost.dryRun(f)).blockers).toBeUndefined();
    await onHost.apply(f);
    const second = parseInstallRecordFile(readFileSync(join(f.appRoot, 'config', 'packages.lock.json'), 'utf-8'), new Set());
    expect(second.ok && second.file.packages.map((r) => [r.name, r.contentHash])).toEqual(first.ok && first.file.packages.map((r) => [r.name, r.contentHash]));
  });

  it('a native home: a restore that an older build left half-applied (record gone, bytes still in <home>/packages, old root missing) converges when re-run, and the next apply recreates <home>/packages', async () => {
    const f = home();
    const plan = await onHost.dryRun(f);
    const checkpoint = await createCheckpoint(f.home, { label: 'upgrade-runtime-packages-1-root', files: [...plan.files] });
    await onHost.apply(f);
    rmSync(join(f.appRoot, 'config', 'packages.lock.json'));
    rmSync(join(f.appRoot, 'config', 'package-allow-list.json'));
    expect(existsSync(join(f.home, 'packages', 'node_modules', 'up'))).toBe(true);
    await restoreCheckpoint(f.home, checkpoint.id);
    expect(lstatSync(join(f.appRoot, 'packages', 'node_modules', 'up')).isDirectory()).toBe(true);
    expect(existsSync(join(f.home, 'packages'))).toBe(false);
    expect(existsSync(join(f.appRoot, 'config', 'packages.lock.json'))).toBe(false);
    expect((await onHost.dryRun(f)).blockers).toBeUndefined();
    await onHost.apply(f);
    expect(lstatSync(join(f.home, 'packages', 'node_modules', 'up')).isDirectory()).toBe(true);
    expect(parseInstallRecordFile(readFileSync(join(f.appRoot, 'config', 'packages.lock.json'), 'utf-8'), new Set()).ok).toBe(true);
  });

  it('a record holding a person\'s later approval is never discarded: old packages back without that checkpoint block, naming both files', async () => {
    const f = home();
    await onHost.apply(f);
    const recordPath = join(f.appRoot, 'config', 'packages.lock.json');
    const record = readFileSync(recordPath, 'utf-8').replace('"approvedBy": "runtime-packages-1-root"', '"approvedBy": "u-owner"');
    expect(record).toContain('"approvedBy": "u-owner"');
    writeFileSync(recordPath, record);
    const again = home();
    renameSync(join(again.appRoot, 'packages'), join(f.appRoot, 'packages'));
    const plan = await onHost.dryRun(f);
    expect(plan.blockers?.lines).toEqual([
      'packages · the target folder already holds: node_modules, package-lock.json, package.json, tarballs',
      'app/config/packages.lock.json · already exists — this step writes it once',
    ]);
    await expect(onHost.apply(f)).rejects.toThrow(/already exists/);
    expect(readFileSync(recordPath, 'utf-8')).toBe(record);
  });

  it('blocks on a non-empty target, naming what it holds, and moves nothing', async () => {
    const f = home();
    put(join(f.home, 'packages', 'stray.txt'), 'x');
    const plan = await onHost.dryRun(f);
    expect(plan.blockers?.lines).toEqual(['packages · the target folder already holds: stray.txt']);
    await expect(onHost.apply(f)).rejects.toThrow(/runtime-packages-1-root: .*already holds: stray\.txt/);
    expect(lstatSync(join(f.appRoot, 'packages', 'node_modules', 'up')).isDirectory()).toBe(true);
    expect(existsSync(join(f.appRoot, 'config', 'packages.lock.json'))).toBe(false);
  });

  it('in a container: blocks while <home>/packages is no host bind (paired: the same home with the bind passes)', async () => {
    const f = home();
    const unbound = createRuntimePackagesUpgrade({ inContainer: () => true, mountinfo: () => MOUNT(join(f.home, 'app')) });
    expect((await unbound.dryRun(f)).blockers?.lines).toEqual(['packages · <home>/packages is not a folder of the host here — the moved packages would be lost at the next recreate']);
    await expect(unbound.apply(f)).rejects.toThrow(/not a folder of the host/);
    expect(existsSync(join(f.home, 'packages'))).toBe(false);
    const bound = createRuntimePackagesUpgrade({ inContainer: () => true, mountinfo: () => MOUNT(join(f.home, 'app')) + MOUNT(join(f.home, 'packages')) });
    expect((await bound.dryRun(f)).blockers).toBeUndefined();
  });
});
