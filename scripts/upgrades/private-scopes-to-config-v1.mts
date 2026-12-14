/**
 * Offline upgrade `private-scopes-to-config-v1`: the private-scope record moves
 * from `<home>/build/private-scopes.json` — which only the image build saw —
 * to `<home>/app/config/private-scopes.json` (`privateScopeRecordPath`), so the
 * running host refuses every runtime fetch while a private scope is recorded.
 * Setup feeds the record there from now on and copies the ONE file into
 * `build/` for the image build; `app/config` is never a build context.
 *
 * The record's bytes are written unchanged (temp + rename, one file, so an
 * interrupted run leaves either nothing or the whole record); a home whose
 * record is already in `app/config` writes nothing. The `build/` copy stays —
 * the next build's setup rewrites it from the moved file.
 *
 * Inside a container `build/` is not bound by the compose file; the CLI's
 * `upgrade` and `update` runs bind it read-only (making an empty one when the
 * host has none). A run without that bind cannot tell "no record" from "not
 * visible", so it blocks, names the CLI run, and the kind stays unstamped.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import type { OfflineUpgradeContext, OfflineUpgradeModule, OfflineUpgradePlan } from '@neuralis/package-system/data';
import { privateScopeRecordPath } from '@neuralis/package-system/paths';
import { parsePrivateScopes } from '../../src/server/packages/install/npm';
// The host's own kind declarations (the upgrade command verifies modules against every loaded one).
import { HOST_DATA_FORMATS } from '../../src/server/store/dataFormats';
import { buildIsVisible } from '../checkpoint.mts';

const NOT_VISIBLE_REMEDY = 'Run it as `neuralis upgrade --apply` in this install\'s folder: that run binds build/ read-only.';
const UNREADABLE_REMEDY = 'fix the file, or delete it if no scope of this machine is private any more, then run the upgrade again';

type Census = { rel: string; target: string; write: string | null; summary: string[]; blockers: string[]; remedy: string };

/** What a run would do; `buildVisible` is `buildIsVisible` for this process (a parameter so a test can be the container). */
export function census(ctx: Pick<OfflineUpgradeContext, 'home' | 'appRoot'>, buildVisible: boolean): Census {
  const target = privateScopeRecordPath(ctx.appRoot);
  const rel = relative(ctx.home, target);
  const out: Census = { rel, target, write: null, summary: [], blockers: [], remedy: UNREADABLE_REMEDY };
  if (existsSync(target)) {
    out.summary.push(`private-scope record: already in ${rel}`);
    return out;
  }
  if (!buildVisible) {
    out.blockers.push(`${join(ctx.home, 'build')} is not visible in this container — the private-scope record cannot be moved from here.`);
    out.remedy = NOT_VISIBLE_REMEDY;
    return out;
  }
  const source = join(ctx.home, 'build', 'private-scopes.json');
  if (!existsSync(source)) {
    out.summary.push('private-scope record: none on this machine (no scope was ever served privately)');
    return out;
  }
  const text = readFileSync(source, 'utf-8');
  try {
    const scopes = parsePrivateScopes(text);
    out.write = text;
    out.summary.push(`private-scope record: ${relative(ctx.home, source)} → ${rel} (${scopes.join(', ') || 'no scope'}); the build copy is rewritten from it at the next build`);
  } catch (err) {
    out.blockers.push(`${relative(ctx.home, source)} · cannot be read (${err instanceof Error ? err.message : String(err)})`);
  }
  return out;
}

function plan(c: Census): OfflineUpgradePlan {
  return {
    files: c.write !== null ? [c.rel] : [],
    summary: c.summary,
    ...(c.blockers.length > 0 ? { blockers: { lines: c.blockers, remedy: c.remedy } } : {}),
  };
}

const visible = (home: string): boolean => buildIsVisible(home, existsSync('/.dockerenv'));

export default {
  id: HOST_DATA_FORMATS.privateScopes.upgrade.id,
  kinds: [{ kind: HOST_DATA_FORMATS.privateScopes.kind, to: HOST_DATA_FORMATS.privateScopes.version }],
  dryRun: async (ctx) => plan(census(ctx, visible(ctx.home))),
  async apply(ctx) {
    const c = census(ctx, visible(ctx.home));
    if (c.blockers.length > 0) throw new Error(`private-scopes-to-config-v1: ${c.blockers.join('; ')} ${c.remedy}`);
    if (c.write === null) return; // already moved (a resumed run), or nothing recorded
    mkdirSync(dirname(c.target), { recursive: true });
    const staged = `${c.target}.tmp`;
    writeFileSync(staged, c.write);
    renameSync(staged, c.target);
    ctx.log(`${c.rel}: the private-scope record, from build/`);
  },
} satisfies OfflineUpgradeModule;
