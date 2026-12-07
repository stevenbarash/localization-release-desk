import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { json, sameOrigin, withCase } from '../../../../../lib/reviewer';
import { resumeReview } from '../../../../../lib/reviewer-runs';

const resume = z.strictObject({ draftId: z.uuid(), round: z.number().int().positive() });

export function POST(req: NextRequest) {
  if (!sameOrigin(req)) return json({ error: 'origin_rejected' }, 403);
  return withCase(req, async (caseId, key) => {
    const body = resume.safeParse(await req.json().catch(() => null));
    return body.success ? resumeReview(caseId, key, { kind: 'resume', ...body.data }) : json({ error: 'invalid_resume' }, 400);
  }, 'workflow_unavailable');
}
