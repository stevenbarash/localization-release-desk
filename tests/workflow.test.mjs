import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { startCms } from './cms.mjs';

const paths = { runs: '/api/runs', current: '/api/runs/current', events: '/api/runs/current/events',
  approve: '/api/runs/current/approve', reconcile: '/api/runs/current/reconcile', source: '/api/source', state: '/api/case' };

async function listen(server) {
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  return server.address().port;
}

async function startDesk(t, cms) {
  const directory = mkdtempSync(join(tmpdir(), 'desk-workflow-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const control = join(directory, 'flag');
  const setFlag = value => writeFileSync(control, value);
  setFlag('on');
  let cmsBehavior;
  const traffic = [];
  const gateway = createServer(async (req, res) => {
    try {
      const name = req.url.split('/').at(-1);
      const body = JSON.parse(await new Response(req).text());
      if (['lookup_receipt', 'publish_translation'].includes(name)) {
        traffic.push({ name, payload: body });
        if (cmsBehavior === 'unconfirmed' && name === 'publish_translation') {
          res.writeHead(503).end();
          return;
        }
      }
      const outcome = await cms.rpc(name, body);
      if (outcome?.status === 'published' && cmsBehavior === 'flag-provider-down-after-commit') setFlag('provider-error');
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(outcome));
    } catch {
      res.writeHead(502).end();
    }
  });
  const cmsPort = await listen(gateway);
  t.after(() => gateway.close());
  const socket = createServer();
  const port = await listen(socket);
  await new Promise(resolve => socket.close(resolve));
  const url = `http://127.0.0.1:${port}`;
  const reviewerCode = crypto.randomUUID();
  const env = {
    PATH: process.env.PATH,
    __NEXT_PROCESSED_ENV: '1', // Do not load a developer's linked .env.local in these tests.
    NEXT_TELEMETRY_DISABLED: '1',
    WORKFLOW_TARGET_WORLD: 'local', WORKFLOW_LOCAL_DATA_DIR: directory, WORKFLOW_LOCAL_BASE_URL: url,
    DESK_LOCAL_TEST_FLAG_FILE: control,
    CMS_URL: `http://127.0.0.1:${cmsPort}`, CMS_SERVER_KEY: cms.key,
    DEMO_REVIEWER_CODE: reviewerCode, SESSION_SIGNING_SECRET: crypto.randomUUID(),
  };
  let stop;
  const start = async () => {
    const next = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'start', '--hostname', '127.0.0.1', '--port', String(port)],
      { env, stdio: ['ignore', 'pipe', 'inherit'] });
    const exited = once(next, 'exit');
    stop = async () => { if (next.exitCode === null) next.kill(); await exited; };
    let ready = false;
    for await (const line of createInterface({ input: next.stdout })) {
      if (/Ready/i.test(line)) { ready = true; break; }
    }
    assert.ok(ready, 'local Next server started');
  };
  t.after(() => stop?.());
  await start();

  async function request(path, { cookie, method = 'GET', body, origin = url } = {}) {
    return fetch(url + path, { method, signal: AbortSignal.timeout(12_000),
      headers: { ...(cookie && { cookie }), ...(method === 'POST' && { origin, 'content-type': 'application/json' }) },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
  }
  async function session() {
    const res = await request('/api/session', { method: 'POST', body: { code: reviewerCode } });
    assert.equal(res.status, 201);
    const cookie = res.headers.get('set-cookie').split(';')[0];
    const { caseId } = await res.json();
    return { caseId, cookie,
      get: path => request(path, { cookie }),
      post: (path, body, origin) => request(path, { method: 'POST', body, cookie, origin }),
    };
  }
  return { session, request, traffic, setFlag, setCmsBehavior: behavior => { cmsBehavior = behavior; },
    restart: async () => { await stop(); await start(); } };
}

async function run(desk) {
  const res = await desk.post(paths.runs);
  const body = await res.json();
  assert.equal(res.status, 201, JSON.stringify(body));
  return body;
}

async function events(desk, runId, until) {
  const res = await desk.get(`${paths.events}?runId=${runId}`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /application\/x-ndjson/);
  assert.match(res.headers.get('cache-control'), /private, no-store/);
  const list = [];
  let pending = '';
  for await (const chunk of res.body.pipeThrough(new TextDecoderStream())) {
    pending += chunk;
    let newline;
    while ((newline = pending.indexOf('\n')) >= 0) {
      const event = JSON.parse(pending.slice(0, newline));
      pending = pending.slice(newline + 1);
      list.push(event);
      if (until && event.type === until) return list;
    }
  }
  assert.equal(pending, '', 'stream ends at a valid NDJSON boundary');
  if (until) assert.fail(`Missing ${until}: ${JSON.stringify(list)}`);
  return list;
}

async function status(desk, expected) {
  for (let i = 0; i < 40; i++) {
    const res = await desk.get(paths.current);
    assert.equal(res.status, 200);
    const summary = await res.json();
    if (summary.status === expected) return summary;
    if (summary.status === 'failed') assert.fail('Workflow ended unexpectedly');
    await delay(50);
  }
  assert.fail(`Workflow did not enter ${expected}`);
}

const attempts = list => list.filter(event => event.type === 'publish_attempt');
const review = async (desk, binding) => (await events(desk, binding.runId, 'awaiting_review')).at(-1).draft;
const approve = (desk, draftId, simulateLostResponse = false) => desk.post(paths.approve, { draftId, simulateLostResponse });
const storefront = async desk => (await desk.get(paths.state)).json();

test('review and publish through Workflow Local World and disposable CMS', { timeout: 90_000 }, async t => {
  const cms = await startCms(t);
  const app = await startDesk(t, cms);

  await t.test('A1 and A6: reconnect restores exactly one private durable draft; duplicate approval writes once', async () => {
    const a = await app.session(), b = await app.session();
    const [left, right] = await Promise.all([a.post(paths.runs), a.post(paths.runs)]);
    const [first, second] = await Promise.all([left.json(), right.json()]);
    assert.deepEqual([left.status, right.status].sort(), [200, 201]);
    assert.equal(first.runId, second.runId);
    assert.equal(first.draftId, second.draftId);
    const draft = await review(a, first);
    assert.equal(draft.draftId, first.draftId);
    assert.equal(draft.source.anchor, 'delivery');
    assert.equal(draft.modelId, 'local-deterministic');
    assert.match(draft.reviewerNote, /delivery/);

    const other = await run(b);
    await review(b, other);
    assert.equal((await app.request(paths.events)).status, 401);
    assert.equal((await b.get(`${paths.events}?runId=${first.runId}`)).status, 404);
    assert.equal((await b.get(`${paths.current}?runId=${first.runId}`)).status, 200);
    assert.equal((await (await b.get(paths.current)).json()).runId, other.runId);
    assert.equal((await approve(b, draft.draftId)).status, 404);
    assert.equal((await a.post(paths.approve, { draftId: draft.draftId }, 'https://other.invalid')).status, 403);
    assert.equal((await a.post(paths.approve, { draftId: draft.draftId, russian: 'unapproved' })).status, 400);
    assert.equal((await b.post(paths.source, { caseId: a.caseId })).status, 200);
    assert.equal((await storefront(a)).source.revision, 1);

    await app.restart();
    assert.equal((await status(a, 'running')).runId, first.runId);
    assert.deepEqual(await review(a, first), draft);
    const approval = await Promise.all([approve(a, draft.draftId), approve(a, draft.draftId)]);
    assert.ok(approval.some(res => res.status === 202));
    assert.ok(approval.every(res => res.status === 200 || res.status === 202));
    const list = await events(a, first.runId);
    assert.deepEqual(attempts(list).map(event => event.result.status), ['published']);
    const { outcome } = await status(a, 'completed');
    assert.deepEqual(await (await approve(a, draft.draftId)).json(), { ...first, status: 'completed', outcome });
    const state = await storefront(a);
    assert.equal(state.live.russian, draft.russian);
    assert.equal(state.live.receipt, outcome.receipt);
    assert.equal(state.publicationCount, 1);
    assert.equal((await storefront(b)).publicationCount, 0);
  });

  await t.test('A2 and A3: stale approval is terminal; a new draft recovers the same real receipt after a simulated loss', async () => {
    const desk = await app.session();
    const seed = await storefront(desk);
    const first = await run(desk);
    await review(desk, first);
    assert.equal((await desk.post(paths.source)).status, 200);
    assert.equal((await approve(desk, first.draftId)).status, 202);
    const stale = await events(desk, first.runId);
    assert.deepEqual(stale.at(-1).outcome, { status: 'stale_source', revision: 2 });
    assert.deepEqual(attempts(stale).map(event => event.result.status), ['stale_source']);
    const lagging = await storefront(desk);
    assert.deepEqual(lagging.live, seed.live);
    assert.equal(lagging.publicationCount, 0);
    await status(desk, 'completed');

    const second = await run(desk);
    assert.notEqual(second.draftId, first.draftId);
    const draft = await review(desk, second);
    assert.equal(draft.source.anchor, 'purchase');
    assert.match(draft.russian, /покупки/);
    assert.equal((await approve(desk, first.draftId)).status, 404);
    assert.equal((await approve(desk, second.draftId, true)).status, 202);
    const list = await events(desk, second.runId);
    const [lost, replay] = attempts(list);
    assert.deepEqual(attempts(list).map(event => [event.attempt, event.mode, event.result.status]), [
      [1, 'publish', 'simulated_response_loss'], [2, 'publish', 'replayed'],
    ]);
    assert.equal(replay.keySuffix, lost.keySuffix);
    assert.equal(replay.result.receipt, lost.result.receipt);
    assert.equal(replay.result.committedAt, lost.result.committedAt);
    const live = await storefront(desk);
    assert.equal(live.publicationCount, 1);
    assert.deepEqual(live.live, { revision: 2, russian: draft.russian, seed: false, receipt: replay.result.receipt });
  });

  await t.test('A8 locally: flag changes mid-review and a failed provider decision after commit never write', async () => {
    const desk = await app.session();
    const first = await run(desk);
    await review(desk, first);
    app.setFlag('off');
    const before = app.traffic.length;
    assert.equal((await approve(desk, first.draftId)).status, 202);
    const draftOnly = await events(desk, first.runId);
    assert.deepEqual(attempts(draftOnly).map(event => [event.mode, event.result.status]), [['lookup', 'draft_only']]);
    assert.deepEqual(app.traffic.slice(before).map(entry => entry.name), ['lookup_receipt']);
    assert.equal((await storefront(desk)).publicationCount, 0);
    await status(desk, 'completed');

    app.setFlag('on');
    const second = await run(desk);
    await review(desk, second);
    app.setCmsBehavior('flag-provider-down-after-commit');
    const start = app.traffic.length;
    assert.equal((await approve(desk, second.draftId, true)).status, 202);
    const list = await events(desk, second.runId);
    const [lost, replay] = attempts(list);
    assert.deepEqual(attempts(list).map(event => [event.attempt, event.mode, event.result.status]), [
      [1, 'publish', 'simulated_response_loss'], [2, 'lookup', 'replayed'],
    ]);
    assert.equal(replay.result.receipt, lost.result.receipt);
    assert.equal(replay.result.committedAt, lost.result.committedAt);
    assert.deepEqual(app.traffic.slice(start).map(entry => entry.name), ['publish_translation', 'lookup_receipt']);
    assert.deepEqual(app.traffic[start].payload, app.traffic[start + 1].payload);
    assert.equal((await storefront(desk)).publicationCount, 1);
    app.setCmsBehavior(undefined);
    app.setFlag('on');
  });

  await t.test('bounded transport failure stages one key for reconciliation and blocks new publications', async () => {
    const desk = await app.session(), outsider = await app.session();
    const first = await run(desk);
    const draft = await review(desk, first);
    const start = app.traffic.length;
    app.setCmsBehavior('unconfirmed');
    assert.equal((await approve(desk, first.draftId)).status, 202);
    const pending = await events(desk, first.runId, 'pending_reconciliation');
    assert.deepEqual(attempts(pending).map(event => [event.attempt, event.mode, event.result.status]), [
      [1, 'publish', 'transport_unconfirmed'], [2, 'publish', 'transport_unconfirmed'], [2, 'lookup', 'pending_reconciliation'],
    ]);
    assert.equal((await storefront(desk)).publicationCount, 0);
    assert.equal((await (await desk.post(paths.runs)).json()).runId, first.runId);
    const fields = { draftId: first.draftId, round: pending.at(-1).round };
    assert.equal((await outsider.post(paths.reconcile, fields)).status, 404);
    app.setCmsBehavior(undefined);
    assert.equal((await desk.post(paths.reconcile, fields)).status, 202);
    const list = await events(desk, first.runId);
    assert.equal(list.at(-1).outcome.status, 'published');
    const calls = app.traffic.slice(start);
    assert.deepEqual(calls.map(call => call.name), ['publish_translation', 'publish_translation', 'lookup_receipt', 'publish_translation']);
    for (const { payload } of calls) assert.deepEqual(payload, calls[0].payload);
    const state = await storefront(desk);
    assert.equal(state.publicationCount, 1);
    assert.equal(state.live.russian, draft.russian);
  });

  await t.test('generation cap is server-side, survives reconnect, and is independent per case', async () => {
    app.setFlag('off');
    const desk = await app.session();
    const draftIds = new Set();
    for (let i = 0; i < 6; i++) {
      const first = await run(desk);
      draftIds.add(first.draftId);
      await review(desk, first);
      assert.equal((await approve(desk, first.draftId)).status, 202);
      assert.equal((await events(desk, first.runId)).at(-1).outcome.status, 'draft_only');
      await status(desk, 'completed');
    }
    assert.equal(draftIds.size, 6);
    const denied = await desk.post(paths.runs);
    assert.equal(denied.status, 429);
    assert.deepEqual(await denied.json(), { error: 'generation_limit' });
    assert.equal((await (await app.session()).post(paths.runs)).status, 201);
    assert.equal((await storefront(desk)).publicationCount, 0);
  });
});
