import type { LiveClassroom } from '../app/live-classroom';
import { createMicrophoneSource } from './microphone-source';
import { wavHeader } from './recovery';
import type { CaptureSource } from './session';
import { createCaptionStream, type CaptionStatus, type CloudStart } from './alpha-stream';
import { groupCaptions, type Passage } from './studio-segments';

const BYTES_PER_SECOND = 32_000;
const LIMIT = BYTES_PER_SECOND * 60 * 120;
// A long series of very short pauses cannot create unlimited tiny blobs.
const MAX_PARTS = 8192;
const FULL = '已达到本页暂存上限，录音已停止。请下载并核对文件。';
const INTERRUPTED = '录音中断，之后的声音未录入。请检查已录片段。';
const HIDDEN = '页面已离开前台，麦克风已关闭。';
const GAP = '超过 10 秒未收到录音数据，录音可能有缺口。麦克风已关闭，请核对已录片段。';
const visible = () => document.visibilityState === 'visible';
const FAILED = '未能开启麦克风，请检查浏览器授权和输入设备。';
type Phase = 'idle' | 'permission' | 'recording' | 'finishing' | 'paused' | 'stopped';
type View = {
  classId: string | null; phase: Phase; bytes: number; url: string | null; message: string;
  captions: string[]; captionTimes: number[]; captionGroups: Passage[];
  partial: string; cloud: CaptionStatus | null; cloudError: string; cloudTarget: string;
  background: boolean; cloudBackground: boolean;
};
const empty = (): View => ({ classId: null, phase: 'idle', bytes: 0, url: null, message: '',
  background: false, cloudBackground: false,
  captions: [], captionTimes: [], captionGroups: [], partial: '', cloud: null, cloudError: '', cloudTarget: '' });
type Input = {
  controller: AbortController;
  handle?: Awaited<ReturnType<CaptureSource>>;
  timer?: ReturnType<typeof setInterval>;
  lastFrame: number;
  lastWallTime: number;
  gap: boolean;
  background: boolean;
  grant: string | null;
  withdrawn: boolean;
  full: boolean;
};
// On some platforms the monotonic clock pauses during system sleep.
const stalled = (current: Input) => performance.now() - current.lastFrame > 10_000 ||
  Date.now() - current.lastWallTime > 10_000;

/** One volatile WAV per workspace. Only a new, explicit cloud grant can forward new microphone frames. */
export function createLocalRecorder() {
  let owns = () => false;
  let readGrant: () => string | null = () => null;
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
    const current = input;
    if (current?.handle && stalled(current)) {
      current.gap = true;
      message = GAP;
    }
    if (message) stream?.abort();
    if (!current) {
      if (stop && view.phase === 'paused') publish({ phase: 'stopped' });
      return;
    }
    if (view.phase === 'finishing') return;
    clearInterval(current.timer);
    publish({ phase: 'finishing', background: false });
    // Abort even if the browser permission prompt has not yet been answered.
    // The existing adapter closes late grants and drains the last PCM frame.
    current.controller.abort();
    try {
      await current.handle?.stop();
      if (current.handle?.failed() && !message) message = INTERRUPTED;
    } catch { message = '录音已停止，最后一小段可能不完整。请回放核对。'; }
    if (current !== input || !mayUse()) return;
    if (current.gap) message = GAP;
    if (message) stream?.abort();
    else stream?.finish();
    input = undefined;
    const phase = !view.bytes ? 'idle' : stop || current.full ? 'stopped' : 'paused';
    publish({ phase, message: current.full ? FULL : message || (view.bytes ? '' : '没有录到声音。') });
    preview();
  };
  const setBackgroundAllowed = (value: boolean) => {
    // A preference change can narrow a live grant, never expand or revive it.
    if (value) return;
    if (input) {
      if (!visible() && input.background) input.withdrawn = true;
      input.background = false;
    }
    stream?.revokeBackground();
    if (view.background || view.cloudBackground) publish({ background: false, cloudBackground: false });
    if (!visible() && input) void finish(false, HIDDEN);
  };
  const permitted = (current: Input) => {
    if (!current.background) return false;
    if (current.grant !== null && current.grant === readGrant()) return true;
    if (input === current) setBackgroundAllowed(false);
    return false;
  };
  const hidden = () => {
    if (!mayUse()) return;
    if (input?.background && !permitted(input)) return;
    stream?.hidden();
    if (input && (!input.background || !input.handle)) void finish(false, HIDDEN);
    else if (input && stalled(input)) void finish(false, GAP);
  };
  const start = async (classId: string, click: Event, cloud?: CloudStart, background = false) => {
    if (!mayUse() || !visible() || !classId || input || !['idle', 'paused'].includes(view.phase)
      || (view.bytes && view.classId !== classId) || stream
      || (cloud && (cloud.offer.classId !== classId || !cloud.offer.confirmed || !cloud.offer.config.configured))) return;
    const grant = background === true ? readGrant() : null;
    const current: Input = { controller: new AbortController(), lastFrame: performance.now(), lastWallTime: Date.now(),
      gap: false, background: grant !== null, grant, withdrawn: false, full: false };
    const cloudBackground = current.background && cloud?.backgroundConfirmed === true;
    input = current;
    if (view.url) URL.revokeObjectURL(view.url);
    publish({ classId, phase: 'permission', url: null, message: '', cloud: null, cloudError: '', partial: '',
      background: current.background, cloudBackground,
      cloudTarget: cloud ? cloud.offer.config.host + ' · ' + cloud.offer.config.model : '' });
    if (cloud) {
      // The sender checks this again before dequeuing, including after pause
      // when the microphone has closed but its approved tail is still draining.
      const available = () => owns() && !current.gap && !current.withdrawn
        && (current !== input || !stalled(current)) && (visible() || permitted(current));
      const active = createCaptionStream({ ...cloud, backgroundConfirmed: cloudBackground }, available, update => {
        if (stream !== active) return;
        const { status, batch } = update;
        const terminal = status === 'finished' || status === 'interrupted';
        const partial = terminal ? '' : batch?.partial ?? view.partial;
        if (batch) {
          const next = characters + batch.finals.reduce((sum, line) => sum + line.length, 0);
          if (next + partial.length > 500_000 || view.captions.length + batch.finals.length > 12_000) {
            active.abort('字幕已达本页上限，请先下载已有字幕。');
            return;
          }
          characters = next;
        }
        if (terminal) stream = undefined;
        const change = { cloud: status, cloudError: update.reason ?? '', partial,
          cloudBackground: !terminal && view.cloudBackground };
        if (!batch?.finals.length) {
          if (status !== view.cloud || partial !== view.partial || change.cloudError !== view.cloudError) publish(change);
          return;
        }
        // WAV receipt offsets and segment boundaries belong to this recording only.
        const captions = view.captions.concat(batch.finals);
        const captionTimes = view.captionTimes.concat(batch.finals.map(() => view.bytes / BYTES_PER_SECOND));
        publish({ ...change, captions, captionTimes, captionGroups: groupCaptions(captions, captionTimes, view.captionGroups) });
      });
      stream = active;
    }
    const open = createMicrophoneSource((_scope, allow) => {
      // The caller is the dialog's explicit consent button. The adapter still
      // verifies a trusted click, active user gesture, visibility and TLS.
      allow(click);
      return () => {};
    }, () => current === input && owns() && permitted(current));
    try {
      const handle = await open(async bytes => {
        try {
          if (current !== input || current.full || current.gap || current.withdrawn || !mayUse()) return;
          if (!visible() && current.background && !permitted(current)) return;
          // A suspended page may receive queued audio before its watchdog fires.
          // Never let that late frame reset the timer or enter a resumed request.
          if (current.handle && stalled(current)) { void finish(false, GAP); return; }
          if (!visible() && !current.controller.signal.aborted && (!current.background || !current.handle)) {
            void finish(false, HIDDEN);
            return;
          }
          if (!bytes.length || bytes.length % 2 || bytes.length > BYTES_PER_SECOND) throw new Error('Invalid PCM');
          const length = Math.min(bytes.length, LIMIT - view.bytes);
          parts.push(new Blob([bytes.subarray(0, length)]));
          // Networking must never stall the audio worklet or the local WAV.
          try { stream?.append(bytes.subarray(0, length)); }
          catch { stream?.abort(); }
          current.lastFrame = performance.now();
          current.lastWallTime = Date.now();
          publish({ bytes: view.bytes + length });
          if (view.bytes >= LIMIT || parts.length >= MAX_PARTS) {
            current.full = true;
            // stop() drains this append. Never await it from inside the writer.
            if (current.handle) void finish(true);
          }
        } finally { bytes.fill(0); }
      }, {
        classId, captureEpochId: crypto.randomUUID(), fenceToken: revision, signal: current.controller.signal,
        canOpen: () => current === input && owns() && visible() && view.phase === 'permission',
        interrupted: reason => {
          if (current === input) void finish(false, reason === 'page' ? HIDDEN :
            reason === 'context' ? '系统中断了音频采集，录音可能有缺口。请核对已录片段。' : INTERRUPTED);
        },
      });
      if (current !== input || current.controller.signal.aborted || !mayUse()) {
        await handle.stop();
        return;
      }
      current.handle = handle;
      if (!visible()) { await finish(false, HIDDEN); return; }
      current.lastFrame = performance.now();
      current.lastWallTime = Date.now();
      publish({ phase: 'recording', cloud: stream ? 'connecting' : view.cloud });
      if (current.full) { void finish(true); return; }
      current.timer = setInterval(() => {
        if (current !== input || !mayUse()) return;
        if (!visible() && current.background && !permitted(current)) return;
        if (handle.failed() || stalled(current)) void finish(false, INTERRUPTED);
      }, 1000);
    } catch {
      if (current === input) await finish(false, FAILED);
    }
  };
  return {
    start, finish, clear, preview, hidden, setBackgroundAllowed,
    lessonAudio(classId: string) {
      if (!mayUse() || view.classId !== classId || view.phase !== 'stopped' || !view.bytes || input || stream) return;
      return new File([wavHeader(view.bytes), ...parts], '本节录音.wav', { type: 'audio/wav' });
    },
    readLevel() {
      if (view.phase !== 'recording' || !input || input.controller.signal.aborted || !owns()) return 0;
      return input.handle?.readLevel?.() ?? 0;
    },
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
    attach(check: () => boolean, preference: () => string | null = () => null) {
      owns = check;
      readGrant = preference;
      return () => { owns = () => false; readGrant = () => null; clear(); };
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
