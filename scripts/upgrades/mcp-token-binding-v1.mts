/**
 * Offline upgrade `mcp-token-binding-v1`: every stored outbound MCP grant is
 * BOUND to the server address it was signed in for (`neuralis/credential`,
 * v2 → v3).
 *
 * The runtime releases an access token only to the agent row whose canonical
 * URL equals the scope's stored `mcp.<server>.resource`, and a secret header
 * only to the row its OWN `mcp.<server>.headerResource.<KEY>` names; it never
 * guesses a missing one: an unbound grant reads `sign-in`, an unbound header is
 * not sent. A grant written before this build carries no binding, so this
 * upgrade writes the missing ones where the stored data names exactly ONE
 * address — every row with that
 * server id the scope can reach (a user: the agents of every project they are
 * a member of; a project: its own agents; global: every agent) carries the
 * same canonical URL. Anything else — no such row, two addresses, an
 * unparseable one — stays unbound and its user signs in again (or saves the
 * header again); the dry run counts both. It binds to the row URL as it stands
 * at upgrade time, so a repoint made before the upgrade is inherited, and a
 * row's reach ignores its `scope` field (a user grant may bind to a URL only
 * project-scoped rows carry; the runtime reads scope-exact, so that binding is
 * inert). Nothing is deleted and no token or header value is read.
 *
 * Idempotent: a scope that already holds its binding is counted, never
 * rewritten. The command around this module owns the strict dry run, the
 * refusal while the app runs, and the checkpoint before any write.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { OfflineUpgradeContext, OfflineUpgradeModule, OfflineUpgradePlan } from '@neuralis/package-system/data';
import { mcpCredentialId, mcpHeaderBindingCredentialId } from '@neuralis/package-system/contracts';
import { canonicalizeResource } from '@neuralis/agent-core/upgrade';
import { CredentialStore, GLOBAL_SCOPE, userScope } from '../../src/server/store/CredentialStore';
import { HOST_DATA_FORMATS } from '../../src/server/store/dataFormats';

const STEP = HOST_DATA_FORMATS.credential.upgrade[1];
/** A grant the runtime now releases only when bound: the access token or a secret header. */
const GRANT = /^mcp\.([A-Za-z0-9_-]{1,64})\.(?:accessToken|header\..+)$/;
const HEADER = /^mcp\.([A-Za-z0-9_-]{1,64})\.header\.([A-Z][A-Z0-9_]{0,63})$/;
const REMEDY = 'fix or move aside each named record (the runtime refuses it too), then run the upgrade again';

type Json = Record<string, unknown>;
type ScopeRow = { label: string; store: string; dir: string; reach: (projectId: string) => boolean };
/** One missing binding: `id` is the bookkeeping credential written with `url`. */
type Binding = { scope: ScopeRow; id: string; url: string };
type Census = { bind: Binding[]; already: number; noRow: number; ambiguous: number; blockers: string[]; files: string[] };

const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

function dirs(path: string): string[] {
  if (!existsSync(path)) return [];
  return readdirSync(path, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
}

function credentialIds(dir: string): Set<string> {
  if (!existsSync(dir)) return new Set();
  return new Set(readdirSync(dir).filter((f) => f.endsWith('.enc.json')).map((f) => f.slice(0, -'.enc.json'.length)));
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

export function census(ctx: Pick<OfflineUpgradeContext, 'home' | 'appRoot' | 'projectsRoot'>): Census {
  const out: Census = { bind: [], already: 0, noRow: 0, ambiguous: 0, blockers: [], files: [] };
  // project id → its member ids, and → (server id → the canonical URLs its agents' rows carry).
  const members = new Map<string, Set<string>>();
  const rows = new Map<string, Map<string, Set<string>>>();
  const projectsDir = join(ctx.appRoot, 'projects');
  const projectFiles = existsSync(projectsDir) ? readdirSync(projectsDir).filter((f) => f.endsWith('.json')).sort() : [];
  for (const file of projectFiles) {
    const record = readRecord(join(projectsDir, file), relative(ctx.home, join(projectsDir, file)), out.blockers);
    if (!record || typeof record.id !== 'string') continue;
    members.set(record.id, new Set(isObject(record.members) ? Object.keys(record.members) : []));
    const urls = new Map<string, Set<string>>();
    rows.set(record.id, urls);
    const zone = join(ctx.projectsRoot, record.id, 'data', 'agent-core');
    for (const agentId of dirs(zone)) {
      const path = join(zone, agentId, `${agentId}.json`);
      if (!existsSync(path)) continue;
      const agent = readRecord(path, relative(ctx.home, path), out.blockers);
      const servers = isObject(agent?.config) && isObject(agent.config.mcp) && Array.isArray(agent.config.mcp.servers) ? agent.config.mcp.servers : [];
      for (const row of servers) {
        if (!isObject(row) || typeof row.serverId !== 'string' || typeof row.url !== 'string' || row.url === '') continue;
        const set = urls.get(row.serverId) ?? new Set<string>();
        // An address that does not canonicalize can never match: it counts as a second address.
        set.add(canonicalizeResource(row.url) ?? `\u0000${row.url}`);
        urls.set(row.serverId, set);
      }
    }
  }
  if (out.blockers.length > 0) return out; // a partial view could bind a grant to the wrong address

  const credentials = join(ctx.appRoot, 'credentials');
  const scopes: ScopeRow[] = [
    { label: 'global', store: GLOBAL_SCOPE, dir: join(credentials, 'global'), reach: () => true },
    ...dirs(join(credentials, 'projects')).map((p) => ({ label: `projects/${p}`, store: p, dir: join(credentials, 'projects', p), reach: (id: string) => id === p })),
    ...dirs(join(credentials, 'users')).map((u) => ({
      label: `users/${u}`, store: userScope(u), dir: join(credentials, 'users', u), reach: (id: string) => members.get(id)?.has(u) === true,
    })),
  ];
  for (const scope of scopes) {
    const ids = credentialIds(scope.dir);
    const servers = new Set([...ids].map((id) => GRANT.exec(id)?.[1]).filter((id): id is string => id !== undefined));
    let writes = false;
    for (const serverId of [...servers].sort()) {
      // The token's binding, and each header's own — every one that is missing.
      const wanted = [
        ...(ids.has(mcpCredentialId(serverId, 'accessToken')) ? [mcpCredentialId(serverId, 'resource')] : []),
        ...[...ids].sort().flatMap((id) => {
          const header = HEADER.exec(id);
          return header && header[1] === serverId ? [mcpHeaderBindingCredentialId(serverId, header[2])] : [];
        }),
      ];
      const missing = wanted.filter((id) => !ids.has(id));
      out.already += wanted.length - missing.length;
      if (missing.length === 0) continue;
      const urls = new Set<string>();
      for (const [projectId, byServer] of rows) if (scope.reach(projectId)) for (const url of byServer.get(serverId) ?? []) urls.add(url);
      const [url] = urls;
      if (urls.size === 0) out.noRow += missing.length;
      else if (urls.size > 1 || url.startsWith('\u0000')) out.ambiguous += missing.length;
      else {
        for (const id of missing) out.bind.push({ scope, id, url });
        writes = true;
      }
    }
    if (writes) out.files.push(relative(ctx.home, scope.dir));
  }
  return out;
}

function plan(c: Census): OfflineUpgradePlan {
  const total = c.bind.length + c.already + c.noRow + c.ambiguous;
  return {
    files: c.files,
    summary: [
      total === 0
        ? 'mcp grants: none stored'
        : `mcp grants: ${c.bind.length} bound to their one server address, ${c.already} already bound, ` +
          `${c.noRow} with no agent row and ${c.ambiguous} with several addresses stay unbound (their users sign in again)`,
    ],
    ...(c.blockers.length > 0 ? { blockers: { lines: c.blockers, remedy: REMEDY } } : {}),
  };
}

export default {
  id: STEP.id,
  kinds: [{ kind: HOST_DATA_FORMATS.credential.kind, to: STEP.to }],
  dryRun: async (ctx) => plan(census(ctx)),
  async apply(ctx) {
    const c = census(ctx);
    if (c.blockers.length > 0) throw new Error(`${STEP.id}: ${c.blockers.join('; ')} — ${REMEDY}`);
    if (c.bind.length === 0) return;
    const store = new CredentialStore(ctx.appRoot, join(ctx.appRoot, 'config'));
    for (const { scope, id, url } of c.bind) await store.write(scope.store, id, url);
    ctx.log(`mcp grants: ${c.bind.length} bound to their one server address`);
  },
} satisfies OfflineUpgradeModule;
