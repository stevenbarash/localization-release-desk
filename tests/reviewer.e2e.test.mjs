import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { startCms } from './cms.mjs';
import { startDesk } from './desk.mjs';

const panels = ['English source', 'Russian draft', 'Live storefront'];
const visible = locator => locator.waitFor({ state: 'visible' });
const button = (page, name) => page.getByRole('button', { name, exact: true });
const text = (root, name) => root.getByText(name, { exact: true });
const section = (page, name) => page.getByRole('region', { name, exact: true });
const copy = root => root.locator('p[lang="ru"]');
const code = page => page.getByLabel('Reviewer code', { exact: true });

async function enter(page, app, label = 'Enter review desk') {
  await code(page).fill(app.reviewerCode);
  await code(page).press('Enter');
  await button(page, label).waitFor({ state: 'hidden' });
  await visible(page.getByRole('heading', { name: 'Returns policy', exact: true }));
}

async function layout(page, mobile) {
  const boxes = [];
  for (const title of panels) boxes.push(await section(page, title).boundingBox());
  assert.ok(boxes.every(Boolean), 'all three panels are visible');
  for (let i = 1; i < boxes.length; i++) {
    const before = boxes[i - 1], after = boxes[i];
    if (mobile) assert.ok(before.y + before.height <= after.y && before.x === after.x);
    else assert.ok(before.x + before.width <= after.x + 1 && before.y === after.y);
  }
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'no horizontal page overflow');
}

async function capture(page, filename) {
  const directory = process.env.DESK_E2E_ARTIFACT_DIR;
  if (!directory) return;
  await mkdir(directory, { recursive: true });
  await page.screenshot({ path: join(directory, filename), fullPage: true });
}

async function setupPage(t, browser, mobile = false) {
  const context = await browser.newContext({ viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 1000 },
    isMobile: mobile, hasTouch: mobile, reducedMotion: 'reduce' });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const uncaught = [];
  page.on('pageerror', error => uncaught.push(error.message));
  t.after(() => assert.deepEqual(uncaught, [], 'no uncaught browser errors'));
  return { page, context };
}

function exerciseStreamTransport() {
  // Keep the real endpoint and its events. Advance only the client's elapsed
  // time and end the connection after replay to compress seven idle rotations.
  const eventsPath = '/api/runs/current/events?';
  const fetchEventStream = window.fetch;
  const now = performance.now.bind(performance);
  let elapsed = 0;
  performance.now = () => now() + elapsed;
  window.reviewConnections = 0;
  window.fetch = async (input, options) => {
    const response = await fetchEventStream(input, options);
    if (typeof input !== 'string' || !input.startsWith(eventsPath) || !response.ok || !response.body) return response;
    const reader = response.body.getReader();
    let closed = false;
    let end;
    const body = new ReadableStream({
      start(controller) {
        end = abort => {
          closed = true;
          if (abort) controller.error(new TypeError('Simulated stream transport abort'));
          else controller.close();
          void reader.cancel().catch(() => {});
        };
      },
      async pull(controller) {
        try {
          const { value, done } = await reader.read();
          if (closed) return;
          if (done) { closed = true; controller.close(); }
          else {
            controller.enqueue(value);
            if (window.rotateReviewStream === undefined) {
              window.reviewConnections++;
              window.rotateReviewStream = abort => {
                elapsed += 25_000;
                window.rotateReviewStream = undefined;
                end(abort);
              };
            }
          }
        } catch (error) { if (!closed) controller.error(error); }
      },
      cancel() { closed = true; return reader.cancel(); },
    });
    return new Response(body, { status: response.status, headers: response.headers });
  };
}

test('reviewer desk through a real browser and disposable CMS', { timeout: 60_000 }, async t => {
  const cms = await startCms(t);
  const app = await startDesk(t, cms);
  const browser = await chromium.launch();
  t.after(() => browser.close());

  await t.test('desktop: code entry, stale approval, response loss and reset', async t => {
    const { page } = await setupPage(t, browser);
    await page.goto(app.url);
    await visible(code(page));
    await capture(page, 'login.png');
    await code(page).fill('not-the-reviewer-code');
    await code(page).press('Enter');
    await visible(page.getByRole('alert').getByText(/reviewer code did not match/i));
    assert.equal(await code(page).inputValue(), '');
    await enter(page, app);
    await layout(page, false);

    const draft = section(page, 'Russian draft');
    const live = section(page, 'Live storefront');
    const activity = section(page, 'Release activity');
    const seed = await copy(live).innerText();
    await button(page, 'Generate Russian draft').click();
    await visible(button(page, 'Approve Russian draft'));
    const draftCopy = await copy(draft).innerText();
    assert.match(draftCopy, /14 дней с момента доставки.+Final Sale/);
    await visible(draft.getByText(/window starts on delivery/));
    await page.reload();
    await visible(button(page, 'Approve Russian draft'));
    assert.equal(await copy(draft).innerText(), draftCopy);
    await draft.getByText('English source snapshot · revision 1', { exact: true }).click();
    await visible(draft.getByText(/within 14 days of delivery/));

    await button(page, 'Simulate CMS edit').click();
    await visible(text(draft, 'of purchase'));
    await visible(text(draft, 'of delivery'));
    await button(page, 'Approve Russian draft').click();
    await visible(text(draft, 'Stale source'));
    await visible(text(activity, 'Event stream closed'));
    assert.equal(await copy(live).innerText(), seed);
    await visible(live.getByText(/Live Russian uses revision 1\. English is now revision 2/));
    await visible(text(live, '0'));
    assert.equal(await activity.getByRole('listitem').count(), 1);
    await capture(page, 'desktop-stale.png');

    await button(page, 'Generate fresh draft').click();
    await visible(draft.getByText(/window starts on purchase/));
    const exactDraft = await copy(draft).innerText();
    assert.match(exactDraft, /14 дней с момента покупки.+Final Sale/);
    await page.getByRole('checkbox', { name: 'Simulate lost publish response' }).check();
    await button(page, 'Approve Russian draft').click();
    await visible(text(activity, 'Committed · response lost'));
    await visible(text(activity, 'Receipt recovered'));
    await visible(text(live, '1'));
    assert.equal(await copy(live).innerText(), exactDraft);
    const rows = activity.getByRole('listitem');
    assert.equal(await rows.count(), 2);
    const id = await rows.nth(0).locator('.receipt code').innerText();
    assert.match(id, /^[0-9a-f-]{36}$/);
    assert.equal(await rows.nth(1).locator('.receipt code').innerText(), id);
    assert.equal(await rows.nth(0).locator('time').getAttribute('datetime'), await rows.nth(1).locator('time').getAttribute('datetime'));
    assert.equal(await rows.nth(0).locator('.key-suffix code').innerText(), await rows.nth(1).locator('.key-suffix code').innerText());

    await button(page, 'Refresh case').click();
    await visible(text(activity, 'Event stream closed'));
    assert.equal(await rows.count(), 2);
    await page.reload();
    await visible(text(live, id));
    await visible(text(activity, 'Receipt recovered'));
    await capture(page, 'desktop-published.png');
    assert.equal(await page.evaluate(() => localStorage.length + sessionStorage.length), 0);
    assert.equal(await page.evaluate(() => document.cookie), '');

    await button(page, 'Start new case').click();
    assert.equal(await code(page).inputValue(), '');
    assert.equal(await code(page).evaluate(el => el === document.activeElement), true);
    await enter(page, app, 'Open new case');
    await visible(text(live, 'Previously approved seed'));
    await visible(text(live, '0'));
    await visible(button(page, 'Generate Russian draft'));
    assert.equal(await rows.count(), 0);
  });

  await t.test('mobile: ordered panels, isolated case and reconciliation', async t => {
    const { page } = await setupPage(t, browser, true);
    await page.goto(app.url);
    await visible(page.getByRole('heading', { name: 'Reviewer access' }));
    await enter(page, app);
    await layout(page, true);
    const draft = section(page, 'Russian draft');
    const live = section(page, 'Live storefront');
    await visible(text(live, '0'));
    app.setCmsBehavior('unconfirmed');
    t.after(() => app.setCmsBehavior(undefined));
    await button(page, 'Generate Russian draft').click();
    await button(page, 'Approve Russian draft').click();
    await visible(button(page, 'Reconcile publication'));
    await visible(text(live, '0'));
    await page.reload();
    await visible(button(page, 'Reconcile publication'));
    app.setCmsBehavior(undefined);
    await button(page, 'Reconcile publication').click();
    await visible(text(draft, 'Published'));
    await visible(text(live, '1'));
    await layout(page, true);
    await capture(page, 'mobile-published.png');
  });

  await t.test('paused publishing survives reload and resumes the same approved draft on demand', async t => {
    app.setFlag('off');
    t.after(() => app.setFlag('on'));
    const { page } = await setupPage(t, browser);
    await page.goto(app.url);
    await enter(page, app);
    const draft = section(page, 'Russian draft');
    const live = section(page, 'Live storefront');
    const activity = section(page, 'Release activity');
    const resume = button(page, 'Resume publishing');
    const runs = '/api/runs/current';
    const currentUrl = app.url + runs;
    const pausedLookup = text(activity, 'Publishing paused · no write attempted');
    const start = app.traffic.length;
    await button(page, 'Generate Russian draft').click();
    await visible(button(page, 'Approve Russian draft'));
    const { runId, draftId } = await (await page.request.get(currentUrl)).json();
    const approvedText = await copy(draft).innerText();
    const seed = await copy(live).innerText();
    await button(page, 'Approve Russian draft').click();
    await visible(resume);
    await visible(text(draft, 'Approved · publishing paused'));
    await visible(pausedLookup);
    assert.equal(await button(page, 'Approve Russian draft').count(), 0);
    assert.equal(await button(page, 'Reconcile publication').count(), 0);
    assert.equal(await button(page, 'Generate fresh draft').count(), 0);
    assert.deepEqual(app.traffic.slice(start).map(entry => entry.name), ['lookup_receipt']);
    assert.equal(await copy(live).innerText(), seed);
    await capture(page, 'desktop-publishing-paused.png');

    async function clickResume(round) {
      const [response] = await Promise.all([
        page.waitForResponse(response => new URL(response.url()).pathname === `${runs}/resume`),
        resume.click(),
      ]);
      assert.equal(response.request().method(), 'POST');
      assert.deepEqual(response.request().postDataJSON(), { draftId, round });
      assert.equal(response.status(), 202);
    }

    await clickResume(1);
    await visible(pausedLookup.nth(1));
    await visible(resume);
    app.setFlag('on');
    await page.reload();
    await visible(pausedLookup.nth(1));
    await visible(resume);
    await visible(text(draft, 'Approved · publishing paused'));
    await visible(text(live, '0'));
    assert.equal(await copy(live).innerText(), seed);
    assert.deepEqual(app.traffic.slice(start).map(entry => entry.name), ['lookup_receipt', 'lookup_receipt']);

    await clickResume(2);
    await visible(text(draft, 'Published'));
    await visible(text(live, '1'));
    assert.equal(await copy(live).innerText(), approvedText);
    const [{ payload }, , write] = app.traffic.slice(start);
    assert.deepEqual(app.traffic.slice(start).map(entry => entry.name), ['lookup_receipt', 'lookup_receipt', 'publish_translation']);
    assert.deepEqual(write.payload, payload);
    assert.equal(write.payload.p_draft, draftId);
    assert.equal(write.payload.p_russian, approvedText);
    assert.equal((await (await page.request.get(currentUrl)).json()).runId, runId);
  });

  await t.test('quiet streams rotate beyond three minutes and rebind across tabs', async t => {
    const { page, context } = await setupPage(t, browser);
    await page.addInitScript(exerciseStreamTransport);
    await page.goto(app.url);
    await enter(page, app);
    await button(page, 'Generate Russian draft').click();
    await visible(button(page, 'Approve Russian draft'));
    for (let connection = 1; connection <= 9; connection++) {
      await page.waitForFunction(count => window.reviewConnections === count && window.rotateReviewStream, connection);
      if (connection < 9) await page.evaluate(abort => window.rotateReviewStream(abort), connection % 2 === 0);
    }
    await button(page, 'Simulate CMS edit').click();
    await visible(text(section(page, 'English source'), 'EN · Revision 2'));

    const newTab = await context.newPage();
    await newTab.goto(app.url);
    await button(newTab, 'Start new case').click();
    await enter(newTab, app, 'Open new case');
    await page.evaluate(() => window.rotateReviewStream());
    await visible(text(section(page, 'English source'), 'EN · Revision 1'));
    await visible(button(page, 'Generate Russian draft'));
    assert.equal(await button(page, 'Approve Russian draft').count(), 0, 'old draft is not retained after rebinding');
  });
});

test('unauthenticated Gateway shows a safe diagnostic and leaves the storefront unchanged', { timeout: 25_000 }, async t => {
  const app = await startDesk(t, await startCms(t), { deterministicDrafts: false });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const { page } = await setupPage(t, browser);
  await page.goto(app.url);
  await enter(page, app);
  const events = page.waitForResponse(response => new URL(response.url()).pathname === '/api/runs/current/events' && response.ok());
  await button(page, 'Generate Russian draft').click();
  const response = await page.request.get((await events).url());
  assert.equal(response.status(), 200);
  const history = (await response.text()).trimEnd().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(history.map(event => event.type), ['generating', 'finished']);
  assert.deepEqual(history.at(-1).outcome, { status: 'generation_failed', reason: 'authentication' });
  await visible(button(page, 'Retry draft generation'));
  await page.reload();
  await visible(section(page, 'Russian draft').getByText(/ask the desk operator to check AI Gateway access/i));
  await visible(section(page, 'Russian draft').getByRole('status').getByText(/the storefront did not change/i));
  assert.equal(await button(page, 'Approve Russian draft').count(), 0);
  await visible(text(section(page, 'Live storefront'), 'Previously approved seed'));
  await visible(text(section(page, 'Live storefront'), '0'));
  await capture(page, 'desktop-generation-error.png');
});
