/**
 * The runner the whole-chain upgrade tests share (`upgradeFrom<version>.test.mts`):
 * a released data home copied into a throwaway folder (never the live home), every
 * shipped module run through `runUpgrade` with the app proven stopped, the home's
 * bytes before and after, and what the apply changed that its checkpoint does not
 * hold.
 */

import { cpSync, mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { runUpgrade, UPGRADES_DIR } from '../upgrade.mts';

export type HomeRoots = { home: string; appRoot: string; projectsRoot: string };
export type ChainRun = { logs: string[]; outcome: Awaited<ReturnType<typeof runUpgrade>> };

/** A copy of `fixture` in a new temp folder, pushed onto `dirs` for the caller's cleanup. */
export function copyHome(fixture: string, dirs: string[]): HomeRoots {
  const home = mkdtempSync(join(tmpdir(), 'nrs-upgrade-home-'));
  dirs.push(home);
  cpSync(fixture, home, { recursive: true });
  return { home, appRoot: join(home, 'app'), projectsRoot: join(home, 'projects') };
}

/** Every file under `root` with its bytes, keyed by its `/`-joined relative path. */
export function snapshot(root: string, skip: (rel: string) => boolean = () => false): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const abs = join(dir, name);
      const rel = relative(root, abs).split('\\').join('/');
      if (skip(rel)) continue;
      if (statSync(abs).isDirectory()) walk(abs);
      else out.set(rel, readFileSync(abs, 'utf8'));
    }
  };
  walk(root);
  return out;
}

/** One `neuralis upgrade` (dry run, or `--apply`) over every shipped module. */
export async function runChain(roots: HomeRoots, apply: boolean): Promise<ChainRun> {
  const logs: string[] = [];
  const outcome = await runUpgrade({ apply, modulesDir: UPGRADES_DIR, roots, offline: async () => ({ offline: true }), log: (line) => logs.push(line), appRuns: 'docker' });
  return { logs, outcome };
}

/**
 * The checkpoint `checkpoint` against what changed from `before` to now: how many files its manifest
 * lists twice, every changed path (the ledger and the append-only audit log are the command's own, never
 * part of the way back), and those no checkpoint root covers.
 */
export function checkpointReach(roots: HomeRoots, checkpoint: string, before: ReadonlyMap<string, string>): { duplicates: number; touched: string[]; uncovered: string[] } {
  const manifest = JSON.parse(readFileSync(join(roots.home, 'checkpoints', checkpoint, 'manifest.json'), 'utf8')) as { roots: { path: string }[]; files: { path: string }[] };
  const after = snapshot(roots.home, (rel) => rel === 'checkpoints');
  const touched = [...new Set([...before.keys(), ...after.keys()])].filter((rel) => before.get(rel) !== after.get(rel) && rel !== 'app/config/data-formats.json' && rel !== 'app/logs/audit.jsonl');
  return {
    duplicates: manifest.files.length - new Set(manifest.files.map((file) => file.path)).size,
    touched,
    uncovered: touched.filter((rel) => !manifest.roots.some((root) => rel === root.path || rel.startsWith(`${root.path}/`))),
  };
}

/** `fn` with `NEXTAUTH_SECRET` set (the session-secret step reads it), restored after. */
export async function withSessionSecret<T>(secret: string, fn: () => Promise<T>): Promise<T> {
  const saved = process.env.NEXTAUTH_SECRET;
  process.env.NEXTAUTH_SECRET = secret;
  try {
    return await fn();
  } finally {
    if (saved === undefined) delete process.env.NEXTAUTH_SECRET;
    else process.env.NEXTAUTH_SECRET = saved;
  }
}
