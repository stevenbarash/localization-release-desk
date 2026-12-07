import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { startCms } from './cms.mjs';
import { startDesk } from './desk.mjs';

const paths = { runs: '/api/runs', current: '/api/runs/current', events: '/api/runs/current/events',
  approve: '/api/runs/current/approve', resume: '/api/runs/current/resume', reconcile: '/api/runs/current/reconcile',
  source: '/api/source', state: '/api/case' };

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
      if (typeof until === 'function' ? until(event) : event.type === until) return list;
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
const waitForRound = async (desk, { runId, draftId }, type, round) => {
  const list = await events(desk, runId, event => event.type === type && event.round === round);
  assert.deepEqual(list.at(-1), { type, draftId, round });
  return list;
};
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

  await t.test('an approved draft pauses durably until an explicit same-case, same-round resume', async () => {
    const desk = await app.session(), outsider = await app.session();
    const binding = await run(desk);
    const draft = await review(desk, binding);
    const seed = await storefront(desk);
    app.setFlag('off');
    const start = app.traffic.length;
    assert.equal((await approve(desk, draft.draftId, true)).status, 202);
    const first = await waitForRound(desk, binding, 'publishing_paused', 1);
    assert.deepEqual(attempts(first).map(event => [event.mode, event.result.status]), [['lookup', 'publishing_paused']]);
    const roundOne = { draftId: draft.draftId, round: 1 };
    const roundTwo = { draftId: draft.draftId, round: 2 };
    assert.equal((await outsider.post(paths.resume, roundOne)).status, 404);
    assert.equal((await desk.post(paths.resume, { ...roundOne, draftId: crypto.randomUUID() })).status, 404);
    assert.equal((await desk.post(paths.resume, roundOne, 'https://other.invalid')).status, 403);
    assert.equal((await desk.post(paths.resume, { ...roundOne, russian: 'not reviewed' })).status, 400);
    assert.equal((await desk.post(paths.resume, { ...roundOne, simulateLostResponse: false })).status, 400);
    assert.equal((await desk.post(paths.resume, roundTwo)).status, 200);
    assert.equal((await desk.post(paths.reconcile, roundOne)).status, 200);
    assert.equal((await approve(desk, draft.draftId)).status, 200);
    assert.equal((await (await desk.post(paths.runs)).json()).runId, binding.runId);
    assert.deepEqual(app.traffic.slice(start).map(call => call.name), ['lookup_receipt']);

    const disabledResume = await desk.post(paths.resume, roundOne);
    assert.equal(disabledResume.status, 202);
    assert.deepEqual(await disabledResume.json(), { ...binding, status: 'resume_requested' });
    const stillPaused = await waitForRound(desk, binding, 'publishing_paused', 2);
    assert.deepEqual(attempts(stillPaused).map(event => [event.round, event.mode, event.result.status]), [
      [0, 'lookup', 'publishing_paused'], [1, 'lookup', 'publishing_paused'],
    ]);
    assert.equal((await desk.post(paths.resume, roundOne)).status, 200);
    assert.deepEqual(await storefront(desk), seed);
    app.setFlag('on');
    await app.restart();
    assert.equal((await status(desk, 'running')).runId, binding.runId);
    assert.deepEqual(await waitForRound(desk, binding, 'publishing_paused', 2), stillPaused);
    assert.deepEqual(app.traffic.slice(start).map(call => call.name), ['lookup_receipt', 'lookup_receipt']);
    assert.deepEqual(await storefront(desk), seed);

    const resumes = await Promise.all([desk.post(paths.resume, roundTwo), desk.post(paths.resume, roundTwo)]);
    assert.ok(resumes.some(res => res.status === 202));
    assert.ok(resumes.every(res => res.status === 200 || res.status === 202));
    const list = await events(desk, binding.runId);
    assert.deepEqual(list.filter(event => event.type === 'awaiting_review').map(event => event.draft), [draft]);
    assert.equal(list.filter(event => event.type === 'generating').length, 1);
    const trail = attempts(list);
    assert.deepEqual(trail.map(event => [event.round, event.attempt, event.mode, event.result.status]), [
      [0, 1, 'lookup', 'publishing_paused'], [1, 1, 'lookup', 'publishing_paused'],
      [2, 1, 'publish', 'simulated_response_loss'], [2, 2, 'publish', 'replayed'],
    ]);
    const { receipt, committedAt } = trail[2].result;
    assert.deepEqual(list.at(-1).outcome, { status: 'replayed', receipt, committedAt });
    const calls = app.traffic.slice(start);
    assert.deepEqual(calls.map(call => call.name), ['lookup_receipt', 'lookup_receipt', 'publish_translation', 'publish_translation']);
    for (const { payload } of calls) assert.deepEqual(payload, {
      p_case: desk.caseId, p_key: draft.draftId, p_draft: draft.draftId,
      p_revision: draft.source.revision, p_locale: draft.locale, p_russian: draft.russian,
    });
    const live = await storefront(desk);
    assert.equal(live.publicationCount, 1);
    assert.equal(live.live.receipt, receipt);
    assert.equal(live.live.russian, draft.russian);
  });

  await t.test('a source edit during a fail-closed pause requires a fresh draft and approval', async () => {
    const desk = await app.session();
    const seed = await storefront(desk);
    const binding = await run(desk);
    await review(desk, binding);
    app.setFlag('provider-error');
    const start = app.traffic.length;
    assert.equal((await approve(desk, binding.draftId)).status, 202);
    await waitForRound(desk, binding, 'publishing_paused', 1);
    assert.equal((await desk.post(paths.source)).status, 200);
    assert.deepEqual(app.traffic.slice(start).map(call => call.name), ['lookup_receipt']);
    app.setFlag('on');
    const resume = await desk.post(paths.resume, { draftId: binding.draftId, round: 1 });
    assert.equal(resume.status, 202);
    assert.deepEqual((await events(desk, binding.runId)).at(-1).outcome, { status: 'stale_source', revision: 2 });
    assert.deepEqual(app.traffic.slice(start).map(call => call.name), ['lookup_receipt', 'publish_translation']);
    const stale = await storefront(desk);
    assert.deepEqual(stale.live, seed.live);
    assert.equal(stale.publicationCount, 0);
    await status(desk, 'completed');

    const fresh = await run(desk);
    const draft = await review(desk, fresh);
    assert.notEqual(fresh.draftId, binding.draftId);
    assert.equal(draft.source.anchor, 'purchase');
    assert.equal((await desk.post(paths.resume, { draftId: binding.draftId, round: 1 })).status, 404);
    assert.equal((await storefront(desk)).publicationCount, 0);
    assert.equal((await approve(desk, fresh.draftId)).status, 202);
    assert.equal((await events(desk, fresh.runId)).at(-1).outcome.status, 'published');
  });

  await t.test('a failed flag decision after commit recovers the receipt without another write', async () => {
    const desk = await app.session();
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
    assert.equal((await desk.post(paths.resume, fields)).status, 200);
    app.setCmsBehavior(undefined);
    app.setFlag('off');
    assert.equal((await desk.post(paths.reconcile, fields)).status, 202);
    const stillPending = await waitForRound(desk, first, 'pending_reconciliation', 2);
    assert.deepEqual(attempts(stillPending).slice(-1).map(event => [event.round, event.mode, event.result.status]),
      [[1, 'lookup', 'pending_reconciliation']]);
    app.setFlag('on');
    assert.equal((await desk.post(paths.reconcile, { ...fields, round: 2 })).status, 202);
    const list = await events(desk, first.runId);
    assert.equal(list.at(-1).outcome.status, 'published');
    const calls = app.traffic.slice(start);
    assert.deepEqual(calls.map(call => call.name), [
      'publish_translation', 'publish_translation', 'lookup_receipt', 'lookup_receipt', 'publish_translation',
    ]);
    for (const { payload } of calls) assert.deepEqual(payload, calls[0].payload);
    const state = await storefront(desk);
    assert.equal(state.publicationCount, 1);
    assert.equal(state.live.russian, draft.russian);
  });

  await t.test('generation cap is server-side, survives reconnect, and is independent per case', async () => {
    const desk = await app.session();
    const draftIds = new Set();
    for (let i = 0; i < 6; i++) {
      const first = await run(desk);
      draftIds.add(first.draftId);
      await review(desk, first);
      assert.equal((await approve(desk, first.draftId)).status, 202);
      assert.equal((await events(desk, first.runId)).at(-1).outcome.status, 'published');
      await status(desk, 'completed');
    }
    assert.equal(draftIds.size, 6);
    const denied = await desk.post(paths.runs);
    assert.equal(denied.status, 429);
    assert.deepEqual(await denied.json(), { error: 'generation_limit' });
    assert.equal((await (await app.session()).post(paths.runs)).status, 201);
    assert.equal((await storefront(desk)).publicationCount, 6);
  });
});
