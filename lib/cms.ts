import 'server-only';

/** Supabase gateway accepts secret keys as apikey; legacy service JWTs also need Bearer. */
export async function readPolicy() {
  const key = process.env.CMS_SERVER_KEY;
  const origin = process.env.CMS_URL;
  if (!key || !origin) throw new Error('CMS is not configured');
  const url = new URL('/rest/v1/rpc/read_policy', origin);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && !process.env.VERCEL && ['localhost', '127.0.0.1'].includes(url.hostname))) throw new Error('CMS requires HTTPS');
  const headers: Record<string, string> = { apikey: key, 'content-type': 'application/json' };
  if (!key.startsWith('sb_secret_')) headers.authorization = 'Bearer ' + key;
  const response = await fetch(url, { method: 'POST', headers, body: '{}', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error('CMS read failed: ' + response.status);
  const policy = await response.json();
  if (policy?.revision !== 1 || typeof policy.english !== 'string') throw new Error('Invalid CMS policy');
  return { revision: policy.revision as number, english: policy.english as string };
}
