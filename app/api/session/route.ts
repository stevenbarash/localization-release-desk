import type { NextRequest } from 'next/server';
import { createCase } from '../../../lib/cms';
import { acceptsCode, beginSession, json, sameOrigin, signingKey } from '../../../lib/reviewer';

export async function POST(req: NextRequest) {
  if (!sameOrigin(req)) return json({error:'origin_rejected'}, 403);
  const key = signingKey(), code = process.env.DEMO_REVIEWER_CODE;
  if (!key || !code) return json({error:'session_unavailable'}, 503);
  const body = await req.json().catch(() => null);
  if (!acceptsCode(body?.code, code)) return json({error:'invalid_code'}, 401);
  try { return beginSession(await createCase(), key); } catch { return json({error:'cms_unavailable'}, 503); }
}
