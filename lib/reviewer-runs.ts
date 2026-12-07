import 'server-only';
import { createHmac } from 'node:crypto';
import { getHookByToken, getRun, start, type Run } from 'workflow/api';
import { HookConflictError, HookNotFoundError } from 'workflow/errors';
import { currentDraft, reserveDraft, type DraftReservation } from './cms';
import { json } from './reviewer';
import type { RunOutcome } from './run-contract';
import { RETURN_GLOSSARY } from './translation';
import { releaseDraft } from '../workflows/release-draft';
import { approvalHook, publishingResumeHook, reconciliationHook, roundToken } from '../workflows/review-hooks';

type Binding = { draftId: string; run: Run<RunOutcome> };

type TokenPurpose = 'start' | 'approval' | 'reconcile' | 'resume';

function token(key: string, caseId: string, draftId: string, purpose: TokenPurpose) {
  return createHmac('sha256', key).update(`desk:${purpose}:${caseId}:${draftId}`).digest('base64url');
}

async function resolveHook(token: string) {
  try {
    return await getHookByToken(token);
  } catch (error) {
    if (HookNotFoundError.is(error)) return null;
    throw error;
  }
}

async function resolveRun(caseId: string, key: string, draft: DraftReservation): Promise<Binding | null> {
  const hook = await resolveHook(token(key, caseId, draft.draftId, 'start'));
  return hook ? { draftId: draft.draftId, run: getRun<RunOutcome>(hook.runId) } : null;
}

export async function currentRun(caseId: string, key: string) {
  const draft = await currentDraft(caseId);
  return draft && resolveRun(caseId, key, draft);
}

export async function summarize({ draftId, run }: Binding) {
  const status = await run.status;
  return { runId: run.runId, draftId, status, ...(status === 'completed' && { outcome: await run.returnValue }) };
}

export async function requestDraft(caseId: string, key: string) {
  let draft = await currentDraft(caseId);
  if (draft) {
    const binding = await resolveRun(caseId, key, draft);
    if (binding) {
      const summary = await summarize(binding);
      // An active or unexpectedly failed run may still own an unconfirmed publish.
      if (summary.status !== 'completed') return json(summary);
      const next = await reserveDraft(caseId, draft.draftId);
      if (next.status === 'generation_limit') return json({ error: next.status }, 429);
      draft = next;
    }
  } else {
    const next = await reserveDraft(caseId, null);
    if (next.status === 'generation_limit') return json({ error: next.status }, 429);
    draft = next;
  }

  const { draftId, source } = draft;
  try {
    const run = await start(releaseDraft, [{ caseId, draftId, source, locale: 'ru', glossary: RETURN_GLOSSARY,
      approvalToken: token(key, caseId, draftId, 'approval'),
      reconciliationBase: token(key, caseId, draftId, 'reconcile'),
      resumeBase: token(key, caseId, draftId, 'resume'),
    }], { hook: { token: token(key, caseId, draftId, 'start'), minRetention: '1d' } });
    return json({ runId: run.runId, draftId, status: 'pending' }, 201);
  } catch (error) {
    if (!HookConflictError.is(error) || !error.conflictingRunId) throw error;
    return json(await summarize({ draftId, run: getRun<RunOutcome>(error.conflictingRunId) }));
  }
}

type ReviewAction =
  | { kind: 'approval'; draftId: string; simulateLostResponse: boolean }
  | { kind: 'reconcile' | 'resume'; draftId: string; round: number };

export async function resumeReview(caseId: string, key: string, action: ReviewAction) {
  const binding = await currentRun(caseId, key);
  if (!binding || binding.draftId !== action.draftId) return json({ error: 'draft_not_current' }, 404);
  const base = token(key, caseId, binding.draftId, action.kind);
  const hookToken = action.kind === 'approval' ? base : roundToken(base, action.round);
  const hook = await resolveHook(hookToken);
  if (!hook || hook.runId !== binding.run.runId) return json(await summarize(binding));
  try {
    if (action.kind === 'approval') {
      await approvalHook.resume(hookToken, { draftId: binding.draftId, simulateLostResponse: action.simulateLostResponse });
    } else {
      const actionHook = action.kind === 'resume' ? publishingResumeHook : reconciliationHook;
      await actionHook.resume(hookToken, { draftId: binding.draftId, round: action.round });
    }
  } catch (error) {
    if (!HookNotFoundError.is(error)) throw error;
    return json(await summarize(binding));
  }
  return json({ runId: binding.run.runId, draftId: binding.draftId,
    status: action.kind === 'approval' ? 'approval_received' :
      action.kind === 'resume' ? 'resume_requested' : 'reconciliation_requested' }, 202);
}
