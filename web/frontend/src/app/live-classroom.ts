import { ApiClientError, type ApiClient } from '../api/client';
import { CaptureClient } from '../capture/client';
import { CaptureError } from '../capture/ports';
import { createCaptureSession, type CaptureSource } from '../capture/session';
import { createDraftStore, type LiveSegmentInput } from '../domain/classroom';
import type { ClassroomShell, PendingCommand, PendingStop } from '../features/classroom';
import type { TranscriptFinal, TranscriptPartial } from '../generated/events';

const LAYOUT_KEY = 'classroom-layout-v1';
const REQUEST_TIMEOUT_MS = 15_000;

export type LiveClassroom = ClassroomShell & {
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
  const segments = new Map<string, LiveSegmentInput>();
  // A request that hangs must not hold the audio behind it; its key finds the same result again.
  const timed: typeof fetch = (input, init) => options.transport(input, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  const session = createCaptureSession({
    transport: new CaptureClient(options.identity, timed, false),
    transcription: {
      create: (classId, body, key) => coded(api().createAsrStream(classId, body, key)),
      read: streamId => coded(api().asrStream(streamId)),
    },
    openSource: options.openSource,
    commandPending: classId => commands.values.has(classId),
  });
  session.subscribe(changed);
  const revoke = (classId: string) => {
    session.revoke(classId);
    stops.values.delete(classId);
    commands.values.delete(classId);
    for (const [key, item] of segments) if (item.classroomId === classId) segments.delete(key);
    changed();
  };
  return {
    deviceId: options.deviceId,
    captureNotice: options.notice,
    drafts: createDraftStore(),
    now: () => Date.now(),
    capture: {
      bound() {
        const state = session.snapshot();
        return state && { classId: state.classId, captureEpochId: state.captureEpochId, fenceToken: state.fenceToken, active: state.active,
          flows: { capture: state.capture, upload: state.upload, asr: state.asr, ai: 'idle', sync: 'synced' },
          leaseLost: state.leaseLost, classroomRevoked: state.classroomRevoked, lastSeq: state.lastSeq, lastSample: state.lastSample };
      },
      start: (classId, lease, consent) => session.start(classId, lease, consent.asr),
      pause: () => session.pause(),
      settled: () => session.settled(),
      resume: lease => session.resume(lease),
      positionMs: classId => { const state = session.snapshot(); return state?.classId === classId ? session.timelineOffsetMs() + Math.floor(state.lastSample / 16) : null; },
      stopLocal: () => session.stop(),
      durableSeqs: (_classId, epochId) => session.durableSeqs(epochId),
      pendingChunks: classId => session.pendingChunks(classId),
      liveSegments: classId => [...segments.values()].filter(item => item.classroomId === classId),
    },
    pendingStops: stops,
    pendingCommands: commands,
    unsafeToLeave: () => session.snapshot()?.active === true || session.pendingChunks() > 0 || stops.values.size > 0,
    subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    version: () => changes,
    layoutStorage: {
      read: () => { try { return localStorage.getItem(LAYOUT_KEY); } catch { return null; } },
      write: value => { try { localStorage.setItem(LAYOUT_KEY, value); } catch { /* layout memory is optional */ } },
    },
    applyTranscript(event) {
      const { data } = event;
      const known = segments.get(data.segment_id);
      const final = event.type === 'transcript.final';
      if (known && (known.revision > data.revision || (known.revision === data.revision && known.status === 'final'))) return;
      // A partial whose window ended without a final never gets one: drop it when the next window speaks.
      for (const [key, item] of segments) if (item.status === 'partial' && item.classroomId === data.class_session_id && item.streamId !== data.stream_id) segments.delete(key);
      segments.set(data.segment_id, { classroomId: data.class_session_id, streamId: data.stream_id, segmentId: data.segment_id, sequence: data.sequence, revision: data.revision, text: data.text,
        status: data.status, startMs: data.audio_offset_ms, endMs: final ? event.data.end_ms : null, segmentRevisionId: final ? event.data.segment_revision_id : null });
      changed();
    },
    revoke,
    close() { session.close(); segments.clear(); stops.values.clear(); commands.values.clear(); changed(); },
  };
}
