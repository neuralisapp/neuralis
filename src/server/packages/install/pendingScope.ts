/**
 * Who acts on the host's package install, and what each caller sees of it: a
 * call's provenance label, the pending requests and installed rows a caller's
 * view holds, which request is a person's to approve, and the ceilings on a
 * user's and an agent's own scope. Pure over the host's ONE rights function
 * (`hostPlatformPackages.ts` `createInstallAuthorizer`), which every check
 * here asks through `rightsOf` — once per (need, scope) within one call.
 *
 * The visible set of a request: the caller asked it (or its agent did), the
 * caller could approve it, or — for a holder of `platform.packages`, which
 * lists and dismisses them — it is platform-wide (a platform code package,
 * or a declarative one for every project). A user's or an agent's scope is its
 * user's alone: another user's row or request is never visible, and is never
 * asked about. An id outside the visible set is answered as an unknown one.
 *
 * Cost: one rights check per distinct scope of a listed request or row (the
 * host's `resolveMemberSession`, plus one agent-directory read for an agent
 * scope) — at most `packagePendingMax` for the requests; the rows of
 * another user's scope are refused without a read. The ceilings are one count
 * over the request list or the record, and at an approval one stat per stored
 * file of that scope's rows (`scopeBytes`).
 */

import { installNeedsPerson, installScopeKey, type InstallProvenance, type InstallRecord, type InstallScope, type InviteLinkProvenance, type PlatformPackageRequest, type PlatformPackageRow, type SessionContext } from '@neuralis/package-system/contracts';

export type InstallNeed = 'ask' | 'approve';
/** Throws a refusal unless the caller holds what `need` asks for in `scope` (absent: a code package) right now. */
export type InstallAuthorize = (caller: SessionContext, need: InstallNeed, scope?: InstallScope) => Promise<void>;
/** The same question as a yes or no, asked once per (need, scope) for one caller. */
export type InstallRights = (need: InstallNeed, scope?: InstallScope) => Promise<boolean>;

/** The label of a call: a person, an agent (named, with its conversation) or a signed-in client. */
export type CallLabel = { via: PlatformPackageRequest['via']; agent?: NonNullable<PlatformPackageRequest['agent']> };

export function callerOf(caller: SessionContext, via: InviteLinkProvenance): CallLabel {
  if (via.interactive) return { via: 'person' };
  if (via.agentId) return { via: 'agent', agent: { id: via.agentId, projectId: caller.projectId, ...(caller.conversationId ? { conversationId: caller.conversationId } : {}) } };
  return via.agentRun ? { via: 'agent' } : { via: 'cli' };
}

/** The audit details of a call's provenance (the agent and its conversation only for an agent). */
export function auditVia(label: CallLabel): Record<string, unknown> {
  if (!label.agent) return { via: label.via };
  return { via: label.via, agentId: label.agent.id, ...(label.agent.conversationId ? { conversationId: label.agent.conversationId } : {}) };
}

/** The record row's `installedBy`. */
export function installedByOf(label: CallLabel): InstallProvenance {
  return label.agent ? { via: 'agent', agentId: label.agent.id } : { via: label.via };
}

/** A user's or an agent's own scope: the one kind a ceiling bounds and another user never reaches. */
function ownScope(scope: InstallScope | undefined): scope is Extract<InstallScope, { level: 'user' | 'agent' }> {
  return scope?.level === 'user' || scope?.level === 'agent';
}

export function rightsOf(caller: SessionContext, authorize: InstallAuthorize): InstallRights {
  const seen = new Map<string, Promise<boolean>>();
  return (need, scope) => {
    if (ownScope(scope) && scope.userId !== caller.userId) return Promise.resolve(false);
    const key = `${need} ${scope ? installScopeKey(scope) : 'code'}`;
    let answer = seen.get(key);
    if (!answer) {
      answer = authorize(caller, need, scope).then(() => true, () => false);
      seen.set(key, answer);
    }
    return answer;
  };
}

/** A pending request as its `request.json` holds it: the surfaces' names are read from its bytes when it is shown. */
export type StoredPackageRequest = Omit<PlatformPackageRequest, 'surfaceNames'>;

/** The scope a request installs into: a declarative request's own, a code request's project, user or agent level; `undefined` for a platform code package. */
export function requestScope(request: Pick<PlatformPackageRequest, 'summary'>): InstallScope | undefined {
  const { kind, scope } = request.summary;
  if (kind === 'declarative') return scope;
  return kind === 'code' && scope !== undefined && scope.level !== 'platform' ? scope : undefined;
}

/** A person approves, never an agent's run — the kernel's ONE predicate (`installNeedsPerson`). */
export function needsPerson(request: Pick<PlatformPackageRequest, 'summary'>): boolean {
  return installNeedsPerson(request.summary);
}

/** Who may read a waiting request's files: its asker, and whoever may approve it — the ONE preview gate. */
export async function requestPreviewable(caller: SessionContext, request: StoredPackageRequest, rights: InstallRights): Promise<boolean> {
  return request.requestedBy === caller.userId || rights('approve', requestScope(request));
}

/** Who sees a waiting request: whoever may read its files, and a `platform.packages` holder for one a person approves. */
export async function requestVisible(caller: SessionContext, request: StoredPackageRequest, rights: InstallRights): Promise<boolean> {
  if (await requestPreviewable(caller, request, rights)) return true;
  return needsPerson(request) && rights('ask');
}

export async function visibleRequests<T extends StoredPackageRequest>(caller: SessionContext, requests: readonly T[], rights: InstallRights): Promise<T[]> {
  const out: T[] = [];
  for (const request of requests) if (await requestVisible(caller, request, rights)) out.push(request);
  return out;
}

/**
 * The waiting requests the caller sees; a `platform.packages` holder also gets
 * how many the others are (a count, never their names) — the queue is the
 * host's, so its holder can tell a full queue apart and dismiss one by id.
 */
export async function requestQueue<T extends StoredPackageRequest>(caller: SessionContext, requests: readonly T[], rights: InstallRights): Promise<{ requests: T[]; hiddenRequests?: number }> {
  const shown = await visibleRequests(caller, requests, rights);
  return { requests: shown, ...((await rights('ask')) ? { hiddenRequests: requests.length - shown.length } : {}) };
}

/** Who may withdraw a request: whoever sees it, and a `platform.packages` holder for any (dismissing installs nothing; approving stays the scope's). */
export async function requestDismissable(caller: SessionContext, request: StoredPackageRequest, rights: InstallRights): Promise<boolean> {
  return (await requestVisible(caller, request, rights)) || rights('ask');
}

/**
 * The scoped lane's rows: the session project's, and the caller's own user and
 * agent scopes IN that project — never another person's (for a `'*'` holder
 * too), never another project's: the lane's update and remove act in the
 * session's project, so a row it lists is one they can reach.
 */
export function ownReach<T extends { scope?: InstallScope }>(caller: SessionContext, rows: readonly T[]): T[] {
  return rows.filter((r) => r.scope !== undefined && r.scope.level !== 'platform' && r.scope.projectId === caller.projectId && (r.scope.level === 'project' || r.scope.userId === caller.userId));
}

/** Every row for a holder of `platform.packages`; otherwise the rows of the project, user and agent scopes the caller may act in. */
export async function visibleRows<T extends { scope?: InstallScope }>(rows: readonly T[], rights: InstallRights): Promise<T[]> {
  if (await rights('ask')) return [...rows];
  const out: T[] = [];
  for (const row of rows) if (row.scope && row.scope.level !== 'platform' && (await rights('ask', row.scope))) out.push(row);
  return out;
}

/**
 * A new ask for a user's or an agent's scope while `max` already wait that the
 * same person asked for their own scope or any agent's, in any project — with
 * `openUploads`, that person's unfinished uploads for those scopes: the
 * refusal's words; `null` otherwise. Counted per asker, so one member holds at
 * most `max` of the host's queue however many agents and projects they reach.
 */
export function pendingCeilingRefusal(requests: readonly StoredPackageRequest[], scope: InstallScope | undefined, max: number, askedBy: string, openUploads = 0): string | null {
  if (!ownScope(scope)) return null;
  const waiting = requests.filter((r) => r.requestedBy === askedBy && ownScope(requestScope(r))).length + openUploads;
  return waiting >= max ? `${waiting} requests and open uploads you asked for your own or your agents' scopes already wait (the "Pending Packages per User" setting) — approve or dismiss one first.` : null;
}

/**
 * An approval that would take a user's or an agent's scope past its installed
 * ceilings — `max` rows, `maxBytes` stored bytes, the new tree counted and the
 * row it replaces not: the refusal's words; `null` otherwise.
 */
export async function installedCeilingRefusal(
  rows: readonly InstallRecord[],
  scope: InstallScope,
  replaces: InstallRecord | undefined,
  incomingBytes: number,
  ceilings: { max: number; maxBytes: number },
  scopeBytes: (row: InstallRecord) => Promise<number>,
): Promise<string | null> {
  if (!ownScope(scope)) return null;
  const key = installScopeKey(scope);
  const kept = rows.filter((r) => r.kind === 'declarative' && r !== replaces && installScopeKey(r.scope) === key);
  if (kept.length + 1 > ceilings.max) return `This ${scope.level} scope already holds ${kept.length} packages (the "Installed Packages per Scope" setting) — remove one first.`;
  let bytes = incomingBytes;
  for (const row of kept) bytes += await scopeBytes(row);
  if (bytes > ceilings.maxBytes) return `This ${scope.level} scope would hold ${Math.ceil(bytes / (1024 * 1024))} MB of packages (the "Installed Package MB per Scope" setting) — remove one first.`;
  return null;
}
