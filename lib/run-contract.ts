export type TranslationSource = {
  revision: number;
  english: string;
  anchor: 'delivery' | 'purchase';
  days: number;
  exclusion: string;
};

export type Draft = {
  draftId: string;
  source: TranslationSource;
  locale: 'ru';
  russian: string;
  reviewerNote: string;
  modelId: string;
};

export type Receipt = { receipt: string; committedAt: string };
export type CmsOutcome =
  | ({ status: 'published' | 'replayed' } & Receipt)
  | { status: 'stale_source'; revision: number }
  | { status: 'key_reuse' };
// Older completed runs and their event histories can still contain draft_only.
export type PublishOutcome = CmsOutcome | { status: 'draft_only' | 'publish_rejected' };
export type PublishDecision = PublishOutcome
  | { status: 'publishing_paused' }
  | { status: 'pending_reconciliation' };
export type GenerationFailureReason =
  | 'authentication' | 'quota_or_credits' | 'model_unavailable'
  | 'incomplete_output' | 'invalid_output' | 'transient_provider' | 'unknown';

export type RunOutcome = PublishOutcome
  | { status: 'generation_failed'; reason: GenerationFailureReason }
  | { status: 'review_expired' };

type AttemptResult =
  | PublishDecision
  | ({ status: 'simulated_response_loss' } & Receipt)
  | { status: 'transport_unconfirmed' };

export type RunEvent =
  | { type: 'generating'; draftId: string; source: TranslationSource }
  | { type: 'awaiting_review'; draft: Draft }
  | { type: 'publishing'; draftId: string }
  | { type: 'publish_attempt'; round: number; attempt: number; keySuffix: string;
      mode: 'publish' | 'lookup'; result: AttemptResult }
  | { type: 'publishing_paused'; draftId: string; round: number }
  | { type: 'pending_reconciliation'; draftId: string; round: number }
  | { type: 'finished'; outcome: RunOutcome };
