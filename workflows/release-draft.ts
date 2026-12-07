import { getStepMetadata, getWritable, RetryableError, sleep } from 'workflow';
import { CmsError, lookupReceipt, publish, type Publication, type ReceiptLookup } from '../lib/cms';
import { publishingEnabled } from '../lib/publishing-flag';
import type { CmsOutcome, Draft, GenerationFailureReason, PublishDecision, RunEvent, RunOutcome, TranslationSource } from '../lib/run-contract';
import { classifyGenerationFailure, generateTranslation, type Translation } from '../lib/translation';
import { localTestConfig } from '../lib/workflow-environment';
import { approvalHook, publishingResumeHook, reconciliationHook, roundToken } from './review-hooks';

type ReleaseInput = {
  caseId: string; draftId: string; locale: 'ru'; source: TranslationSource;
  glossary: readonly string[]; approvalToken: string; reconciliationBase: string; resumeBase: string;
};

type GeneratedDraft = Draft & Pick<Translation, 'durationMs' | 'generationId'>;

export async function releaseDraft(input: ReleaseInput): Promise<RunOutcome> {
  'use workflow';
  const { draftId, source } = input;
  await emit({ type: 'generating', draftId, source });
  const generated = await makeDraft(draftId, source, input.locale, input.glossary);
  if ('failure' in generated) return finish({ status: 'generation_failed', reason: generated.failure });
  const { russian, reviewerNote, modelId } = generated;
  const draft: Draft = { draftId, source, locale: input.locale, russian, reviewerNote, modelId };

  let simulateLostResponse: boolean;
  {
    using hook = approvalHook.create({ token: input.approvalToken });
    if (await hook.getConflict()) throw new Error('Approval hook already owned');
    await emit({ type: 'awaiting_review', draft });
    const approval = await Promise.race([hook.then(value => value), sleep('4h').then(() => null)]);
    if (!approval || approval.draftId !== draftId) return finish({ status: 'review_expired' });
    simulateLostResponse = approval.simulateLostResponse;
  }

  // The server-generated UUID is both the draft identity and its single publication key.
  const payload: Publication = { caseId: input.caseId, key: draftId, draftId, revision: source.revision,
    russian, locale: input.locale };
  let possiblyCommitted = false;
  for (let round = 0; ; round++) {
    await emit({ type: 'publishing', draftId });
    let outcome: PublishDecision;
    try {
      outcome = await publishAttempt(payload, round, possiblyCommitted, simulateLostResponse && !possiblyCommitted);
    } catch {
      // A step can fail after the remote CMS committed, including during event writes.
      outcome = await recoverReceipt(payload, round);
    }
    if (outcome.status !== 'publishing_paused' && outcome.status !== 'pending_reconciliation') return finish(outcome);

    const nextRound = round + 1;
    possiblyCommitted = outcome.status === 'pending_reconciliation';
    const actionHook = possiblyCommitted ? reconciliationHook : publishingResumeHook;
    const base = possiblyCommitted ? input.reconciliationBase : input.resumeBase;
    using hook = actionHook.create({ token: roundToken(base, nextRound) });
    if (await hook.getConflict()) throw new Error('Publication hook already owned');
    await emit({ type: outcome.status, draftId, round: nextRound });
    await hook;
  }
}

async function makeDraft(draftId: string, source: TranslationSource, locale: 'ru',
  glossary: readonly string[]): Promise<GeneratedDraft | { failure: GenerationFailureReason }> {
  'use step';
  if (localTestConfig()) {
    const anchor = source.anchor === 'delivery' ? 'доставки' : 'покупки';
    return {
      draftId, source, locale,
      russian: `Не подошло? Верните товар в течение ${source.days} дней с момента ${anchor}. Товары категории ${source.exclusion} возврату не подлежат.`,
      reviewerNote: `The ${source.days}-day window starts on ${source.anchor}. ${source.exclusion} items are excluded.`,
      modelId: 'local-deterministic',
    };
  }
  // A provider failure consumes this admission. Never silently manufacture alternate text.
  try {
    return { draftId, source, locale, ...await generateTranslation(source, glossary) };
  } catch (error) {
    const diagnostic = classifyGenerationFailure(error);
    console.warn('Draft generation failed', diagnostic);
    return { failure: diagnostic.code };
  }
}
makeDraft.maxRetries = 0;

async function writeEvent(event: RunEvent, close = false) {
  const writer = getWritable<RunEvent>().getWriter();
  try {
    await writer.write(event);
    if (close) await writer.close();
  } finally {
    writer.releaseLock();
  }
}

async function emit(event: RunEvent) {
  'use step';
  await writeEvent(event);
}

async function finish(outcome: RunOutcome) {
  'use step';
  await writeEvent({ type: 'finished', outcome }, true);
  return outcome;
}

async function loggedLookup(payload: Publication, round: number, attempt: number, possiblyCommitted: boolean) {
  let receipt: ReceiptLookup;
  try {
    receipt = await lookupReceipt(payload);
  } catch (error) {
    if (!(error instanceof CmsError)) throw error;
    receipt = null;
  }
  const result = receipt ?? (possiblyCommitted
    ? { status: 'pending_reconciliation' as const }
    : { status: 'publishing_paused' as const });
  await writeEvent({ type: 'publish_attempt', round, attempt, keySuffix: payload.key.slice(-8), mode: 'lookup', result });
  return result;
}

async function recoverReceipt(payload: Publication, round: number) {
  'use step';
  return loggedLookup(payload, round, 2, true);
}
recoverReceipt.maxRetries = 0;

async function publishAttempt(payload: Publication, round: number, priorUnconfirmedWrite: boolean,
  simulateLostResponse: boolean): Promise<PublishDecision> {
  'use step';
  const { attempt, maxAttempts } = getStepMetadata();
  // A replayed step invocation can follow an interruption after the CMS received the write.
  const possiblyCommitted = priorUnconfirmedWrite || attempt > 1;
  if (!await publishingEnabled().catch(() => false)) return loggedLookup(payload, round, attempt, possiblyCommitted);

  const keySuffix = payload.key.slice(-8);
  let result: CmsOutcome;
  try {
    result = await publish(payload);
  } catch (error) {
    if (!(error instanceof CmsError)) throw error;
    const status = error.ambiguous ? 'transport_unconfirmed' : 'publish_rejected';
    await writeEvent({ type: 'publish_attempt', round, attempt, keySuffix, mode: 'publish', result: { status } });
    if (error.ambiguous && attempt < maxAttempts) throw new RetryableError('CMS delivery unconfirmed', { retryAfter: 500 });
    if (possiblyCommitted || error.ambiguous) return loggedLookup(payload, round, attempt, true);
    return { status: 'publish_rejected' };
  }

  if (simulateLostResponse && attempt < maxAttempts && result.status === 'published') {
    const { receipt, committedAt } = result;
    await writeEvent({ type: 'publish_attempt', round, attempt, keySuffix, mode: 'publish',
      result: { status: 'simulated_response_loss', receipt, committedAt } });
    throw new RetryableError('Simulated client-side loss after CMS commit', { retryAfter: 500 });
  }
  await writeEvent({ type: 'publish_attempt', round, attempt, keySuffix, mode: 'publish', result });
  return result;
}
publishAttempt.maxRetries = 1;
