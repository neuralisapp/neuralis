/**
 * Offline upgrade `title-and-compact-names-v1`: the stored names a full compact
 * renamed — the tool `compact_history` → `compact` on agent records and
 * delegate runs, a conversation's `summaryModelId` → `titleModelId`. The
 * algorithm is agent-core's; this file only names it for `scripts/upgrade.mts`.
 * The file name sorts after `stored-mcp-levels-v1.mts` and
 * `package-identity-v2.mts`, the steps before it in each kind's chain.
 */

import type { OfflineUpgradeModule } from '@neuralis/package-system/data';
import {
  COMPACT_VOCABULARY_KINDS,
  COMPACT_VOCABULARY_UPGRADE_ID,
  applyCompactVocabularyUpgrade,
  dryRunCompactVocabularyUpgrade,
} from '@neuralis/agent-core/upgrade';

export default {
  id: COMPACT_VOCABULARY_UPGRADE_ID,
  kinds: COMPACT_VOCABULARY_KINDS,
  dryRun: (ctx) => dryRunCompactVocabularyUpgrade(ctx),
  apply: (ctx) => applyCompactVocabularyUpgrade(ctx),
} satisfies OfflineUpgradeModule;
