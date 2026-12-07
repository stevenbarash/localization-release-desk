import type { NextRequest } from 'next/server';
import { readCase } from '../../../lib/cms';
import { json, withCase } from '../../../lib/reviewer';

export function GET(req: NextRequest) {
  return withCase(req, async id => json(await readCase(id)));
}
