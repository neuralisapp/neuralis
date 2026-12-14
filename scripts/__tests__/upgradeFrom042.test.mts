/**
 * The whole shipped chain over a 0.4.2 data home: the published 0.4.2 image
 * wrote it through its own API (an owner and a member, two agents with MCP rows
 * and saved header secrets, a conversation, a registry package with a hoisted
 * dependency and an uploaded one in `app/packages`, a waiting install request,
 * two plugin catalogues, a `_packages` folder, a custom role holding
 * `packages.manage`, the package access feature). Built by hand from the
 * v0.4.2 source shape: a finished delegate run, an MCP row without `scope`,
 * the two packages' data zones and `build/private-scopes.json` (a home of the
 * Docker image alone has no `build/`; the second case removes it). Paths read
 * `/tmp/up042/…`; keys, logs and password hashes are left out — the credential
 * key and salt are the fixture's own, and the saved secrets are fixture values
 * encrypted with it. Two entries carry a `.fixture` suffix, dropped when copied:
 * the key file and `app/packages/node_modules`.
 *
 * Runs outside a container: inside the dev container `runtime-packages-1-root`
 * blocks on its `/.dockerenv` probe (`<home>/packages` is no bind of the
 * host's) — CI runs no `container:` job.
 */

import { afterAll, describe, expect, it } from 'vitest';
import { existsSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseInstallRecordFile } from '@neuralis/package-system/contracts';
import { sanitizePackageId } from '@neuralis/package-system/paths';
import { CredentialStore, userScope } from '../../src/server/store/CredentialStore';
import { pendingUpgrades, UPGRADES_DIR } from '../upgrade.mts';
import { checkpointReach, copyHome, runChain, snapshot, withSessionSecret, type HomeRoots } from './upgradeHome.mts';

const FIXTURE = join(import.meta.dirname, 'fixtures', 'home-0.4.2');
const OWNER = '60b33cb1-8c45-4508-97a3-6ab2a1933db9';
const dirs: string[] = [];
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

type Json = Record<string, unknown>;
const read = (roots: HomeRoots, rel: string): Json => JSON.parse(readFileSync(join(roots.home, rel), 'utf8')) as Json;
const agentConfig = (roots: HomeRoots, agent: string): Json => read(roots, `projects/my-workspace/data/agent-core/${agent}/${agent}.json`).config as Json;

function home(opts: { build: boolean }): HomeRoots {
  const roots = copyHome(FIXTURE, dirs);
  // Stored under other names: npm would publish a `.key` and a nested `node_modules` from this folder, and git ignores the second.
  for (const rel of ['config/credential-master.key', 'packages/node_modules']) renameSync(join(roots.appRoot, `${rel}.fixture`), join(roots.appRoot, rel));
  if (!opts.build) rmSync(join(roots.home, 'build'), { recursive: true });
  return roots;
}

/** The own-mcp line's counts: moved, and deleted (the dry run's "unread secrets", the apply's "unread deleted"). */
function ownMcp(logs: readonly string[]): { moved: number; deleted: number } {
  const line = logs.find((l) => l.includes('own mcp credentials:')) ?? '';
  const moved = /(\d+) moved/.exec(line);
  const deleted = /(\d+) unread/.exec(line);
  expect(moved && deleted, line).toBeTruthy();
  return { moved: Number(moved![1]), deleted: Number(deleted![1]) };
}

describe('upgrading a real 0.4.2 home through every shipped module', { timeout: 120_000 }, () => {
  it('the dry run names every package move and MCP deletion the apply makes, applies once under the checkpoint, lands every shape, and a second run writes nothing', async () => {
    const roots = home({ build: true });
    await withSessionSecret('fixture-session-secret-0-4-2', async () => {
      const before = snapshot(roots.home);
      const dry = await runChain(roots, false);
      expect(dry.logs.join('\n')).not.toContain('Blocking');
      expect(dry.logs).toEqual(expect.arrayContaining([
        '  runtime packages: u01-registry-tool@npm → packages/cache/npm/u01-registry-tool/1.0.0',
        '  runtime packages: u01-upload-tool@local → packages/cache/local/u01-upload-tool/1.0.0',
        '  u01-registry-tool@npm takes its shared dependencies along: u01-hoisted-dep',
      ]));
      expect(snapshot(roots.home)).toEqual(before);

      const applied = await runChain(roots, true);
      expect(applied.outcome).toMatchObject({ applied: true, checkpoint: expect.any(String) });
      expect(await pendingUpgrades(UPGRADES_DIR, roots.appRoot)).toEqual([]);
      // The only deleting step: its preview counts what its apply moved and deleted (the binding step's same-run writes too).
      expect(ownMcp(applied.logs)).toEqual({ moved: 4, deleted: 3 });
      expect(ownMcp(dry.logs)).toEqual(ownMcp(applied.logs));
      const reach = checkpointReach(roots, applied.outcome.checkpoint!, before);
      expect(reach.duplicates).toBe(0);
      expect(reach.touched.length).toBeGreaterThan(0);
      expect(reach.uncovered).toEqual([]);

      // Runtime packages: record v3, one folder each, the hoisted dependency carried in, app/packages gone.
      const record = parseInstallRecordFile(readFileSync(join(roots.appRoot, 'config', 'packages.lock.json'), 'utf8'), new Set());
      expect(record.ok).toBe(true);
      if (!record.ok) return;
      expect(record.file.version).toBe(3);
      expect(record.file.packages.map((row) => [row.name, row.dir, row.state])).toEqual([
        ['u01-registry-tool', 'npm/u01-registry-tool/1.0.0', 'installed'],
        ['u01-upload-tool', 'local/u01-upload-tool/1.0.0', 'installed'],
      ]);
      expect(existsSync(join(roots.home, 'packages', 'cache', 'npm', 'u01-registry-tool', '1.0.0', 'node_modules', 'u01-hoisted-dep', 'index.js'))).toBe(true);
      expect(readdirSync(join(roots.home, 'packages'))).toEqual(['cache']);
      expect(existsSync(join(roots.appRoot, 'packages'))).toBe(false);
      // Each package's data zone stays where the host reads a platform code row's zone.
      expect(existsSync(join(roots.appRoot, 'data', sanitizePackageId('u01-registry-tool'), 'state.json'))).toBe(true);
      expect(existsSync(join(roots.projectsRoot, 'my-workspace', 'data', sanitizePackageId('u01-upload-tool'), 'notes.json'))).toBe(true);

      // Package settings: the plain-named off stays off, the root catalogue's off is on its entry id.
      expect(agentConfig(roots, 'beta').packages).toEqual({
        'u01-upload-tool': 'off',
        'data://u01-rootmarket?project=my-workspace&scope=project&entry=u01-root-plugin': 'off',
      });
      const project = read(roots, 'app/projects/my-workspace.json') as { packageAccessFeature: Json; roles: Record<string, { grantedFeatures: string[] }> };
      expect(project.packageAccessFeature).toEqual({ 'u01-upload-tool': 'project.packages' });
      expect(project.roles['package-keeper']!.grantedFeatures).toContain('project.packages');
      expect(project.roles['package-keeper']!.grantedFeatures).not.toContain('packages.manage');
      expect(read(roots, 'app/config/sources/my-workspace/packages.json')).toMatchObject({ packageFolders: [''], formatVersion: 9 });
      expect(readFileSync(join(roots.appRoot, 'config', 'private-scopes.json'), 'utf8')).toBe(readFileSync(join(FIXTURE, 'build', 'private-scopes.json'), 'utf8'));

      // The compact names, in an agent's tools, a conversation's settings and a delegate run's start tools.
      expect((agentConfig(roots, 'alpha').tools as { selected: string[] }).selected).toContain('compact');
      const conversation = 'projects/my-workspace/data/agent-core/alpha/conversations/20261209T193442-70dd42';
      expect(read(roots, `${conversation}/meta.json`).settings).toEqual({ titleModelId: 'gpt-6-luna' });
      expect((read(roots, `${conversation}/delegates/dr-u01-fixture/descriptor.json`).tools as { start: string[] }).start).toEqual(['compact', 'fs_read']);

      // MCP: a binding moved with its secret to the one own row; the orphan and the two-row secret are gone.
      const store = new CredentialStore(roots.appRoot, join(roots.appRoot, 'config'));
      expect(store.list(userScope(OWNER)).sort()).toEqual([
        'mcp.fixture-scopeless.own.my-workspace.a.beta.header.X_API_KEY',
        'mcp.fixture-scopeless.own.my-workspace.a.beta.headerResource.X_API_KEY',
        'mcp.fixture-single.own.my-workspace.a.alpha.header.X_API_KEY',
        'mcp.fixture-single.own.my-workspace.a.alpha.headerResource.X_API_KEY',
      ]);
      expect(await store.read(userScope(OWNER), 'mcp.fixture-single.own.my-workspace.a.alpha.header.X_API_KEY')).toBe('fixture-header-value-fixture-single');
      expect(await store.read(userScope(OWNER), 'mcp.fixture-single.own.my-workspace.a.alpha.headerResource.X_API_KEY')).toBe('https://example.com/mcp');

      const settled = snapshot(roots.home);
      const again = await runChain(roots, true);
      expect(again.outcome).toMatchObject({ applied: false });
      expect(snapshot(roots.home)).toEqual(settled);
    });
  });

  it('a home of the Docker image alone (no build/): nothing blocks, and no private-scope record is written', async () => {
    const roots = home({ build: false });
    await withSessionSecret('fixture-session-secret-0-4-2', async () => {
      const dry = await runChain(roots, false);
      expect(dry.logs.join('\n')).not.toContain('Blocking');
      expect((await runChain(roots, true)).outcome).toMatchObject({ applied: true });
      expect(existsSync(join(roots.appRoot, 'config', 'private-scopes.json'))).toBe(false);
      expect(await pendingUpgrades(UPGRADES_DIR, roots.appRoot)).toEqual([]);
    });
  });

  it('a run killed after the package chain moved everything resumes: every step of the marked kind runs again and none stops', async () => {
    const roots = home({ build: false });
    await withSessionSecret('fixture-session-secret-0-4-2', async () => {
      expect((await runChain(roots, true)).outcome).toMatchObject({ applied: true });
      // The crash state: the last step's record is on disk, the ledger still marks the kind from where the run began (a 0.4.2 ledger has no such row: 0).
      const ledgerPath = join(roots.appRoot, 'config', 'data-formats.json');
      const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8')) as Record<string, Json>;
      ledger['neuralis/runtime-packages'] = { ...ledger['neuralis/runtime-packages'], state: 'upgrading', from: 0 };
      writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2));
      const record = readFileSync(join(roots.appRoot, 'config', 'packages.lock.json'), 'utf8');
      const resumed = await runChain(roots, true);
      expect(resumed.outcome).toMatchObject({ applied: true });
      expect(readFileSync(join(roots.appRoot, 'config', 'packages.lock.json'), 'utf8')).toBe(record);
      expect(await pendingUpgrades(UPGRADES_DIR, roots.appRoot)).toEqual([]);
    });
  });
});
