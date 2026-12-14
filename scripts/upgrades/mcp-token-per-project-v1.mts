/**
 * Offline upgrade `mcp-token-per-project-v1`: an own MCP sign-in is kept per
 * user AND per project and level (`neuralis/credential`, v3 → v4).
 *
 * The runtime reads a member's own grant for a server only under that row's
 * own stem — `mcp.<server>.own.<project>.a.<agent>.<field>` for an agent row,
 * `….u.<field>` for the member's own list, `….p.<field>` for a project row —
 * never the older plain `mcp.<server>.<field>` in `users/<id>`. This upgrade
 * moves each older own credential (token, binding, client, header secret) to
 * the ONE row it can belong to: the single agent row with that server id, own
 * account, in a project the user is a member of. Anything else — no such row,
 * or several — is DELETED: no reader is left for it, so it would sit on disk
 * as a dead secret; its user signs in (or saves the header) again. The dry run
 * counts both, the bindings `mcp-token-binding-v1` writes in the same run
 * included (`bindingWrites`), so it names what the apply does. A sidecar or device
 * env secret (`mcp.<server>.env.<KEY>`) stays as it is — a command row reads
 * its env from the plain id. Shared (`projects/…`, `agents/…`) and global
 * grants are not touched.
 *
 * It runs before `stored-mcp-levels-v1` (file order), so a row with no `level`
 * yet is read the way that step writes it: `scope` absent or `user` → agent
 * level, own account. Idempotent: a moved or deleted id is gone from its old
 * place, so a second run finds nothing to move or delete; a destination that already exists can
 * only be this step's own write from a run that stopped before the delete, so
 * the rerun only deletes the old id. The command around this module owns the strict
 * dry run, the refusal while the app runs, and the checkpoint before any write.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { readDataFormatLedger, type OfflineUpgradeContext, type OfflineUpgradeModule, type OfflineUpgradePlan } from '@neuralis/package-system/data';
import { mcpOwnCredentialStem } from '@neuralis/package-system/contracts';
import { CredentialStore, userScope } from '../../src/server/store/CredentialStore';
import { HOST_DATA_FORMATS } from '../../src/server/store/dataFormats';
import { census as bindingCensus } from './mcp-token-binding-v1.mts';

const STEP = HOST_DATA_FORMATS.credential.upgrade[2];
const BINDING = HOST_DATA_FORMATS.credential.upgrade[1];
/** An older own credential: a plain stem, any field but a command row's env secret. */
const PLAIN = /^mcp\.([A-Za-z0-9_-]{1,64})\.(?!own\.)(?!env\.)(.+)$/;
const REMEDY = 'fix or move aside each named record (the runtime refuses it too), then run the upgrade again';

type Json = Record<string, unknown>;
type Move = { userId: string; from: string; to: string; written: boolean };
type Census = { moves: Move[]; noRow: number; ambiguous: number; unread: Array<{ userId: string; id: string }>; blockers: string[]; files: string[] };

const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

function dirs(path: string): string[] {
  if (!existsSync(path)) return [];
  return readdirSync(path, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
}

function credentialIds(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith('.enc.json')).map((f) => f.slice(0, -'.enc.json'.length)).sort();
}

function readRecord(path: string, rel: string, blockers: string[]): Json | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (isObject(parsed)) return parsed;
  } catch {
    // named below
  }
  blockers.push(`${rel} · not a readable JSON record`);
  return undefined;
}

/** Is this stored agent row an own-account row (either record shape)? */
export function isOwnAgentRow(row: Json): boolean {
  if (row.level !== undefined) return row.level === 'agent' && row.account === 'own';
  return row.scope === undefined || row.scope === 'user';
}

/** `written`: per user, the ids `mcp-token-binding-v1` writes earlier in the same run (counted as if on disk). */
export function census(ctx: Pick<OfflineUpgradeContext, 'home' | 'appRoot' | 'projectsRoot'>, written: ReadonlyMap<string, readonly string[]> = new Map()): Census {
  const out: Census = { moves: [], noRow: 0, ambiguous: 0, unread: [], blockers: [], files: [] };
  // project id → member ids; server id → the own agent rows (project, agent) that carry it.
  const members = new Map<string, Set<string>>();
  const rows = new Map<string, Array<{ projectId: string; agentId: string }>>();
  const projectsDir = join(ctx.appRoot, 'projects');
  const projectFiles = existsSync(projectsDir) ? readdirSync(projectsDir).filter((f) => f.endsWith('.json')).sort() : [];
  for (const file of projectFiles) {
    const record = readRecord(join(projectsDir, file), relative(ctx.home, join(projectsDir, file)), out.blockers);
    if (!record || typeof record.id !== 'string') continue;
    members.set(record.id, new Set(isObject(record.members) ? Object.keys(record.members) : []));
    const zone = join(ctx.projectsRoot, record.id, 'data', 'agent-core');
    for (const agentId of dirs(zone)) {
      const path = join(zone, agentId, `${agentId}.json`);
      if (!existsSync(path)) continue;
      const agent = readRecord(path, relative(ctx.home, path), out.blockers);
      const servers = isObject(agent?.config) && isObject(agent.config.mcp) && Array.isArray(agent.config.mcp.servers) ? agent.config.mcp.servers : [];
      for (const row of servers) {
        if (!isObject(row) || typeof row.serverId !== 'string' || !isOwnAgentRow(row)) continue;
        const list = rows.get(row.serverId) ?? [];
        list.push({ projectId: record.id, agentId });
        rows.set(row.serverId, list);
      }
    }
  }
  if (out.blockers.length > 0) return out; // a partial view could move a grant to the wrong row

  const usersDir = join(ctx.appRoot, 'credentials', 'users');
  for (const userId of dirs(usersDir)) {
    const present = new Set(credentialIds(join(usersDir, userId)));
    const ids = [...new Set([...present, ...(written.get(userId) ?? [])])].sort();
    let writes = false;
    for (const id of ids) {
      const match = PLAIN.exec(id);
      if (!match) continue;
      const [, serverId, suffix] = match;
      const candidates = (rows.get(serverId!) ?? []).filter((row) => members.get(row.projectId)?.has(userId) === true);
      if (candidates.length !== 1) {
        if (candidates.length === 0) out.noRow += 1;
        else out.ambiguous += 1;
        out.unread.push({ userId, id });
        writes = true;
        continue;
      }
      const [only] = candidates;
      let stem: string;
      try {
        stem = mcpOwnCredentialStem(serverId!, only!.projectId, { kind: 'agent', agentId: only!.agentId });
      } catch {
        out.noRow += 1; // a project or agent id outside the credential charset holds no own stem
        out.unread.push({ userId, id });
        writes = true;
        continue;
      }
      const to = `mcp.${stem}.${suffix}`;
      // The own-stem class is new with this step, so a destination that exists
      // is this step's own write from a run that stopped before the delete.
      out.moves.push({ userId, from: id, to, written: present.has(to) });
      writes = true;
    }
    if (writes) out.files.push(relative(ctx.home, join(usersDir, userId)));
  }
  return out;
}

/**
 * Every dry run reads the disk before any step applied (`upgrade.mts`): while the ledger's credential kind is
 * below the binding step, that step writes each user's `resource` / `headerResource.<KEY>` in this same run,
 * and this step moves or deletes them — so the plan counts them, and its numbers are the apply's.
 */
async function bindingWrites(ctx: OfflineUpgradeContext): Promise<Map<string, string[]>> {
  const entry = (await readDataFormatLedger(ctx.appRoot))[HOST_DATA_FORMATS.credential.kind];
  const at = entry?.state === 'upgrading' ? entry.from ?? 0 : entry?.version ?? 0;
  const out = new Map<string, string[]>();
  if (at >= BINDING.to) return out;
  for (const { scope, id } of bindingCensus(ctx).bind) {
    if (!scope.label.startsWith('users/')) continue;
    const userId = scope.label.slice('users/'.length);
    out.set(userId, [...(out.get(userId) ?? []), id]);
  }
  return out;
}

function plan(c: Census): OfflineUpgradePlan {
  const total = c.moves.length + c.noRow + c.ambiguous;
  return {
    files: c.files,
    summary: [
      total === 0
        ? 'own mcp credentials: none stored'
        : `own mcp credentials: ${c.moves.length} moved to the one agent row they belong to, ` +
          `${c.noRow} with no such row and ${c.ambiguous} with several deleted (${c.unread.length} unread secrets; their users sign in again)`,
    ],
    ...(c.blockers.length > 0 ? { blockers: { lines: c.blockers, remedy: REMEDY } } : {}),
  };
}

export default {
  id: STEP.id,
  kinds: [{ kind: HOST_DATA_FORMATS.credential.kind, to: STEP.to }],
  dryRun: async (ctx) => plan(census(ctx, await bindingWrites(ctx))),
  async apply(ctx) {
    const c = census(ctx);
    if (c.blockers.length > 0) throw new Error(`${STEP.id}: ${c.blockers.join('; ')} — ${REMEDY}`);
    if (c.moves.length === 0 && c.unread.length === 0) return;
    const store = new CredentialStore(ctx.appRoot, join(ctx.appRoot, 'config'));
    for (const { userId, from, to, written } of c.moves) {
      // Write first, delete after: a crash in between leaves both, and the rerun only deletes.
      if (!written) {
        const value = await store.read(userScope(userId), from);
        if (value === undefined) continue;
        await store.write(userScope(userId), to, value);
      }
      await store.delete(userScope(userId), from);
    }
    // No reader is left for these: kept, each would be a dead secret on disk.
    for (const { userId, id } of c.unread) await store.delete(userScope(userId), id);
    ctx.log(`own mcp credentials: ${c.moves.length} moved to the one agent row they belong to, ${c.unread.length} unread deleted`);
  },
} satisfies OfflineUpgradeModule;
