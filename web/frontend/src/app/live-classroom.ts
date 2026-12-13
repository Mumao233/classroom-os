import { ApiClientError, type ApiClient } from '../api/client';
import { CaptureClient } from '../capture/client';
import { CaptureError, type AuthorizeRecording } from '../capture/ports';
import { captureClock, createCaptureSession, type CaptureSource } from '../capture/session';
import { createDraftStore } from '../domain/classroom';
import type { ClassroomShell, PendingCommand, PendingStop } from '../features/classroom';
import type { TranscriptFinal, TranscriptPartial } from '../generated/events';
import { createLiveTranscript } from './live-transcript';

const LAYOUT_KEY = 'classroom-layout-v1';
const REQUEST_TIMEOUT_MS = 15_000;

export type LiveClassroom = ClassroomShell & {
  /** Metadata only, including earlier classrooms with unconfirmed audio in this page. */
  exitAudio(): { active: boolean; pending: number; unsafe: boolean; fingerprint: string };
  /** Another tab cannot take over a queue while this page still owns its retries. */
  hasPendingAudio(): boolean;
  /** A subtitle the server sent on this account's event stream. */
  applyTranscript(event: TranscriptPartial | TranscriptFinal): void;
  /** The class was deleted or access to it ended: stop, send nothing more and forget what was shown. */
  revoke(classId: string): void;
  /** The signed-in session ended: the input closes now and nothing of it stays in memory. */
  close(): void;
};

/** Transcription requests answer with the API client's errors; the capture session reads error codes. */
async function coded<T>(request: Promise<T>): Promise<T> {
  try { return await request; }
  catch (error) { throw new CaptureError((error instanceof ApiClientError && error.code) || 'RESULT_UNKNOWN'); }
}

/** The classroom shell of a signed-in page that captures through `openSource`. One instance per session. */
export function createLiveClassroom(options: {
  deviceId: string;
  /** Holds the CSRF token of the session this classroom belongs to. */
  identity: { csrf: string };
  api: () => ApiClient;
  transport: typeof fetch;
  openSource: CaptureSource;
  recording?: AuthorizeRecording;
  /** Reads the class again after a capture request was told that it is gone: whether it still exists. */
  readClass: (classId: string) => Promise<boolean>;
  notice?: string;
}): LiveClassroom {
  const { api } = options;
  const listeners = new Set<() => void>();
  let changes = 0;
  const changed = () => { changes++; listeners.forEach(listener => listener()); };
  const store = <T,>() => {
    const values = new Map<string, T>();
    return { values, get: (classId: string) => values.get(classId) ?? null, set: (classId: string, value: T | null) => { if (value) values.set(classId, value); else values.delete(classId); changed(); } };
  };
  const stops = store<PendingStop>();
  const commands = store<PendingCommand>();
  const transcript = createLiveTranscript(changed);
  // A request that hangs must not hold the audio behind it; its key finds the same result again.
  const timed: typeof fetch = (input, init) => options.transport(input, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  const session = createCaptureSession({
    transport: new CaptureClient(options.identity, timed, false),
    transcription: {
      create: (classId, body, key) => coded(api().createAsrStream(classId, body, key)),
      read: streamId => coded(api().asrStream(streamId)),
    },
    openSource: options.openSource,
    recording: options.recording,
    // Bind the encrypted header to parent tombstones as well as the classroom itself.
    recordingAncestry: async (classId, signal) => {
      const classroom = await api().classSession(classId, signal);
      const course = await api().course(classroom.course_id, signal);
      if (classroom.id !== classId || course.id !== classroom.course_id || !course.semester_id) throw new CaptureError('SCOPE_MISMATCH');
      return { classSessionId: classId, courseId: course.id, semesterId: course.semester_id };
    },
    onGone: classId => { void options.readClass(classId).then(exists => { if (exists) session.readable(classId); }); },
    pendingCommandTime: classId => commands.values.get(classId)?.body.client_monotonic_ms ?? null,
  });
  session.subscribe(changed);
  const revoke = (classId: string) => {
    session.revoke(classId);
    stops.values.delete(classId);
    commands.values.delete(classId);
    transcript.forget(classId);
  };
  const exitAudio = () => {
    const active = session.active();
    // Encrypted chunks are counted separately in the account's locked inventory.
    const pending = session.memoryPendingChunks();
    const unsafe = active || pending > 0 || session.flushing() || session.transcriptionWaiting() || stops.values.size > 0 || commands.values.size > 0;
    // A new chunk can replace a confirmed one without changing the total. Recheck the capture revision too.
    return { active, pending, unsafe, fingerprint: unsafe ? [session.version(), pending, stops.values.size, commands.values.size].join(':') : '' };
  };
  return {
    deviceId: options.deviceId,
    captureNotice: options.notice,
    drafts: createDraftStore(),
    now: captureClock,
    capture: {
      bound() {
        const state = session.snapshot();
        return state && { classId: state.classId, captureEpochId: state.captureEpochId, fenceToken: state.fenceToken, active: state.active,
          flows: { capture: state.capture, upload: state.upload, asr: state.asr, ai: 'idle', sync: 'synced' },
          leaseLost: state.leaseLost, classroomRevoked: state.classroomRevoked, consentWithdrawn: state.consentWithdrawn,
          localRecording: state.localRecording, inputWait: state.inputWait, interruptions: state.interruptions,
          lastSeq: state.lastSeq, lastSample: state.lastSample };
      },
      start: (classId, lease, consent) => session.start(classId, lease, consent.asr, consent.localRecording),
      pause: () => session.pause(),
      settled: () => session.settled(),
      resume: lease => session.resume(lease),
      positionMs: classId => { const state = session.snapshot(); return state?.classId === classId ? session.timelineOffsetMs() + Math.floor(state.lastSample / 16) : null; },
      stopLocal: () => session.stop(),
      durableSeqs: (_classId, epochId) => session.durableSeqs(epochId),
      pendingChunks: classId => session.pendingChunks(classId),
      interruptedEpochs: session.interruptedEpochs,
      takeRecording: session.takeRecording,
      liveSegments: transcript.of,
      transcription: { waiting: classId => session.transcriptionWaiting(classId), recovered: classId => session.recoveredChunks(classId), submitRecovered: classId => session.submitRecovered(classId),
        blocked: classId => session.transcriptionBlocked(classId), retry: (classId, reason) => session.retryTranscription(classId, reason) },
    },
    pendingStops: stops,
    pendingCommands: commands,
    exitAudio,
    hasPendingAudio: () => session.pendingChunks() > 0,
    unsafeToLeave: () => session.active() || exitAudio().unsafe,
    subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    version: () => changes,
    layoutStorage: {
      read: () => { try { return localStorage.getItem(LAYOUT_KEY); } catch { return null; } },
      write: value => { try { localStorage.setItem(LAYOUT_KEY, value); } catch { /* layout memory is optional */ } },
    },
    applyTranscript: transcript.apply,
    revoke,
    close() { session.close(); stops.values.clear(); commands.values.clear(); transcript.forget(); },
  };
}
