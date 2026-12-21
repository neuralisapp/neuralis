/**
 * `neuralis start` — a source clone's app on the port its `.env` names. The
 * spawn is a fake: pinned are the `next start` argv (the `.env` port, the
 * shell's value over it, 3100 with neither) and the refusal everywhere else.
 */
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import type { CliContext } from '../cli/registry.mts';
import { run, startArgs, type StartDeps } from '../start.mts';

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

/** A clone root (the host package itself) with a resolvable `next`, and the given `.env` lines. */
function clone(envLines: string[] | null, manifest: object = { name: 'neuralis', bin: { neuralis: 'bin/neuralis.mjs' } }): string {
  const dir = mkdtempSync(join(tmpdir(), 'nrs-start-'));
  roots.push(dir);
  writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest));
  const next = join(dir, 'node_modules', 'next');
  mkdirSync(join(next, 'dist', 'bin'), { recursive: true });
  writeFileSync(join(next, 'package.json'), JSON.stringify({ name: 'next', version: '0.0.0' }));
  writeFileSync(join(next, 'dist', 'bin', 'next'), '');
  if (envLines) writeFileSync(join(dir, '.env'), `${envLines.join('\n')}\n`);
  return dir;
}

/** `proven`: the helper paths the fake probe passes (nothing else is spawned). */
function started(dir: string, env: Record<string, string> = {}, proven: string[] = []): { ctx: CliContext; deps: StartDeps; calls: Array<{ args: readonly string[]; cwd: unknown }>; envs: Array<Record<string, string | undefined>>; said: string[]; probed: string[] } {
  const calls: Array<{ args: readonly string[]; cwd: unknown }> = [];
  const envs: Array<Record<string, string | undefined>> = [];
  const said: string[] = [];
  const probed: string[] = [];
  const deps = {
    platform: 'linux' as const,
    probe: ((bin: string) => {
      probed.push(bin);
      return proven.includes(bin) ? { helper: true, abi: 6, seccomp: true, reason: null, backend: 'landlock' } : { helper: false, abi: 0, seccomp: false, reason: 'helper_missing' };
    }) as StartDeps['probe'],
    spawn: ((_cmd: string, args: readonly string[], opts: { cwd?: unknown; env?: Record<string, string | undefined> }) => {
      calls.push({ args, cwd: opts.cwd });
      envs.push(opts.env ?? {});
      const child = new EventEmitter();
      queueMicrotask(() => child.emit('close', 0));
      return child;
    }) as unknown as StartDeps['spawn'],
  };
  const ctx = { packageDir: dir, installDir: dir, cwd: dir, stdout: () => {}, stderr: (t: string) => { said.push(t); }, env } as unknown as CliContext;
  return { ctx, deps, calls, envs, said, probed };
}

describe('neuralis start', () => {
  it('runs `next start` in the clone on the .env app port; the shell\'s value wins; 3100 when neither names one', async () => {
    const dir = clone(['NEURALIS_APP_PORT=3110', 'NEURALIS_BIND_HOST=127.0.0.1']);
    const a = started(dir);
    expect(await run([], a.ctx, a.deps)).toBe(0);
    expect(a.calls).toEqual([{ args: [join(dir, 'node_modules', 'next', 'dist', 'bin', 'next'), ...startArgs(3110)], cwd: dir }]);

    const b = started(dir, { NEURALIS_APP_PORT: '3120' });
    expect(await run([], b.ctx, b.deps)).toBe(0);
    expect(b.calls[0]!.args).toContain('3120');

    const c = started(clone(null));
    expect(await run([], c.ctx, c.deps)).toBe(0);
    expect(c.calls[0]!.args.slice(1)).toEqual(startArgs(3100));
  });

  it('Linux: hands the app the first sandbox helper the probe proves — the shell\'s, /usr/local/bin, ~/.local/bin — else names the gap', async () => {
    const dir = clone([]);
    const local = join('/home/op', '.local', 'bin', 'nrs-sandboxer');
    const home = started(dir, { HOME: '/home/op' }, [local]);
    expect(await run([], home.ctx, home.deps)).toBe(0);
    expect(home.probed).toEqual(['/usr/local/bin/nrs-sandboxer', local]);
    expect(home.envs[0]!.NEURALIS_LANDLOCK_SANDBOXER).toBe(local);

    const named = started(dir, { HOME: '/home/op', NEURALIS_LANDLOCK_SANDBOXER: '/opt/s' }, ['/opt/s', '/usr/local/bin/nrs-sandboxer']);
    expect(await run([], named.ctx, named.deps)).toBe(0);
    expect(named.envs[0]!.NEURALIS_LANDLOCK_SANDBOXER).toBe('/opt/s');
    expect(named.probed).toEqual(['/opt/s']);

    // Paired control: nothing proven — no helper reaches the app, and one line says why.
    const none = started(dir, { HOME: '/home/op' });
    expect(await run([], none.ctx, none.deps)).toBe(0);
    expect(none.envs[0]).not.toHaveProperty('NEURALIS_LANDLOCK_SANDBOXER');
    expect(none.said.filter((l) => l.includes('No shell sandbox helper'))).toHaveLength(1);
  });

  it('refuses anything but a source clone — an npm install folder, an image-only folder — and starts nothing', async () => {
    const folder = started(clone(['NEURALIS_APP_PORT=3110'], { private: true, dependencies: { neuralis: '0.3.3' } }));
    await expect(run([], folder.ctx, folder.deps)).rejects.toThrow(/runs a source clone's app, and this is not one/);
    expect(folder.calls).toEqual([]);
    const extra = started(clone([]));
    await expect(run(['--port', '1'], extra.ctx, extra.deps)).rejects.toThrow(/takes no arguments/);
    expect(extra.calls).toEqual([]);
  });
});
