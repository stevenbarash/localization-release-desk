import type { NextRequest } from 'next/server';
import { json, withCase } from '../../../../../lib/reviewer';
import { currentRun } from '../../../../../lib/reviewer-runs';
import type { RunEvent } from '../../../../../lib/run-contract';

export const maxDuration = 35;

export function GET(req: NextRequest) {
  return withCase(req, async (caseId, key) => {
    const current = await currentRun(caseId, key);
    const requested = req.nextUrl.searchParams.get('runId');
    if (!current || (requested && requested !== current.run.runId)) return json({ error: 'no_current_run' }, 404);

    const encoder = new TextEncoder();
    const signal = AbortSignal.any([req.signal, AbortSignal.timeout(25_000)]);
    const stream = current.run.getReadable<RunEvent>({ startIndex: 0 }).pipeThrough(
      new TransformStream<RunEvent, Uint8Array>({
        transform(event, controller) { controller.enqueue(encoder.encode(JSON.stringify(event) + '\n')); },
      }), { signal },
    );
    return new Response(stream, { headers: {
      'Cache-Control': 'private, no-store, no-transform', 'Content-Type': 'application/x-ndjson; charset=utf-8',
    } });
  }, 'workflow_unavailable');
}
