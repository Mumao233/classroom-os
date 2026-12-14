import type { components } from '../generated/openapi';
import { createMemoryRecordings } from './memory-recordings';
import { CaptureError, matchesReceipt } from './ports';
import type { Ancestry, AuthorizeRecording, CaptureTransport, Lease, LocalRecording, RecordingLease, RecordingQueue } from './ports';
import { CaptureRuntime } from './runtime';
import { createTranscription, type Transcription, type TranscriptionPort } from './transcription';

type S = components['schemas'];
export type InputWait = 'verification' | 'permission' | 'starting';
type InputLoss = 'track' | 'page' | 'context' | 'source' | 'flush';
export type InputInterruption = {
  captureEpochId: string; reason: InputLoss; lastSample: number | null; gapSamples: null;
};
/** One source opening, after acquisition. Stopping or revoking this epoch cancels pending input requests. */
export type InputScope = {
  classId: string; captureEpochId: string; fenceToken: number; signal: AbortSignal; canOpen(): boolean;
  waiting?(stage: 'permission' | 'starting'): void;
  interrupted?(reason: InputLoss): void;
};
/** Opens an input and delivers 16 kHz mono PCM16 until stopped; stopping flushes the last partial second. */
export type CaptureSource = (append: (bytes: Uint8Array<ArrayBuffer>) => Promise<void>, scope: InputScope) =>
  Promise<{ stop(): Promise<void>; failed(): boolean; readLevel?(): number }>;
export type Binding = { captureEpochId: string; fenceToken: number; timelineOffsetMs: number };
export type CaptureSnapshot = {
  classId: string; captureEpochId: string; fenceToken: number; active: boolean;
  capture: S['FlowStates']['capture']; upload: S['FlowStates']['upload']; asr: S['FlowStates']['asr'];
  leaseLost: boolean; classroomRevoked: boolean; consentWithdrawn: boolean; lastSeq: number; lastSample: number; transcriptionStopped: string | null;
  localRecording: LocalRecording;
  inputWait: InputWait | null;
  interruptions: InputInterruption[];
};
export type CaptureSessionOptions = {
  transport: CaptureTransport;
  transcription: TranscriptionPort;
  openSource: CaptureSource;
  recording?: AuthorizeRecording;
  recordingAncestry?: (classId: string, signal: AbortSignal) => Promise<Ancestry>;
  /** The server answered that the class, or something in it, is gone. */
  onGone?: (classId: string) => void;
  /**
   * The client time an unconfirmed pause or resume of this class states, or null. Renewals sent meanwhile state no
   * later time, or the server would refuse that command; and a refused renewal then says nothing about the lease.
   */
  pendingCommandTime?: (classId: string) => number | null;
  /** The clock the pause, resume and stop commands state as well. It never goes back. */
  now?: () => number;
  /** Loop pause between steps (tests). */
  stepMs?: number;
  maxPendingBytes?: number;
};

/** One recorded epoch: its audio still being confirmed and transcribed. A resumed class has several. */
type Epoch = {
  classId: string; consent: string; binding: Binding; runtime: CaptureRuntime | null; transcription: Transcription; source: Awaited<ReturnType<CaptureSource>> | null;
  authorization: AbortController; requested: boolean; localRecording: LocalRecording; recording: RecordingLease | null;
  waiting: 'permission' | 'starting';
  manual: boolean; uploading: Promise<void>; writingEnded: boolean; reported: boolean;
  lease: Lease; grantedAt: number; broken: boolean; retryAt: number; failures: number; phase: 'recording' | 'paused' | 'closed'; durable: number[]; abandoned: boolean; settling: number; settled: Promise<void>;
};
/** Close to the wall clock, but never set back while the page is open. */
export const captureClock = () => performance.timeOrigin + performance.now();
/** The server no longer holds this epoch for this page. */
const LOST = new Set(['STALE_FENCE', 'NOT_FOUND', 'GONE', 'FORBIDDEN', 'UNAUTHENTICATED']);
const REVOKED = new Set(['NOT_FOUND', 'GONE']);

/**
 * The page's capture: input, confirmed upload, lease renewal and transcription windows of one classroom.
 * Acquire, pause, resume and stop are sent by features/classroom.ts, which keeps their keys; everything here
 * happens locally at once and the server range is taken from `snapshot()` after `settled()`.
 */
export function createCaptureSession(options: CaptureSessionOptions) {
  const now = options.now ?? captureClock;
  const stepMs = options.stepMs ?? 500;
  const listeners = new Set<() => void>();
  let version = 0;
  let classId: string | null = null;
  let epochs: Epoch[] = [];
  // Upload completion can prune an epoch. A gap in its input still matters to the summary.
  // Retain only small observations, never the runtime, device, audio or keys.
  const interruptions = new Map<string, Map<string, InputInterruption>>();
  function rememberLoss(epoch: Epoch, reason: InputLoss) {
    if (epoch.abandoned) return;
    let losses = interruptions.get(epoch.classId);
    if (!losses) interruptions.set(epoch.classId, losses = new Map());
    const { captureEpochId } = epoch.binding;
    if (!losses.has(captureEpochId)) losses.set(captureEpochId, { captureEpochId, reason, lastSample: null, gapSamples: null });
  }
  let leaseLost = false;
  let revoked = false;
  let inputFailed = false;
  let withdrawn: string | null = null;
  let generation = 0;
  const timers: ReturnType<typeof setTimeout>[] = [];
  const changed = () => { version++; listeners.forEach(listener => listener()); };
  const current = () => epochs[epochs.length - 1] ?? null;
  const active = () => { const epoch = current(); return !!epoch && epoch.phase !== 'closed' && !leaseLost; };
  const pending = (epoch: Epoch) => epoch.abandoned ? 0 : epoch.runtime?.pendingCount() ?? 0;

  function endWriting(epoch: Epoch) {
    epoch.recording?.endRecordingLease(epoch.classId, epoch.binding.captureEpochId);
  }
  function reportIfDrained(epoch: Epoch) {
    if (!epoch.recording || epoch.abandoned || epoch.reported || !epoch.writingEnded || epoch.broken
      || epoch.runtime?.pendingCount() !== 0) return;
    epoch.reported = true;
    try { epoch.recording.reportDrained?.(); } catch { /* Advisory only. The durable result is final. */ }
  }
  function abandon(epoch: Epoch) {
    epoch.abandoned = true;
    epoch.authorization.abort();
    endWriting(epoch);
    epoch.recording?.close?.();
    epoch.runtime?.clearLiveAudio();
  }
  function failedStorage(epoch: Epoch, error: unknown) {
    const code = (error as { code?: string } | null)?.code;
    epoch.localRecording = code === 'QUOTA_EXCEEDED' || code === 'CAPACITY_EXCEEDED' ? 'quota' : 'failed';
  }

  function open(classroom: string, lease: Lease, consent: string, requested: boolean): Epoch {
    const durable: number[] = [];
    const transcription = createTranscription(options.transcription, { classroom, epoch: lease.capture_epoch_id, fence: lease.fence_token, consent }, now);
    // A chunk counts as confirmed, and may be transcribed, only from its own durable receipt.
    const transport: CaptureTransport = { acquire: (...input) => options.transport.acquire(...input), command: (...input) => options.transport.command(...input),
      stop: (...input) => options.transport.stop(...input), recover: (...input) => options.transport.recover(...input),
      upload: async (chunk, bytes, held, token) => {
        if (epoch.abandoned) throw new CaptureError('STALE_ACCOUNT');
        if (epoch.manual) throw new CaptureError('BUSY');
        const receipt = await options.transport.upload(chunk, bytes, held, token);
        if (epoch.abandoned) throw new CaptureError('STALE_ACCOUNT');
        if (matchesReceipt(chunk.descriptor, receipt) && !durable.includes(chunk.descriptor.seq)) {
          durable.push(chunk.descriptor.seq);
          if (!epoch.manual) transcription[token ? 'recovered' : 'durable']({ id: receipt.id, startSample: chunk.descriptor.start_sample, endSample: chunk.descriptor.end_sample });
        }
        return receipt;
      } };
    const authorization = new AbortController();
    const epoch: Epoch = { classId: classroom, consent, grantedAt: now(), broken: false, retryAt: 0, failures: 0, binding: { captureEpochId: lease.capture_epoch_id, fenceToken: lease.fence_token, timelineOffsetMs: lease.timeline_offset_ms }, runtime: null, lease, source: null,
      authorization, requested, localRecording: requested ? 'authorizing' : 'memory', recording: null,
      waiting: 'starting',
      manual: false, uploading: Promise.resolve(), writingEnded: false, reported: false,
      phase: 'recording', durable, abandoned: false, settling: 0, settled: Promise.resolve(), transcription };
    epoch.settled = (async () => {
      try {
        let ancestry: Ancestry = { semesterId: null, courseId: null, classSessionId: classroom };
        if (requested) {
          if (!options.recording) throw new CaptureError('DISABLED');
          const { signal } = authorization;
          const recording = await Promise.race([
            options.recording(lease, signal),
            new Promise<null>(resolve => signal.addEventListener('abort', () => resolve(null), { once: true })),
          ]);
          if (signal.aborted || epoch.abandoned || epoch.phase !== 'recording') { recording?.close?.(); return; }
          epoch.recording = recording;
          if (recording && options.recordingAncestry) {
            ancestry = await options.recordingAncestry(classroom, signal);
            if (signal.aborted || epoch.abandoned || epoch.phase !== 'recording') return;
          }
          recording?.renewRecordingLease(epoch.lease);
          epoch.localRecording = recording ? 'encrypted' : 'memory';
        }
        const store = epoch.recording ? { reader: epoch.recording, writer: epoch.recording } : createMemoryRecordings();
        const runtime = new CaptureRuntime(transport, store, ancestry,
          options.maxPendingBytes ?? (epoch.recording ? 1_000_000_000 : 64_000_000));
        epoch.runtime = runtime;
        // The runtime checks the lease end against this device's clock, which may be wrong: count from now instead.
        await runtime.prepare({ ...epoch.lease, expires_at: new Date(Date.now() + epoch.lease.renew_after_seconds * 2000).toISOString() });
        await runtime.start();
        if (epoch.abandoned || epoch.phase !== 'recording') return;
        const source = await options.openSource(async bytes => {
          if (epoch.abandoned || epoch.broken) return;
          try {
            await runtime.append(bytes);
            if (epoch.recording && epoch.retryAt === Infinity) epoch.retryAt = 0;
          }
          catch (error) {
            epoch.broken = true;
            if (epoch.recording) failedStorage(epoch, error);
            if (!epoch.abandoned && epoch === current() && epoch.phase === 'recording') {
              inputFailed = true;
              // Closing the worklet drains its outstanding append. Queue the close without awaiting it here.
              pauseInput(epoch, 'paused');
            }
          }
          changed();
        }, {
          classId: classroom, captureEpochId: epoch.binding.captureEpochId, fenceToken: epoch.binding.fenceToken,
          signal: authorization.signal,
          waiting(stage) {
            if (current() !== epoch || authorization.signal.aborted || epoch.source) return;
            epoch.waiting = stage;
            changed();
          },
          interrupted(reason) {
            if (current() !== epoch || epoch.phase !== 'recording' || authorization.signal.aborted) return;
            rememberLoss(epoch, reason);
            inputFailed = true;
            pauseInput(epoch, 'paused');
            changed();
          },
          canOpen: () => current() === epoch && !epoch.abandoned && !leaseLost && epoch.phase === 'recording'
            && epoch.lease.class_session_id === classroom && now() < epoch.grantedAt + epoch.lease.renew_after_seconds * 2000,
        });
        epoch.source = source;
        // Paused, stopped or replaced while the input was opening: it must not keep recording.
        if (epoch.phase !== 'recording') await halt(epoch);
      } catch (error) {
        if (epoch.abandoned || epoch.phase !== 'recording') return;
        if (epoch.localRecording === 'authorizing') failedStorage(epoch, error);
        inputFailed = true;
        epoch.phase = 'paused';
        await halt(epoch);
      }
      changed();
    })();
    return epoch;
  }
  /** Closes the input, keeps its last partial second, and freezes the local range. */
  async function halt(epoch: Epoch) {
    const source = epoch.source;
    epoch.source = null;
    if (source) {
      // A user stop may outrun the renewal loop. Keep the first cause and wait for the tail.
      const reported = interruptions.get(epoch.classId)?.has(epoch.binding.captureEpochId);
      try {
        await source.stop();
        if (source.failed()) rememberLoss(epoch, 'source');
      } catch { rememberLoss(epoch, 'flush'); }
      if (!reported && !epoch.abandoned && epoch === current() && interruptions.get(epoch.classId)?.has(epoch.binding.captureEpochId)) inputFailed = true;
    }
    await epoch.runtime?.suspend('paused').catch(() => undefined);
    const loss = interruptions.get(epoch.classId)?.get(epoch.binding.captureEpochId);
    if (loss && !epoch.abandoned) loss.lastSample = epoch.runtime?.snapshot()?.nextSample ?? null;
    endWriting(epoch);
    epoch.writingEnded = true;
    reportIfDrained(epoch);
  }
  function pauseInput(epoch: Epoch, phase: 'paused' | 'closed') {
    if (epoch.phase === 'closed') return;
    epoch.phase = phase;
    epoch.authorization.abort();
    if (epoch.localRecording === 'authorizing') epoch.localRecording = 'failed';
    // Even after the phase becomes closed, stop can still deliver the final partial second.
    epoch.settling++;
    epoch.settled = epoch.settled.then(() => halt(epoch)).finally(() => { epoch.settling--; changed(); });
  }

  async function renew(epoch: Epoch) {
    if (now() < epoch.grantedAt + epoch.lease.renew_after_seconds * 1000) return;
    const state = epoch.runtime?.snapshot();
    const body: S['CaptureCommand'] = { capture_epoch_id: epoch.binding.captureEpochId, fence_token: epoch.binding.fenceToken,
      last_local_seq: Math.max(0, (state?.nextSeq ?? 0) - 1), last_sample: state?.nextSample ?? 0, client_monotonic_ms: Math.floor(options.pendingCommandTime?.(epoch.classId) ?? now()) };
    try {
      const lease = await options.transport.command(epoch.classId, 'renew', body, crypto.randomUUID());
      if (epoch !== current() || epoch.abandoned || epoch.phase === 'closed') return;
      if (lease.class_session_id !== epoch.classId || lease.capture_epoch_id !== epoch.binding.captureEpochId
        || lease.fence_token !== epoch.binding.fenceToken || lease.id !== epoch.lease.id) throw new CaptureError('STALE_FENCE');
      epoch.lease = lease;
      epoch.grantedAt = now();
      if (epoch.phase === 'recording' && epoch.localRecording === 'encrypted' && epoch.recording) {
        try { epoch.recording.renewRecordingLease(lease); }
        catch { lose(false); }
      }
    }
    catch (error) {
      const code = error instanceof CaptureError ? error.code : 'RESULT_UNKNOWN';
      if (code === 'CONSENT_REQUIRED') return withdraw(epoch);
      // A renewal that raced the resume or stop of the same epoch is refused; that command already decided.
      if (epoch !== current() || epoch.phase === 'closed' || (options.pendingCommandTime?.(epoch.classId) ?? null) !== null) return;
      // Memory capture can continue offline. Encrypted input also stops at the writer's lease deadline.
      if (LOST.has(code)) { lose(REVOKED.has(code)); if (REVOKED.has(code)) options.onGone?.(epoch.classId); }
    }
  }
  function lose(gone: boolean) {
    leaseLost = true;
    revoked ||= gone;
    const epoch = current();
    if (epoch) {
      endWriting(epoch);
      epoch.runtime?.clearLiveAudio();
      pauseInput(epoch, 'closed');
      if (gone) {
        interruptions.delete(epoch.classId);
        for (const item of epochs) if (item.classId === epoch.classId) abandon(item);
      }
    }
    changed();
  }
  /** The server no longer accepts anything recorded under this epoch's consent, and nothing more is sent under it. */
  function withdraw(epoch: Epoch) {
    interruptions.delete(epoch.classId);
    abandon(epoch);
    epoch.transcription.stop('CONSENT_REQUIRED');
    withdrawn = epoch.classId;
    if (epoch === current()) lose(false);
    changed();
  }

  async function upload(epoch: Epoch) {
    if (!epoch.runtime || epoch.manual || pending(epoch) === 0 || now() < epoch.retryAt) return;
    try {
      await epoch.runtime.uploadPending(1);
      epoch.failures = 0;
      reportIfDrained(epoch);
    } catch (error) {
      if (epoch.abandoned) return;
      const code = error instanceof CaptureError ? error.code : 'RESULT_UNKNOWN';
      epoch.retryAt = now() + Math.min(5000, 500 * 2 ** epoch.failures++);
      // Only a fresh chunk can resume live delivery. A new read grant belongs to explicit recovery.
      if (code === 'RECORDING_LOCKED') { epoch.retryAt = Infinity; return; }
      if (code === 'CONSENT_REQUIRED') return withdraw(epoch);
      if (REVOKED.has(code)) {
        interruptions.delete(epoch.classId);
        abandon(epoch);
        if (epoch === current()) lose(true);
        else changed();
        options.onGone?.(epoch.classId);
        return;
      }
      if (epoch.manual) return;
      if (code === 'STALE_FENCE' || code === 'LEASE_CONFLICT' || code === 'FORBIDDEN' || code === 'RECOVERY_AUTHORIZATION_REQUIRED') {
        // The server closed this epoch (paused, stopped or taken over) with audio still here. It only accepts the
        // rest through a recovery authorization for exactly the recorded range, refused while the epoch is live.
        if (epoch.phase === 'recording') { if (code !== 'LEASE_CONFLICT') lose(false); return; }
        await epoch.settled;
        if (epoch.abandoned || epoch.manual) return;
        await epoch.runtime.suspend('stopped');
        if (epoch.abandoned || epoch.manual) return;
        await epoch.runtime.authorizeRecovery().then(() => { epoch.retryAt = 0; },
          (refusal: unknown) => { if (refusal instanceof CaptureError && refusal.code === 'CONSENT_REQUIRED') withdraw(epoch); });
      }
      return;
    }
    changed();
  }

  /** Serialize this page's automatic delivery with a manual action using a separately unlocked cache. */
  async function takeRecording(classroom: string, epochId: string): Promise<RecordingQueue | undefined> {
    const epoch = epochs.find(item => item.classId === classroom && item.binding.captureEpochId === epochId);
    if (!epoch?.recording || !epoch.runtime || epoch.abandoned) return;
    if (epoch.phase !== 'closed' || epoch.manual) throw new CaptureError('BUSY');
    const runtime = epoch.runtime;
    epoch.manual = true;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      epoch.manual = false;
    };
    const check = () => {
      if (released || epoch.abandoned || !epochs.includes(epoch)) throw new CaptureError('STALE_ACCOUNT');
    };
    try {
      await epoch.settled;
      await epoch.uploading;
      check();
    } catch (error) { release(); throw error; }
    return {
      acknowledged(receipt) {
        check();
        runtime.reconcileRecording(receipt);
        const { seq } = receipt.descriptor;
        if (!epoch.durable.includes(seq)) epoch.durable.push(seq);
        // A partial manual upload remains under the user's control. Never enqueue it for ASR.
        epoch.retryAt = Infinity;
        changed();
      },
      discarded() {
        check();
        runtime.reconcileRecording(null);
        abandon(epoch);
        changed();
      },
      release,
    };
  }

  async function renewCurrent() {
    const epoch = current();
    if (!epoch || leaseLost || epoch.phase === 'closed') return;
    if (epoch.phase === 'recording' && epoch.localRecording === 'encrypted' && epoch.recording
      && !epoch.recording.recordingWritable(epoch.classId, epoch.binding.captureEpochId)) {
      lose(false); return;
    }
    if (epoch.phase === 'recording' && (epoch.broken || epoch.source?.failed())) {
      if (!epoch.broken) rememberLoss(epoch, 'source');
      inputFailed = true; pauseInput(epoch, 'paused'); changed();
    }
    await renew(epoch);
  }
  async function uploadAll() {
    for (const epoch of epochs) for (let left = pending(epoch); left > 0; left = pending(epoch)) {
      if (epoch.manual) break;
      epoch.uploading = upload(epoch);
      await epoch.uploading;
      if (pending(epoch) >= left) break;
    }
    // A finished earlier epoch has nothing left to send.
    epochs = epochs.filter(epoch => {
      const keep = epoch === current() || epoch.manual || epoch.transcription.blocked() !== null
        || (!epoch.abandoned && (epoch.settling > 0 || pending(epoch) > 0 || !epoch.transcription.done()));
      if (!keep) epoch.recording?.close?.();
      return keep;
    });
  }
  async function transcribe() {
    for (const epoch of epochs) {
      if (epoch.abandoned || epoch.manual) continue;
      const was = JSON.stringify(epoch.transcription.state());
      await epoch.transcription.step(epoch === current() && epoch.phase === 'recording').catch(() => undefined);
      const { stopped } = epoch.transcription.state();
      if (JSON.stringify(epoch.transcription.state()) === was) continue;
      changed();
      if (stopped && REVOKED.has(stopped)) options.onGone?.(epoch.classId);
    }
  }
  /** Three independent loops: a slow upload or transcription request must not let the lease expire. */
  function schedule() {
    if (timers.length) return;
    const mine = generation;
    [renewCurrent, uploadAll, transcribe].forEach((task, index) => {
      const next = () => { if (mine === generation) timers[index] = setTimeout(() => { void task().catch(() => undefined).finally(next); }, stepMs); };
      next();
    });
  }

  return {
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    version: () => version,
    takeRecording,
    /** Binds a lease the user's explicit start obtained, and opens the input. */
    start(classroom: string, lease: Lease, asrConsent: string, localRecording = false): boolean {
      const held = current();
      if ((held && held.phase !== 'closed') || (localRecording && lease.class_session_id !== classroom)) return false;
      classId = classroom; leaseLost = false; revoked = false; inputFailed = false; withdrawn = null;
      epochs = [...epochs, open(classroom, lease, asrConsent, localRecording)];
      changed(); schedule();
      return true;
    },
    pause(): boolean {
      const epoch = current();
      // An input that failed is already closed here; pausing tells the server and allows an explicit resume.
      if (epoch?.phase === 'paused' && inputFailed) { inputFailed = false; changed(); return true; }
      if (!epoch || epoch.phase !== 'recording') return false;
      pauseInput(epoch, 'paused'); changed(); schedule();
      return true;
    },
    /** The server retired the paused epoch and issued a new one; the earlier epoch finishes in the background. */
    resume(lease: Lease): boolean {
      const epoch = current();
      if (!epoch || epoch.phase !== 'paused' || !classId || leaseLost || lease.class_session_id !== classId
        || lease.capture_epoch_id === epoch.binding.captureEpochId || lease.fence_token <= epoch.binding.fenceToken) return false;
      epoch.phase = 'closed'; inputFailed = false;
      epochs = [...epochs, open(classId, lease, epoch.consent, epoch.requested)];
      changed(); schedule();
      return true;
    },
    stop() { const epoch = current(); if (epoch) { pauseInput(epoch, 'closed'); changed(); schedule(); } },
    /** The classroom was deleted or access to it revoked: nothing of it is sent any more. */
    revoke(classroom: string) {
      const dropped = interruptions.delete(classroom);
      for (const epoch of epochs) if (epoch.classId === classroom) abandon(epoch);
      if (current()?.classId === classroom) lose(true);
      else if (dropped) changed();
    },
    /** The class can still be read, so it was not deleted. The capture that was refused stays ended. */
    readable(classroom: string) { if (revoked && current()?.classId === classroom) { revoked = false; changed(); } },
    /**
     * The input is closed and its range final. Waits a little for the remaining audio to be confirmed, because
     * after the server command it can only be sent through a recovery authorization.
     */
    async settled(drainMs = 8000): Promise<void> {
      const epoch = current();
      if (!epoch) return;
      await epoch.settled;
      const deadline = now() + drainMs;
      while (pending(epoch) > 0 && epoch.failures === 0 && !leaseLost && now() < deadline) await new Promise(resolve => { setTimeout(resolve, Math.min(100, stepMs)); });
    },
    snapshot(): CaptureSnapshot | null {
      const epoch = current();
      if (!epoch || !classId) return null;
      const state = epoch.runtime?.snapshot();
      const own = epochs.filter(item => item.classId === classId);
      const left = own.reduce((sum, item) => sum + pending(item), 0);
      const asr = epoch.transcription.state();
      return { classId, captureEpochId: epoch.binding.captureEpochId, fenceToken: epoch.binding.fenceToken, active: active(), localRecording: epoch.localRecording,
        inputWait: epoch.phase !== 'recording' || epoch.source || leaseLost || inputFailed ? null
          : epoch.localRecording === 'authorizing' ? 'verification' : epoch.waiting,
        // Local observations only. No inferred time ranges or artificial samples in CaptureStop.
        interruptions: Array.from(interruptions.get(classId)?.values() ?? [], loss => ({ ...loss })),
        capture: inputFailed ? 'failed' : leaseLost ? 'failed' : epoch.phase === 'recording' ? 'recording' : epoch.phase === 'paused' ? 'paused' : 'ended',
        upload: left > 0 ? 'uploading' : own.some(item => item.durable.length) ? 'durable' : 'pending',
        asr: asr.asr, transcriptionStopped: asr.stopped, leaseLost, classroomRevoked: revoked, consentWithdrawn: withdrawn === classId,
        lastSeq: Math.max(0, (state?.nextSeq ?? 0) - 1), lastSample: state?.nextSample ?? 0 };
    },
    timelineOffsetMs: () => current()?.binding.timelineOffsetMs ?? 0,
    active,
    flushing: () => epochs.some(item => !item.abandoned && item.settling > 0),
    /** Audio of one class, or of all, that only this page holds. */
    pendingChunks: (classroom?: string) => epochs.reduce((sum, item) => sum + (classroom === undefined || item.classId === classroom ? pending(item) : 0), 0),
    memoryPendingChunks: () => epochs.reduce((sum, item) => sum + (item.recording ? 0 : pending(item)), 0),
    interruptedEpochs: (classroom: string) => interruptions.get(classroom)?.size ?? 0,
    /** Confirmed audio of one class, or of all, whose transcription this page still has to ask for. */
    transcriptionWaiting: (classroom?: string) => epochs.some(item => !item.abandoned && (classroom === undefined || item.classId === classroom) && item.transcription.waiting()),
    /** Why confirmed audio of this class is not transcribed and will not be until the user decides, or null. */
    transcriptionBlocked: (classroom: string) => {
      // A retry that would resend an unknown request shows its duplicate-billing warning first.
      if (epochs.some(item => item.classId === classroom && !item.abandoned && item.transcription.blocked() === 'RESULT_UNKNOWN')) return 'RESULT_UNKNOWN';
      // A reason the retry can act on comes first. The pages offer no retry for a refused consent, so another
      // stopped epoch is shown before it; an abandoned epoch (consent withdrawn, for example) only explains why
      // its audio stays untranscribed when no live epoch is stopped.
      const reasons = (abandoned: boolean) => epochs.flatMap(item => item.classId === classroom && item.abandoned === abandoned ? item.transcription.blocked() ?? [] : []);
      const live = reasons(false);
      return live.find(reason => reason !== 'CONSENT_REQUIRED') ?? live[0] ?? reasons(true)[0] ?? null;
    },
    /** Continue only the epochs stopped for the reason the user saw and confirmed. */
    retryTranscription(classroom: string, reason: string) {
      for (const item of epochs) if (item.classId === classroom && !item.abandoned && item.transcription.blocked() === reason) item.transcription.retry();
      changed(); schedule();
    },
    /** Chunks uploaded by recovery. They are stored; transcribing them is a separate decision. */
    recoveredChunks: (classroom: string) => epochs.reduce((sum, item) => sum + (item.classId === classroom && !item.abandoned ? item.transcription.recoveredCount() : 0), 0),
    submitRecovered(classroom: string) {
      for (const item of epochs) if (item.classId === classroom && !item.abandoned && item.transcription.recoveredCount()) item.transcription.submitRecovered();
      changed(); schedule();
    },
    durableSeqs: (epochId: string) => [...epochs.find(item => item.binding.captureEpochId === epochId)?.durable ?? []],
    /** Stop all inputs and drop temporary bytes. Only authorized ciphertext outlives the page. */
    close() {
      generation++;
      timers.splice(0).forEach(clearTimeout);
      const epoch = current();
      if (epoch) pauseInput(epoch, 'closed');
      epochs.forEach(abandon);
      epochs = [];
      interruptions.clear();
      changed();
    },
  };
}
export type CaptureSession = ReturnType<typeof createCaptureSession>;
