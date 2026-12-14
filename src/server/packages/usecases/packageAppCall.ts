/**
 * One package calling another package's route — the ONE gate both callers go
 * through: the app bridge (`appCall.ts`, an iframe frame relayed with the
 * viewer's cookie session) and a package runner (`HostPorts.packageAppCall`,
 * a `confined` package under a live call of its runner).
 *
 *   6. the method: only `neuralis/route`                     → `method_not_found`, `invalid_params`;
 *      the caller: a frame of a `trusted` or a runner-hosted
 *      (`confined`) package, or a confined package's runner  → `package_not_trusted`;
 *      a declared `app.calls[]` entry covers the target      → `call_not_declared`;
 *      the project approved that entry (a trusted frame only —
 *      a confined row's install approval approved its listed
 *      calls, for its runner and its frames alike)           → `call_not_approved`
 *   7. `routePackage` with the caller's session; the TARGET route's own gates
 *      answer. `interactive` is never set — neither a frame script nor a
 *      runner is a person.
 * Each call that reaches step 6 writes ONE `package.app_call` audit row
 * (package, origin, target, method, status — never the body). The answer is
 * bounded by the tool-result UI cap (`toolResultMetaCapChars`).
 */

import {
  approvedByPerson,
  boundToolResult,
  decideAppCall,
  DEFAULT_META_CAP,
  isAppCallPathRefused,
  isAppCallTargetPackage,
  isPackageInstanceId,
  type InstallProvenance,
  type PackageAppCall,
  type PackageRouteRequest,
  type PackageTrust,
  type SessionContext,
} from '@neuralis/package-system/contracts';
import { writeAuditLog } from '../../store/AuditStore';
import { getPlatformConfigStore } from '../../store/PlatformConfigStore';
import { getRuntime } from '../../host/bootstrap';

export type AppCallRefusal =
  | 'invalid_request'
  | 'unauthenticated'
  | 'forbidden'
  | 'scope_not_found'
  | 'scope_revoked'
  | 'rate_limited'
  | 'method_not_found'
  | 'invalid_params'
  | 'package_not_trusted'
  | 'call_not_declared'
  | 'call_not_approved'
  | 'unsupported_response'
  | 'runtime_not_ready';

/** Who is calling: a frame (its surface and the project's approvals) or a runner-hosted row. */
export type AppCallOrigin =
  | { kind: 'frame'; trust: PackageTrust | undefined; surface: string; approved: readonly PackageAppCall[] | undefined; installedBy?: InstallProvenance }
  | { kind: 'runner' };

export type AppCallInput = {
  session: SessionContext;
  callerPackageId: string;
  declared: readonly PackageAppCall[] | undefined;
  origin: AppCallOrigin;
  method: string;
  params: unknown;
};

export type AppCallOutcome = { ok: true; status: number; body: unknown } | { ok: false; refusal: AppCallRefusal };

const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);

export function numberSetting(key: string, fallback: number): number {
  try {
    const value = Number(getPlatformConfigStore().get(key));
    return Number.isFinite(value) && value > 0 ? value : fallback;
  } catch {
    return fallback;
  }
}

type RouteParams = { package: string; method: string; path: string; query?: Record<string, string>; body?: unknown };

function parseRouteParams(params: unknown): RouteParams | null {
  if (!params || typeof params !== 'object' || Array.isArray(params)) return null;
  const p = params as Record<string, unknown>;
  if (!isAppCallTargetPackage(p.package)) return null;
  if (typeof p.method !== 'string' || !METHODS.has(p.method.toUpperCase())) return null;
  if (typeof p.path !== 'string' || isAppCallPathRefused(p.path)) return null;
  if (p.query !== undefined) {
    if (!p.query || typeof p.query !== 'object' || Array.isArray(p.query)) return null;
    if (!Object.values(p.query).every((v) => typeof v === 'string')) return null;
  }
  return {
    package: p.package,
    method: p.method.toUpperCase(),
    path: p.path,
    ...(p.query ? { query: p.query as Record<string, string> } : {}),
    ...('body' in p ? { body: p.body } : {}),
  };
}

/** A `Content-Type` value's media type, parameters (`; charset=…`) dropped. */
function mediaType(value: string): string {
  return value.split(';')[0].trim().toLowerCase();
}

/** A refused answer's body is never read, so a stream behind it is stopped rather than left running. */
async function discardBody(body: unknown): Promise<void> {
  const stream = body as { cancel?: () => Promise<void>; destroy?: () => void } | null | undefined;
  try {
    if (typeof stream?.cancel === 'function') await stream.cancel();
    else if (typeof stream?.destroy === 'function') stream.destroy();
  } catch {
    // Already closed or errored: nothing is left running.
  }
}

/** The route path the runtime splits: a scoped id spans two segments, an instance id is one. */
function targetPath(target: RouteParams): string[] {
  const id: string = target.package;
  const pkg = isPackageInstanceId(id) ? [id] : target.package.split('/');
  return [...pkg, ...target.path.split('/').filter((s) => s.length > 0)];
}

export async function callPackageRoute(input: AppCallInput): Promise<AppCallOutcome> {
  const { session, callerPackageId, origin } = input;
  const projectId = session.projectId ?? '';
  const audit = (target: string, method: string, status: number | AppCallRefusal): Promise<void> =>
    writeAuditLog({
      userId: session.userId,
      action: 'package.app_call',
      target: `${projectId}/${callerPackageId}`,
      details: {
        packageId: callerPackageId,
        ...(origin.kind === 'frame' ? { surface: origin.surface } : { origin: 'runner' }),
        call: target,
        method,
        status,
      },
    });
  const refused = async (target: string, method: string, refusal: AppCallRefusal): Promise<AppCallOutcome> => {
    await audit(target, method, refusal);
    return { ok: false, refusal };
  };

  // (6) the method, the caller and the call list.
  if (input.method !== 'neuralis/route') return refused(input.method.slice(0, 64), '-', 'method_not_found');
  const target = parseRouteParams(input.params);
  if (!target) return refused('neuralis/route', '-', 'invalid_params');
  const targetLabel = `${target.package}/${target.path.split('/').filter(Boolean).join('/')}`.slice(0, 256);
  if (origin.kind === 'frame' && origin.trust !== 'trusted' && origin.trust !== 'confined') return refused(targetLabel, target.method, 'package_not_trusted');
  const request = { package: target.package, method: target.method, path: target.path };
  // A confined row a PERSON approved was approved together with the calls its
  // summary listed, so declaredness is the whole check for its runner and its
  // frames. A frame of a row an agent's run approved — or one whose approval is
  // not on record — acts with the viewer's session, so it calls only what the
  // project approved, as a trusted frame. The runner arm stays declared-only:
  // it acts with its own caller's session.
  const projectApproves = origin.kind === 'frame' && (origin.trust === 'trusted' || (origin.trust === 'confined' && !approvedByPerson(origin.installedBy)));
  const decision = decideAppCall(input.declared, projectApproves ? origin.approved : input.declared, request);
  if (decision !== 'approved') {
    return refused(targetLabel, target.method, decision === 'pending' ? 'call_not_approved' : 'call_not_declared');
  }

  // (7) the target route answers with the caller's own session and gates.
  let core: Awaited<ReturnType<typeof getRuntime>>;
  try {
    core = await getRuntime();
    await core.whenReady();
  } catch {
    return { ok: false, refusal: 'runtime_not_ready' };
  }
  const routeRequest: PackageRouteRequest = {
    path: [],
    method: target.method as PackageRouteRequest['method'],
    query: target.query ?? {},
    body: target.body,
    session,
  };
  let status: number;
  let body: unknown;
  try {
    const result = await core.routePackage(targetPath(target), routeRequest);
    const contentType = result.headers?.['content-type'];
    if (contentType && mediaType(contentType) !== 'application/json') {
      await discardBody(result.body);
      return refused(targetLabel, target.method, 'unsupported_response');
    }
    status = result.status;
    body = result.body ?? null;
  } catch (err) {
    const thrown = (err as { status?: unknown }).status;
    if (typeof thrown !== 'number') throw err;
    status = thrown;
    body = { error: err instanceof Error ? err.message : 'Package route error' };
  }
  await audit(targetLabel, target.method, status);
  const bounded = boundToolResult(
    { structuredContent: body },
    { maxStructuredChars: numberSetting('toolResultMetaCapChars', DEFAULT_META_CAP), tag: 'app_call' },
  ).structuredContent;
  return { ok: true, status, body: bounded };
}
