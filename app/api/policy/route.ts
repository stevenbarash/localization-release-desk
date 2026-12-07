import { readPolicy } from '../../../lib/cms';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

// Only the public starter fixture. Never addresses a reviewer's case.
export async function GET() {
  const headers = { 'Cache-Control': 'no-store' };
  try {
    return Response.json(await readPolicy(), { headers });
  } catch {
    return Response.json({ error: 'cms_unavailable' }, { status: 503, headers });
  }
}
