import type { LiveClassroom } from '../app/live-classroom';
import { createMicrophoneSource } from './microphone-source';
import { wavHeader } from './recovery';
import type { CaptureSource } from './session';
import { createCaptionStream, type CaptionStatus, type CloudStart } from './alpha-stream';

const BYTES_PER_SECOND = 32_000;
const LIMIT = BYTES_PER_SECOND * 60 * 120;
// A long series of very short pauses cannot create unlimited tiny blobs.
const MAX_PARTS = 8192;
const FULL = '已达到本页暂存上限，录音已停止。请下载并核对文件。';
const INTERRUPTED = '录音中断，之后的声音未录入。请检查已录片段。';
const FAILED = '未能开启麦克风，请检查浏览器授权和输入设备。';
type Phase = 'idle' | 'permission' | 'recording' | 'finishing' | 'paused' | 'stopped';
type View = {
  classId: string | null; phase: Phase; bytes: number; url: string | null; message: string;
  captions: string[]; captionTimes: number[]; waveform: number[];
  partial: string; cloud: CaptionStatus | null; cloudError: string; cloudTarget: string;
};
const empty = (): View => ({ classId: null, phase: 'idle', bytes: 0, url: null, message: '',
  captions: [], captionTimes: [], waveform: [], partial: '', cloud: null, cloudError: '', cloudTarget: '' });

/** Downsample the current PCM16 frame for display. Never retain its samples. */
function envelope(bytes: Uint8Array, length: number) {
  const pcm = new DataView(bytes.buffer, bytes.byteOffset, length);
  return Array.from({ length: 24 }, (_, bar) => {
    const from = Math.floor(bar * length / 48);
    const to = Math.floor((bar + 1) * length / 48);
    let energy = 0;
    for (let i = from; i < to; i++) energy += (pcm.getInt16(2 * i, true) / 32768) ** 2;
    return Math.min(1, 5 * Math.sqrt(energy / Math.max(1, to - from)));
  });
}
type Input = {
  controller: AbortController;
  handle?: Awaited<ReturnType<CaptureSource>>;
  timer?: ReturnType<typeof setInterval>;
  lastFrame: number;
  full: boolean;
};

/** One volatile WAV per workspace. Only a new, explicit cloud grant can forward new microphone frames. */
export function createLocalRecorder() {
  let owns = () => false;
  let view = empty();
  let input: Input | undefined;
  let stream: ReturnType<typeof createCaptionStream> | undefined;
  let characters = 0;
  let revision = 0;
  const parts: Blob[] = [];
  const listeners = new Set<() => void>();
  const publish = (next: Partial<View>) => {
    view = { ...view, ...next };
    revision++;
    listeners.forEach(listener => listener());
  };
  const clear = () => {
    const old = input;
    input = undefined;
    const prior = stream;
    stream = undefined;
    prior?.abort();
    characters = 0;
    clearInterval(old?.timer);
    old?.controller.abort();
    if (view.url) URL.revokeObjectURL(view.url);
    parts.length = 0;
    if (view.classId) publish(empty());
  };
  const mayUse = () => {
    if (owns()) return true;
    clear();
    return false;
  };
  const preview = () => {
    if (!view.bytes || view.url || input || !mayUse()) return;
    try {
      const blob = new Blob([wavHeader(view.bytes), ...parts], { type: 'audio/wav' });
      publish({ url: URL.createObjectURL(blob) });
    } catch {
      publish({ message: '生成回放文件失败，已录片段仍在当前页面，请重试。' });
    }
  };
  const finish = async (stop: boolean, message = '') => {
    if (message) stream?.abort();
    const current = input;
    if (!current) {
      if (stop && view.phase === 'paused') publish({ phase: 'stopped' });
      return;
    }
    if (view.phase === 'finishing') return;
    clearInterval(current.timer);
    publish({ phase: 'finishing' });
    // Abort even if the browser permission prompt has not yet been answered.
    // The existing adapter closes late grants and drains the last PCM frame.
    current.controller.abort();
    try {
      await current.handle?.stop();
      if (current.handle?.failed() && !message) message = INTERRUPTED;
    } catch { message = '录音已停止，最后一小段可能不完整。请回放核对。'; }
    if (current !== input || !mayUse()) return;
    if (message) stream?.abort();
    else stream?.finish();
    input = undefined;
    const phase = !view.bytes ? 'idle' : stop || current.full ? 'stopped' : 'paused';
    publish({ phase, waveform: [], message: current.full ? FULL : message || (view.bytes ? '' : '没有录到声音。') });
    preview();
  };
  const start = async (classId: string, click: Event, cloud?: CloudStart) => {
    if (!mayUse() || !classId || input || !['idle', 'paused'].includes(view.phase)
      || (view.bytes && view.classId !== classId) || stream
      || (cloud && (cloud.offer.classId !== classId || !cloud.offer.confirmed || !cloud.offer.config.configured))) return;
    const current: Input = { controller: new AbortController(), lastFrame: performance.now(), full: false };
    input = current;
    if (view.url) URL.revokeObjectURL(view.url);
    publish({ classId, phase: 'permission', url: null, message: '', cloud: null, cloudError: '', partial: '',
      cloudTarget: cloud ? cloud.offer.config.host + ' · ' + cloud.offer.config.model : '' });
    if (cloud) {
      const active = createCaptionStream(cloud, () => owns() && document.visibilityState === 'visible', update => {
        if (stream !== active) return;
        const { status, batch } = update;
        if (batch) {
          characters += batch.finals.reduce((sum, line) => sum + line.length, 0);
          if (characters + batch.partial.length > 500_000 || view.captions.length + batch.finals.length > 12_000) {
            active.abort('字幕已达本页上限，请先下载已有字幕。');
            return;
          }
        }
        if (status === 'finished' || status === 'interrupted') stream = undefined;
        publish({ cloud: status, cloudError: update.reason ?? '',
          partial: status === 'interrupted' ? '' : batch?.partial ?? view.partial,
          // Receipt offsets in the local WAV, never vendor word timings or wall time.
          captionTimes: batch?.finals.length ? view.captionTimes.concat(batch.finals.map(() => view.bytes / BYTES_PER_SECOND)) : view.captionTimes,
          captions: batch?.finals.length ? view.captions.concat(batch.finals) : view.captions });
      });
      stream = active;
    }
    const open = createMicrophoneSource((_scope, allow) => {
      // The caller is the dialog's explicit consent button. The adapter still
      // verifies a trusted click, active user gesture, visibility and TLS.
      allow(click);
      return () => {};
    });
    try {
      const handle = await open(async bytes => {
        try {
          if (current !== input || current.full || !mayUse()) return;
          if (!bytes.length || bytes.length % 2 || bytes.length > BYTES_PER_SECOND) throw new Error('Invalid PCM');
          const length = Math.min(bytes.length, LIMIT - view.bytes);
          parts.push(new Blob([bytes.subarray(0, length)]));
          // Networking must never stall the audio worklet or the local WAV.
          try { stream?.append(bytes.subarray(0, length)); }
          catch { stream?.abort(); }
          current.lastFrame = performance.now();
          publish({ bytes: view.bytes + length, waveform: envelope(bytes, length) });
          if (view.bytes >= LIMIT || parts.length >= MAX_PARTS) {
            current.full = true;
            // stop() drains this append. Never await it from inside the writer.
            if (current.handle) void finish(true);
          }
        } finally { bytes.fill(0); }
      }, {
        classId, captureEpochId: crypto.randomUUID(), fenceToken: revision, signal: current.controller.signal,
        canOpen: () => current === input && owns() && view.phase === 'permission',
        interrupted: reason => {
          if (current === input) void finish(false, reason === 'page' ? '页面已离开前台，麦克风已关闭。' : INTERRUPTED);
        },
      });
      if (current !== input || current.controller.signal.aborted || !mayUse()) {
        await handle.stop();
        return;
      }
      current.handle = handle;
      current.lastFrame = performance.now();
      publish({ phase: 'recording', cloud: stream ? 'connecting' : view.cloud });
      if (current.full) { void finish(true); return; }
      current.timer = setInterval(() => {
        if (current !== input || !mayUse()) return;
        if (handle.failed() || performance.now() - current.lastFrame > 10_000) void finish(false, INTERRUPTED);
      }, 1000);
    } catch {
      if (current === input) await finish(false, FAILED);
    }
  };
  return {
    start, finish, clear, preview,
    // Local stop and preview remain immediate. Navigation must also wait for
    // the last provider response, including a stop already initiated by pause.
    async finishClass(classId: string) {
      if (view.classId !== classId) return true;
      const pending = !!stream;
      await finish(true);
      if (view.classId === classId && (input || stream)) {
        await new Promise<void>(resolve => {
          const drained = () => {
            if (view.classId === classId && (input || stream)) return;
            listeners.delete(drained);
            resolve();
          };
          listeners.add(drained);
          drained();
        });
      }
      if (view.classId !== classId) return false;
      if (view.phase === 'paused') await finish(true);
      return !pending || view.cloud !== 'interrupted';
    },
    stopSending() { stream?.abort(); },
    attach(check: () => boolean) {
      owns = check;
      return () => { owns = () => false; clear(); };
    },
    leave(classId: string) {
      if (view.classId === classId) {
        stream?.abort();
        if (input) void finish(false, '已离开课堂，麦克风已关闭。');
      }
    },
    snapshot: () => view,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    exit() {
      const active = input !== undefined;
      const unsafe = active || !!view.bytes;
      return { active, unsafe, pending: view.bytes ? 1 : 0, fingerprint: unsafe ? 'local-' + revision : '' };
    },
  };
}

export type Recorder = ReturnType<typeof createLocalRecorder>;
export type RecordingRoom = LiveClassroom & { localRecorder: Recorder };

/** Keep the viewer's real classroom and drafts. Local audio never fabricates a server capture lease. */
export function createLocalRecordingRoom(room: LiveClassroom): RecordingRoom {
  const localRecorder = createLocalRecorder();
  let version = 0;
  let previous = localRecorder.snapshot();
  const listeners = new Set<() => void>();
  localRecorder.subscribe(() => {
    const next = localRecorder.snapshot();
    // The global unload guard and other tabs need transitions, not a render per PCM frame.
    if (next.phase !== previous.phase || !!previous.bytes !== !!next.bytes) {
      version++;
      listeners.forEach(listener => listener());
    }
    previous = next;
  });
  return {
    ...room, localRecorder,
    captureUnavailable: '在本页选择本机录音或经授权的实时转写。',
    capture: { ...room.capture, stopLocal: () => { void localRecorder.finish(true); } },
    exitAudio: localRecorder.exit,
    hasPendingAudio: () => localRecorder.exit().unsafe,
    unsafeToLeave: () => room.unsafeToLeave() || localRecorder.exit().unsafe,
    version: () => version + room.version(),
    subscribe(listener) {
      listeners.add(listener);
      const unsubscribe = room.subscribe(listener);
      return () => { listeners.delete(listener); unsubscribe(); };
    },
    revoke(classId) {
      if (localRecorder.snapshot().classId === classId) localRecorder.clear();
      room.revoke(classId);
    },
    close() { localRecorder.clear(); room.close(); },
  };
}
