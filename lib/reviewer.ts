import 'server-only';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';

const hosted = Boolean(process.env.VERCEL);
const cookie = hosted ? '__Host-desk' : 'desk';
const lifetime = 4 * 60 * 60;

export function json(value: unknown, status = 200) {
  return NextResponse.json(value, { status, headers: { 'Cache-Control': 'private, no-store' } });
}
export function sameOrigin(req: NextRequest) {
  const host = req.headers.get('host');
  const protocol = hosted ? 'https:' : req.nextUrl.protocol;
  return host !== null && req.headers.get('origin') === `${protocol}//${host}`;
}
function equal(a: string, b: string) {
  const digest = (s: string) => createHash('sha256').update(s).digest();
  return timingSafeEqual(digest(a), digest(b));
}
export function signingKey() {
  const key = process.env.SESSION_SIGNING_SECRET;
  return key && Buffer.byteLength(key) >= 32 ? key : null;
}
export function acceptsCode(input: unknown, code: string) {
  return typeof input === 'string' && equal(input, code);
}
function sign(value: string, key: string) {
  return createHmac('sha256', key).update(value).digest('base64url');
}
export function beginSession(caseId: string, key: string) {
  const value = caseId + '.' + (Math.floor(Date.now()/1000) + lifetime);
  const response = json({ caseId }, 201);
  response.cookies.set(cookie, value + '.' + sign(value, key), { path:'/', httpOnly:true, sameSite:'strict', secure:hosted, maxAge:lifetime });
  return response;
}
export async function withCase(req: NextRequest, operation: (caseId: string, key: string) => Promise<Response>,
  unavailable = 'cms_unavailable') {
  const key = signingKey();
  if (!key) return json({ error:'session_unavailable' }, 503);
  const parts = req.cookies.get(cookie)?.value.split('.');
  if (!parts || parts.length !== 3 || !equal(sign(parts[0] + '.' + parts[1], key), parts[2]) || !(Number(parts[1]) > Date.now()/1000)) return json({ error:'session_required' }, 401);
  try { return await operation(parts[0], key); } catch { return json({ error: unavailable }, 503); }
}
