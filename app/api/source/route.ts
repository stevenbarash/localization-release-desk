import type { NextRequest } from 'next/server';
import { correctSource } from '../../../lib/cms';
import { json, sameOrigin, withCase } from '../../../lib/reviewer';

export async function POST(req: NextRequest) {
  if (!sameOrigin(req)) return json({error:'origin_rejected'}, 403);
  return withCase(req, async id => {
    const result = await correctSource(id);
    return json(result, result.status === 'stale_source' ? 409 : 200);
  });
}
