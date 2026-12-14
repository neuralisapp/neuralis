/**
 * `private-scopes-to-config-v1` on a throwaway home: the record moves from
 * `build/` to `app/config` byte for byte, the running host reads only the moved
 * file, a second run writes nothing, and a container that cannot see `build/`
 * blocks with the one-run bind. Never the live home: every root is a temp dir.
 */

import { afterAll, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { privateScopeRecordPath } from '@neuralis/package-system/paths';
import { readRecordedPrivateScopes } from '../../../src/server/packages/install/npm';
import { buildIsVisible } from '../../checkpoint.mts';
import upgrade, { census } from '../private-scopes-to-config-v1.mts';

const dirs: string[] = [];
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

const RECORD = `${JSON.stringify({ scopes: { '@harlowcorp': { origins: ['https://npm.harlow.test/'], firstSeen: '2026-10-01T00:00:00Z' } } }, null, 2)}\n`;

function home(record?: string): { home: string; appRoot: string; projectsRoot: string; log: (line: string) => void } {
  const root = mkdtempSync(join(tmpdir(), 'nrs-private-scopes-'));
  dirs.push(root);
  mkdirSync(join(root, 'app', 'config'), { recursive: true });
  if (record !== undefined) {
    mkdirSync(join(root, 'build'), { recursive: true });
    writeFileSync(join(root, 'build', 'private-scopes.json'), record);
  }
  return { home: root, appRoot: join(root, 'app'), projectsRoot: join(root, 'projects'), log: () => undefined };
}

describe('private-scopes-to-config-v1 — the record moves where the running host reads it', () => {
  it('raises neuralis/private-scopes to v1, offline', () => {
    expect(upgrade.id).toBe('private-scopes-to-config-v1');
    expect(upgrade.kinds).toEqual([{ kind: 'neuralis/private-scopes', to: 1 }]);
  });

  it('moves the bytes unchanged; the host saw nothing before and sees the scope after; a second run writes nothing', async () => {
    const h = home(RECORD);
    // Paired control: before the move the running host reads app/config only — the build copy is invisible to it.
    expect(await readRecordedPrivateScopes(h.appRoot)).toEqual([]);
    expect(await upgrade.dryRun(h)).toEqual({ files: ['app/config/private-scopes.json'], summary: [expect.stringContaining('build/private-scopes.json → app/config/private-scopes.json (@harlowcorp)')] });
    await upgrade.apply(h);
    expect(readFileSync(privateScopeRecordPath(h.appRoot), 'utf-8')).toBe(RECORD);
    expect(await readRecordedPrivateScopes(h.appRoot)).toEqual(['@harlowcorp']);
    expect(existsSync(join(h.home, 'build', 'private-scopes.json'))).toBe(true);
    expect(await upgrade.dryRun(h)).toEqual({ files: [], summary: ['private-scope record: already in app/config/private-scopes.json'] });
    await upgrade.apply(h);
    expect(readFileSync(privateScopeRecordPath(h.appRoot), 'utf-8')).toBe(RECORD);
  });

  it('a home that never recorded a scope passes and writes nothing', async () => {
    const h = home();
    expect(await upgrade.dryRun(h)).toEqual({ files: [], summary: [expect.stringContaining('none on this machine')] });
    await upgrade.apply(h);
    expect(existsSync(privateScopeRecordPath(h.appRoot))).toBe(false);
  });

  it('a container that cannot see build/ blocks with the one-run bind, and writes nothing', () => {
    const h = home(RECORD);
    const c = census(h, false);
    expect(c.write).toBeNull();
    expect(c.blockers).toEqual([`${join(h.home, 'build')} is not visible in this container — the private-scope record cannot be moved from here.`]);
    expect(c.remedy).toContain('`neuralis upgrade --apply`');
    expect(existsSync(privateScopeRecordPath(h.appRoot))).toBe(false);
  });

  it('in a container whose run bound an EMPTY build folder (the CLI makes one when the host has none) the step passes: no record', async () => {
    const h = home();
    mkdirSync(join(h.home, 'build'));
    expect(census(h, true)).toMatchObject({ write: null, blockers: [], summary: [expect.stringContaining('none on this machine')] });
  });

  it('build/ is visible inside a container only under a bind; outside one it always is', () => {
    const mounts = (points: string[]) => () => points.map((p, i) => `${i} 1 0:1 / ${p} rw - ext4 /dev/x rw`).join('\n');
    expect(buildIsVisible('/.neuralis', true, mounts(['/', '/.neuralis/app', '/.neuralis/checkpoints']))).toBe(false);
    expect(buildIsVisible('/.neuralis', true, mounts(['/', '/.neuralis/app', '/.neuralis/build']))).toBe(true);
    expect(buildIsVisible('/.neuralis', false, mounts(['/']))).toBe(true);
  });

  it('an unreadable record blocks by name', () => {
    const c = census(home('{"scopes": []}'), true);
    expect(c.blockers).toEqual([expect.stringContaining('build/private-scopes.json · cannot be read')]);
  });
});
