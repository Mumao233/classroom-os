import type { components } from '../generated/openapi';
import { CaptureError } from './ports';

type S = components['schemas'];
export type DurableChunk = { id: string; startSample: number; endSample: number };
export type TranscriptionPort = {
  create(classroom: string, body: S['AsrStreamCreate'], key: string): Promise<S['AsrStream']>;
  read(stream: string): Promise<S['AsrStream']>;
};
export type TranscriptionState = { asr: S['FlowStates']['asr']; stopped: string | null };

const TERMINAL = new Set<S['AsrStream']['state']>(['succeeded', 'failed', 'unknown']);
/** Answers that will not change by asking again in this class; the reason is shown instead. */
const FINAL_REFUSALS = new Set(['QUOTA_EXCEEDED', 'BUDGET_BLOCKED', 'CONSENT_REQUIRED', 'FORBIDDEN', 'NOT_FOUND', 'GONE', 'UNAUTHENTICATED', 'STALE_FENCE', 'VALIDATION_FAILED']);
/** The running window cannot be read any more, whoever asks. */
const UNREADABLE = new Set(['FORBIDDEN', 'NOT_FOUND', 'GONE', 'UNAUTHENTICATED']);
const WINDOW_SAMPLES = 20_000 * 16;
const MAX_FAILURES = 3;
const READ_EVERY_MS = 2000;
const RETRY_MS = 2000;
/** A service that stays closed this long is not going to open by asking again in this class. */
const MAX_CLOSED_MS = 60_000;

/**
 * Keeps one capture epoch transcribed. The server bills windows of at most 20 seconds and allows one at a time:
 * while recording, the next live window starts when the previous one ended and new audio is durable; afterwards
 * the remaining audio is sent in catch-up windows. Audio a window already submitted is never submitted again here,
 * and a window that may have reached the service although none of its audio is recorded as submitted stops
 * everything behind it until the user decides: the next window would repeat that call.
 */
export function createTranscription(port: TranscriptionPort, scope: { classroom: string; epoch: string; fence: number; consent: string }, now: () => number = Date.now) {
  const chunks = new Map<string, DurableChunk>();
  /** Uploaded after the epoch ended, which authorizes storage only: transcribed when the user asks for it. */
  const recovered = new Map<string, DurableChunk>();
  /** End of what the running catch-up window holds: the server finishes that without this page. */
  let handedOver = 0;
  let stream: S['AsrStream'] | null = null;
  let pending: { key: string; body: S['AsrStreamCreate'] } | null = null;
  let frontier = 0;
  /** Where the current window started. */
  let windowStart = 0;
  let failures = 0;
  let stopped: string | null = null;
  let readAt = 0;
  let retryAt = 0;
  let closedSince: number | null = null;

  const remaining = () => [...chunks.values()].filter(item => item.endSample > frontier).sort((a, b) => a.startSample - b.startSample);
  const settle = (value: S['AsrStream']) => {
    stream = value;
    frontier = Math.max(frontier, value.submitted_end_sample);
    if (!TERMINAL.has(value.state)) return;
    handedOver = 0;
    failures = value.state === 'succeeded' ? 0 : failures + 1;
    if (failures >= MAX_FAILURES) stopped = 'PROVIDER_FAILED';
    if (value.state === 'unknown' && value.submitted_end_sample <= windowStart) stopped = 'RESULT_UNKNOWN';
  };
  /** The first contiguous run that fits one window. */
  const catchUp = () => {
    const run: DurableChunk[] = [];
    for (const item of remaining()) {
      const first = run[0];
      if (first && (item.startSample !== run[run.length - 1]!.endSample || item.endSample - Math.max(first.startSample, frontier) > WINDOW_SAMPLES)) break;
      run.push(item);
    }
    return run.map(item => item.id);
  };

  const retry = () => { stopped = null; failures = 0; closedSince = null; retryAt = 0; };

  return {
    durable(chunk: DurableChunk) { chunks.set(chunk.id, chunk); },
    recovered(chunk: DurableChunk) { recovered.set(chunk.id, chunk); },
    recoveredCount: () => recovered.size,
    /** The user's explicit decision to transcribe what was recovered. */
    submitRecovered() {
      for (const [id, chunk] of recovered) chunks.set(id, chunk);
      recovered.clear();
      // Approving recovered audio is not approving a retry: a stop (an unknown result above all) keeps its own decision.
      if (stopped === null) retry();
    },
    /** Why durable audio is left that nothing submits any more, or null. Only the user's decision goes on with it. */
    blocked: () => stopped !== null && remaining().length > 0 ? stopped : null,
    retry,
    stop(reason: string) { stopped ??= reason; pending = null; },
    /** Durable audio the server does not transcribe unless this page still asks for it. */
    waiting: () => stopped === null && (pending !== null || remaining().some(item => item.endSample > handedOver)),
    state(): TranscriptionState {
      if (stopped) return { asr: 'failed', stopped };
      if (stream && !TERMINAL.has(stream.state)) return { asr: stream.state === 'idle' ? 'streaming' : stream.state, stopped };
      if (remaining().length) return { asr: 'catching_up', stopped };
      return { asr: stream?.state ?? 'idle', stopped };
    },
    /** Everything durable was submitted and has its result. What was blocked stays known. */
    done: () => recovered.size === 0 && remaining().length === 0 && (stopped !== null || (pending === null && (stream === null || TERMINAL.has(stream.state)))),
    /** One step: read the running window, or open the next one. Network failures are retried by the next step. */
    async step(live: boolean): Promise<void> {
      if (stopped || now() < retryAt) return;
      if (stream && !TERMINAL.has(stream.state)) {
        if (now() - readAt < READ_EVERY_MS) return;
        readAt = now();
        try { settle(await port.read(stream.id)); }
        catch (error) {
          if (!(error instanceof CaptureError) || !UNREADABLE.has(error.code)) throw error;
          stopped = error.code;
        }
        return;
      }
      if (!pending) {
        if (!remaining().length) return;
        pending = { key: crypto.randomUUID(), body: { capture_epoch_id: scope.epoch, fence_token: scope.fence, consent_version: scope.consent,
          source_chunk_ids: live ? [] : catchUp(), mode: live ? 'live' : 'catch_up' } };
      }
      try {
        const { body, key } = pending;
        const opened = await port.create(scope.classroom, body, key);
        handedOver = Math.max(0, ...body.source_chunk_ids.map(id => chunks.get(id)!.endSample));
        windowStart = frontier;
        settle(opened); pending = null; closedSince = null;
      }
      catch (error) {
        const code = error instanceof CaptureError ? error.code : 'RESULT_UNKNOWN';
        retryAt = now() + RETRY_MS;
        // A lost reply keeps the same key and body, so the same window is found instead of a second one opened.
        if (code === 'RESULT_UNKNOWN') throw error;
        pending = null;
        // The epoch was paused or sealed while a live window was requested: the next step catches up instead.
        if (live && (code === 'STALE_FENCE' || code === 'LEASE_CONFLICT')) return;
        if (code === 'SERVICE_DISABLED') { closedSince ??= now(); if (now() - closedSince >= MAX_CLOSED_MS) stopped = code; return; }
        if (code === 'REVISION_CONFLICT') { frontier = Math.max(frontier, remaining()[0]?.endSample ?? frontier); return; }
        if (FINAL_REFUSALS.has(code)) { stopped = code; return; }
        throw error;
      }
    },
  };
}
export type Transcription = ReturnType<typeof createTranscription>;
