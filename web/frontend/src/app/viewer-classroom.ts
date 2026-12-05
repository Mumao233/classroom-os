import { createDraftStore } from '../domain/classroom';
import type { ClassroomShell } from '../features/classroom';

const LAYOUT_KEY = 'classroom-layout-v1';

/**
 * Classroom shell of a page that cannot capture: classrooms are created, prepared and read, but nothing
 * is ever bound, so no lease is requested and no microphone is opened. The capture adapter (INT-6)
 * replaces it. One instance per session: drafts never cross an account change.
 */
export function createViewerClassroomShell(deviceId: string): ClassroomShell {
  const empty = { get: () => null, set: () => undefined };
  return {
    deviceId,
    captureUnavailable: '此版本还不能在网页中采集录音。课堂信息已保存，课堂记录和复习资料可以照常查看。',
    consent: { microphone: '', recovery: '', asr: '' },
    drafts: createDraftStore(),
    now: () => Date.now(),
    capture: {
      bound: () => null, start: () => false, pause: () => false, rebind: () => false, resume: () => false,
      positionMs: () => null, stopLocal: () => undefined, durableSeqs: () => [], pendingChunks: () => 0, liveSegments: () => [],
    },
    pendingStops: empty,
    pendingCommands: empty,
    unsafeToLeave: () => false,
    subscribe: () => () => undefined,
    version: () => 0,
    layoutStorage: {
      read: () => { try { return localStorage.getItem(LAYOUT_KEY); } catch { return null; } },
      write: value => { try { localStorage.setItem(LAYOUT_KEY, value); } catch { /* layout memory is optional */ } },
    },
  };
}
