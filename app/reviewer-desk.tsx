'use client';

import { type FormEvent, type ReactNode, useEffect, useRef, useState } from 'react';
import type { GenerationFailureReason, RunEvent, TranslationSource } from '../lib/run-contract';
import { type CaseState, type Desk, useDesk } from './use-desk';
type Attempt = Extract<RunEvent, { type: 'publish_attempt' }>;
type Tone = 'quiet' | 'active' | 'good' | 'warn' | 'bad';

const outcomes: Record<Attempt['result']['status'] | 'generation_failed' | 'review_expired', [string, Tone]> = {
  published: ['Published', 'good'],
  replayed: ['Receipt recovered', 'good'],
  stale_source: ['Stale source', 'bad'],
  key_reuse: ['Publication conflict', 'bad'],
  draft_only: ['Draft only', 'warn'],
  publish_rejected: ['Publication rejected', 'bad'],
  generation_failed: ['Draft generation failed', 'bad'],
  review_expired: ['Review expired', 'warn'],
  simulated_response_loss: ['Committed · response lost', 'warn'],
  transport_unconfirmed: ['Delivery unconfirmed', 'warn'],
  pending_reconciliation: ['Publication unconfirmed', 'warn'],
  publishing_paused: ['Publishing paused · no write attempted', 'warn'],
};

const explanations = {
  published: 'The CMS committed the approved copy to the storefront.',
  replayed: 'The CMS returned the original receipt. It did not publish a second copy.',
  stale_source: 'The CMS refused the approval. Generate a draft from the latest English revision and review it again.',
  key_reuse: 'The CMS refused a conflicting payload. Refresh to confirm what is live before continuing.',
  draft_only: 'Publishing was disabled or could not be verified. The storefront did not change.',
  publish_rejected: 'The CMS rejected the write. Refresh to check the storefront before trying again.',
  review_expired: 'The review window expired. Generate a new draft to continue.',
};

const generationHelp: Record<GenerationFailureReason, string> = {
  authentication: 'The translation request could not authenticate. Ask the desk operator to check AI Gateway access before retrying.',
  quota_or_credits: 'AI Gateway reported a usage limit or payment requirement. Ask the desk operator to check credits or limits before retrying.',
  model_unavailable: 'The translation model is not configured or could not be used. Ask the desk operator to check the model ID and access.',
  incomplete_output: 'The translation service stopped before returning a complete draft. Retry draft generation. If it keeps happening, contact the desk operator.',
  invalid_output: 'The translation service did not return a usable Russian draft and reviewer note. Retry draft generation. If it keeps happening, contact the desk operator.',
  transient_provider: 'The translation service could not complete the request. Wait a moment, then retry generation.',
  unknown: 'The reason could not be verified. Ask the desk operator to check the server logs before retrying.',
};

const streamLabels = {
  connecting: 'Connecting to run', connected: 'Receiving events', reconnecting: 'Reconnecting to run',
  closed: 'Event stream closed', paused: 'Connection paused · refresh to retry',
};

function Chip({ tone = 'quiet', children }: { tone?: Tone; children: ReactNode }) {
  return <span className={`chip ${tone}`}>{children}</span>;
}

function Copy({ children, lang }: { children: string; lang?: 'ru' }) {
  return <p className="policy-copy" lang={lang}>{children}</p>;
}

function Panel({ id, step, title, meta, children }: {
  id: string; step: string; title: string; meta: ReactNode; children: ReactNode;
}) {
  return <section aria-labelledby={id} className={`panel ${id}`}>
    <div className="panel-top"><span className="step" aria-hidden="true">{step}</span>{meta}</div>
    <h2 id={id}>{title}</h2>
    {children}
  </section>;
}

function AccessForm({ busy, reset = false, onSubmit, onCancel }: {
  busy: boolean; reset?: boolean; onSubmit: (code: string) => Promise<void>; onCancel?: () => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const id = reset ? 'reset-code' : 'reviewer-code';
  useEffect(() => { if (reset) input.current?.focus(); }, [reset]);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const code = String(new FormData(form).get('code'));
    form.reset();
    await onSubmit(code);
    input.current?.focus();
  }
  return <form className="access-form" onSubmit={submit} autoComplete="off" aria-busy={busy}>
    <label htmlFor={id}>Reviewer code</label>
    <input ref={input}
      id={id} name="code" type="password" autoComplete="off" autoCapitalize="none" spellCheck={false} required disabled={busy} />
    <div className="button-row">
      <button className="button primary" type="submit" disabled={busy}>{busy ? 'Opening case…' : reset ? 'Open new case' : 'Enter review desk'}</button>
      {onCancel && <button className="button secondary" type="button" disabled={busy} onClick={onCancel}>Cancel</button>}
    </div>
  </form>;
}

function PhraseChange({ from, to }: { from: TranslationSource; to: TranslationSource }) {
  return <div className="diff">
    <h3>Changed phrase</h3>
    <dl>
      <div><dt>Revision {from.revision}</dt><dd><del>of {from.anchor}</del></dd></div>
      <div><dt>Revision {to.revision}</dt><dd><ins>of {to.anchor}</ins></dd></div>
    </dl>
    <p>The {to.days}-day window and the {to.exclusion} exclusion are unchanged.</p>
  </div>;
}

function ReceiptDetails({ receipt, committedAt }: { receipt: string; committedAt: string }) {
  return <dl className="receipt">
    <div><dt>Receipt ID</dt><dd><code>{receipt}</code></dd></div>
    <div><dt>Committed at</dt><dd><time dateTime={committedAt}>{committedAt}</time></dd></div>
  </dl>;
}

function Activity({ desk }: { desk: Desk }) {
  const { run, events, stream } = desk;
  const attempts = events.filter((event): event is Attempt => event.type === 'publish_attempt');
  return <section className="activity" aria-labelledby="activity-heading">
    <div className="activity-header">
      <div><h2 id="activity-heading">Release activity</h2><p>Publication attempts for the current draft.</p></div>
      {run && <Chip tone={stream === 'reconnecting' || stream === 'paused' ? 'warn' : 'quiet'}>{streamLabels[stream]}</Chip>}
    </div>
    {attempts.length > 0 ? <ol className="attempts" aria-label="Publication attempts">
      {attempts.map(({ round, attempt, keySuffix, mode, result }, index) => {
        const [status, tone] = outcomes[result.status];
        return <li key={index}>
          <div className="attempt-heading">
            <h3>{round > 0 && `Round ${round} · `}{mode === 'publish' ? `Publish attempt ${attempt}` : `Receipt lookup · attempt ${attempt}`}</h3>
            <Chip tone={tone}>{status}</Chip>
          </div>
          <p className="key-suffix">Publication key ending in <code>{keySuffix}</code></p>
          {result.status === 'simulated_response_loss' && <p>The CMS committed the write. The app discarded the successful response and will retry with the same key.</p>}
          {result.status === 'stale_source' && <p>The CMS is on English revision {result.revision}. No receipt was created.</p>}
          {'receipt' in result && <ReceiptDetails receipt={result.receipt} committedAt={result.committedAt} />}
        </li>;
      })}
    </ol> : <p className="empty-activity">No publication attempts yet. Approving a draft records the CMS decision here.</p>}
  </section>;
}

function Review({ desk, source, reset }: { desk: Desk; source: TranslationSource; reset: boolean }) {
  const { run, events, ack, busy, refreshing, caseError, act } = desk;
  const [fault, setFault] = useState(false);
  const draftEvent = events.find(event => event.type === 'awaiting_review');
  const initial = events.find(event => event.type === 'generating');
  const pinned = draftEvent?.draft.source ?? initial?.source;
  const phase = events.findLast(event => event.type !== 'publish_attempt');
  const draft = draftEvent?.draft;
  const outcome = phase?.type === 'finished' ? phase.outcome : run?.outcome;
  const generationFailed = outcome?.status === 'generation_failed';
  const changed = pinned && pinned.revision !== source.revision;
  const approvalKey = run && `approve:${run.draftId}`;
  const reconcileKey = run && phase?.type === 'pending_reconciliation' && `reconcile:${run.draftId}:${phase.round}`;
  const resumeKey = phase?.type === 'publishing_paused' ? `resume:${phase.draftId}:${phase.round}` : null;
  const locked = Boolean(busy || refreshing || reset);
  const unavailable = run?.status === 'failed' || run?.status === 'cancelled';
  const active = run && run.status !== 'completed' && !unavailable;
  const canReview = active && draft && phase?.type === 'awaiting_review' && approvalKey !== ack;
  const canReconcile = active && phase?.type === 'pending_reconciliation' && reconcileKey !== ack;
  const canResume = active && phase?.type === 'publishing_paused' && resumeKey !== ack;
  const submitting = active && ((phase?.type === 'awaiting_review' && approvalKey === ack) ||
    (phase?.type === 'pending_reconciliation' && reconcileKey === ack) ||
    (phase?.type === 'publishing_paused' && resumeKey === ack));
  const [label, tone]: [string, Tone] = outcome ? outcomes[outcome.status] : unavailable ? ['Run interrupted', 'bad'] : submitting ? ['Request received', 'active'] :
    phase?.type === 'publishing' ? ['Publishing', 'active'] : phase?.type === 'publishing_paused' ? ['Approved · publishing paused', 'warn'] :
    phase?.type === 'pending_reconciliation' ? outcomes.pending_reconciliation :
    canReview ? ['Awaiting review', changed ? 'warn' : 'active'] : run ? ['Preparing draft', 'active'] : ['No draft', 'quiet'];

  return <Panel id="russian-draft" step="02" title="Russian draft" meta={<Chip>RU · {pinned ? `Revision ${pinned.revision}` : 'Review'}</Chip>}>
    <div className="review-status" role="status">
      <Chip tone={tone}>{label}</Chip>
      {generationFailed && <p className="panel-description">{generationHelp[outcome.reason] ?? generationHelp.unknown} The storefront did not change.</p>}
    </div>
    {draft ? <>
      <Copy lang="ru">{draft.russian}</Copy>
      <div className="review-note"><h3>Reviewer note</h3><p>{draft.reviewerNote}</p></div>
    </> : !generationFailed && <p className="panel-description">{active ? 'Waiting for the translation and reviewer note.' : 'Generate a Russian draft from the current English revision. Nothing goes live until you approve it.'}</p>}
    {pinned && <details className="snapshot"><summary>English source snapshot · revision {pinned.revision}</summary><p>{pinned.english}</p></details>}
    {changed && <PhraseChange from={pinned} to={source} />}
    {outcome && !generationFailed && <p className="panel-description">{explanations[outcome.status]}</p>}
    {unavailable && <p className="panel-description">The run ended unexpectedly. Refresh to check the live copy and any recorded receipt. Do not assume publication failed.</p>}
    {canReview && <div className="review-controls">
      {changed && <p id="stale-help">This draft uses an older revision. You can submit it to see the CMS block the stale approval.</p>}
      <button className="button primary" type="button" disabled={locked || Boolean(caseError) || desk.stream === 'paused'}
        aria-describedby={changed ? 'stale-help' : undefined}
        onClick={() => void act('approve', { draftId: draft.draftId, simulateLostResponse: fault }, approvalKey ?? undefined)}>
        {busy === 'approve' ? 'Approving…' : 'Approve Russian draft'}
      </button>
      <label className="fault">
        <input type="checkbox" checked={fault} onChange={event => setFault(event.currentTarget.checked)} disabled={locked} aria-describedby="fault-help" />
        <span>Simulate lost publish response</span>
      </label>
      <p className="fault-help" id="fault-help">Optional: drop the first success response after the CMS commits. The workflow retries without a second approval.</p>
    </div>}
    {canResume && <div className="review-controls">
      <p>Publishing paused before any write was attempted. Resume with the same approved draft. If the English source changed, the CMS will reject this draft and require a fresh review.</p>
      <button className="button primary" type="button" disabled={locked || Boolean(caseError) || desk.stream === 'paused'}
        onClick={() => void act('resume', { draftId: phase.draftId, round: phase.round }, resumeKey ?? undefined)}>
        {busy === 'resume' ? 'Resuming publishing…' : 'Resume publishing'}
      </button>
    </div>}
    {canReconcile && <div className="review-controls">
      <p>Publication could not be confirmed. Reconcile this draft using its original key; a new write still requires publishing to be enabled.</p>
      <button className="button primary" type="button" disabled={locked || desk.stream === 'paused'}
        onClick={() => void act('reconcile', { draftId: run.draftId, round: phase.round }, reconcileKey || undefined)}>
        {busy === 'reconcile' ? 'Reconciling…' : 'Reconcile publication'}
      </button>
    </div>}
    {(!run || run.status === 'completed') && <div className="review-controls">
      <button className="button primary" type="button" disabled={locked || Boolean(caseError)} onClick={() => void act('runs')}>
        {busy === 'runs' ? 'Requesting draft…' : generationFailed ? 'Retry draft generation' : run ? 'Generate fresh draft' : 'Generate Russian draft'}
      </button>
    </div>}
  </Panel>;
}

function LivePanel({ source, live, publicationCount }: CaseState) {
  return <Panel id="live-storefront" step="03" title="Live storefront" meta={<Chip tone="good">RU · Revision {live.revision}</Chip>}>
    <div className="live-label">{live.seed ? 'Previously approved seed' : 'Published copy'}</div>
    <Copy lang="ru">{live.russian}</Copy>
    {live.revision !== source.revision ? <p className="lag">Live Russian uses revision {live.revision}. English is now revision {source.revision}. The previous copy stays live until its replacement is published.</p> :
      <p className="panel-description">Live Russian is aligned with English revision {source.revision}.</p>}
    <dl className="ledger">
      <div><dt>CMS receipts</dt><dd>{publicationCount}</dd></div>
      {live.receipt && <div><dt>Live receipt ID</dt><dd><code>{live.receipt}</code></dd></div>}
    </dl>
    <p className="ledger-note">Seed copy is not counted as a new publication.</p>
  </Panel>;
}

export function ReviewerDesk() {
  const desk = useDesk();
  const { caseState, caseError, run, ready, refreshing, busy, error, refresh, act } = desk;
  const [reset, setReset] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const resetButton = useRef<HTMLButtonElement>(null);

  async function start(code: string) {
    if (await act('session', { code })) {
      setReset(false);
      requestAnimationFrame(() => heading.current?.focus());
    }
  }

  return <>
    <header className="bar">
      <div className="bar-inner">
        <div className="wordmark"><span className="mark" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"><path d="M5 7h10m-3-3 3 3-3 3M19 17H9m3-3-3 3 3 3"/></svg></span>Localization Release Desk</div>
        <span className="demo">Synthetic case</span>
      </div>
    </header>
    <main className={caseState ? 'desk-content' : 'access-content'} id="main-content">
      {caseState ? <>
        <div className="introduction">
          <div><h1 ref={heading} tabIndex={-1}>Returns policy</h1><p>Compare the English source, the Russian draft, and the copy shoppers see.</p></div>
          <div className="button-row desk-actions">
            <button className="button secondary" type="button" disabled={Boolean(busy) || refreshing} onClick={() => void refresh()}>{refreshing ? 'Refreshing…' : 'Refresh case'}</button>
            <button className="button secondary" type="button" ref={resetButton} disabled={Boolean(busy) || refreshing || reset}
              aria-expanded={reset} aria-controls={reset ? 'new-case' : undefined} onClick={() => setReset(true)}>Start new case</button>
          </div>
        </div>
        {reset && <section className="reset" id="new-case" aria-labelledby="reset-title">
          <h2 id="reset-title">Start a fresh case</h2><p>This browser will switch to a new case with revision 1 and no new publications. Re-enter the reviewer code to continue.</p>
          <AccessForm reset busy={busy === 'session'} onSubmit={start} onCancel={() => { setReset(false); requestAnimationFrame(() => resetButton.current?.focus()); }} />
        </section>}
        {(error || caseError) && <div className="notice" role="alert">{error || caseError}{caseError && ' Any displayed CMS copy is from the last successful read.'}</div>}
        <div className="panels">
          <Panel id="english-source" step="01" title="English source" meta={<Chip>EN · Revision {caseState.source.revision}</Chip>}>
            <Copy>{caseState.source.english}</Copy>
            <dl className="source-facts">
              <div><dt>Return window</dt><dd>{caseState.source.days} days from {caseState.source.anchor}</dd></div>
              <div><dt>Exclusion</dt><dd>{caseState.source.exclusion}</dd></div>
            </dl>
            {caseState.source.anchor === 'delivery' ? <div className="review-controls">
              <button className="button secondary" type="button" disabled={Boolean(busy) || refreshing || reset || Boolean(caseError)} onClick={() => void act('source')}>
                {busy === 'source' ? 'Applying CMS edit…' : 'Simulate CMS edit'}
              </button>
              <p>Changes the timing from delivery to purchase. Existing drafts are not rewritten.</p>
            </div> : <p className="panel-description">CMS correction applied: the window now starts at purchase.</p>}
          </Panel>
          <Review key={run?.draftId ?? caseState.id} desk={desk} source={caseState.source} reset={reset} />
          <LivePanel {...caseState} />
        </div>
        <Activity desk={desk} />
      </> : <div className="access">
        <div className="access-intro"><h1 ref={heading} tabIndex={-1}>Review Russian returns copy.</h1>
          <p>One policy change tests two things: whether the CMS blocks an outdated translation and whether a retry returns the same publication receipt.</p>
          <dl className="access-context"><div><dt>Source</dt><dd>English returns policy</dd></div><div><dt>Destination</dt><dd>Russian storefront</dd></div></dl>
        </div>
        <section className="access-panel" aria-labelledby="access-heading">
          <h2 id="access-heading">Reviewer access</h2>
          {ready ? <>
            <p>Enter your reviewer code to start a private case. Refreshing the page keeps your case open.</p>
            {(error || caseError) && <div role="alert" className="notice">{error || caseError}</div>}
            {caseError ? <button className="button secondary" type="button" disabled={refreshing} onClick={() => void refresh()}>{refreshing ? 'Retrying…' : 'Retry loading case'}</button> :
              <AccessForm busy={busy === 'session'} onSubmit={start} />}
          </> : <p role="status">Checking for an existing case…</p>}
        </section>
      </div>}
    </main>
    <footer className="footer"><div>Synthetic returns policy · English to Russian</div></footer>
  </>;
}
