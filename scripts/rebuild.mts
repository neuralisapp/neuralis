#!/usr/bin/env node
/**
 * neuralis:rebuild — the ONE-RULE rebuild + bounded self-cleanup (B3).
 *
 * Wraps the canonical dev rebuild so a source-checkout developer never has to
 * remember the exact incantation NOR let the Docker vhdx balloon:
 *
 *   0. Before the build, the compose file is regenerated (`pnpm neuralis:setup
 *      --compose-only`, idempotent, `.env`-preserving): the burn — the install
 *      record's pinned packages (`setup/compose.mts` `planBurn`), with the
 *      running host's npm lock and packed copies — the private-scope record and
 *      the private-registry `.npmrc` secret are DERIVED from this machine's
 *      state at that moment, so a `neuralis package install/update/remove`
 *      reaches the image at the next rebuild with nothing else to run. What
 *      goes in and what stays out (a folder source) is printed before Docker.
 *   1. `docker compose up -d --build -V` — run from `neuralis/` with NO `-f`.
 *      This is load-bearing (see .claude/skills/neuralis-docker): ANY `-f` (or a
 *      wrong cwd) makes Compose skip docker-compose.override.yml, so the stack
 *      comes up `healthy` but with ZERO mounts. Running from the neuralis dir with
 *      no `-f` is the only invocation that auto-merges the override. `-V`
 *      (--renew-anon-volumes) is mandatory while the --neuralis overlay declares
 *      anon volumes, else the fresh image is masked by stale _runtime/node_modules.
 *   1b. The managed MCP sidecar image (`neuralisapp/mcp-sidecar`, agent-core
 *      `docker/mcp-sidecar/`), tagged with the HOST package.json version — the
 *      tag agent-core's `mcpSidecarImage` default resolves, so a local build is
 *      the image the host spawns. Built ONLY when there is a reason: the image is
 *      missing, or its `io.neuralis.sidecar.source-hash` label differs from the
 *      sha256 of that directory today. A matching label costs one line and no
 *      build. The context is the MONOREPO path (the agent-core tarball ships no
 *      `docker/`), so an installed tree skips the step by name. A failed sidecar
 *      build is never fatal: the app is up, and a managed-sidecar spawn answers
 *      `SIDECAR_IMAGE_MISSING` exactly as it did before this step existed.
 *   1c. After a green build, the build's report is copied out of the new
 *      container: the UI modules and packages the build refused are named, and
 *      the burned rows of the install record move to `image`
 *      (`applyBurnTransition`): a removed row the image no longer carries is
 *      deleted, and a row whose burned bytes differ from its pin is named and
 *      left as it is.
 *   2. After a GREEN build, reclaim what the rebuild orphaned — both prunes are
 *      inherently bounded and safe (they never touch a NAMED or an in-use volume):
 *        · `docker volume prune -f` (DEFAULT — no `--all`) removes only ANONYMOUS
 *          dangling volumes, i.e. exactly the previous container's orphaned
 *          _runtime + node_modules. Every NAMED volume is spared by construction:
 *          qdrant-data / ollama-data (attached anyway), the webtop profile volumes
 *          (`neuralis-machine-*`, named → survive for reuse, cf. B4a/B4b), and any
 *          OTHER project's named volumes. `--all` would be the dangerous form that
 *          also drops named volumes — never use it here. (Verified 2026-07-14: a
 *          label filter is WRONG — Compose does NOT label anon volumes, so the
 *          filter matches nothing and reclaims 0 B.)
 *        · First try `docker builder prune --all --max-used-space 35GB`, which preserves
 *          valuable warm cache while leaving headroom for Docker's GiB-vs-decimal and shared-record accounting.
 *          Then read `docker system df --format '{{json .}}'`: Docker Desktop's
 *          containerd snapshotter was live-proven on 2026-07-23 to retain 46.49 GB
 *          after that command and had previously grown to 63.3 GB. If reported
 *          Build Cache remains above 40 GB OR cannot be measured, run the hard
 *          fallback `docker builder prune --all -f`. The fallback removes only
 *          UNUSED build cache (never images, containers, or volumes), but
 *          intentionally accepts a cold next build rather than another full-disk
 *          incident. A normal cleanup run exits 0 only after a final measurement
 *          proves Build Cache is at or below 40 GB.
 *
 * What `--build` builds is what the regenerated compose says: on the
 * development checkout the whole image; on an npm install folder its derived
 * image — the release image plus the burn (setup/compose.mts
 * `planOperatorImage`), rebuilt only when that set or the release tag changes —
 * or, with nothing to burn, nothing: the stack is recreated on the release image. The durable prod cap is
 * the daemon-level `builder.gc` config (B1) + the future label-scoped watchdog
 * (B6); this wrapper is the interim per-rebuild reclaim.
 *
 * Flags: `--no-prune` skips step 2; `--no-sidecar` skips step 1b; any other args are
 * forwarded to `up`.
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { sha256Dir } from './build/treeDigest.mjs';
import { homedir } from 'node:os';
import { parseInstallRecordFile, serializeInstallRecordFile, type InstallRecord } from '@neuralis/package-system/contracts';
import { installRecordPath, pluginCacheDir, resolveNeuralisHome } from '@neuralis/package-system/paths';
import { BURNED_FILE } from './build/build-workspace.mjs';
import { burnSummary, IMAGE_ROW_STATES, planBurn, RECORD_CHANGED, replaceRecordIfUnchanged } from './setup/compose.mts';
import { dockerExec, parseSha256sum, readComposeStack, sha256File, SANDBOXER_CONTAINER_PATH } from './host-broker/helper.mts';
import { CliExit, type CliContext } from './cli/registry.mts';
import { spell } from './cli/spelling.mts';

// ── ANSI (house style) ────────────────────────────────────────────
const c = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  cyan: '\x1b[36m',
};
const ok = `${c.green}✓${c.reset}`;
const warn = `${c.yellow}⚠${c.reset}`;
const fail = `${c.red}✗${c.reset}`;
const dot = `${c.dim}·${c.reset}`;

/**
 * Preferred warm-cache target and post-prune hard trigger. `--max-used-space` is
 * not itself a reliable hard ceiling on Docker Desktop's containerd snapshotter,
 * so the measured fallback below owns enforcement.
 */
const BUILDER_WARM_TARGET = '35GB';
const BUILDER_HARD_LIMIT_DISPLAY = '40GB';
const BUILDER_HARD_LIMIT_BYTES = 40 * 1_000_000_000;

/**
 * The two folders a rebuild reads — the same `neuralis/` on the development
 * checkout, the folder and its `node_modules/neuralis` on an npm install
 * folder: `installDir` is the ONE correct compose cwd (and its `.env`),
 * `packageDir` the code — its version, the checkout's git revision, the tracked
 * lock and the sidecar sources beside it (none of the three on an install folder).
 */
type Dirs = { packageDir: string; installDir: string };

/** Run a command, inheriting stdio (streams the build log live). */
function spawnInherit(cmd: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env, stdio: 'inherit' });
    child.on('error', (err) => {
      console.error(`  ${fail} failed to spawn ${cmd}: ${(err as Error).message}`);
      resolve(127);
    });
    child.on('close', (code) => resolve(code ?? 1));
  });
}

/** Run a command capturing stdout (for prune reclaim reporting). Non-throwing. */
function capture(cmd: string, args: string[], opts: { cwd?: string } = {}): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, opts);
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d.toString()));
    child.stderr.on('data', (d) => (err += d.toString()));
    child.on('error', (e) => resolve({ code: 127, out, err: (e as Error).message }));
    child.on('close', (code) => resolve({ code: code ?? 1, out, err }));
  });
}

function reclaimedLine(out: string): string | null {
  const m = out.match(/Total reclaimed space:\s*(.+)/i);
  return m ? m[1].trim() : null;
}

function parseDockerBytes(value: string): number | null {
  const match = value.trim().match(/^([0-9]+(?:\.[0-9]+)?)\s*([kmgtp]?b)$/i);
  if (!match) return null;
  const powers: Record<string, number> = { b: 0, kb: 1, mb: 2, gb: 3, tb: 4, pb: 5 };
  const power = powers[match[2].toLowerCase()];
  return Number(match[1]) * 1000 ** power;
}

async function buildCacheSize(
  captureCommand: typeof capture = capture,
): Promise<{ bytes: number; display: string } | null> {
  const usage = await captureCommand('docker', ['system', 'df', '--format', '{{json .}}']);
  if (usage.code !== 0) return null;
  for (const line of usage.out.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line) as { Type?: string; Size?: string };
      if (row.Type !== 'Build Cache' || !row.Size) continue;
      const bytes = parseDockerBytes(row.Size);
      return bytes === null ? null : { bytes, display: row.Size };
    } catch {
      // Ignore non-JSON lines from older Docker versions.
    }
  }
  return null;
}

async function enforceBuilderCacheGuard(
  captureCommand: typeof capture = capture,
): Promise<boolean> {
  const bounded = await captureCommand('docker', [
    'builder',
    'prune',
    '--all',
    '-f',
    '--max-used-space',
    BUILDER_WARM_TARGET,
  ]);
  if (bounded.code === 0) {
    const reclaimed = reclaimedLine(bounded.out);
    console.log(
      `  ${ok} builder prune (all unused; warm-cache target ${BUILDER_WARM_TARGET})${
        reclaimed ? ` — reclaimed ${c.bold}${reclaimed}${c.reset}` : ''
      }`,
    );
  } else {
    console.log(
      `  ${warn} bounded builder prune failed: ${bounded.err.trim() || `exit ${bounded.code}`}`,
    );
  }

  const measured = await buildCacheSize(captureCommand);
  if (measured && measured.bytes <= BUILDER_HARD_LIMIT_BYTES) {
    console.log(
      `  ${ok} measured Build Cache ${c.bold}${measured.display}${c.reset} (at/below hard guard ${BUILDER_HARD_LIMIT_DISPLAY}).`,
    );
    return true;
  }

  if (measured) {
    console.log(
      `  ${warn} measured Build Cache ${c.bold}${measured.display}${c.reset} is still above hard guard ${BUILDER_HARD_LIMIT_DISPLAY}; pruning all UNUSED build cache.`,
    );
  } else {
    console.log(
      `  ${warn} could not measure Build Cache after bounded cleanup; pruning all UNUSED build cache before retrying the measurement.`,
    );
  }

  const hard = await captureCommand('docker', ['builder', 'prune', '--all', '-f']);
  if (hard.code !== 0) {
    console.log(
      `  ${fail} hard cache fallback failed: ${hard.err.trim() || `exit ${hard.code}`}`,
    );
    return false;
  }

  const reclaimed = reclaimedLine(hard.out);
  const after = await buildCacheSize(captureCommand);
  if (!after) {
    console.log(
      `  ${fail} hard cache fallback${
        reclaimed ? ` reclaimed ${c.bold}${reclaimed}${c.reset}, but` : ''
      } Build Cache could not be remeasured.`,
    );
    return false;
  }
  if (after.bytes > BUILDER_HARD_LIMIT_BYTES) {
    console.log(
      `  ${fail} hard cache fallback${
        reclaimed ? ` reclaimed ${c.bold}${reclaimed}${c.reset}, but` : ''
      } Build Cache is still ${c.bold}${after.display}${c.reset} (above ${BUILDER_HARD_LIMIT_DISPLAY}).`,
    );
    return false;
  }

  console.log(
    `  ${ok} hard cache fallback${
      reclaimed ? ` — reclaimed ${c.bold}${reclaimed}${c.reset}` : ''
    }; verified ${c.bold}${after.display}${c.reset} (at/below ${BUILDER_HARD_LIMIT_DISPLAY}).`,
  );
  return true;
}

/**
 * The image just rebuilt `nrs-sandboxer`; the copy the server's DEVICE executes
 * did not change. Say so, measured — a stale host helper passed every exit-code
 * probe for two weeks on the owner's box (2026-09-02) — and name the verb.
 * Read by file convention, never an import: the device client's systemd user
 * service (`neuralis-device.service`) names its helper on ONE line,
 * `Environment=NEURALIS_DEVICE_SANDBOXER=<path>`. No service, or a service with
 * no helper (an unconfined device) ⇒ nothing to compare. Never fatal.
 */
async function reportHostHelperDrift(installDir: string): Promise<void> {
  const base = process.env.XDG_CONFIG_HOME?.trim() || join(homedir(), '.config');
  let serviceText: string;
  try { serviceText = readFileSync(join(base, 'systemd', 'user', 'neuralis-device.service'), 'utf-8'); } catch { return; }
  const helperPath = /^Environment=NEURALIS_DEVICE_SANDBOXER=(.+)$/m.exec(serviceText)?.[1]?.trim().replace(/^"(.*)"$/, '$1');
  if (!helperPath) return;
  const id = await appContainerId(installDir);
  if (!id) return;
  const sum = await capture('docker', ['exec', id, 'sha256sum', SANDBOXER_CONTAINER_PATH]);
  const imageSha = sum.code === 0 ? parseSha256sum(sum.out) : null;
  if (!imageSha) return;
  const installedSha = existsSync(helperPath) ? sha256File(helperPath) : null;
  if (installedSha === imageSha) {
    console.log(`  ${ok} device helper    : ${c.dim}${helperPath} matches the new image${c.reset}`);
    return;
  }
  console.log(
    `  ${warn} device helper    : ${c.yellow}${installedSha ? 'differs from' : 'missing —'} the new image's nrs-sandboxer` +
      ` — update the device client (\`npm install -g @neuralis/cli@<this release>\`) and run ${c.bold}neuralis device install${c.reset}${c.yellow} on this machine (a device never reloads on a rebuild)${c.reset}`,
  );
}

/** The running app container of this install: the service labelled `neuralis.kind: app` (`readComposeStack`, the one reader). */
async function appContainerId(installDir: string): Promise<string> {
  const stack = await readComposeStack(installDir, dockerExec, { withRunning: false, composeFileRan: true });
  if (stack.kind !== 'services') return '';
  const ps = await capture('docker', ['compose', '-p', stack.project, 'ps', '-q', stack.app], { cwd: installDir });
  return ps.code === 0 ? ps.out.trim().split('\n')[0]?.trim() ?? '' : '';
}

/** Where the image carries the build report (`neuralis/Dockerfile` step 4b). */
const BUILD_REPORT_CONTAINER_DIR = '/neuralis/_runtime/build';

/** One package the burn installed (`_runtime/build/burned.json`, the build helper's `operatorInstall`). */
export type BurnedRow = { name: string; version: string; integrity?: string; contentHash: string; fromTree?: boolean };

/**
 * The record after a green build, by what the image carries (`burned`): a row
 * the burn installed with the bytes its pin names → `image` (an `image-pending`
 * row gets the version, integrity and hash it was built with; a row burned
 * from its stored tree keeps that tree's hash; a registry row with no stored
 * tree takes the image copy's hash); an `image-removed` row the image no
 * longer carries → deleted; a row in an image state the image lacks or carries
 * with other bytes → named, unchanged; every other row runs from its store
 * folder and is left as it is. Written
 * through `replaceRecordIfUnchanged`: a record the running host wrote since
 * the read is left as it is and `stale` says so (the rebuild then exits
 * non-zero, the container up, and names `rebuild` again). The new container
 * may start before this runs: until then a row reads as it did, and the
 * image's copy serves it either way.
 */
export function applyBurnTransition(home: string, burned: readonly BurnedRow[]): { ok: boolean; stale: boolean; lines: string[] } {
  const path = installRecordPath(join(home, 'app'));
  if (!existsSync(path)) return { ok: true, stale: false, lines: burned.length > 0 ? [`no record at ${path} — nothing to move`] : [] };
  const recordText = readFileSync(path, 'utf-8');
  const parsed = parseInstallRecordFile(recordText, new Set());
  if (!parsed.ok) return { ok: false, stale: false, lines: [`${path} is unreadable (${parsed.problems.map((p) => p.message).join('; ')}) — nothing moved`] };
  const byName = new Map(burned.map((b) => [b.name, b]));
  const lines: string[] = [];
  let ok = true;
  const packages: InstallRecord[] = [];
  for (const row of parsed.file.packages) {
    const image = row.kind === 'code' ? byName.get(row.name) : undefined;
    if (row.kind === 'code' && row.state === 'image-removed' && !image) {
      lines.push(`${row.name}: removed — out of the image, its row deleted`);
      continue;
    }
    if (row.kind !== 'code' || (!image && !IMAGE_ROW_STATES.has(row.state))) {
      packages.push(row);
      continue;
    }
    if (!image) {
      ok = false;
      lines.push(`${row.name}: ${row.state}, but the image does not carry it — unchanged`);
      packages.push(row);
      continue;
    }
    if (row.state === 'image-pending') {
      if (!image.integrity) {
        ok = false;
        lines.push(`${row.name}: the image carries it with no integrity to pin — unchanged (image-pending)`);
        packages.push(row);
        continue;
      }
      packages.push({ ...row, pin: { version: image.version, integrity: image.integrity }, contentHash: image.contentHash, state: 'image' });
      lines.push(`${row.name}: image-pending → image (${image.version}, built with the build's credentials)`);
      continue;
    }
    if (!image.fromTree && row.pin?.integrity !== undefined && image.integrity !== row.pin.integrity) {
      ok = false;
      lines.push(`${row.name}: the image carries other bytes than the record pins — unchanged (${row.state})`);
      packages.push(row);
      continue;
    }
    const contentHash = row.dir && existsSync(pluginCacheDir(home, row.dir)) ? row.contentHash : image.contentHash;
    if (row.state !== 'image') lines.push(`${row.name}: ${row.state} → image (${image.version})`);
    packages.push({ ...row, ...(contentHash ? { contentHash } : {}), state: 'image' });
  }
  const written = serializeInstallRecordFile({ ...parsed.file, packages }, new Set());
  if (!written.ok || written.text === undefined) {
    return { ok: false, stale: false, lines: [...lines, `the moved record would break its rules (${written.ok ? 'no text' : written.problems.map((p) => p.message).join('; ')}) — nothing written`] };
  }
  if (!replaceRecordIfUnchanged(path, recordText, written.text)) {
    return { ok: false, stale: true, lines: [`${RECORD_CHANGED.replace('this command', 'the rebuild')} (\`${spell('rebuild')}\`) — the new image already serves every burned package; nothing above was booked`] };
  }
  return { ok, stale: false, lines: lines.length > 0 ? lines : [`${packages.filter((r) => r.state === 'image').length} burned row(s) already image`] };
}

/**
 * 1c. Copy the build report out of the new container: name every UI module and
 * package the build refused for this host, and move the install record's
 * burned rows (`applyBurnTransition`). The app is up either way; false only when
 * the running host wrote the record while the rebuild moved it (nothing booked).
 */
async function collectBuildReport(installDir: string): Promise<boolean> {
  const id = await appContainerId(installDir);
  if (!id) return true;
  const scratch = mkdtempSync(join(tmpdir(), 'neuralis-build-report-'));
  try {
    const copied = await capture('docker', ['cp', `${id}:${BUILD_REPORT_CONTAINER_DIR}/.`, scratch]);
    if (copied.code !== 0) {
      console.log(`  ${warn} build report     : not readable from the new container (${copied.err.trim() || `exit ${copied.code}`})`);
      return true;
    }
    try {
      const report = JSON.parse(readFileSync(join(scratch, 'ui-compat.json'), 'utf-8')) as {
        checked?: number;
        refused?: Array<{ packageId: string; reason: string }>;
      };
      const refused = report.refused ?? [];
      if (refused.length === 0) {
        console.log(`  ${ok} UI modules       : ${c.dim}${report.checked ?? 0} checked, none refused${c.reset}`);
      }
      for (const r of refused) {
        console.log(
          `  ${warn} UI module refused: ${c.bold}${r.packageId}${c.reset} (${r.reason}) — its widgets name the reason in place; ` +
            `its owner rebuilds it with neuralis-build ui against this host`,
        );
      }
    } catch {
      /* an image built before the report existed */
    }
    try {
      const report = JSON.parse(readFileSync(join(scratch, 'validate.json'), 'utf-8')) as {
        refused?: Array<{ packageId: string; errors: string[] }>;
      };
      for (const r of report.refused ?? []) {
        console.log(
          `  ${warn} package refused  : ${c.bold}${r.packageId}${c.reset} — the runtime will not load it (${r.errors.join('; ')}); ` +
            `the rest of the platform runs, Admin health names it`,
        );
      }
    } catch {
      /* an image built before the report existed */
    }
    let burned: BurnedRow[] | null = null;
    try {
      burned = (JSON.parse(readFileSync(join(scratch, BURNED_FILE), 'utf-8')) as { burned?: BurnedRow[] }).burned ?? [];
    } catch {
      /* a build with no burn layer (nothing to burn) */
    }
    if (burned !== null) {
      const moved = applyBurnTransition(resolveNeuralisHome().home, burned);
      for (const line of moved.lines) console.log(`  ${moved.ok ? ok : moved.stale ? fail : warn} install record   : ${line}`);
      if (moved.stale) return false;
    }
    return true;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** The managed MCP sidecar image the host manager resolves (agent-core `mcpSidecarImage`), at the host's own version. */
const SIDECAR_REPOSITORY = 'neuralisapp/mcp-sidecar';
const SIDECAR_SOURCE_HASH_LABEL = 'io.neuralis.sidecar.source-hash';
/** Monorepo path — the agent-core tarball `files` whitelist ships no `docker/`, so an installed tree has none. */
function sidecarContextDir(packageDir: string): string {
  return join(packageDir, '..', 'packages', 'agent-core', 'docker', 'mcp-sidecar');
}

/**
 * 1b. The sidecar image, only when there is a reason: missing, or its
 * source-hash label differs from the tree. Never fatal — the app runs without
 * it (a managed-sidecar spawn answers SIDECAR_IMAGE_MISSING, as before).
 */
async function ensureSidecarImage(packageDir: string, hostVersion: string | null): Promise<void> {
  const contextDir = sidecarContextDir(packageDir);
  if (!existsSync(join(contextDir, 'Dockerfile'))) {
    console.log(`  ${dot} sidecar image  : ${c.dim}skipped — no ${contextDir} (installed tree; the sidecar image is not distributed there yet)${c.reset}`);
    return;
  }
  if (hostVersion === null) {
    console.log(`  ${warn} sidecar image  : skipped — ${join(packageDir, 'package.json')} names no version to tag it with`);
    return;
  }
  const sidecarImage = `${SIDECAR_REPOSITORY}:${hostVersion}`;
  const sourceHash = sha256Dir(contextDir);
  const inspect = await capture('docker', ['image', 'inspect', '--format', `{{ index .Config.Labels "${SIDECAR_SOURCE_HASH_LABEL}" }}`, sidecarImage]);
  const builtHash = inspect.code === 0 ? inspect.out.trim() : null;
  if (builtHash === sourceHash) {
    console.log(`  ${ok} sidecar image  : ${c.dim}${sidecarImage} up to date (source ${sourceHash.slice(0, 12)}) — not rebuilt${c.reset}`);
    return;
  }
  const reason = builtHash === null ? 'missing' : `source changed (${builtHash.slice(0, 12) || 'unlabelled'} → ${sourceHash.slice(0, 12)})`;
  console.log(`  ${dot} sidecar image  : ${c.bold}${sidecarImage}${c.reset} ${c.dim}${reason} — building${c.reset}`);
  const code = await spawnInherit('docker', ['build', '-f', join(contextDir, 'Dockerfile'), '-t', sidecarImage, '--label', `${SIDECAR_SOURCE_HASH_LABEL}=${sourceHash}`, contextDir]);
  if (code !== 0) {
    console.log(`  ${warn} sidecar image build failed (exit ${code}) — the app is up; managed MCP sidecars stay unavailable until the build in ${contextDir}/Dockerfile succeeds.`);
    return;
  }
  console.log(`  ${ok} sidecar image  : ${sidecarImage} built (source ${sourceHash.slice(0, 12)})`);
}

/** The host package.json version, or null when it cannot be read (an unreadable manifest fails the build itself). */
function readHostVersion(packageDir: string): string | null {
  try {
    const version = (JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf-8')) as { version?: unknown }).version;
    return typeof version === 'string' && version ? version : null;
  } catch {
    return null;
  }
}

/**
 * The build args the generated compose interpolates (monorepo channel):
 * `NEURALIS_VERSION` from the host package.json, `NEURALIS_REVISION` from the
 * checkout. Cosmetic — they label the image and the admin environment table —
 * so a value that cannot be read is left to the compose default, never fatal.
 */
async function buildIdentityEnv(packageDir: string, hostVersion: string | null): Promise<NodeJS.ProcessEnv> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (hostVersion !== null) env.NEURALIS_VERSION = hostVersion;
  const rev = await capture('git', ['rev-parse', '--short=12', 'HEAD'], { cwd: packageDir });
  if (rev.code === 0 && rev.out.trim()) env.NEURALIS_REVISION = rev.out.trim();
  return env;
}

/**
 * The app service's image line and whether it builds, read off the generated
 * compose — the app is its first service and every service key sits at two
 * spaces. `null` text (no compose file) names nothing.
 */
export function composeAppImage(composeText: string | null): { image: string | null; builds: boolean } {
  const block = composeText?.match(/^ {2}neuralis:\n((?:(?: {4}.*)?\n)*)/m)?.[1] ?? '';
  return { image: block.match(/^ {4}image: (\S+)$/m)?.[1] ?? null, builds: /^ {4}build:$/m.test(block) };
}

/** The burn plan the regeneration just derived, as the operator reads it: what goes in, what stays out and why. */
export function printBurnPlan(home: string): void {
  const { plan, problems } = planBurn(home);
  if (problems.length > 0) return;
  const names = [...Object.keys(plan.dependencies).map((n) => `${n}@${plan.dependencies[n]}`), ...Object.keys(plan.trees).map((n) => `${n} (packages/cache/${plan.trees[n]})`)];
  console.log(`  ${dot} ${burnSummary(plan)}`);
  if (names.length > 0) console.log(`  ${dot} burned         : ${c.bold}${names.join(', ')}${c.reset}`);
  for (const s of plan.skipped) console.log(`  ${dot} stays out      : ${c.bold}${s.name}${c.reset} ${c.dim}— ${s.reason}${c.reset}`);
  if (plan.declarative > 0) console.log(`  ${dot} stays out      : ${c.dim}${plan.declarative} declarative package(s) — they load from the record while the host runs${c.reset}`);
}

/** Regenerate the compose file in-process through the one `setup` verb; returns its exit code. */
export type RegenerateCompose = (ctx: CliContext) => Promise<number>;

const regenerateWithSetup: RegenerateCompose = async (ctx) => {
  const { run: setup } = await import('./setup.mts');
  return setup(['--compose-only'], ctx);
};

/**
 * `regenerate` is the compose step's seam: the registry passes none (the real
 * setup runs in-process); the suite passes a recorder, so a test never reads
 * the live .env nor rewrites the live docker-compose.yml.
 */
/** What the next build's app will refuse to start on — `upgrade --check`'s answer, read from the code that runs. */
export async function livePendingUpgrades(ctx: CliContext): Promise<string[]> {
  // Loaded on use: the upgrade closure reaches the host's `src/`, which the
  // rebuild itself never needs; its builtin set is the code that runs (`builtinSlots.ts`).
  const { pendingUpgrades, UPGRADES_DIR } = await import('./upgrade.mts');
  return pendingUpgrades(UPGRADES_DIR, resolveNeuralisHome().appRoot);
}

export async function run(
  args: string[],
  ctx: CliContext,
  regenerate: RegenerateCompose = regenerateWithSetup,
  pendingCheck: (ctx: CliContext) => Promise<string[]> = livePendingUpgrades,
): Promise<number> {
  const dirs: Dirs = { packageDir: ctx.packageDir, installDir: ctx.installDir };
  const noPrune = args.includes('--no-prune');
  const noSidecar = args.includes('--no-sidecar');
  const passThrough = args.filter((a) => a !== '--no-prune' && a !== '--no-sidecar');
  const hostVersion = readHostVersion(dirs.packageDir);

  // Preflight: a machine-absolute file: specifier in the TRACKED lockfile means
  // a plain `pnpm install` ran while a local package's dep line existed — a
  // machine path in a tracked file, which the build's lock check would then
  // treat as the authority. Fail fast with the name and the fix.
  let lockfile: string | null = null;
  try {
    lockfile = readFileSync(join(dirs.packageDir, '..', 'pnpm-lock.yaml'), 'utf-8');
  } catch {
    // No lockfile (installed tree) — nothing to preflight.
  }
  const contaminated = lockfile === null ? [] : [...lockfile.matchAll(/specifier: (file:\/[^\n]*)/g)].map((m) => m[1]!);
  if (contaminated.length > 0) {
    throw new CliExit(1, 'pnpm-lock.yaml carries machine-absolute specifier(s):', [
      ...contaminated,
      'A plain `pnpm install` ran while a local package\'s dep line existed.',
      'Fix: git checkout -- pnpm-lock.yaml (then use `pnpm install --lockfile=false` for dev deps).',
    ]);
  }

  console.log();
  console.log(`  ${c.cyan}${c.bold}── neuralis:rebuild ${'─'.repeat(34)}${c.reset}`);
  console.log(`  ${dot} cwd            : ${c.bold}${dirs.installDir}${c.reset} ${c.dim}(no -f → override auto-merges)${c.reset}`);
  console.log(`  ${dot} command        : ${c.bold}docker compose up -d --build -V${passThrough.length ? ' ' + passThrough.join(' ') : ''}${c.reset}`);
  console.log(`  ${dot} sidecar image  : ${noSidecar ? `${c.dim}skipped (--no-sidecar)${c.reset}` : `${c.bold}${SIDECAR_REPOSITORY}:${hostVersion ?? '(no host version)'}${c.reset} ${c.dim}only when missing or its source changed${c.reset}`}`);
  console.log(`  ${dot} compose        : ${c.bold}regenerated first${c.reset} ${c.dim}(the burn from the install record, the secret from .env)${c.reset}`);
  console.log(`  ${dot} post-cleanup   : ${noPrune ? `${c.dim}skipped (--no-prune)${c.reset}` : `${c.bold}anonymous-volume prune + measured builder guard (target ${BUILDER_WARM_TARGET}, hard ${BUILDER_HARD_LIMIT_DISPLAY})${c.reset}`}`);
  console.log();

  // 0. Re-derive the build inputs into the compose file (the burn, the
  // private-scope record, the `.npmrc` secret). A problem it names — a packed
  // copy that is gone, a bad `.npmrc` — stops here, before Docker.
  const composeCode = await regenerate(ctx).catch((err: unknown) => {
    console.log(`  ${fail} ${err instanceof Error ? err.message : String(err)}`);
    // The refusal's own lines name what to change (which port, which `.env` key).
    if (err instanceof CliExit) for (const line of err.detail) console.log(`      ${line}`);
    return 1;
  });
  if (composeCode !== 0) {
    console.log();
    console.log(`  ${fail} compose regeneration failed (exit ${composeCode}) — nothing was built.`);
    return composeCode;
  }

  // The new build's pending offline data formats: its app answers 503 until
  // they are raised with the app stopped — said here, before anything starts.
  const pending = await pendingCheck(ctx).catch(() => []);
  if (pending.length > 0) {
    console.log(`  ${warn} pending offline upgrade — the rebuilt app answers 503 until it is applied:`);
    for (const line of pending) console.log(`      ${line}`);
    console.log(`      then: \`docker compose stop neuralis\` → \`${spell('upgrade --apply')}\` → \`docker compose up -d -V\``);
  }

  // What goes into the image and what stays out, before Docker starts.
  printBurnPlan(resolveNeuralisHome().home);

  // The installed arm: say what this build produces before Docker starts.
  let composeText: string | null = null;
  try { composeText = readFileSync(join(dirs.installDir, 'docker-compose.yml'), 'utf-8'); } catch { /* the regeneration names its own failure */ }
  const app = composeAppImage(composeText);
  if (app.image) {
    console.log(
      `  ${dot} app image      : ${c.bold}${app.image}${c.reset} ${c.dim}${
        app.builds
          ? "— this install's derived image: the install record's pinned packages over the release image (an unchanged set builds from cache)"
          : '— nothing to burn: the stack is recreated on the release image'
      }${c.reset}`,
    );
  }

  // 1. The ONE-RULE rebuild.
  const buildCode = await spawnInherit('docker', ['compose', 'up', '-d', '--build', '-V', ...passThrough], {
    cwd: dirs.installDir,
    env: await buildIdentityEnv(dirs.packageDir, hostVersion),
  });
  if (buildCode !== 0) {
    console.log();
    console.log(`  ${fail} rebuild failed (exit ${buildCode}) — skipping cleanup so nothing is reclaimed under a broken build.`);
    return buildCode;
  }
  console.log();
  console.log(`  ${ok} rebuild complete (exit 0).`);

  // 1b. The sidecar image, only when there is a reason.
  if (!noSidecar) await ensureSidecarImage(dirs.packageDir, hostVersion);
  const recordBooked = await collectBuildReport(dirs.installDir);
  await reportHostHelperDrift(dirs.installDir);
  // The app is up; a record the running host wrote meanwhile still fails the command, so it is run again.
  const done = recordBooked ? 0 : 1;

  if (noPrune) {
    console.log(`  ${dot} cleanup skipped.`);
    console.log();
    return done;
  }

  // 2a. Orphaned ANONYMOUS volumes only (default prune, no `--all`): removes the
  // previous container's _runtime + node_modules churn, spares every named volume
  // (qdrant-data, webtop profiles, other projects) by construction.
  const vol = await capture('docker', ['volume', 'prune', '-f']);
  if (vol.code === 0) {
    const r = reclaimedLine(vol.out);
    console.log(`  ${ok} volume prune (anonymous dangling only)${r ? ` — reclaimed ${c.bold}${r}${c.reset}` : ''}`);
  } else {
    console.log(`  ${warn} volume prune skipped: ${vol.err.trim() || `exit ${vol.code}`}`);
  }

  // 2b. Bound the BuildKit cache and prove the hard postcondition.
  const cacheGuardPassed = await enforceBuilderCacheGuard();
  if (!cacheGuardPassed) {
    console.log();
    console.log(
      `  ${fail} rebuild succeeded, but cleanup could not prove Build Cache is at/below ${BUILDER_HARD_LIMIT_DISPLAY}.`,
    );
    console.log();
    return 1;
  }

  console.log();
  console.log(`  ${recordBooked ? ok : fail} done${recordBooked ? '' : ` — the install record was not booked; run \`${spell('rebuild')}\` again`}.`);
  console.log();
  return done;
}
