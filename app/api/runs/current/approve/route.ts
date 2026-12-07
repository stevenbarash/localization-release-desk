import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { json, sameOrigin, withCase } from '../../../../../lib/reviewer';
import { resumeReview } from '../../../../../lib/reviewer-runs';

const approval = z.strictObject({ draftId: z.uuid(), simulateLostResponse: z.boolean().default(false) });

export function POST(req: NextRequest) {
  if (!sameOrigin(req)) return json({ error: 'origin_rejected' }, 403);
  return withCase(req, async (caseId, key) => {
    const body = approval.safeParse(await req.json().catch(() => null));
    return body.success ? resumeReview(caseId, key, { kind: 'approval', ...body.data }) : json({ error: 'invalid_approval' }, 400);
  }, 'workflow_unavailable');
}
