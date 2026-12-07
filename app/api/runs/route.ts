import type { NextRequest } from 'next/server';
import { json, sameOrigin, withCase } from '../../../lib/reviewer';
import { requestDraft } from '../../../lib/reviewer-runs';

export function POST(req: NextRequest) {
  if (!sameOrigin(req)) return json({ error: 'origin_rejected' }, 403);
  return withCase(req, requestDraft, 'workflow_unavailable');
}
