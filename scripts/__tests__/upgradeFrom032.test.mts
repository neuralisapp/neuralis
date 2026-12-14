/**
 * The whole shipped chain over a 0.3.2 data home: the published 0.3.2 image
 * wrote it through its own API (an owner, a member, a removed member, a shared
 * and a private agent, conversations, workflows, a local source, path rules),
 * and the shapes a paired device leaves (a device source, stored messages and
 * background shells in their 0.3.2 vocabulary, legacy OAuth folders) were added
 * by hand. Its keys, logs and password hashes are left out.
 *
 * The dry run of every module reads the disk BEFORE the earlier modules
 * applied, so this pins the two ways that went wrong in 0.4.0: a step that
 * blocked on a row an earlier step would have rewritten, and a checkpoint
 * that copied one file twice because one step lists a folder and another a
 * file inside it.
 */

import { afterAll, describe, expect, it } from 'vitest';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pendingUpgrades, UPGRADES_DIR } from '../upgrade.mts';
import { checkpointReach, copyHome, runChain, snapshot, withSessionSecret } from './upgradeHome.mts';

const FIXTURE = join(import.meta.dirname, 'fixtures', 'home-0.3.2');
const dirs: string[] = [];
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

describe('upgrading a real 0.3.2 home through every shipped module', { timeout: 120_000 }, () => {
  it('dry-runs without a blocker, applies once, every write lies under the checkpoint, and a second run writes nothing', async () => {
    const roots = copyHome(FIXTURE, dirs);
    const { home } = roots;
    // A hand-built role that held only the absorbed half of a merged right: the chain merges it and names it, never stops.
    const projectFile = join(home, 'app', 'projects', 'my-workspace.json');
    const record = JSON.parse(readFileSync(projectFile, 'utf8')) as { roles: Record<string, unknown> };
    record.roles.searcher = { agents: 'own', canInvite: false, canManageRoles: false, grantedFeatures: ['core.agents', 'files.search'], priority: 25 };
    writeFileSync(projectFile, JSON.stringify(record, null, 2));
    await withSessionSecret('fixture-session-secret-0-3-2', async () => {
      const before = snapshot(home);
      const dry = await runChain(roots, false);
      expect(dry.logs.join('\n')).not.toContain('Blocking');
      expect(dry.logs.join('\n')).toContain('role searcher: held files.search without files.read — now holds files.read');
      expect(snapshot(home)).toEqual(before);

      const applied = await runChain(roots, true);
      expect(applied.outcome).toMatchObject({ applied: true, checkpoint: expect.any(String) });
      expect(await pendingUpgrades(UPGRADES_DIR, roots.appRoot)).toEqual([]);

      // The way back covers every file the chain wrote or removed (the ledger is the command's own).
      const reach = checkpointReach(roots, applied.outcome.checkpoint!, before);
      expect(reach.duplicates).toBe(0);
      expect(reach.touched.length).toBeGreaterThan(0);
      expect(reach.uncovered).toEqual([]);

      // The agent-folder write row the use-grants step anchors on is the one the subject step converted.
      const data = JSON.parse(readFileSync(join(roots.appRoot, 'config', 'sources', 'my-workspace', 'data.json'), 'utf8')) as { formatVersion: number; permissions: { paths: Record<string, unknown>[] } };
      expect(data.formatVersion).toBeGreaterThanOrEqual(7);
      expect(data.permissions.paths.filter((rule) => rule.roles !== undefined && (rule.roles as string[]).every((name) => name === 'owner' || name === 'admin'))).toEqual([]);

      // The project package folder came out of the chain an ordinary package folder.
      expect(JSON.parse(readFileSync(join(roots.appRoot, 'config', 'sources', 'my-workspace', 'packages.json'), 'utf8'))).toMatchObject({ connection: { kind: 'host' }, packageFolders: [''], formatVersion: 9 });

      const merged = JSON.parse(readFileSync(projectFile, 'utf8')) as { roles: Record<string, { grantedFeatures: string[] }> };
      expect(merged.roles.searcher!.grantedFeatures).toEqual(['core.agents', 'files.read']);
      expect(readFileSync(join(roots.appRoot, 'logs', 'audit.jsonl'), 'utf8')).toContain('"role":"searcher"');

      const settled = snapshot(home);
      const again = await runChain(roots, true);
      expect(again.outcome).toMatchObject({ applied: false });
      expect(snapshot(home)).toEqual(settled);
    });
  });
});
