import 'server-only';

/** Supabase gateway accepts secret keys as apikey; legacy service JWTs also need Bearer. */
async function rpc(name: string, args: Record<string, unknown> = {}) {
  const key = process.env.CMS_SERVER_KEY;
  const origin = process.env.CMS_URL;
  if (!key || !origin) throw new Error('CMS is not configured');
  const url = new URL('/rest/v1/rpc/' + name, origin);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && !process.env.VERCEL && ['localhost', '127.0.0.1'].includes(url.hostname))) throw new Error('CMS requires HTTPS');
  const headers: Record<string, string> = { apikey: key, 'content-type': 'application/json' };
  if (!key.startsWith('sb_secret_')) headers.authorization = 'Bearer ' + key;
  const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(args), redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error('CMS operation failed: ' + response.status);
  return response.json();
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
