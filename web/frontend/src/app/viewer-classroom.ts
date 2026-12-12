import { createDraftStore } from '../domain/classroom';
import type { LiveClassroom } from './live-classroom';
import { createLiveTranscript } from './live-transcript';

const LAYOUT_KEY = 'classroom-layout-v1';

/**
 * Classroom shell of a page that cannot capture: classrooms are created, prepared and read, and subtitles of a
 * capture on another device are shown, but nothing is ever bound, so no lease is requested and no microphone is
 * opened. One instance per session: drafts and subtitles never cross an account change.
 */
export function createViewerClassroomShell(deviceId: string): LiveClassroom {
  const listeners = new Set<() => void>();
  let changes = 0;
  const transcript = createLiveTranscript(() => { changes++; listeners.forEach(listener => listener()); });
  const empty = { get: () => null, set: () => undefined };
  return {
    deviceId,
    captureUnavailable: '此版本还不能在网页中采集录音。课堂信息已保存，课堂记录和复习资料可以照常查看。',
    drafts: createDraftStore(),
    now: () => Date.now(),
    capture: {
      bound: () => null, start: () => false, pause: () => false, resume: () => false,
      positionMs: () => null, stopLocal: () => undefined, durableSeqs: () => [], pendingChunks: () => 0, liveSegments: transcript.of,
    },
    pendingStops: empty,
    pendingCommands: empty,
    exitAudio: () => ({ active: false, pending: 0, unsafe: false, fingerprint: '' }),
    hasPendingAudio: () => false,
    unsafeToLeave: () => false,
    subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    version: () => changes,
    layoutStorage: {
      read: () => { try { return localStorage.getItem(LAYOUT_KEY); } catch { return null; } },
      write: value => { try { localStorage.setItem(LAYOUT_KEY, value); } catch { /* layout memory is optional */ } },
    },
    applyTranscript: transcript.apply,
    revoke: transcript.forget,
    close: () => transcript.forget(),
  };
}
