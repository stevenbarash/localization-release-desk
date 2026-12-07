import 'server-only';
import { z } from 'zod';
import type { CmsOutcome, TranslationSource } from './run-contract';

export class CmsError extends Error {
  constructor(message: string, readonly ambiguous = false) { super(message); }
}

const reservedDraft = z.object({
  status: z.literal('reserved'),
  draftId: z.uuid(),
  source: z.object({ revision: z.number().int(), english: z.string(),
    anchor: z.enum(['delivery', 'purchase']), days: z.number().int(), exclusion: z.string() }),
});

export type DraftReservation = { status: 'reserved'; draftId: string; source: TranslationSource };

const receipt = z.object({ status: z.enum(['published', 'replayed']), receipt: z.uuid(), committedAt: z.string() });
const cmsOutcome = z.union([
  receipt,
  z.object({ status: z.literal('stale_source'), revision: z.number().int() }),
  z.object({ status: z.literal('key_reuse') }),
]);
const lookupOutcome = z.union([
  receipt.extend({ status: z.literal('replayed') }),
  z.object({ status: z.literal('key_reuse') }),
  z.object({ status: z.literal('not_found') }),
]);

export type ReceiptLookup = { status: 'key_reuse' } | { status: 'replayed'; receipt: string; committedAt: string } | null;

/** Supabase gateway accepts secret keys as apikey; legacy service JWTs also need Bearer. */
async function rpc(name: string, args: Record<string, unknown> = {}) {
  const key = process.env.CMS_SERVER_KEY;
  const origin = process.env.CMS_URL;
  if (!key || !origin) throw new CmsError('CMS is not configured');
  const url = new URL('/rest/v1/rpc/' + name, origin);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && !process.env.VERCEL && ['localhost', '127.0.0.1'].includes(url.hostname))) throw new CmsError('CMS requires HTTPS');
  const headers: Record<string, string> = { apikey: key, 'content-type': 'application/json' };
  if (!key.startsWith('sb_secret_')) headers.authorization = 'Bearer ' + key;
  let response: Response;
  try {
    response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(args), redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(5000) });
  } catch (error) {
    if (error instanceof TypeError || error instanceof DOMException) throw new CmsError('CMS transport did not confirm delivery', true);
    throw error;
  }
  if (!response.ok) throw new CmsError('CMS operation failed: ' + response.status,
    response.status >= 500 || [408, 425, 429].includes(response.status));
  return response.json().catch(() => { throw new CmsError('CMS response was invalid', true); });
}

export async function readPolicy() {
  const policy = await rpc('read_policy');
  if (policy?.revision !== 1 || typeof policy.english !== 'string') throw new Error('Invalid CMS policy');
  return { revision: policy.revision as number, english: policy.english as string };
}

export function createCase(): Promise<string> {
  return rpc('create_case');
}

export function readCase(caseId: string) {
  return rpc('read_case', { p_case: caseId });
}

export function correctSource(caseId: string) {
  // The demo correction is always delivery (rev 1) → purchase (rev 2).
  return rpc('edit_source', { p_case: caseId, p_revision: 1, p_anchor: 'purchase' });
}

export async function currentDraft(caseId: string): Promise<DraftReservation | null> {
  return reservedDraft.nullable().parse(await rpc('current_draft', { p_case: caseId }));
}

export async function reserveDraft(caseId: string, previousDraft: string | null) {
  const schema = z.union([reservedDraft, z.object({ status: z.literal('generation_limit') })]);
  return schema.parse(await rpc('reserve_draft', { p_case: caseId, p_previous: previousDraft }));
}

export type Publication = {
  caseId: string; key: string; draftId: string; revision: number; locale: 'ru'; russian: string;
};

function publicationArgs(input: Publication) {
  return { p_case: input.caseId, p_key: input.key, p_draft: input.draftId,
    p_revision: input.revision, p_locale: input.locale, p_russian: input.russian };
}

export async function publish(input: Publication): Promise<CmsOutcome> {
  const result = cmsOutcome.safeParse(await rpc('publish_translation', publicationArgs(input)));
  if (!result.success) throw new CmsError('CMS did not return a publication outcome', true);
  return result.data;
}

export async function lookupReceipt(input: Publication): Promise<ReceiptLookup> {
  const result = lookupOutcome.safeParse(await rpc('lookup_receipt', publicationArgs(input)));
  if (!result.success) throw new CmsError('CMS did not return a receipt lookup outcome', true);
  if (result.data.status === 'not_found') return null;
  return result.data;
}
