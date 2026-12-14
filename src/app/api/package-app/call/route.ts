/**
 * POST /api/package-app/call — the app bridge's host door. The parent of a
 * package's iframe app relays the frame's JSON-RPC request here with the
 * viewer's cookie session; `{ handle, rpc }` rides the BODY only, never a URL
 * or a log line. The work — every refusal step, the call list, the dispatch,
 * the audit row — is `handlePackageAppCall`.
 */

import type { NextRequest } from 'next/server';
import { handlePackageAppCall } from '@/server/packages/appCall';

export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest): Promise<Response> {
  return handlePackageAppCall(req);
}
