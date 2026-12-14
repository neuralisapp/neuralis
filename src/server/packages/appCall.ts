/**
 * The app bridge's server half — `POST /api/package-app/call {handle, rpc}`.
 *
 * A package's iframe app runs in an opaque-origin sandbox with no cookie, so
 * its host-origin parent relays the frame's JSON-RPC request here with the
 * VIEWER's cookie session. The bridge speaks the MCP Apps handshake plus one
 * Neuralis method, `neuralis/route`; the handshake is answered in the parent
 * (`@neuralis/package-system/client` `mountAppBridge`), every other method
 * lands here.
 *
 * Every step refuses on its own, with a named code and nothing else — never a
 * feature id, a path or a package root:
 *   1. an active cookie session for the RECORD's project     → `unauthenticated` / `forbidden`
 *   2. the handle names a live scope record                  → `scope_not_found`
 *   3. the record is the session user's, its agent still the
 *      user's, its fingerprint/generation/trust current       → `forbidden` / `scope_revoked`
 *   4. the surface is still visible to that session          → `scope_revoked`
 *   5. the per-user, per-surface call budget                 → `rate_limited`
 *   6–7. the method, the caller's trust, the call list (a confined row's: the
 *      level the viewer reaches) and the target route —
 *      `usecases/packageAppCall.ts`, the gate a package runner's call shares.
 * The answer is bounded by the tool-result UI cap (`toolResultMetaCapChars`).
 */

import type { NextRequest } from 'next/server';
import type { InstallProvenance, PackageAppCall, SessionContext } from '@neuralis/package-system/contracts';
import { TokenBucketRateLimiter } from '@neuralis/package-system';
import { resolveSessionContext, SessionResolutionError } from '../auth/resolveSessionContext';
import { getSessionUser } from '../auth/session';
import { resolveVerifiedAgentScope } from '../auth/resolveVerifiedAgentScope';
import { getPackageAssetScopeAuthority } from './PackageAssetScopeAuthority';
import { resolveVisiblePackageSurface } from './packageVisibility';
import { ensureProjectPackagesLoaded } from './projectPackages';
import { getProjectById } from '../store/ProjectStore';
import { getRuntime } from '../host/bootstrap';
import { callPackageRoute, numberSetting, type AppCallRefusal } from './usecases/packageAppCall';
import { hostedApprovalKey } from './packageCallApprovals';

export type { AppCallRefusal };

const REFUSAL_STATUS: Record<AppCallRefusal, number> = {
  invalid_request: 400,
  unauthenticated: 401,
  forbidden: 403,
  scope_not_found: 410,
  scope_revoked: 410,
  rate_limited: 429,
  method_not_found: 404,
  invalid_params: 400,
  package_not_trusted: 403,
  call_not_declared: 403,
  call_not_approved: 403,
  unsupported_response: 502,
  runtime_not_ready: 503,
};

/** JSON-RPC 2.0 error codes: method-not-found and invalid-params are the spec's, the rest server-defined. */
const RPC_CODE: Partial<Record<AppCallRefusal, number>> = {
  method_not_found: -32601,
  invalid_params: -32602,
  invalid_request: -32600,
};

const DEFAULT_CALLS_PER_MIN = 600;

let limiter = new TokenBucketRateLimiter(60_000);

type RpcId = string | number | null;
type RpcReply =
  | { jsonrpc: '2.0'; id: RpcId; result: { status: number; body: unknown } }
  | { jsonrpc: '2.0'; id: RpcId; error: { code: number; message: AppCallRefusal } };

function refuse(id: RpcId, refusal: AppCallRefusal): Response {
  const reply: RpcReply = { jsonrpc: '2.0', id, error: { code: RPC_CODE[refusal] ?? -32000, message: refusal } };
  return Response.json(reply, { status: REFUSAL_STATUS[refusal] });
}

export async function handlePackageAppCall(req: NextRequest): Promise<Response> {
  const payload = (await req.json().catch(() => null)) as { handle?: unknown; rpc?: unknown } | null;
  const rpc = payload?.rpc as { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown } | undefined;
  const id: RpcId = typeof rpc?.id === 'string' || typeof rpc?.id === 'number' ? rpc.id : null;
  if (!payload || typeof payload.handle !== 'string' || !rpc || typeof rpc !== 'object' || typeof rpc.method !== 'string') {
    return refuse(id, 'invalid_request');
  }

  // (1) no signed-in person, no lookup: a cookie-less caller learns nothing about any handle.
  if (!(await getSessionUser())) return refuse(id, 'unauthenticated');

  // (2) the handle → its record; the project comes from the RECORD, never the caller.
  const authority = getPackageAssetScopeAuthority();
  const handle = payload.handle;
  const record = authority.get(handle);
  if (!record || record.purpose !== 'document' || record.surfaceKind === 'dock') return refuse(id, 'scope_not_found');

  // (1) a fresh cookie session for the record's project; (3) it is the record's user.
  let session: SessionContext;
  try {
    session = await resolveSessionContext(req, record.projectId, { refuseMustChangePassword: true });
  } catch (err) {
    if (err instanceof SessionResolutionError) return refuse(id, err.status === 401 ? 'unauthenticated' : 'forbidden');
    throw err;
  }
  if (session.userId !== record.userId) return refuse(id, 'forbidden');
  if (record.agentId) {
    const verified = await resolveVerifiedAgentScope(session, record.agentId);
    if (verified !== record.agentId) {
      authority.revoke(handle);
      return refuse(id, 'scope_revoked');
    }
  }
  const viewer: SessionContext = { ...session, agentId: record.agentId };

  // (4) still visible, and still the declaration the frame was minted for.
  await ensureProjectPackagesLoaded(record.projectId);
  const surface = await resolveVisiblePackageSurface(viewer, record.packageId, record.surfaceKind, record.surfaceId);
  if (
    !surface ||
    surface.fingerprint !== record.fingerprint ||
    surface.generation !== record.generation ||
    surface.trust !== record.trust
  ) {
    authority.revoke(handle);
    return refuse(id, 'scope_revoked');
  }

  // (5) per user, per surface — never per handle (a remint would reset it).
  const budgetKey = `${record.userId}\u0000${record.projectId}\u0000${record.packageId}\u0000${record.surfaceKind}:${record.surfaceId}`;
  if (limiter.isExceeded(budgetKey, numberSetting('packageAppCallsPerMin', DEFAULT_CALLS_PER_MIN))) {
    return refuse(id, 'rate_limited');
  }

  // (6–7) the shared gate. A confined row's calls and approval are those of the
  // level the viewer reaches as the runners host it now, never another level's.
  let level: { calls?: readonly PackageAppCall[]; installedBy?: InstallProvenance; key?: string } | undefined = { calls: surface.definition.app?.calls, key: record.packageId };
  if (surface.trust === 'confined') {
    const hosted = (await getRuntime()).hosted.callsFor(record.packageId, { projectId: viewer.projectId, userId: viewer.userId, ...(viewer.agentId ? { agentId: viewer.agentId } : {}) });
    level = hosted && { ...hosted, key: hostedApprovalKey(record.packageId, hosted.scopeKey) };
  }
  if (!level) {
    authority.revoke(handle);
    return refuse(id, 'scope_revoked');
  }
  const project = await getProjectById(record.projectId);
  const outcome = await callPackageRoute({
    session: viewer,
    callerPackageId: record.packageId,
    declared: level.calls,
    origin: { kind: 'frame', trust: surface.trust, surface: `${record.surfaceKind}:${record.surfaceId}`, approved: level.key ? project?.packageCallApprovals?.[level.key] : undefined, ...(level.installedBy ? { installedBy: level.installedBy } : {}) },
    method: rpc.method,
    params: rpc.params,
  });
  if (!outcome.ok) return refuse(id, outcome.refusal);
  const reply: RpcReply = { jsonrpc: '2.0', id, result: { status: outcome.status, body: outcome.body } };
  return Response.json(reply);
}

/** Test seam: forget every call budget. */
export function resetAppCallBudgetsForTests(): void {
  limiter = new TokenBucketRateLimiter(60_000);
}
