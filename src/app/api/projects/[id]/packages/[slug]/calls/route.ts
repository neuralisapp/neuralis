/**
 * PUT /api/projects/:id/packages/:package/calls
 *
 * Approve a trusted package's `app.calls[]` list — the routes its iframe app
 * may call through the app bridge — after it grew past what the trust click
 * approved. The body (the FRESH `canManagePackages` floor, the write-reachable
 * package, the native refusal, the shown-list compare, the platform-zone write
 * and the audit row) is the ONE shared `approveProjectPackageCalls`, which the
 * admin `project-packages` route reaches for the CLI and an agent's session.
 * This route is its cookie door.
 *
 * Body: { calls: PackageAppCall[] } — the list the row showed; a list that
 * changed since answers 409 `calls_changed` and approves nothing.
 */

import { NextRequest, NextResponse } from 'next/server';
import { requireSession } from '@/server/auth/session';
import { approveProjectPackageCalls } from '@/server/packages/packageCallApprovals';
import { packageOpResponse } from '@/server/packages/packageOpResponse';

type Params = { params: Promise<{ id: string; slug: string }> };

export async function PUT(req: NextRequest, { params }: Params): Promise<NextResponse> {
  const session = await requireSession().catch(() => null);
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const { id: projectId, slug: packageId } = await params;
  const body = (await req.json().catch(() => null)) as { calls?: unknown } | null;
  try {
    const result = await approveProjectPackageCalls(session.id, projectId, packageId, body?.calls, { interactive: true });
    return NextResponse.json({ ok: true, approved: result.approved });
  } catch (err) {
    return packageOpResponse(err, 'Failed to approve calls');
  }
}
