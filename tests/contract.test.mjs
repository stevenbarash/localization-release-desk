import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { startCms } from './cms.mjs';

const delivery = 'Not quite your thing? You can return it within 14 days of delivery. Final Sale items are excluded.';

test('the production handler reads the external starter policy and fails closed on outage', {timeout:60000}, async t => {
  const cms = await startCms(t);
  const reviewerCode = crypto.randomUUID();
  const next = spawn(process.execPath, ['node_modules/next/dist/bin/next','start','--hostname','127.0.0.1','--port','0'], { env:{PATH:process.env.PATH, __NEXT_PROCESSED_ENV:'1', NEXT_TELEMETRY_DISABLED:'1', CMS_URL:cms.origin, CMS_SERVER_KEY:cms.key, DEMO_REVIEWER_CODE:reviewerCode, SESSION_SIGNING_SECRET:crypto.randomUUID()}, stdio:['ignore','pipe','inherit'] });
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
  await t.test('reviewers restore independent cases; edits apply only to the signed case', async () => {
    const post = (path, body, cookie = '', origin = url) => fetch(url + path, {
      method:'POST', headers:{'content-type':'application/json', cookie, origin}, body: JSON.stringify(body)
    });
    const read = (cookie, query = '') => fetch(url + '/api/case' + query, {headers:{cookie}});
    const session = async () => {
      const res = await post('/api/session', {code:reviewerCode});
      assert.equal(res.status, 201);
      const header = res.headers.get('set-cookie');
      assert.match(header, /HttpOnly/i);
      assert.match(header, /SameSite=Strict/i);
      assert.match(header, /Max-Age=14400/i);
      return { cookie:header.split(';')[0], id:(await res.json()).caseId };
    };
    assert.equal((await post('/api/session', {code:'incorrect'})).status, 401);
    assert.equal((await read('')).status, 401);
    const a = await session(), b = await session();
    assert.notEqual(a.id, b.id);
    const original = await (await read(a.cookie)).json();
    assert.equal(original.id, a.id);
    assert.equal(original.source.revision, 1);
    assert.deepEqual(await (await read(a.cookie)).json(), original);
    assert.equal((await post('/api/source', {}, a.cookie, 'https://other.invalid')).status, 403);
    assert.equal((await post('/api/source', {caseId:a.id}, b.cookie)).status, 200);
    const other = await read(b.cookie, '?caseId=' + a.id);
    assert.match(other.headers.get('cache-control'), /no-store/);
    const edited = await other.json();
    assert.equal(edited.id, b.id);
    assert.equal(edited.source.anchor, 'purchase');
    assert.equal(edited.live.revision, 1);
    assert.equal(edited.publicationCount, 0);
    assert.deepEqual(await (await read(a.cookie)).json(), original);
    assert.equal((await post('/api/source', {}, b.cookie)).status, 409);
  });
  cms.stopRest();
  const unavailable = await fetch(url + '/api/policy');
  assert.equal(unavailable.status, 503);
  assert.deepEqual(await unavailable.json(), {error:'cms_unavailable'});
});

test('CMS publication contract over HTTP', async t => {
  const { rpc, request, token } = await startCms(t);
  const read = p_case => rpc('read_case', {p_case});
  const edit = (p_case, p_revision, p_anchor) => rpc('edit_source', {p_case, p_revision, p_anchor});
  const payload = (p_case, p_revision) => ({
    p_case, p_revision, p_key:crypto.randomUUID(), p_draft:crypto.randomUUID(), p_locale:'ru',
    p_russian: p_revision === 1
      ? 'Возврат возможен в течение 14 дней с момента доставки. Товары Final Sale возврату не подлежат.'
      : 'Возврат возможен в течение 14 дней с момента покупки. Товары Final Sale возврату не подлежат.'
  });
  const publish = args => rpc('publish_translation', args);

  await t.test('stale review leaves the seed live and needs a fresh approval', async () => {
    const id = await rpc('create_case');
    const seed = await read(id);
    assert.equal(seed.source.english, delivery);
    assert.equal(seed.live.seed, true);
    assert.equal(seed.publicationCount, 0);
    await edit(id, 1, 'purchase');
    assert.deepEqual(await edit(id, 1, 'delivery'), {status:'stale_source',revision:2});
    assert.deepEqual(await publish(payload(id, 1)), {status:'stale_source',revision:2});
    const stale = await read(id);
    assert.deepEqual(stale.live, seed.live);
    assert.equal(stale.publicationCount, 0);
    assert.equal(stale.source.english, delivery.replace('delivery', 'purchase'));
    const fresh = payload(id, 2);
    const result = await publish(fresh);
    assert.equal(result.status, 'published');
    assert.deepEqual((await read(id)).live, {revision:2, russian:fresh.p_russian, seed:false, receipt:result.receipt});
  });

  await t.test('replay and read-only lookup recover one immutable receipt after an edit', async () => {
    const id = await rpc('create_case');
    const args = payload(id, 1);
    assert.deepEqual(await rpc('lookup_receipt', args), {status:'not_found'});
    const first = await publish(args);
    assert.match(first.receipt, /^[0-9a-f-]{36}$/);
    assert.ok(Number.isFinite(Date.parse(first.committedAt)));
    await edit(id, 1, 'purchase');
    const expected = {...first, status:'replayed'};
    assert.deepEqual(await publish(args), expected);
    assert.deepEqual(await rpc('lookup_receipt', args), expected);
    const altered = {...args, p_russian:args.p_russian + '!'};
    assert.deepEqual(await publish(altered), {status:'key_reuse'});
    assert.deepEqual(await rpc('lookup_receipt', altered), {status:'key_reuse'});
    const state = await read(id);
    assert.equal(state.publicationCount, 1);
    assert.equal(state.live.russian, args.p_russian);
    assert.equal(state.live.receipt, first.receipt);
  });

  await t.test('simultaneous identical publishes return one receipt', async () => {
    const args = payload(await rpc('create_case'), 1);
    const results = await Promise.all([publish(args), publish(args)]);
    assert.deepEqual(results.map(r => r.status).sort(), ['published','replayed']);
    assert.equal(results[0].receipt, results[1].receipt);
    assert.equal(results[0].committedAt, results[1].committedAt);
    assert.equal((await read(args.p_case)).publicationCount, 1);
  });

  await t.test('a source edit racing publication agrees with a serial order', async () => {
    for (let i = 0; i < 8; i++) {
      const id = await rpc('create_case');
      const args = payload(id, 1);
      const requests = [() => publish(args), () => edit(id, 1, 'purchase')];
      if (i % 2) requests.reverse();
      const results = await Promise.all(requests.map(send => send()));
      assert.ok(results.some(r => r.status === 'edited'));
      const outcome = results.find(r => r.status !== 'edited');
      const state = await read(id);
      assert.equal(state.source.revision, 2);
      if (outcome.status === 'published') {
        assert.equal(state.live.receipt, outcome.receipt);
        assert.equal(state.live.russian, args.p_russian);
        assert.equal(state.live.revision, 1);
        assert.equal(state.publicationCount, 1);
      } else {
        assert.deepEqual(outcome, {status:'stale_source',revision:2});
        assert.equal(state.live.seed, true);
        assert.equal(state.publicationCount, 0);
      }
    }
  });

  await t.test('anonymous and signed-in clients cannot call CMS operations', async () => {
    const id = await rpc('create_case');
    const args = payload(id, 1);
    for (const jwt of ['', token('authenticated')]) {
      for (const [name, body] of Object.entries({read_policy:{}, create_case:{}, read_case:{p_case:id},
        edit_source:{p_case:id,p_revision:1,p_anchor:'purchase'}, lookup_receipt:args, publish_translation:args,
        current_draft:{p_case:id}, reserve_draft:{p_case:id,p_previous:null}})) {
        const res = await request(name, body, jwt);
        assert.ok([401,403,404].includes(res.status), `${name}: ${res.status}`);
      }
    }
    assert.equal((await read(id)).publicationCount, 0);
    assert.equal((await read(id)).source.revision, 1);
  });
});
