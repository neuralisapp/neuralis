/**
 * `neuralis start` — a source clone's app, run natively, on the port its `.env`
 * names (`NEURALIS_APP_PORT`; the shell's own value wins, 3100 when neither
 * sets one). `npm run start` binds 3100 whatever `.env` says, so a clone whose
 * app port setup moved could not start on it. Run it after `npm run build`, in
 * the clone. A Docker install starts with `docker compose up -d`, the desktop
 * app's host with `neuralis up`.
 */

import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { describeSandboxProbe, installKindOf, probeSandboxHelper } from '@neuralis/package-system/paths';
import { appPort } from './checkpoint.mts';
import { CliExit, type CliContext } from './cli/registry.mts';
import { readEnvFile } from './setup/envFile.mts';

const USAGE = 'neuralis start — start this source clone\'s app (after `npm run build`) on the port its .env names\n';

/** The `next` arguments for one app port: the same server `npm run start` runs. */
export function startArgs(port: number): string[] {
  return ['start', '-p', String(port), '--keepAliveTimeout', '55000'];
}

export type StartDeps = { spawn: typeof spawn; probe?: typeof probeSandboxHelper; platform?: NodeJS.Platform };

/**
 * Linux: the confinement helper a clone's app gets — the shell's
 * `NEURALIS_LANDLOCK_SANDBOXER`, then `/usr/local/bin`, then `~/.local/bin`,
 * the first the kernel's ONE probe proves (`--selftest`, one spawn per
 * candidate tried). Without one, confined shells stay refused.
 */
export function cloneSandboxHelper(env: Readonly<Record<string, string | undefined>>, probe: typeof probeSandboxHelper = probeSandboxHelper): { path: string } | { why: string } {
  const candidates = [env.NEURALIS_LANDLOCK_SANDBOXER, '/usr/local/bin/nrs-sandboxer', env.HOME ? join(env.HOME, '.local', 'bin', 'nrs-sandboxer') : undefined];
  let why = describeSandboxProbe('helper_missing');
  for (const path of candidates) {
    if (!path) continue;
    const verdict = probe(path, { platform: 'linux' });
    if (verdict.helper) return { path };
    if (verdict.reason !== 'helper_missing') why = `${path}: ${describeSandboxProbe(verdict.reason)}`;
  }
  return { why };
}

export async function run(argv: string[], ctx: CliContext, deps: StartDeps = { spawn }): Promise<number> {
  if (argv[0] === '--help' || argv[0] === '-h') {
    ctx.stdout(USAGE);
    return 0;
  }
  if (argv.length > 0) throw new CliExit(2, `neuralis start takes no arguments (got ${argv[0]})`);
  if (installKindOf(ctx.installDir) !== 'host') {
    throw new CliExit(1, '`neuralis start` runs a source clone\'s app, and this is not one', [
      'A Docker install starts with `docker compose up -d` in its install folder; the desktop app\'s host with `neuralis up`.',
    ]);
  }
  const file = await readEnvFile(ctx.installDir);
  const port = appPort({ NEURALIS_APP_PORT: ctx.env.NEURALIS_APP_PORT ?? file.NEURALIS_APP_PORT });
  const next = createRequire(join(ctx.packageDir, 'package.json')).resolve('next/dist/bin/next');
  const env = { ...ctx.env } as NodeJS.ProcessEnv;
  if ((deps.platform ?? process.platform) === 'linux') {
    const helper = cloneSandboxHelper(ctx.env, deps.probe);
    if ('path' in helper) {
      env.NEURALIS_LANDLOCK_SANDBOXER = helper.path;
      ctx.stderr(`  Shell sandbox: ${helper.path}\n`);
    } else {
      ctx.stderr(`  ! No shell sandbox helper (${helper.why}): agents' shell commands stay refused. Put nrs-sandboxer in /usr/local/bin or ~/.local/bin, or name it in NEURALIS_LANDLOCK_SANDBOXER.\n`);
    }
  }
  ctx.stderr(`  Starting the app on port ${port}…\n`);
  const child = deps.spawn(process.execPath, [next, ...startArgs(port)], { cwd: ctx.packageDir, stdio: 'inherit', env });
  return new Promise((done) => {
    child.on('error', (err) => {
      ctx.stderr(`  ✗ ${err.message}\n`);
      done(1);
    });
    child.on('close', (code) => done(code ?? 1));
  });
}
