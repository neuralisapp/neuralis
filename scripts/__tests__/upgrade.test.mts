/**
 * `neuralis:upgrade` — the offline upgrade command, on a throwaway home. Fake
 * modules (written as files, discovered like the real ones) pin the apply
 * ORDER: refusal while the app runs, the checkpoint before the first ledger
 * write, `state: 'upgrading'` cleared LAST, resume after an interruption with
 * no new checkpoint, and a completed run writing nothing. The real modules are
 * pinned against the kinds the loaded code declares.
 */

import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  claimDeclared,
  declareDataFormats,
  createCheckpoint,
  listCheckpoints,
  listDataFormatDeclarations,
  markDataFormatUpgrade,
  offlineUpgradeSteps,
  readDataFormatLedger,
  resetDataFormatsForTesting,
  type OfflineUpgradeKind,
} from '@neuralis/package-system/data';
import { checkpointKeep, loadUpgradeModules, pendingUpgrades, runUpgrade, UPGRADES_DIR, type UpgradeOptions } from '../upgrade.mts';
import { readUpgradeLine, UPGRADE_NOT_STARTED, upgradeBlockedCount, type UpgradeProgress } from '../cli/upgradeLines.mts';

const dirs: string[] = [];

/** A ledger one step below every module kind, and the begin marks a run would record (a chained kind once, at its last step). */
function belowEveryStep(kinds: readonly OfflineUpgradeKind[]): { ledger: Record<string, { version: number; raisedAt: string }>; marks: Array<OfflineUpgradeKind & { from: number }>; finals: Map<string, number> } {
  const firsts = new Map<string, number>();
  const finals = new Map<string, number>();
  for (const { kind, to } of kinds) {
    firsts.set(kind, Math.min(firsts.get(kind) ?? to, to));
    finals.set(kind, Math.max(finals.get(kind) ?? to, to));
  }
  return {
    ledger: Object.fromEntries([...firsts].map(([kind, to]) => [kind, { version: to - 1, raisedAt: 'x' }])),
    marks: [...finals].map(([kind, to]) => ({ kind, to, from: firsts.get(kind)! - 1 })),
    finals,
  };
}
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

type Calls = { applied: string[]; failOnce: boolean; blocked?: boolean; seen: Array<{ state?: string; checkpoints: number }> };
const CALLS = Symbol.for('neuralis-upgrade-test-calls');
const calls = (): Calls => (globalThis as unknown as Record<symbol, Calls>)[CALLS]!;

/** A home with one record and a ledger one offline kind behind, plus a module directory. */
function fixture(): { opts: UpgradeOptions; ledgerFile: string; logs: string[] } {
  const home = mkdtempSync(join(tmpdir(), 'nrs-upgrade-'));
  dirs.push(home);
  const appRoot = join(home, 'app');
  mkdirSync(join(appRoot, 'config'), { recursive: true });
  mkdirSync(join(appRoot, 'alpha'), { recursive: true });
  writeFileSync(join(appRoot, 'alpha', 'r1.json'), '{"v":1}');
  const ledgerFile = join(appRoot, 'config', 'data-formats.json');
  writeFileSync(ledgerFile, JSON.stringify({ 'test/alpha': { version: 1, raisedAt: 'x' }, 'test/plain': { version: 1, raisedAt: 'x' } }));
  const modulesDir = join(home, 'upgrades');
  mkdirSync(modulesDir);
  writeFileSync(join(modulesDir, 'alpha-v2.mts'), `
    import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
    import { join } from 'node:path';
    const calls = () => globalThis[Symbol.for('neuralis-upgrade-test-calls')];
    export default {
      id: 'alpha-v2',
      kinds: [{ kind: 'test/alpha', to: 2 }],
      async dryRun(ctx) {
        const blockers = calls().blocked ? { blockers: { lines: ['main · agent · a.json · config.packages.overrides · ghost · unresolved'], remedy: 'resolve it first' } } : {};
        return { files: ['app/alpha'], summary: ['1 record'], ...blockers };
      },
      async apply(ctx) {
        const ledger = JSON.parse(readFileSync(join(ctx.appRoot, 'config', 'data-formats.json'), 'utf8'));
        calls().seen.push({ state: ledger['test/alpha'].state, checkpoints: readdirSync(join(ctx.home, 'checkpoints')).length });
        const file = join(ctx.appRoot, 'alpha', 'r1.json');
        if (readFileSync(file, 'utf8') !== '{"v":2}') writeFileSync(file, '{"v":2}');
        if (calls().failOnce) { calls().failOnce = false; throw new Error('interrupted mid-apply'); }
        calls().applied.push('alpha-v2');
      },
    };
  `);
  const logs: string[] = [];
  return {
    ledgerFile,
    logs,
    opts: {
      apply: false,
      modulesDir,
      roots: { home, appRoot, projectsRoot: join(home, 'projects') },
      offline: async () => ({ offline: true }),
      appRuns: 'docker',
      log: (line) => logs.push(line),
    },
  };
}

function homeFiles(root: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) walk(full); else out.set(full, readFileSync(full, 'utf8'));
    }
  };
  walk(root);
  return out;
}

describe('neuralis:upgrade — the offline apply order', () => {
  beforeEach(() => {
    resetDataFormatsForTesting();
    declareDataFormats([
      { kind: 'test/alpha', version: 2, files: ['app/alpha'], upgrade: { mode: 'offline', id: 'alpha-v2' } },
      { kind: 'test/plain', version: 1 },
    ]);
    (globalThis as unknown as Record<symbol, Calls>)[CALLS] = { applied: [], failOnce: false, seen: [] };
  });

  it('refuses while the app runs and a dry run writes nothing', async () => {
    const f = fixture();
    const before = homeFiles(f.opts.roots.home);
    await expect(runUpgrade({ ...f.opts, offline: async () => ({ offline: false, reason: 'the app answers on http://127.0.0.1:3100/api/health' }) }))
      .rejects.toThrow(/Refusing to upgrade: the app answers/);
    await expect(runUpgrade({ ...f.opts, apply: true, offline: async () => ({ offline: false, reason: 'x' }) })).rejects.toThrow(/Refusing/);
    const outcome = await runUpgrade(f.opts);
    expect(outcome).toEqual({ pending: ['test/alpha'], applied: false });
    expect(f.logs.join('\n')).toContain('Dry run');
    expect(homeFiles(f.opts.roots.home)).toEqual(before);
  });

  it('--check: pending names the module and kind, a current ledger answers none — no module dry run, nothing written', async () => {
    const f = fixture();
    calls().blocked = true; // a dry run would list a blocker; the check never runs one
    const before = homeFiles(f.opts.roots.home);
    expect(await pendingUpgrades(f.opts.modulesDir, f.opts.roots.appRoot)).toEqual(['alpha-v2: test/alpha → v2']);
    expect(homeFiles(f.opts.roots.home)).toEqual(before);
    calls().blocked = false;
    await runUpgrade({ ...f.opts, apply: true });
    expect(await pendingUpgrades(f.opts.modulesDir, f.opts.roots.appRoot)).toEqual([]);
  });

  it('a failed checkpoint leaves the ledger untouched: the manifest is durable before the first ledger write', async () => {
    const f = fixture();
    writeFileSync(join(f.opts.roots.home, 'checkpoints'), 'not a directory');
    const ledger = readFileSync(f.ledgerFile, 'utf8');
    await expect(runUpgrade({ ...f.opts, apply: true })).rejects.toThrow();
    expect(readFileSync(f.ledgerFile, 'utf8')).toBe(ledger);
    expect(calls().seen).toEqual([]);
  });

  it('apply: checkpoint → upgrading → module → cleared LAST; an interruption resumes without a new checkpoint; a completed run writes nothing', async () => {
    const f = fixture();
    calls().failOnce = true;
    await expect(runUpgrade({ ...f.opts, apply: true })).rejects.toThrow('interrupted mid-apply');
    expect(calls().seen).toEqual([{ state: 'upgrading', checkpoints: 1 }]);
    expect((await readDataFormatLedger(f.opts.roots.appRoot))['test/alpha']).toMatchObject({ version: 2, state: 'upgrading' });
    // The app refuses to start over a half-done upgrade.
    await expect(claimDeclared({ home: f.opts.roots.home, appRoot: f.opts.roots.appRoot })).rejects.toMatchObject({ reason: 'upgrade_required' });

    const resumed = await runUpgrade({ ...f.opts, apply: true });
    expect(resumed.checkpoint).toBeUndefined();
    expect(calls().applied).toEqual(['alpha-v2']);
    expect(calls().seen[1]).toEqual({ state: 'upgrading', checkpoints: 1 });
    const ledger = await readDataFormatLedger(f.opts.roots.appRoot);
    expect(ledger['test/alpha']).toEqual({ version: 2, raisedAt: expect.any(String) });
    expect(ledger['test/plain']).toEqual({ version: 1, raisedAt: 'x' });
    const [checkpoint] = await listCheckpoints(f.opts.roots.home);
    expect(readFileSync(join(f.opts.roots.home, 'checkpoints', checkpoint!.id, 'app', 'alpha', 'r1.json'), 'utf8')).toBe('{"v":1}');
    expect(JSON.parse(readFileSync(join(f.opts.roots.home, 'checkpoints', checkpoint!.id, 'app', 'config', 'data-formats.json'), 'utf8'))['test/alpha'].version).toBe(1);

    const done = homeFiles(f.opts.roots.home);
    expect(await runUpgrade({ ...f.opts, apply: true })).toEqual({ pending: [], applied: false });
    expect(homeFiles(f.opts.roots.home)).toEqual(done);
    expect((await claimDeclared({ home: f.opts.roots.home, appRoot: f.opts.roots.appRoot })).unchanged.sort()).toEqual(['test/alpha', 'test/plain']);
  });

  it('a completed apply keeps dataCheckpointKeep checkpoints, newest first; without the setting nothing is pruned', async () => {
    const f = fixture();
    for (const label of ['old-a', 'old-b']) await createCheckpoint(f.opts.roots.home, { label, files: ['app/alpha'] });
    await runUpgrade({ ...f.opts, apply: true, keepCheckpoints: 2 });
    const kept = await listCheckpoints(f.opts.roots.home);
    expect(kept.map((cp) => cp.label)).toEqual(['upgrade-alpha-v2', 'old-b']);
    expect(f.logs).toContain('Pruned 1 older checkpoint(s) (dataCheckpointKeep 2).');
    // The setting's bounds and default are the host's declaration.
    expect(checkpointKeep({ dataCheckpointKeep: 3 })).toBe(3);
    expect(checkpointKeep({})).toBe(5);
    expect(checkpointKeep({ dataCheckpointKeep: 0 })).toBe(5);
    expect(checkpointKeep({ dataCheckpointKeep: '3' })).toBe(5);
  });

  it('a blocker is LISTED by the dry run (exit 1) and refuses the apply before its checkpoint — never a bare sentence', async () => {
    const f = fixture();
    calls().blocked = true;
    const before = homeFiles(f.opts.roots.home);
    for (const apply of [false, true]) {
      const error = await runUpgrade({ ...f.opts, apply }).then(() => undefined, (e: unknown) => e);
      // The error alone (what stderr shows) names the remedy AND the line.
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe('1 blocking item(s): resolve it first.\n  alpha-v2: main · agent · a.json · config.packages.overrides · ghost · unresolved');
    }
    expect(f.logs).toContain('  alpha-v2: main · agent · a.json · config.packages.overrides · ghost · unresolved');
    expect(calls().seen).toEqual([]);
    expect(homeFiles(f.opts.roots.home)).toEqual(before);
  });

  it('the apply\'s own lines read back as progress (`cli/upgradeLines.mts`), as the CLI prints them: checking → applying with the checkpoint; a resumed run names its module; a blocked run is blocked', async () => {
    // What `upgrade --apply` writes to stdout: every log line behind two spaces (`run`).
    const read = (logs: readonly string[]): UpgradeProgress => logs.map((line) => `  ${line}`).reduce(readUpgradeLine, UPGRADE_NOT_STARTED);
    const f = fixture();
    calls().failOnce = true;
    await expect(runUpgrade({ ...f.opts, apply: true })).rejects.toThrow('interrupted mid-apply');
    const failed = read(f.logs);
    expect(failed).toMatchObject({ phase: 'applying', modules: ['alpha-v2'], step: 1, total: 1, applied: 0, resumed: [], blocked: false });
    expect(failed.checkpoint).toBe((await listCheckpoints(f.opts.roots.home))[0]!.id);
    // Each line before the checkpoint is its own state; a line that changes nothing keeps the object.
    expect(readUpgradeLine(failed, '    1 record')).toBe(failed);
    f.logs.length = 0;
    await runUpgrade({ ...f.opts, apply: true });
    expect(read(f.logs)).toMatchObject({ phase: 'applying', modules: ['alpha-v2'], resumed: ['alpha-v2'], checkpoint: null, applied: 1, step: 1, total: 1 });
    const g = fixture();
    calls().blocked = true;
    const error = await runUpgrade({ ...g.opts, apply: true }).then(() => '', (e: unknown) => (e as Error).message);
    expect(read(g.logs)).toMatchObject({ phase: 'checking', modules: ['alpha-v2'], blocked: true, checkpoint: null });
    expect(upgradeBlockedCount(error)).toBe(1);
    expect(upgradeBlockedCount('interrupted mid-apply')).toBeNull();
  });

  it('a ledger entry NEWER than the code is refused by name, never reported as nothing to upgrade', async () => {
    const f = fixture();
    resetDataFormatsForTesting();
    declareDataFormats([{ kind: 'test/alpha', version: 2, upgrade: { mode: 'offline', id: 'alpha-v2' } }]);
    writeFileSync(f.ledgerFile, JSON.stringify({ 'test/alpha': { version: 3, raisedAt: 'x' }, 'test/plain': { version: 1, raisedAt: 'x' } }));
    await expect(runUpgrade({ ...f.opts, apply: false })).rejects.toThrow(/test\/alpha is at v3 on disk but this build reads v2/);
    expect(calls().seen).toEqual([]);
  });

  it('a NEW offline kind absent from an EXISTING ledger is pending from v0 and runs; on a fresh install (no ledger file) nothing is pending', async () => {
    const f = fixture();
    declareDataFormats([{ kind: 'test/zone', version: 1, upgrade: { mode: 'offline', id: 'zone-v1' } }]);
    writeFileSync(join(f.opts.modulesDir, 'zone-v1.mts'), `
      const calls = () => globalThis[Symbol.for('neuralis-upgrade-test-calls')];
      export default { id: 'zone-v1', kinds: [{ kind: 'test/zone', to: 1 }],
        async dryRun() { return { files: [], summary: ['zones'] }; },
        async apply() { calls().applied.push('zone-v1'); } };
    `);
    writeFileSync(f.ledgerFile, JSON.stringify({ 'test/alpha': { version: 2, raisedAt: 'x' }, 'test/plain': { version: 1, raisedAt: 'x' } }));
    expect(await runUpgrade({ ...f.opts, apply: true })).toMatchObject({ pending: ['test/zone'], applied: true });
    expect(calls().applied).toEqual(['zone-v1']);
    expect((await readDataFormatLedger(f.opts.roots.appRoot))['test/zone']).toEqual({ version: 1, raisedAt: expect.any(String) });

    // PAIRED CONTROL — the same declarations and modules over a home with no ledger file.
    rmSync(f.ledgerFile);
    const before = homeFiles(f.opts.roots.home);
    expect(await runUpgrade({ ...f.opts, apply: true })).toEqual({ pending: [], applied: false });
    expect(calls().applied).toEqual(['zone-v1']);
    expect(homeFiles(f.opts.roots.home)).toEqual(before);
  });

  it('a module whose kind or version the loaded code does not declare is refused before anything runs', async () => {
    const f = fixture();
    resetDataFormatsForTesting();
    declareDataFormats([{ kind: 'test/alpha', version: 3, upgrade: { mode: 'offline', id: 'alpha-v2' } }]);
    await expect(runUpgrade({ ...f.opts, apply: true })).rejects.toThrow(/raises test\/alpha to v2, but this build declares v3/);
    expect(calls().seen).toEqual([]);
  });
});

describe('neuralis:upgrade — a kind raised by a CHAIN of modules', () => {
  type ChainCalls = { applied: string[]; failIn?: string };
  const CHAIN_CALLS = Symbol.for('neuralis-upgrade-test-chain');
  const chainCalls = (): ChainCalls => (globalThis as unknown as Record<symbol, ChainCalls>)[CHAIN_CALLS]!;

  /** Two step modules on `test/chain` (v1 → v2 → v3), in the given file names. */
  function chainHome(names: { identity: string; device: string }, ledgerVersion: number): UpgradeOptions & { ledgerFile: string } {
    const home = mkdtempSync(join(tmpdir(), 'nrs-upgrade-chain-'));
    dirs.push(home);
    const appRoot = join(home, 'app');
    mkdirSync(join(appRoot, 'config'), { recursive: true });
    const ledgerFile = join(appRoot, 'config', 'data-formats.json');
    writeFileSync(ledgerFile, JSON.stringify({ 'test/chain': { version: ledgerVersion, raisedAt: 'x' } }));
    const modulesDir = join(home, 'upgrades');
    mkdirSync(modulesDir);
    for (const [file, id, to] of [[names.identity, 'step-a', 2], [names.device, 'step-b', 3]] as const) {
      writeFileSync(join(modulesDir, file), `
        const calls = () => globalThis[Symbol.for('neuralis-upgrade-test-chain')];
        export default { id: '${id}', kinds: [{ kind: 'test/chain', to: ${to} }],
          async dryRun() { return { files: ['app/${id}'], summary: ['${id}'] }; },
          async apply() { if (calls().failIn === '${id}') { calls().failIn = undefined; throw new Error('stopped in ${id}'); } calls().applied.push('${id}'); } };
      `);
    }
    return { apply: true, modulesDir, roots: { home, appRoot, projectsRoot: join(home, 'projects') }, offline: async () => ({ offline: true }), log: () => {}, appRuns: 'docker', ledgerFile };
  }

  beforeEach(() => {
    resetDataFormatsForTesting();
    declareDataFormats([{ kind: 'test/chain', version: 3, upgrade: [{ to: 2, id: 'step-a' }, { to: 3, id: 'step-b' }] }]);
    (globalThis as unknown as Record<symbol, ChainCalls>)[CHAIN_CALLS] = { applied: [] };
  });

  it('runs every step above the stored version, in chain order; a re-run writes nothing', async () => {
    const opts = chainHome({ identity: 'a-identity.mts', device: 'b-device.mts' }, 1);
    expect(await runUpgrade(opts)).toMatchObject({ pending: ['test/chain'], applied: true });
    expect(chainCalls().applied).toEqual(['step-a', 'step-b']);
    expect((await readDataFormatLedger(opts.roots.appRoot))['test/chain']).toEqual({ version: 3, raisedAt: expect.any(String) });
    const done = homeFiles(opts.roots.home);
    expect(await runUpgrade(opts)).toEqual({ pending: [], applied: false });
    expect(homeFiles(opts.roots.home)).toEqual(done);

    // Data already at the first step: only the second runs.
    chainCalls().applied = [];
    const second = chainHome({ identity: 'a-identity.mts', device: 'b-device.mts' }, 2);
    await runUpgrade(second);
    expect(chainCalls().applied).toEqual(['step-b']);
  });

  it('an interruption inside the second step resumes from the recorded `from`: both steps again, no second checkpoint', async () => {
    const opts = chainHome({ identity: 'a-identity.mts', device: 'b-device.mts' }, 1);
    chainCalls().failIn = 'step-b';
    await expect(runUpgrade(opts)).rejects.toThrow('stopped in step-b');
    expect((await readDataFormatLedger(opts.roots.appRoot))['test/chain']).toEqual({ version: 3, raisedAt: expect.any(String), state: 'upgrading', from: 1 });
    const resumed = await runUpgrade(opts);
    expect(resumed.checkpoint).toBeUndefined();
    expect(chainCalls().applied).toEqual(['step-a', 'step-a', 'step-b']);
    expect((await readDataFormatLedger(opts.roots.appRoot))['test/chain']).toEqual({ version: 3, raisedAt: expect.any(String) });
  });

  it('module files that sort against the chain order are refused before anything runs', async () => {
    const opts = chainHome({ identity: 'z-identity.mts', device: 'b-device.mts' }, 1);
    const before = homeFiles(opts.roots.home);
    await expect(runUpgrade({ ...opts, apply: false })).rejects.toThrow(/test\/chain: its upgrade chain \(step-a → step-b\) must run in that order/);
    expect(chainCalls().applied).toEqual([]);
    expect(homeFiles(opts.roots.home)).toEqual(before);
  });
});

// Loading the real modules evaluates the host, agent-core and brain-core module graphs.
describe('the shipped upgrade modules', { timeout: 60_000 }, () => {
  it('own exactly the offline kinds the host, agent-core and brain-core declare, at their code versions', async () => {
    resetDataFormatsForTesting();
    const modules = await loadUpgradeModules(UPGRADES_DIR);
    const byStep = (a: { kind: string; to: number }, b: { kind: string; to: number }): number => a.kind.localeCompare(b.kind) || a.to - b.to;
    const declared = listDataFormatDeclarations()
      .flatMap((decl) => offlineUpgradeSteps(decl).map((step) => ({ id: step.id, kind: decl.kind, to: step.to })))
      .sort(byStep);
    const shipped = modules
      .flatMap(({ module }) => module.kinds.map((k) => ({ id: module.id, kind: k.kind, to: k.to })))
      .sort(byStep);
    expect(shipped).toEqual(declared);
    expect(new Set(declared.map((row) => row.kind))).toEqual(new Set([
      'neuralis/project', 'agent-core/agent', 'agent-core/workflow-entry', 'agent-core/conversation-meta',
      'agent-core/pending-interactions', 'agent-core/delegate-run', 'brain-core/source-config', 'brain-core/embedding-lock',
      'agent-core/package-data-zone', 'agent-core/conversation-summary', 'brain-core/vector-proof', 'neuralis/credential',
      'agent-core/oauth-tokens', 'agent-core/device-registry', 'agent-core/conversation-messages', 'agent-core/shell-run',
      'neuralis/platform-config', 'neuralis/session-secret', 'neuralis/runtime-packages', 'agent-core/mcp-server-list',
      'neuralis/private-scopes',
    ]));
    // The zone module sorts AFTER the identity module: it moves the zones that one writes.
    const files = modules.map(({ file }) => file);
    expect(files.indexOf('package-zone-v1.mts')).toBeGreaterThan(files.indexOf('package-identity-v2.mts'));
    // `neuralis/project` is a chain, in file order: the identity step (v2), the device step (v3), the
    // two-word feature ids (v4), the agent level (v5), one feature id per right (v6), the MCP-manage grant (v7),
    // the package rights by scope (v8), a source root's settings fanned out to its catalogue entries (v9).
    expect(declared.filter((row) => row.kind === 'neuralis/project')).toEqual([
      { id: 'package-identity-v2', kind: 'neuralis/project', to: 2 },
      { id: 'source-device-v1', kind: 'neuralis/project', to: 3 },
      { id: 'two-word-features-v1', kind: 'neuralis/project', to: 4 },
      { id: 'written-role-agents-v1', kind: 'neuralis/project', to: 5 },
      { id: 'written-role-features-v1', kind: 'neuralis/project', to: 6 },
      { id: 'written-role-mcp-manage-v1', kind: 'neuralis/project', to: 7 },
      { id: 'written-role-project-packages-v1', kind: 'neuralis/project', to: 8 },
      { id: 'source-catalogue-entries-v1', kind: 'neuralis/project', to: 9 },
    ]);
    expect(files.indexOf('written-source-catalogue-entries-v1.mts')).toBeGreaterThan(files.indexOf('written-role-project-packages-v1.mts'));
    expect(files.indexOf('written-role-agents-v1.mts')).toBeGreaterThan(files.indexOf('two-word-features-v1.mts'));
    expect(files.indexOf('written-role-features-v1.mts')).toBeGreaterThan(files.indexOf('written-role-agents-v1.mts'));
    // `agent-core/conversation-messages`: the plane rename (v2), then the stored refusal codes (v3).
    expect(declared.filter((row) => row.kind === 'agent-core/conversation-messages')).toEqual([
      { id: 'source-to-host-v1', kind: 'agent-core/conversation-messages', to: 2 },
      { id: 'stored-device-codes-v1', kind: 'agent-core/conversation-messages', to: 3 },
    ]);
    expect(files.indexOf('stored-device-codes-v1.mts')).toBeGreaterThan(files.indexOf('source-to-host-v1.mts'));
    expect(files.indexOf('source-device-v1.mts')).toBeGreaterThan(files.indexOf('package-zone-v1.mts'));
    expect(files.indexOf('two-word-features-v1.mts')).toBeGreaterThan(files.indexOf('source-device-v1.mts'));
    // `brain-core/source-config` is a chain too: package identity (v2, a PINNED 2 — never the live
    // version, which the next step raises), then the root pair (v3), then the folder-kind merge (v4),
    // in file order — the merge after `source-device-v1`, which stamps every host record's device first —
    // and the `packages` source's stored folder (v9) last.
    expect(declared.filter((row) => row.kind === 'brain-core/source-config')).toEqual([
      { id: 'package-identity-v2', kind: 'brain-core/source-config', to: 2 },
      { id: 'source-root-pair-v1', kind: 'brain-core/source-config', to: 3 },
      { id: 'source-to-folder-v1', kind: 'brain-core/source-config', to: 4 },
      { id: 'source-to-host-v1', kind: 'brain-core/source-config', to: 5 },
      { id: 'source-uri-subject-v1', kind: 'brain-core/source-config', to: 6 },
      { id: 'source-use-grants-v1', kind: 'brain-core/source-config', to: 7 },
      { id: 'source-zone-merge-v1', kind: 'brain-core/source-config', to: 8 },
      { id: 'source-zone-packages-v1', kind: 'brain-core/source-config', to: 9 },
    ]);
    expect(files.indexOf('source-uri-subject-v1.mts')).toBeGreaterThan(files.indexOf('source-to-host-v1.mts'));
    expect(files.indexOf('source-use-grants-v1.mts')).toBeGreaterThan(files.indexOf('source-uri-subject-v1.mts'));
    expect(files.indexOf('source-zone-merge-v1.mts')).toBeGreaterThan(files.indexOf('source-use-grants-v1.mts'));
    expect(files.indexOf('source-zone-packages-v1.mts')).toBeGreaterThan(files.indexOf('source-zone-merge-v1.mts'));
    // `agent-core/agent`: package identity (a PINNED v2), the private-agent record (v3), the MCP levels (v4),
    // the compact tool's name (v5), the packages + loading maps (v6).
    expect(declared.filter((row) => row.kind === 'agent-core/agent')).toEqual([
      { id: 'package-identity-v2', kind: 'agent-core/agent', to: 2 },
      { id: 'source-use-grants-v1', kind: 'agent-core/agent', to: 3 },
      { id: 'stored-mcp-levels-v1', kind: 'agent-core/agent', to: 4 },
      { id: 'title-and-compact-names-v1', kind: 'agent-core/agent', to: 5 },
      { id: 'unified-packages-map-v1', kind: 'agent-core/agent', to: 6 },
    ]);
    expect(files.indexOf('stored-mcp-levels-v1.mts')).toBeGreaterThan(files.indexOf('source-use-grants-v1.mts'));
    expect(files.indexOf('title-and-compact-names-v1.mts')).toBeGreaterThan(files.indexOf('stored-mcp-levels-v1.mts'));
    // The same step raises a conversation meta (`summaryModelId` → `titleModelId`, v3) and a delegate
    // run (the tool name in its descriptor, v3), each after package identity (a PINNED v2); the run's
    // scope becomes the two maps (v4, descriptor v2).
    expect(declared.filter((row) => row.kind === 'agent-core/delegate-run').slice(-2)).toEqual([
      { id: 'title-and-compact-names-v1', kind: 'agent-core/delegate-run', to: 3 },
      { id: 'unified-packages-map-v1', kind: 'agent-core/delegate-run', to: 4 },
    ]);
    // A workflow entry's and a parked call's narrowing become the `packages` map (v3), after package
    // identity (a PINNED v2); an MCP server list's row load becomes `loading` (v2).
    for (const kind of ['agent-core/workflow-entry', 'agent-core/pending-interactions']) {
      expect(declared.filter((row) => row.kind === kind)).toEqual([
        { id: 'package-identity-v2', kind, to: 2 },
        { id: 'unified-packages-map-v1', kind, to: 3 },
      ]);
    }
    expect(declared.filter((row) => row.kind === 'agent-core/mcp-server-list')).toEqual([{ id: 'unified-packages-map-v1', kind: 'agent-core/mcp-server-list', to: 2 }]);
    // A conversation meta's scope lists become the two maps (v4), after the compact names.
    expect(declared.filter((row) => row.kind === 'agent-core/conversation-meta').slice(-2)).toEqual([
      { id: 'title-and-compact-names-v1', kind: 'agent-core/conversation-meta', to: 3 },
      { id: 'unified-packages-map-v1', kind: 'agent-core/conversation-meta', to: 4 },
    ]);
    expect(files.indexOf('unified-packages-map-v1.mts')).toBeGreaterThan(files.indexOf('title-and-compact-names-v1.mts'));
    expect(files.indexOf('unified-packages-map-v1.mts')).toBeGreaterThan(files.indexOf('runtime-packages-single-path-v1.mts'));
    expect(files.indexOf('source-use-grants-v1.mts')).toBeGreaterThan(files.indexOf('package-identity-v2.mts'));
    expect(files.indexOf('source-root-pair-v1.mts')).toBeGreaterThan(files.indexOf('package-identity-v2.mts'));
    expect(files.indexOf('source-to-folder-v1.mts')).toBeGreaterThan(files.indexOf('source-root-pair-v1.mts'));
    expect(files.indexOf('source-to-folder-v1.mts')).toBeGreaterThan(files.indexOf('source-device-v1.mts'));
  });

  it('package-identity-v2 dry-runs a stopped install read-only', async () => {
    const home = mkdtempSync(join(tmpdir(), 'nrs-upgrade-real-'));
    dirs.push(home);
    const roots = { home, appRoot: join(home, 'app'), projectsRoot: join(home, 'projects') };
    mkdirSync(join(roots.appRoot, 'projects'), { recursive: true });
    writeFileSync(join(roots.appRoot, 'projects', 'main.json'), JSON.stringify({ id: 'main', packageTrust: {} }));
    mkdirSync(join(roots.projectsRoot, 'main', '_packages'), { recursive: true });
    const module = (await loadUpgradeModules(UPGRADES_DIR)).find(({ module }) => module.id === 'package-identity-v2')!.module;
    const before = homeFiles(home);
    const plan = await module.dryRun({ ...roots, log: () => {} });
    expect(plan.files).toEqual(expect.arrayContaining(['app/projects', 'app/config/sources']));
    expect(plan.summary[0]).toContain('1 project(s)');
    expect(homeFiles(home)).toEqual(before);
  });

  // The live interruption: lock module applied (v3), every kind `upgrading`, the zone journal written, then the
  // identity module stopped before its first record write. Re-running `--apply` resumes WITHOUT a new checkpoint,
  // merges the identical bare + legacy keys, stamps the records and clears `upgrading` LAST.
  it('resumes the interrupted live state: no new checkpoint, identical colliding keys merge, upgrading cleared', async () => {
    const { createPackageIdentityUpgrade } = await import('../upgrades/package-identity-v2.mts');
    const { packageInstanceId } = await import('@neuralis/package-system/contracts');
    const home = mkdtempSync(join(tmpdir(), 'nrs-upgrade-resume-'));
    dirs.push(home);
    const roots = { home, appRoot: join(home, 'app'), projectsRoot: join(home, 'projects') };
    const legacy = 'p.main.project.sample';
    mkdirSync(join(roots.appRoot, 'projects'), { recursive: true });
    writeFileSync(join(roots.appRoot, 'projects', 'main.json'), JSON.stringify({ id: 'main', packageTrust: { sample: 'trusted', [legacy]: 'trusted' } }));
    const agentFile = join(roots.projectsRoot, 'main', 'data', 'agent-core', 'a1', 'a1.json');
    mkdirSync(dirname(agentFile), { recursive: true });
    writeFileSync(agentFile, JSON.stringify({ id: 'a1', config: { tools: { selected: ['compact_history'] }, packages: { overrides: { sample: { enabled: false }, [legacy]: { enabled: false } } } } }));
    mkdirSync(join(roots.projectsRoot, 'main', '_packages', 'sample'), { recursive: true });
    writeFileSync(join(roots.projectsRoot, 'main', '_packages', 'sample', 'package.json'), JSON.stringify({ name: 'sample', version: '0.1.0', neuralis: { id: 'sample', name: 'sample', version: '0.1.0', description: 'fixture' } }));
    mkdirSync(join(roots.projectsRoot, 'main', 'data', '_installed', 'sample'), { recursive: true });
    writeFileSync(join(roots.projectsRoot, 'main', 'data', '_installed', 'sample', 'content'), 'kept');
    mkdirSync(join(roots.appRoot, 'config'), { recursive: true });
    writeFileSync(join(roots.appRoot, 'config', 'embedding-lock.json'), JSON.stringify({ version: 3, mode: 'metadata', collection: 'serving', createdAt: 'now' }));

    // No ledger reset here: the modules' graphs declared their kinds when the first row loaded them.
    const modules = await loadUpgradeModules(UPGRADES_DIR);
    const { ledger: below, marks, finals } = belowEveryStep(modules.flatMap(({ module }) => module.kinds));
    writeFileSync(join(roots.appRoot, 'config', 'data-formats.json'), JSON.stringify(below));
    await markDataFormatUpgrade(roots.appRoot, marks, 'begin');
    const interrupted = createPackageIdentityUpgrade(join(home, 'no-override.yml'), { onPhase: (phase) => { if (phase === 'zones') throw new Error('stopped before the records'); } });
    await expect(interrupted.apply({ ...roots, log: () => {} })).rejects.toThrow('stopped before the records');
    expect(readdirSync(join(roots.appRoot, 'config'))).toEqual(expect.arrayContaining(['package-identity-migration.json', 'package-identity-zone-journal']));
    expect(JSON.parse(readFileSync(agentFile, 'utf8')).formatVersion).toBeUndefined();

    const logs: string[] = [];
    const outcome = await runUpgrade({ apply: true, modulesDir: UPGRADES_DIR, roots, offline: async () => ({ offline: true }), log: (line) => logs.push(line), appRuns: 'docker' });
    expect(outcome).toMatchObject({ applied: true });
    expect(outcome.checkpoint).toBeUndefined();
    expect(logs.join('\n')).toContain('(resuming)');
    const id = packageInstanceId({ originUri: 'packages://sample', projectId: 'main', scope: { kind: 'project' } });
    const agent = JSON.parse(readFileSync(agentFile, 'utf8'));
    // The whole chain ran: package identity stamped its v2, the private-agent step v3, the MCP-levels step v4,
    // the compact tool's name v5, the packages map v6.
    expect(agent.formatVersion).toBe(6);
    expect(agent.config.tools.selected).toEqual(['compact']);
    expect(agent.config.packages).toEqual({ [id]: 'off' });
    expect(JSON.parse(readFileSync(join(roots.appRoot, 'projects', 'main.json'), 'utf8'))).toMatchObject({ formatVersion: 2, packageTrust: { [id]: 'trusted' } });
    const ledger = await readDataFormatLedger(roots.appRoot);
    expect([...finals.keys()].map((kind) => [kind, ledger[kind]?.state])).toEqual([...finals.keys()].map((kind) => [kind, undefined]));
    expect([...finals].every(([kind, to]) => ledger[kind]?.version === to)).toBe(true);
    // Resumed with BOTH pending: the zone identity-v2 had already written (hashed + marker) is moved on.
    expect(logs.join('\n')).toMatch(/zones: 1 moved to runtime\/ .*1 by identity marker.*0 left to package-identity-v2/);
    expect(readFileSync(join(roots.projectsRoot, 'main', 'data', 'runtime', 'packages', 'sample', 'content'), 'utf8')).toBe('kept');
    expect(readdirSync(join(roots.projectsRoot, 'main', 'data'))).not.toContain('_installed');
    expect(readdirSync(join(roots.projectsRoot, 'main', 'data', 'runtime', 'packages', 'sample'))).toEqual(['content']);
  });

  it('a crash in the ZONE apply after the identity apply completed resumes: identity-v2 does not re-verify zones that moved on', async () => {
    const { createPackageZoneUpgrade } = await import('../upgrades/package-zone-v1.mts');
    const home = mkdtempSync(join(tmpdir(), 'nrs-upgrade-zone-crash-'));
    dirs.push(home);
    const roots = { home, appRoot: join(home, 'app'), projectsRoot: join(home, 'projects') };
    mkdirSync(join(roots.appRoot, 'projects'), { recursive: true });
    writeFileSync(join(roots.appRoot, 'projects', 'main.json'), JSON.stringify({ id: 'main', packageTrust: {} }));
    mkdirSync(join(roots.projectsRoot, 'main', '_packages', 'sample'), { recursive: true });
    writeFileSync(join(roots.projectsRoot, 'main', '_packages', 'sample', 'package.json'), JSON.stringify({ name: 'sample', version: '0.1.0', neuralis: { id: 'sample', name: 'sample', version: '0.1.0', description: 'fixture' } }));
    mkdirSync(join(roots.projectsRoot, 'main', 'data', '_installed', 'sample'), { recursive: true });
    writeFileSync(join(roots.projectsRoot, 'main', 'data', '_installed', 'sample', 'content'), 'kept');
    mkdirSync(join(roots.appRoot, 'config'), { recursive: true });
    writeFileSync(join(roots.appRoot, 'config', 'embedding-lock.json'), JSON.stringify({ version: 3, mode: 'metadata', collection: 'serving', createdAt: 'now' }));
    const modules = await loadUpgradeModules(UPGRADES_DIR);
    const { ledger: below, finals } = belowEveryStep(modules.flatMap(({ module }) => module.kinds));
    writeFileSync(join(roots.appRoot, 'config', 'data-formats.json'), JSON.stringify(below));

    // The real command with the zone module swapped for one that stops after its first zone.
    const crashing = join(home, 'upgrades');
    mkdirSync(crashing);
    for (const file of readdirSync(UPGRADES_DIR).filter((name) => name.endsWith('.mts') && name !== 'package-zone-v1.mts')) {
      writeFileSync(join(crashing, file), `export { default } from ${JSON.stringify(join(UPGRADES_DIR, file))};\n`);
    }
    writeFileSync(join(crashing, 'package-zone-v1.mts'), `import { createPackageZoneUpgrade } from ${JSON.stringify(join(UPGRADES_DIR, 'package-zone-v1.mts'))};\nexport default createPackageZoneUpgrade({ onPhase: (phase) => { if (phase === 'zone') throw new Error('stopped after the first zone'); } });\n`);
    void createPackageZoneUpgrade;
    const logs: string[] = [];
    const run = (modulesDir: string) => runUpgrade({ apply: true, modulesDir, roots, offline: async () => ({ offline: true }), log: (line) => logs.push(line), appRuns: 'docker' });
    await expect(run(crashing)).rejects.toThrow('stopped after the first zone');
    // Both pending on a pre-identity install: the zone dry run (which precedes every apply) leaves the
    // marker-less slug zone to package-identity-v2 — never an orphan, never a blocker.
    expect(logs.join('\n')).toMatch(/zones: 0 moved to runtime\/ .*1 left to package-identity-v2/);
    expect(logs.join('\n')).not.toContain('Blocking');
    expect(readdirSync(join(roots.projectsRoot, 'main', 'data', 'runtime', 'packages', 'sample'))).toEqual(['content']);

    const outcome = await run(UPGRADES_DIR);
    expect(outcome).toMatchObject({ applied: true });
    expect(readFileSync(join(roots.projectsRoot, 'main', 'data', 'runtime', 'packages', 'sample', 'content'), 'utf8')).toBe('kept');
    expect(readdirSync(join(roots.projectsRoot, 'main', 'data'))).not.toContain('_installed');
    const ledger = await readDataFormatLedger(roots.appRoot);
    expect([...finals].every(([kind, to]) => ledger[kind]?.version === to && ledger[kind]?.state === undefined)).toBe(true);
  });

  // The documented command runs on the HOST, where a flagged source's container root
  // (`/mounts/<slug>`) does not exist: the override's mount pair names its host folder.
  it('package-identity-v2 reads a mounted flagged source through the override pair; without the pair it refuses by name', async () => {
    const { createPackageIdentityUpgrade } = await import('../upgrades/package-identity-v2.mts');
    const home = mkdtempSync(join(tmpdir(), 'nrs-upgrade-mount-'));
    dirs.push(home);
    const roots = { home, appRoot: join(home, 'app'), projectsRoot: join(home, 'projects') };
    const slug = `nrs-test-${Date.now()}`;
    const containerRoot = `/mounts/${slug}`;
    expect(statSync(containerRoot, { throwIfNoEntry: false })).toBeUndefined();
    mkdirSync(join(roots.appRoot, 'projects'), { recursive: true });
    writeFileSync(join(roots.appRoot, 'projects', 'main.json'), JSON.stringify({ id: 'main', packageTrust: { 'mounted-pkg': 'trusted' } }));
    mkdirSync(join(roots.projectsRoot, 'main', '_packages'), { recursive: true });
    mkdirSync(join(roots.appRoot, 'config', 'sources', 'main'), { recursive: true });
    writeFileSync(join(roots.appRoot, 'config', 'sources', 'main', 'tp.json'), JSON.stringify({
      source: 'tp', scope: { kind: 'project' }, connection: { kind: 'local', config: { root: containerRoot } },
      permissions: { default: { read: true, write: false, exec: false } }, recognizesPackages: true,
      createdAt: 'then', updatedAt: 'then', createdBy: 'u1',
    }));
    const hostDir = join(home, 'host-folder');
    mkdirSync(join(hostDir, 'mounted-pkg'), { recursive: true });
    writeFileSync(join(hostDir, 'mounted-pkg', 'package.json'), JSON.stringify({ name: 'mounted-pkg', version: '0.1.0', neuralis: { id: 'mounted-pkg', name: 'mounted-pkg', version: '0.1.0', description: 'fixture' } }));
    const override = join(home, 'docker-compose.override.yml');
    const ctx = { ...roots, log: () => {} };

    writeFileSync(override, 'services:\n  neuralis:\n    environment:\n');
    await expect(createPackageIdentityUpgrade(override).dryRun(ctx)).rejects.toThrow(
      new RegExp(`Project main: the package source tp:// .*${containerRoot} does not exist here\\. No NEURALIS_MOUNT_\\* pair in .* maps it`),
    );

    // PAIRED CONTROL — the same install with the pair (a hyphenated slug: the HOST name is UPPER_SNAKE).
    writeFileSync(override, `services:\n  neuralis:\n    environment:\n      - NEURALIS_MOUNT_${slug}=${containerRoot}\n      - NEURALIS_MOUNT_HOST_${slug.toUpperCase().replace(/-/g, '_')}=${hostDir}\n`);
    const before = homeFiles(home);
    const plan = await createPackageIdentityUpgrade(override).dryRun(ctx);
    expect(plan.summary[1]).toMatch(/^references: [1-9]\d* re-keyed/);
    expect(homeFiles(home)).toEqual(before);
  });
});
