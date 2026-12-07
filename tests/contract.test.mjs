import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { startCms } from './cms.mjs';

const delivery = 'Not quite your thing? You can return it within 14 days of delivery. Final Sale items are excluded.';

test('the production handler reads the external starter policy and fails closed on outage', {timeout:60000}, async t => {
  const cms = await startCms(t);
  const next = spawn(process.execPath, ['node_modules/next/dist/bin/next','start','--hostname','127.0.0.1','--port','0'], { env:{...process.env, CMS_URL:cms.origin, CMS_SERVER_KEY:cms.key}, stdio:['ignore','pipe','inherit'] });
  const exited = once(next, 'exit');
  t.after(async () => { if (next.exitCode === null) next.kill(); await exited; });
  let url;
  for await (const line of createInterface({ input:next.stdout })) {
    url ??= line.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
    if (url && /Ready/i.test(line)) break;
  }
  assert.ok(url, 'next start advertised a local URL');
  const res = await fetch(url + '/api/policy');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await res.json(), {revision:1, english:delivery});
  cms.stopRest();
  const unavailable = await fetch(url + '/api/policy');
  assert.equal(unavailable.status, 503);
  assert.deepEqual(await unavailable.json(), {error:'cms_unavailable'});
});
