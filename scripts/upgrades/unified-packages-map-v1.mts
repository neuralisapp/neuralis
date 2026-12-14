/**
 * Offline upgrade `unified-packages-map-v1`: every stored scope becomes the
 * `packages` map (`on` / `off` / `exclude`) and every stored load the
 * `loading` map (`direct` / `deferred` / `manual`) — agent records,
 * conversation metas (forks included), delegate run descriptors, workflow
 * entries, parked delegate/workflow calls and MCP server lists. The algorithm is agent-core's; this file
 * names it for `scripts/upgrade.mts` and hands it the builtins' `tools/`
 * folders, where a tool name's declaring package is read. The file name sorts
 * after `title-and-compact-names-v1.mts` (the step before it in both chains)
 * and after `runtime-packages-single-path-v1.mts`, so the install record it
 * reads is already in its current shape.
 */

import { join } from 'node:path';
import type { OfflineUpgradeModule } from '@neuralis/package-system/data';
import {
  PACKAGES_MAP_KINDS,
  PACKAGES_MAP_UPGRADE_ID,
  applyPackagesMapUpgrade,
  dryRunPackagesMapUpgrade,
  type PackagesMapDeps,
} from '@neuralis/agent-core/upgrade';
import { BUILTIN_ROOTS } from '../../src/server/host/builtinSlots';

const deps = (): PackagesMapDeps => ({
  builtinToolDirs: [...BUILTIN_ROOTS].map(([packageId, root]) => ({ packageId, toolsDir: join(root, 'tools') })),
});

export default {
  id: PACKAGES_MAP_UPGRADE_ID,
  kinds: PACKAGES_MAP_KINDS,
  dryRun: (ctx) => dryRunPackagesMapUpgrade(ctx, deps()),
  apply: (ctx) => applyPackagesMapUpgrade(ctx, deps()),
} satisfies OfflineUpgradeModule;
