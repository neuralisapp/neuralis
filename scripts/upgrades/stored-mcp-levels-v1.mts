/**
 * Offline upgrade `stored-mcp-levels-v1`: every stored MCP server row of an
 * agent record names its LEVEL and ACCOUNT instead of a credential `scope`
 * (`agent-core/agent`, v3 → v4).
 *
 * A row with `scope` absent or `user` — every row any runtime writer ever
 * produced — becomes `level: 'agent', account: 'own'` (the caller's own
 * sign-in, kept per project and agent; `mcp-token-per-project-v1` moved the
 * stored token there). A row with `scope: 'project'` or `'global'` has no
 * meaning in the new shape — a project-wide server lives in the project's own
 * list, and nothing is global — so it is a BLOCKER, named with its file: an
 * owner removes it from the agent and adds it again for the project. The new
 * runtime refuses a v3 record. A record at v4 is passed through, so a second
 * run writes nothing.
 *
 * The file name sorts after `source-use-grants-v1.mts`, the step before it in
 * the `agent-core/agent` chain. The way back is the checkpoint the command takes.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { durableReplaceFile, type OfflineUpgradeContext, type OfflineUpgradeModule, type OfflineUpgradePlan } from '@neuralis/package-system/data';

/** The kind and version THIS step writes — pinned, never the live declaration. */
const AGENT_KIND = 'agent-core/agent';
const STEP_VERSION = 4;
const STEP_ID = 'stored-mcp-levels-v1';
const REMEDY = 'remove each named server from its agent and add it again for the project (an owner with mcp.manage), then run the upgrade again';

type Json = Record<string, unknown>;
type RecordRow = { file: string; next: Json; rows: number };
type Census = { records: RecordRow[]; read: number; blockers: string[] };

const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

function dirs(path: string): string[] {
  if (!existsSync(path)) return [];
  return readdirSync(path, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
}

/** One stored row in the new shape, or the blocker line that refuses it. */
export function leveledRow(row: Json): { ok: true; row: Json } | { ok: false; scope: string } {
  if (row.level !== undefined) return { ok: true, row };
  const { scope, ...rest } = row;
  if (scope === undefined || scope === 'user') return { ok: true, row: { ...rest, level: 'agent', account: 'own' } };
  return { ok: false, scope: String(scope) };
}

export function census(ctx: Pick<OfflineUpgradeContext, 'home' | 'projectsRoot'>): Census {
  const out: Census = { records: [], read: 0, blockers: [] };
  for (const projectId of dirs(ctx.projectsRoot)) {
    const zone = join(ctx.projectsRoot, projectId, 'data', 'agent-core');
    for (const agentId of dirs(zone)) {
      const path = join(zone, agentId, `${agentId}.json`);
      if (!existsSync(path)) continue;
      const rel = relative(ctx.home, path);
      let record: unknown;
      try {
        record = JSON.parse(readFileSync(path, 'utf8'));
      } catch {
        out.blockers.push(`${rel} · not a readable JSON record`);
        continue;
      }
      if (!isObject(record)) { out.blockers.push(`${rel} · not an agent record`); continue; }
      out.read += 1;
      if (typeof record.formatVersion === 'number' && record.formatVersion >= STEP_VERSION) continue;
      const config = isObject(record.config) ? record.config : undefined;
      const mcp = config && isObject(config.mcp) ? config.mcp : undefined;
      const servers = mcp && Array.isArray(mcp.servers) ? mcp.servers : [];
      const nextServers: unknown[] = [];
      let refused = false;
      for (const row of servers) {
        if (!isObject(row)) { nextServers.push(row); continue; }
        const leveled = leveledRow(row);
        if (!leveled.ok) {
          out.blockers.push(`${rel} · server '${String(row.serverId)}' is stored at '${leveled.scope}' scope — the new runtime has no such row`);
          refused = true;
          continue;
        }
        nextServers.push(leveled.row);
      }
      if (refused) continue;
      const next: Json = {
        ...record,
        ...(mcp ? { config: { ...config, mcp: { ...mcp, servers: nextServers } } } : {}),
        formatVersion: STEP_VERSION,
      };
      out.records.push({ file: rel, next, rows: servers.length });
    }
  }
  return out;
}

function plan(c: Census): OfflineUpgradePlan {
  return {
    files: c.records.map((row) => row.file),
    summary: [`agent records: ${c.read} read, ${c.records.length} stamped v${STEP_VERSION}, ${c.records.reduce((n, row) => n + row.rows, 0)} mcp server row(s) → agent level, own account`],
    ...(c.blockers.length > 0 ? { blockers: { lines: c.blockers, remedy: REMEDY } } : {}),
  };
}

export default {
  id: STEP_ID,
  kinds: [{ kind: AGENT_KIND, to: STEP_VERSION }],
  dryRun: async (ctx) => plan(census(ctx)),
  async apply(ctx) {
    const c = census(ctx);
    if (c.blockers.length > 0) throw new Error(`${STEP_ID}: ${c.blockers.join('; ')} — ${REMEDY}`);
    for (const row of c.records) await durableReplaceFile(join(ctx.home, row.file), JSON.stringify(row.next, null, 2));
    ctx.log(`${STEP_ID}: ${c.records.length} agent record(s) stamped v${STEP_VERSION}`);
  },
} satisfies OfflineUpgradeModule;
