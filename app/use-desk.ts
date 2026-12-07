'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { RunEvent, RunOutcome, TranslationSource } from '../lib/run-contract';

export type CaseState = {
  id: string;
  source: TranslationSource;
  live: { revision: number; russian: string; seed: boolean; receipt: string | null };
  publicationCount: number;
};

type Run = {
  runId: string;
  draftId: string;
  status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled';
  outcome?: RunOutcome;
};

type Action = 'session' | 'source' | 'runs' | 'approve' | 'reconcile' | 'resume';
type StreamStatus = 'connecting' | 'connected' | 'reconnecting' | 'closed' | 'paused';
export type Desk = {
  caseState: CaseState | null;
  caseError: string;
  run: Run | null;
  events: RunEvent[];
  stream: StreamStatus;
  ready: boolean;
  refreshing: boolean;
  busy: Action | null;
  ack: string | null;
  error: string;
  refresh: () => Promise<void>;
  act: (action: Action, body?: object, actionKey?: string) => Promise<boolean>;
};
const current = '/api/runs/current';
const actions = { session: '/api/session', source: '/api/source', runs: '/api/runs',
  approve: `${current}/approve`, reconcile: `${current}/reconcile`, resume: `${current}/resume` };
const emptyEvents: RunEvent[] = [];
// The events route closes after 25 seconds, including during a quiet human review.
const healthyConnectionMs = 20_000;

const errors: Record<string, string> = {
  invalid_code: 'That reviewer code did not match. Check it and try again.',
  session_required: 'This session has ended. Enter your reviewer code to open a new case.',
  session_unavailable: 'Reviewer access is temporarily unavailable. Try again shortly.',
  cms_unavailable: 'The CMS is unavailable. Refresh to check the latest policy and storefront copy.',
  workflow_unavailable: 'The review service is unavailable. Refresh to check your draft and its latest status.',
  draft_not_current: 'This is no longer the current draft. Refresh the case before reviewing again.',
  generation_limit: 'This case has reached its six-draft limit. Start a new case to continue.',
  stale_source: 'The English source already changed. Review the latest revision before continuing.',
};

class DeskError extends Error {
  constructor(readonly code: string) {
    super(errors[code] ?? 'The request could not be completed. Refresh the case to check what happened.');
  }
}

async function request(path: string, init: RequestInit) {
  const response = await fetch(path, { cache: 'no-store', ...init });
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new DeskError(data?.error);
  }
  return response;
}

async function readRun(signal: AbortSignal): Promise<Run | null> {
  try {
    return await (await request(current, { signal })).json();
  } catch (error) {
    if (error instanceof DeskError && error.code === 'no_current_run') return null;
    throw error;
  }
}

function wait(ms: number, signal: AbortSignal) {
  if (signal.aborted) return Promise.resolve();
  const { promise, resolve } = Promise.withResolvers<void>();
  const timer = setTimeout(done, ms);
  signal.addEventListener('abort', done, { once: true });
  function done() {
    clearTimeout(timer);
    signal.removeEventListener('abort', done);
    resolve();
  }
  return promise;
}

async function* readEvents(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      let start = 0;
      for (let end = pending.indexOf('\n'); end !== -1; end = pending.indexOf('\n', start)) {
        const line = pending.slice(start, end);
        start = end + 1;
        if (line) yield JSON.parse(line) as RunEvent;
      }
      pending = pending.slice(start);
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function useDesk(): Desk {
  const [caseState, setCase] = useState<CaseState | null>(null);
  const [run, setRun] = useState<Run | null>(null);
  const [history, setHistory] = useState<{ runId: string; events: RunEvent[] } | null>(null);
  const replay = useRef(history);
  const [stream, setStream] = useState<StreamStatus>('connecting');
  const [streamVersion, setStreamVersion] = useState(0);
  const [ready, setReady] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const [caseError, setCaseError] = useState('');
  const [busy, setBusy] = useState<Action | null>(null);
  const [ack, setAck] = useState<string | null>(null);
  const loading = useRef<AbortController | null>(null);
  const caseRead = useRef(0);
  const caseBinding = useRef<string | null>(null);
  const mutation = useRef(false);
  const streamController = useRef<AbortController | null>(null);

  const expire = useCallback((message: string) => {
    streamController.current?.abort();
    ++caseRead.current;
    caseBinding.current = null;
    replay.current = null;
    setCase(null);
    setRun(null);
    setHistory(null);
    setAck(null);
    setCaseError('');
    setError(message);
  }, []);

  const readCase = useCallback(async (signal?: AbortSignal) => {
    const version = ++caseRead.current;
    try {
      const data: CaseState | null = await (await request('/api/case', { signal })).json();
      if (signal?.aborted || version !== caseRead.current) return;
      if (!data) throw new DeskError('session_required');
      if (caseBinding.current && caseBinding.current !== data.id) {
        streamController.current?.abort();
        replay.current = null;
        setRun(null);
        setHistory(null);
        setAck(null);
      }
      caseBinding.current = data.id;
      setCase(data);
      setCaseError('');
    } catch (error) {
      if (signal?.aborted || version !== caseRead.current) return;
      if (error instanceof DeskError && error.code === 'session_required') {
        expire(caseBinding.current ? error.message : '');
        return;
      }
      setCaseError(error instanceof DeskError ? error.message : errors.cms_unavailable);
    }
  }, [expire]);

  const sync = useCallback(async () => {
    loading.current?.abort();
    const controller = new AbortController();
    loading.current = controller;
    const { signal } = controller;
    setRefreshing(true);
    try {
      const [, result] = await Promise.allSettled([readCase(signal), readRun(signal)]);
      if (signal.aborted) return;
      if (result.status === 'fulfilled') setRun(caseBinding.current ? result.value : null);
      else if (!(result.reason instanceof DeskError && result.reason.code === 'session_required')) {
        setError(result.reason instanceof DeskError ? result.reason.message : errors.workflow_unavailable);
      }
    } finally {
      if (!signal.aborted) {
        setReady(true);
        setRefreshing(false);
      }
    }
  }, [readCase]);

  useEffect(() => {
    void sync();
    return () => loading.current?.abort();
  }, [sync]);

  const runId = run?.runId;
  const caseId = caseState?.id;
  useEffect(() => {
    if (!runId || !caseId) return;
    const id = runId;
    const controller = new AbortController();
    streamController.current = controller;
    const { signal } = controller;
    let events = replay.current?.runId === id ? replay.current.events : emptyEvents;
    let finished = false;
    let failures = 0;
    let checkBinding = false;

    async function follow() {
      setStream('connecting');
      while (!signal.aborted) {
        let openedAt: number | undefined;
        let changed = false;
        try {
          if (checkBinding || finished) {
            const latest = await readRun(signal);
            if (signal.aborted) return;
            if (!latest || latest.runId !== id) {
              // Another tab may have created a draft or replaced the shared case cookie.
              // This refresh must outlive the old stream's AbortController.
              void sync();
              return;
            }
            setRun(latest);
            if (latest.status === 'failed' || latest.status === 'cancelled' || (finished && latest.status === 'completed')) {
              setStream('closed');
              return;
            }
            if (finished) {
              await wait(500, signal);
              continue;
            }
          }
          const response = await request(`${current}/events?runId=${encodeURIComponent(id)}`, { signal });
          if (!response.body) throw new DeskError('workflow_unavailable');
          if (signal.aborted) return;
          openedAt = performance.now();
          setStream('connected');
          let position = 0;
          for await (const event of readEvents(response.body)) {
            if (signal.aborted) return;
            // Every connection replays from zero. Already displayed rows keep their identities.
            if (position++ >= events.length) {
              events = [...events, event];
              changed = true;
              const history = { runId: id, events };
              replay.current = history;
              setHistory(history);
              if (event.type === 'finished' || event.type === 'pending_reconciliation') void readCase(signal);
            }
            if (event.type === 'finished') {
              finished = true;
              setStream('closed');
              break;
            }
          }
          if (finished) continue;
        } catch (error) {
          if (signal.aborted) return;
          if (error instanceof DeskError && error.code === 'session_required') {
            expire(error.message);
            return;
          }
        }
        if (signal.aborted) return;
        // A healthy connection may time out without publishing a new event. An
        // immediate empty EOF (or rapid EOF after replay) still backs off.
        if (changed || (openedAt !== undefined && performance.now() - openedAt >= healthyConnectionMs)) failures = 0;
        checkBinding = true;
        if (++failures > 5) {
          setStream('paused');
          return;
        }
        setStream('reconnecting');
        await wait(Math.min(500 * 2 ** (failures - 1), 8_000), signal);
      }
    }

    void follow();
    return () => controller.abort();
  }, [caseId, expire, readCase, runId, streamVersion, sync]);

  function refresh() {
    setError('');
    setStreamVersion(version => version + 1);
    return sync();
  }

  async function act(action: Action, body?: object, actionKey?: string) {
    if (mutation.current) return false;
    mutation.current = true;
    setBusy(action);
    setError('');
    try {
      const response = await request(actions[action], { method: 'POST',
        ...(body && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
      if (action === 'session') {
        loading.current?.abort();
        expire('');
        await sync();
      } else if (action === 'source') await readCase();
      else if (response.status === 202) setAck(actionKey ?? null);
      else {
        const latest: Run = await response.json();
        setRun(latest);
      }
      return true;
    } catch (error) {
      if (error instanceof DeskError && error.code === 'session_required') expire(error.message);
      else {
        if (action !== 'session') await refresh();
        setError(error instanceof DeskError ? error.message :
          'The request was interrupted. Check the latest case state before trying again.');
      }
      return false;
    } finally {
      mutation.current = false;
      setBusy(null);
    }
  }

  const events = run && history?.runId === run.runId ? history.events : emptyEvents;
  return { caseState, caseError, run, events, stream, ready, refreshing, busy, ack, error, refresh, act };
}
