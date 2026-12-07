import type { NextRequest } from 'next/server';
import { json, withCase } from '../../../../lib/reviewer';
import { currentRun, summarize } from '../../../../lib/reviewer-runs';

export function GET(req: NextRequest) {
  return withCase(req, async (caseId, key) => {
    const current = await currentRun(caseId, key);
    return current ? json(await summarize(current)) : json({ error: 'no_current_run' }, 404);
  }, 'workflow_unavailable');
}
