import { execFileSync } from 'node:child_process';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

// No external endpoint accepted: every invocation owns a disposable database.
export async function startCms(t) {
  const env = { ...process.env, TEST_DB_PASSWORD: randomBytes(24).toString('hex'), TEST_JWT_SECRET: randomBytes(32).toString('hex') };
  const project = 'desk-' + randomUUID();
  const compose = (...args) => execFileSync('docker', ['compose', '-p', project, '-f', 'tests/compose.yaml', ...args], { env, encoding: 'utf8', stdio: ['ignore','pipe','pipe'] });
  t.after(() => compose('down', '-v', '--remove-orphans'));
  compose('up', '-d');
  const origin = 'http://' + compose('port', 'gateway', '8080').trim();
  function token(role) {
    const part = obj => Buffer.from(JSON.stringify(obj)).toString('base64url');
    const msg = part({ alg: 'HS256', typ: 'JWT' }) + '.' + part({ role, exp: Math.floor(Date.now()/1000) + 300 });
    return msg + '.' + createHmac('sha256', env.TEST_JWT_SECRET).update(msg).digest('base64url');
  }
  const key = token('service_role');
  const request = (name, args = {}, jwt = key) => fetch(origin + '/rest/v1/rpc/' + name, {method:'POST', headers:{ 'content-type':'application/json', ...(jwt && {authorization:'Bearer ' + jwt}) }, body:JSON.stringify(args), signal:AbortSignal.timeout(5000)});
  const rpc = async (name, args) => {
    const res = await request(name, args);
    if (!res.ok) throw Error(name + ': ' + res.status + ' ' + await res.text());
    return res.json();
  };
  for (let n = 0;; n++) {
    try { await rpc('read_policy'); break; } catch (err) { if (n === 50) throw err; await sleep(200); }
  }
  return {origin, key, request, rpc, token, stopRest: () => compose('stop', 'rest')};
}
