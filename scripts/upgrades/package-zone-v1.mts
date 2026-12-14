/**
 * Offline upgrade `package-data-zone-v1`: every `data/_installed/<x>/` package
 * zone moves to the mirror path the runtime provisions now
 * (`data/runtime/<scheme>/<leaf>/`, a plain npm package `data/runtime/_npm/<id>/`),
 * without its identity marker. The algorithm is agent-core's; this file wires
 * the host's facts into it — the installed host packages, the identity
 * upgrade's ledger state, and the host-owned platform config whose
 * `packageLogLevelOverrides` keys name zones. It re-keys source configs without
 * stamping their format: this step does not raise `brain-core/source-config`.
 *
 * The FILE NAME is load-bearing: `scripts/upgrade.mts` runs modules in name
 * order, and `package-identity-v2.mts` < `package-zone-v1.mts`, so on an install
 * that needs both the identity upgrade (which writes `_installed/<sha256>` zones)
 * applies first and this one re-enumerates after it. Every dry run still runs
 * before the first apply, so while the identity upgrade is pending or in
 * progress a marker-less zone is ITS input, never an orphan here.
 */

import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  DATA_FORMAT_LEDGER_RELATIVE_PATH,
  durableReplaceFile,
  listDataFormatDeclarations,
  offlineUpgradeSteps,
  pendingOfflineKinds,
  readDataFormatLedger,
  type OfflineUpgradeContext,
  type OfflineUpgradeModule,
} from '@neuralis/package-system/data';
import {
  PACKAGE_DATA_ZONE_KINDS,
  createPackageDataZoneUpgrade,
  rewriteLogLevelOverrideKeys,
  type PackageDataZoneUpgradeDeps,
} from '@neuralis/agent-core/upgrade';
import { BUILTIN_PACKAGE_IDS } from '../../src/server/host/builtinSlots';
// The host's own kind declarations (the upgrade command verifies modules against every loaded one).
import { HOST_DATA_FORMATS, PROJECT_UPGRADE_STEPS } from '../../src/server/store/dataFormats';

/** `app/config/platform.json`, as the platform-config kind declares it (home-relative). */
const PLATFORM_CONFIG = HOST_DATA_FORMATS.platformConfig.files[0];

async function platformConfig(ctx: OfflineUpgradeContext): Promise<Record<string, unknown> | undefined> {
  let raw: string;
  try { raw = await readFile(join(ctx.home, PLATFORM_CONFIG), 'utf8'); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`${PLATFORM_CONFIG} is not a JSON object`);
  return parsed as Record<string, unknown>;
}

/** The checkpoint entry a log-level re-key writes: the platform config, when it holds overrides. */
export async function logLevelOverrideFiles(ctx: OfflineUpgradeContext): Promise<string[]> {
  const overrides = (await platformConfig(ctx))?.packageLogLevelOverrides;
  return typeof overrides === 'string' && overrides.length > 0 ? [PLATFORM_CONFIG] : [];
}

/** `packageLogLevelOverrides` with every key in `prefixes` re-keyed; nothing written when nothing changes. */
export async function rewritePlatformLogLevelOverrides(ctx: OfflineUpgradeContext, prefixes: ReadonlyMap<string, string>): Promise<void> {
  const config = await platformConfig(ctx);
  const value = config?.packageLogLevelOverrides;
  if (!config || typeof value !== 'string' || value.length === 0) return;
  const next = rewriteLogLevelOverrideKeys(value, prefixes);
  // The store's own serialization (`PlatformConfigStore` writes `JSON.stringify(data, null, 2)`).
  if (next !== value) await durableReplaceFile(join(ctx.home, PLATFORM_CONFIG), JSON.stringify({ ...config, packageLogLevelOverrides: next }, null, 2));
}

async function deps(ctx: OfflineUpgradeContext): Promise<PackageDataZoneUpgradeDeps> {
  return {
    roots: { home: ctx.home, appRoot: ctx.appRoot, projectsRoot: ctx.projectsRoot },
    npmPackageIds: [...BUILTIN_PACKAGE_IDS],
    // Pending or in progress: a kind whose identity STEP lies above the version its data holds
    // (behind, absent or `upgrading` from below it) — a later step of the same chain is not this one.
    // Reads the ledger and its existence bit itself (two reads per call; the kernel records the bit only on its own first read).
    async identityUpgradePending() {
      const ledger = await readDataFormatLedger(ctx.appRoot);
      const existed = existsSync(join(ctx.appRoot, DATA_FORMAT_LEDGER_RELATIVE_PATH));
      const declarations = new Map(listDataFormatDeclarations().map((decl) => [decl.kind, decl]));
      const identity = PROJECT_UPGRADE_STEPS.identity.id;
      return pendingOfflineKinds(ledger, existed, declarations.values()).some(({ kind, from }) =>
        offlineUpgradeSteps(declarations.get(kind)!).some((step) => step.id === identity && step.to > from));
    },
    extraCheckpointFiles: await logLevelOverrideFiles(ctx),
    rewriteLogLevelOverrides: (prefixes) => rewritePlatformLogLevelOverrides(ctx, prefixes),
  };
}

/** The module; a test may interrupt the apply between its steps (`onPhase`) to stage a resume. */
export function createPackageZoneUpgrade(options: Pick<PackageDataZoneUpgradeDeps, 'onPhase'> = {}): OfflineUpgradeModule {
  return {
    id: 'package-data-zone-v1',
    kinds: PACKAGE_DATA_ZONE_KINDS,
    dryRun: async (ctx) => createPackageDataZoneUpgrade(await deps(ctx)).dryRun(),
    apply: async (ctx) => createPackageDataZoneUpgrade({ ...await deps(ctx), ...options }).apply(),
  };
}

export default createPackageZoneUpgrade() satisfies OfflineUpgradeModule;
